# syntax=docker/dockerfile:1

# Beeline's app image. One process, which owns the store (ADR 0005) — so this
# is a plain Node image with no supervisor and no second service.
#
# Debian, never Alpine: @duckdb/node-api ships prebuilt glibc bindings and has
# no musl build to fall back to, so an Alpine base fails at the first native
# call rather than at install time.
FROM node:26-slim AS base
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# Node 26 no longer ships corepack. Install it rather than pinning pnpm here,
# so package.json's `packageManager` stays the one place the pnpm version is
# named. corepack itself is pinned: `@latest` would float image builds on
# someone else's release schedule.
RUN npm install -g corepack@0.36.0 && corepack enable
WORKDIR /app

# Full dependency tree, including vite — the islands are built below.
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

FROM deps AS build
COPY . .
RUN pnpm app:build

# Runtime dependencies only. `tsx` is among them deliberately: the server runs
# from TypeScript source (pnpm app:start), so it is a dependency and not a
# dev tool. vite, vitest and typescript are left behind here.
FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --prod

FROM base AS runtime

# Tools for the maintenance-mode shell (docs/runbooks/deploy-fly.md), each one
# a procedure there already needed: curl and jq to ask iNaturalist or Ecdysis
# something with the machine's own secrets; unzip for Ecdysis's archive, which
# took a Node script to unpack without it; procps (ps, top, free) to see
# whether a reseed run under nohup is still going and what memory it holds;
# less for the logs beside them. Nothing in the app or the entrypoint calls
# any of them.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl jq less procps unzip \
  && rm -rf /var/lib/apt/lists/*

# The duckdb command, for querying the store in maintenance mode only: while
# the app runs, nothing else may hold the store (ADR 0005). Its version is
# exactly the DuckDB inside @duckdb/node-api, because a newer command could
# write a store format the app cannot read (beeline-irgi), and
# test/duckdb-openers.test.ts fails when the two differ. Taken from DuckDB's
# release by checksum.
ARG DUCKDB_VERSION=2.0.1
ARG TARGETARCH
RUN arch="${TARGETARCH:-amd64}" \
  && case "$arch" in \
       amd64) sum=b676268be4d39e4e41a904442c9796c9914e645cc085c7505f048f2c992b5eca ;; \
       arm64) sum=84e37891fcc45c887e30220f51a4914995cd8174139e87f8efd311ac83c956a7 ;; \
       *) echo "no duckdb command pinned for $arch" >&2; exit 1 ;; \
     esac \
  && curl -fsSL -o /tmp/duckdb.tar.gz \
       "https://github.com/duckdb/duckdb/releases/download/v${DUCKDB_VERSION}/duckdb-cli-linux-${arch}.tar.gz" \
  && echo "$sum  /tmp/duckdb.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/duckdb.tar.gz -C /usr/local/bin duckdb \
  && rm -f /tmp/duckdb.tar.gz

# Every path below is read at runtime, and each for its own reason:
#   src/        the server itself, and src/app/static, which it serves
#   schema/     db:migrate --check's comparison against schema/*.sql
#   migrations/ applied by the entrypoint before the app starts
#   ingest/     the git-curated person overlay and the plant list, read on every boot
#   dist/app    the built islands, located through Vite's manifest
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# tsconfig.json is not a build-time file here: the server runs from source, so
# tsx reads `jsx: react-jsx` / `jsxImportSource: hono/jsx` from it at runtime.
# Without it esbuild falls back to the classic transform and every SSR route
# dies with "React is not defined" while static files carry on serving.
COPY --chown=node:node tsconfig.json ./
# Bake pnpm into the image. `corepack enable` installs shims only — the first
# `pnpm` in a container without this downloads it from registry.npmjs.org.
# The entrypoint deliberately never invokes pnpm, so this is not on the boot
# path; it is so that the maintenance-mode CLI in docs/runbooks/deploy-fly.md
# works on a machine with no route to npm.
RUN corepack prepare --activate
COPY --chown=node:node src ./src
COPY --chown=node:node schema ./schema
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node ingest ./ingest
# The label sheets' font (src/label-pdf.ts reads assets/fonts at render time).
# Not under src/, so it has to be named here or the PDF route fails in the
# image while every test passes — a test pins this line for that reason.
COPY --chown=node:node assets ./assets
COPY --from=build --chown=node:node /app/dist ./dist
# Bake two of DuckDB's extensions into the image, spatial and icu.
#
# icu: every opener in src/db.ts sets the time zone as it creates the
# instance, and DuckDB then asks for icu before the copy built into the Node
# library is loaded. Without the file here, the first start of every new
# container downloaded it, so a deploy while DuckDB's extension server was
# unreachable would have left the site down (beeline-dwyy).
#
# spatial: the nightly names each
# sample's locality from its coordinates by reading outlines from the
# gazetteer (src/derive-locality.ts, beeline-7i6). Left to itself DuckDB
# downloads it into ~/.duckdb at first use, which is the container layer:
# every deploy would re-fetch it, and the nightly would depend on DuckDB's
# extension repository being reachable. Baked here, it needs no network.
#
# httpfs was baked in beside it until 2026-11-05, for the crypto module the
# encrypted private store needed (ADR 0003); that store is retired
# (beeline-4tdh, beeline-csgv) and nothing else needs it.
#
# NOTE: the extension is per-platform, so this must be built for the machine
# it runs on. `fly deploy` builds on Fly's amd64 builders; building locally on
# an arm64 Mac to push needs --platform linux/amd64.
USER node
RUN node --input-type=module -e "\
import { DuckDBInstance } from '@duckdb/node-api'; \
const i = await DuckDBInstance.create(':memory:'); \
const c = await i.connect(); \
await c.run('INSTALL spatial'); \
await c.run('INSTALL icu'); \
c.closeSync();"
# Open DuckDB as the app does, with no network. If a later DuckDB needs another
# download to start, this fails the build, not the site.
RUN --network=none node --import tsx --input-type=module -e "\
import { openMemoryDuckDb } from './src/db.ts'; \
(await openMemoryDuckDb()).closeSync();"
USER root

COPY infra/fly/entrypoint.sh /usr/local/bin/beeline-entrypoint
RUN chmod +x /usr/local/bin/beeline-entrypoint

# The Fly volume mounts here. Named explicitly so that a container run without
# one still has the directory the app's relative paths (data/secrets/,
# data/dem/, the change logs) resolve against.
#
# The image's default user stays root, deliberately: a Fly volume mounts
# root-owned, so something privileged has to take ownership of it before the
# app can write. The entrypoint does that and then drops to `node` for the
# rest of boot and for the app itself, so nothing that serves a request or
# opens the store runs privileged.
RUN mkdir -p /app/data && chown -R node:node /app

# DuckDB finds its extensions under $HOME, and the entrypoint drops to `node`
# with setpriv, which changes the uid but NOT the environment — so without
# this, a non-root process looks in /root/.duckdb, finds nothing, and fetches
# spatial from the network. Set beside the install above, because it is the
# same decision.
ENV HOME=/home/node
ENV NODE_ENV=production
ENV PORT=3054
EXPOSE 3054

ENTRYPOINT ["/usr/local/bin/beeline-entrypoint"]
