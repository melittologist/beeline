/**
 * Identify your specimens (beeline-bcq): the grid.
 *
 * Every specimen is already a row, so a number is never typed to enter a
 * name — only to find rows. Two views over the same grid: by sample, the
 * season in collecting order; and the batch, specimens gathered by their
 * field numbers (a box sorted by genus) in the order they were added. Tick
 * rows and name them all at once — coarse first, the box is all Bombus, then
 * a few refined to species — or name one row at a time. Each change saves at
 * once as a draft; the overnight job makes the drafts determinations.
 *
 * Chosen over two other designs in a prototype on 2026-10-01 (branch
 * prototype/volunteer-determinations).
 */
import { html, LitElement, nothing, type TemplateResult } from "lit";
import type { EntryRow, EntryValue, Located } from "../../determine.js";
import type { DeterminePageData } from "../../views/determine.js";
import { messagesFor } from "../../messages/index.js";
import { appendNumbers, NumberIndex, pastedEntries, pastedList, type NumberProblem } from "../../../determination-numbers.js";
import { problemText } from "./problems.js";
import { loadTaxa, nameTemplate, type PickerTaxon } from "./picker.js";
import "./picker.js";
import { leavesPage, RequestQueue, sentParts, type RowWrite } from "./queue.js";
import { failureKind, retryable, retryAfterMs, Retrier } from "./retry.js";
import { canTransition, namedRows, rowChange, rowTransitionName } from "./transition.js";
import { deselect, emptySelection, holdsWork, markUsed, selectAdded, selectMore, startsNew, undoUse, type Selection } from "./selection.js";

const m = messagesFor(null);
const d = m.determine;

const CHUNK = 400;

/**
 * How long a request may go unanswered before it counts as failed. Without
 * a limit a request on a dead connection holds the queue, and with it every
 * link on the page, for as long as the browser cares to wait.
 */
const REQUEST_TIMEOUT_MS = 30_000;

/** What a row should say, and which parts of that the store is to be told (queue.ts). */
type Write = EntryValue & RowWrite;
type TaxonInfo = { name: string; rank: string; castes: boolean };

/** What picking a name writes: a node of the tree, or a name from Ecdysis the tree lacks (beeline-4wx3). */
const namePatch = (t: PickerTaxon): Partial<EntryValue> =>
  t.ecdysisTid !== undefined ? { animalId: null, ecdysisTid: t.ecdysisTid } : { animalId: t.id, ecdysisTid: null };

/** A DATE as the calendar day it names, in the browser's zone: `new Date("2026-07-14")` is UTC midnight, the 13th here. */
const localDate = (iso: string) => {
  const [y, mo, day] = iso.slice(0, 10).split("-").map(Number) as [number, number, number];
  return new Date(y, mo - 1, day);
};

const absent = (label: string) =>
  html`<span class="meta absent"><span aria-hidden="true">—</span><span class="visually-hidden">${label}</span></span>`;

class DetermineGrid extends LitElement {
  static properties = {
    rows: { state: true },
    selection: { state: true },
    editing: { state: true },
    limit: { state: true },
    lastBulk: { state: true },
    saving: { state: true },
    failed: { state: true },
    message: { state: true },
    problems: { state: true },
    flash: { state: true },
    named: { state: true },
  };
  declare rows: EntryRow[];
  /** The ticked rows, and whether they have been named since one was last added (selection.ts). */
  declare selection: Selection;
  declare editing: number | null;
  declare limit: number;
  declare lastBulk: { before: Write[]; text: string; selection: Selection } | null;
  declare saving: Set<number>;
  declare failed: Map<number, Write>;
  /** The last thing the number boxes or a bulk change did, in words. */
  /** Text, or for a number found in another year while rows are ticked, text with a button. */
  declare message: string | TemplateResult;
  declare problems: { text: string; why: string }[];
  /** The rows to mark as just added or found: every row an addition named, so a pasted run is all marked. */
  declare flash: ReadonlySet<number>;
  /** The rows holding a view-transition-name while a transition runs (transition.ts), by specimen id. */
  declare named: ReadonlySet<number>;

  data: DeterminePageData;
  taxa = new Map<number, TaxonInfo>();
  /** Saves, and the requests that reread the rows, one at a time in the order made (queue.ts). */
  #queue = new RequestQueue();
  /**
   * The newest write sent for each row and not yet answered. A row reads
   * through it, so a second change made before the first is saved builds on
   * the first — choosing a sex while the name is still saving must not send
   * the row without its name — and only the answer to the newest write is
   * allowed to land.
   */
  #pending = new Map<number, Write>();
  /**
   * The rows in `failed` whose save failed because Beeline did not answer, or
   * answered that it was unavailable (retry.ts). They are sent again on their
   * own; a save Beeline refused waits for Try again, as before.
   */
  #waiting = new Set<number>();
  /** When to send the waiting rows again (retry.ts). */
  #retrier = new Retrier(() => this.#retryWaiting());
  #online = () => this.#retrier.now();

  constructor() {
    super();
    this.data = JSON.parse(document.getElementById("determine-data")?.textContent ?? "{}") as DeterminePageData;
    this.rows = this.data.rows ?? [];
    for (const [id, t] of Object.entries(this.data.taxa ?? {})) this.taxa.set(Number(id), t);
    this.selection = emptySelection;
    this.editing = null;
    this.limit = CHUNK;
    this.lastBulk = null;
    this.saving = new Set();
    this.failed = new Map();
    this.message = "";
    this.problems = [];
    this.flash = new Set();
    this.named = new Set();
  }

  override createRenderRoot() {
    return this;
  }

  /**
   * Keeps what is scrolled to clear of the bar pinned to the top. A browser
   * scrolls a control into view when it takes focus, but only to the edge of
   * the window, which is under the bar: tabbing back up the table, two stops
   * in five were at least partly hidden. `scroll-padding-top` moves that
   * edge down, and the bar's height changes as it wraps, so it is measured.
   */
  #pinned = new ResizeObserver(() => this.#clearPinned());

  /** Which bar is pinned depends on the window's size and, on a phone, on whether anything is selected (determine.css); neither need resize a bar. */
  #clearPinned = () => {
    const bar = this.#pinnedBar();
    document.documentElement.style.scrollPaddingTop = bar ? `${Math.ceil(bar.getBoundingClientRect().height) + 8}px` : "";
  };

  #pinnedBar() {
    return [...this.querySelectorAll<HTMLElement>(".determine-pinned, .determine-bulk")].find((e) => getComputedStyle(e).position === "sticky");
  }

  override firstUpdated() {
    for (const e of this.querySelectorAll(".determine-pinned, .determine-bulk")) this.#pinned.observe(e);
    window.addEventListener("resize", this.#clearPinned);
    this.#clearPinned();
    // Opened at one specimen (?specimen=): select it as the find box would,
    // after the first render so the status line announces it, and put the
    // cursor back in the find box for the next number.
    const focus = this.data.focus;
    if (focus !== null && focus !== undefined)
      void this.updateComplete.then(() => {
        this.#select(focus, "");
        this.querySelector<HTMLInputElement>(".determine-jump input")?.focus({ preventScroll: true });
      });
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#pinned.disconnect();
    window.removeEventListener("resize", this.#clearPinned);
    document.removeEventListener("click", this.#holdLink);
    window.removeEventListener("beforeunload", this.#warnUnsaved);
    window.removeEventListener("pageshow", this.#reloadIfRestored);
    window.removeEventListener("online", this.#online);
    this.#retrier.stop();
    document.documentElement.style.scrollPaddingTop = "";
  }

  /**
   * Leave the page only once every change made on it has been sent
   * (beeline-rt6h). Saves go one at a time, so naming rows quickly leaves
   * several waiting, and loading another page cancels the one being sent and
   * never sends the rest. Until this, only the find box's move to another
   * year waited; the collection year menu and every link left at once, and
   * the names not yet sent were lost without a word. If a change failed the
   * page stays, so it can be tried again.
   */
  async #afterSaves(go: () => void, stay: () => void = () => undefined) {
    if (!this.#queue.busy) {
      // Nothing to wait for. If an earlier change failed, the browser asks
      // (#warnUnsaved), which leaves a way out when it can never be saved.
      go();
      return;
    }
    const failures = this.#failures;
    this.message = d.leaving;
    await this.#queue.idle();
    if (this.failed.size > 0 || this.#failures !== failures) {
      // Rows waiting for Beeline: the dialog explains why the page stayed,
      // shown again even if it was dismissed earlier in this outage (#unavailable).
      if (this.failed.size > 0 && this.#allWaiting) {
        this.message = "";
        this.#dismissed = false;
        this.requestUpdate();
      } else this.message = d.leaveUnsaved;
      stay();
      return;
    }
    go();
  }

  /** Requests that have failed, counted so that one failing while the page waits to leave keeps it open. */
  #failures = 0;

  /**
   * A page the browser kept whole and brought back with Back still holds the
   * rows as they were when it was left, so it is loaded again. `no-store`
   * stops most browsers keeping it, and Chrome keeps some such pages anyway.
   */
  #reloadIfRestored = (e: PageTransitionEvent) => {
    if (e.persisted) window.location.reload();
  };

  /** A link clicked while changes are still being sent is followed once they have been. */
  #holdLink = (e: MouseEvent) => {
    if (!this.#queue.busy) return;
    const a = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a[href]") : null;
    if (a === null || !leavesPage(e, { target: a.target, download: a.hasAttribute("download") })) return;
    e.preventDefault();
    void this.#afterSaves(() => window.location.assign(a.href));
  };

  /**
   * What nothing above can hold: closing the tab, Back, reloading, a form in
   * the header. The browser asks before it drops changes not yet sent, or
   * ones that failed and wait to be tried again.
   */
  #warnUnsaved = (e: BeforeUnloadEvent) => {
    if (!this.#queue.busy && this.failed.size === 0) return;
    e.preventDefault();
    e.returnValue = "";
  };

  /** Close a row's name box and put focus back on the row's name button, not at the top of the page. */
  #closeEditor(r: EntryRow) {
    this.editing = null;
    void this.updateComplete.then(() => this.querySelector<HTMLElement>(`[data-row="${r.id}"] .name-cell`)?.focus());
  }

  override connectedCallback() {
    super.connectedCallback();
    // The season menu is the shell's, a plain GET form: choosing a season goes there.
    // It waits for the saves first, like every other way off the page.
    for (const id of ["#determine-season", "#determine-named"]) {
      document.querySelector<HTMLSelectElement>(id)?.addEventListener("change", (e) => {
        const menu = e.target as HTMLSelectElement;
        void this.#afterSaves(
          () => menu.form?.requestSubmit(),
          () => (menu.value = id === "#determine-season" ? String(this.data.season) : this.data.det),
        );
      });
    }
    document.addEventListener("click", this.#holdLink);
    window.addEventListener("beforeunload", this.#warnUnsaved);
    window.addEventListener("pageshow", this.#reloadIfRestored);
    window.addEventListener("online", this.#online);
    loadTaxa()
      .then((list: PickerTaxon[]) => {
        for (const t of list) this.taxa.set(t.id, { name: t.name, rank: t.rank, castes: t.castes });
        this.requestUpdate();
      })
      .catch(() => undefined);
  }

  get selected() {
    return this.selection.ids;
  }

  get #batch() {
    return this.data.view === "batch";
  }

  #current(r: EntryRow): EntryValue {
    const v = this.#pending.get(r.id) ?? this.failed.get(r.id) ?? r.draft ?? r.prior;
    return v
      ? { animalId: v.animalId, ecdysisTid: v.ecdysisTid ?? null, sex: v.sex, caste: v.caste }
      : { animalId: null, ecdysisTid: null, sex: null, caste: null };
  }

  /**
   * Where a value's name is in this.taxa: the tree's entity id, or for a
   * name from Ecdysis the tree lacks, its Ecdysis id made negative
   * (PickerTaxon.id, rowTaxa).
   */
  #nameKey(v: EntryValue): number | null {
    if (v.animalId !== null) return v.animalId;
    return v.ecdysisTid != null ? -v.ecdysisTid : null;
  }

  #castes(animalId: number | null) {
    return animalId !== null && this.taxa.get(animalId)?.castes === true;
  }

  /** The value a row should take when part of it changes. */
  #next(r: EntryRow, patch: Partial<EntryValue>): Write {
    const v = { ...this.#current(r), ...patch };
    // The parts this change gives, and any a change before it gave that the
    // store has not yet answered for, or refused: sent again, they save even
    // if that one never does.
    const unsent = this.#pending.get(r.id) ?? this.failed.get(r.id);
    const sendName = "animalId" in patch || "ecdysisTid" in patch || unsent?.sendName === true;
    const sendSex = "sex" in patch || "caste" in patch || unsent?.sendSex === true;
    const social = this.#castes(v.animalId);
    if (!social) v.caste = null;
    else if (v.sex === "male") v.caste = "drone";
    return { specimenId: r.id, ...v, sendName, sendSex };
  }

  /** Send writes in order, one request at a time, and take the server's word for the result. */
  #send(writes: Write[]) {
    if (writes.length === 0 || this.data.readOnly) return Promise.resolve();
    for (const w of writes) this.#pending.set(w.specimenId, w);
    const ids = writes.map((w) => w.specimenId);
    this.saving = new Set([...this.saving, ...ids]);
    /** The rows this write is still the newest for; taking them out of pending as it lands. */
    const settle = () => {
      const latest = writes.filter((w) => this.#pending.get(w.specimenId) === w);
      for (const w of latest) this.#pending.delete(w.specimenId);
      return latest;
    };
    const run = async () => {
      // The status of a refusal, or null when there was no whole answer: the
      // network failed, the request timed out, or the connection dropped
      // while a successful answer was arriving. Sending a row's value again
      // only sets it again, so all of those are safe to retry.
      let status: number | null = null;
      let retryAfter: number | null = null;
      try {
        const res = await fetch("/determinations/drafts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ writes: writes.map(sentParts) }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        // A session that has ended gets the sign-in page, as a 200 in HTML:
        // Beeline answered, and sending again will not change that.
        if (!(res.headers.get("content-type") ?? "").includes("application/json")) status = res.status;
        if (!res.ok) {
          status = res.status;
          retryAfter = retryAfterMs(res.headers.get("retry-after"));
          throw new Error(String(res.status));
        }
        const { rows, taxa } = (await res.json()) as { rows: EntryRow[]; taxa?: Record<string, TaxonInfo> };
        for (const [id, t] of Object.entries(taxa ?? {})) this.taxa.set(Number(id), t);
        const by = new Map(rows.map((r) => [r.id, r]));
        const landed = new Set(settle().map((w) => w.specimenId));
        this.rows = this.rows.map((r) => (landed.has(r.id) ? (by.get(r.id) ?? r) : r));
        const failed = new Map(this.failed);
        for (const id of landed) {
          failed.delete(id);
          this.#waiting.delete(id);
        }
        this.failed = failed;
        this.#afterSuccess();
      } catch {
        this.#failures++;
        const kind = failureKind(status);
        const failed = new Map(this.failed);
        for (const w of settle()) {
          failed.set(w.specimenId, w);
          if (kind === "unavailable") this.#waiting.add(w.specimenId);
          else this.#waiting.delete(w.specimenId);
        }
        this.failed = failed;
        // Beeline being unavailable is said by the dialog over the page (#unavailable).
        // Not for a grid taken off the page while this was on its way, which
        // would otherwise go on sending from nowhere.
        if (kind === "unavailable") {
          if (this.isConnected) this.#retrier.failed(retryAfter);
        } else this.message = d.saveFailed;
      } finally {
        // Still saving while a newer write for the row is on its way.
        const saving = new Set(this.saving);
        for (const id of ids) if (!this.#pending.has(id)) saving.delete(id);
        this.saving = saving;
      }
    };
    return this.#queue.run(run);
  }

  /** Whether every row that failed is waiting for Beeline to come back, so none needs Try again. */
  get #allWaiting() {
    return [...this.failed.keys()].every((id) => this.#waiting.has(id));
  }

  /**
   * A save landed, so Beeline is answering. Rows still waiting for it are
   * sent now rather than when the wait runs out, and once nothing has
   * failed, the message about the failure goes.
   */
  #afterSuccess() {
    if (this.#waiting.size > 0) {
      this.#retrier.succeeded();
      return;
    }
    this.#retrier.stop();
    if (this.message === d.saveFailed && this.failed.size === 0) this.message = "";
  }

  /** Send every row waiting for Beeline again, together, behind whatever is already queued. */
  #retryWaiting() {
    if (!this.isConnected) {
      this.#retrier.stop();
      return;
    }
    const writes = retryable(this.failed, this.#waiting, this.#pending);
    if (writes.length > 0) void this.#send(writes);
    else if (this.#waiting.size === 0) this.#retrier.stop();
  }

  #write(rows: EntryRow[], patch: Partial<EntryValue>) {
    return this.#send(rows.map((r) => this.#next(r, patch)));
  }

  #bulk(patch: Partial<EntryValue>, text: string) {
    const rows = this.rows.filter((r) => this.selected.has(r.id));
    this.lastBulk = { before: rows.map((r) => ({ specimenId: r.id, ...this.#current(r), sendName: true, sendSex: true })), text, selection: this.selection };
    this.message = "";
    this.selection = markUsed(this.selection);
    void this.#write(rows, patch);
  }

  /**
   * Put the cursor back in the number box: the Go to field number box By
   * collection year, the Add field numbers box By field number. Done after
   * the bar's own controls, because a barcode scanner types digits and then
   * Enter: with the cursor left on a button, the digits are lost and the
   * Enter presses the button, which clears the sex just set on every ticked
   * row or undoes the last naming (Karla Salp, 2026-11-20, beeline-sz38).
   * After the render, so that the status text is already written for a
   * screen reader. Nothing happens if the box is not drawn or is turned off.
   * Never used for a row's own cells: closing a row's name box returns focus
   * to that row's name button, for people working by keyboard.
   */
  #focusNumberBox() {
    void this.updateComplete.then(() => {
      const box = this.querySelector<HTMLInputElement>(this.#batch ? "#determine-add" : ".determine-jump input");
      if (box && !box.disabled) box.focus({ preventScroll: true });
    });
  }

  /**
   * A field number that reached the bar's name box goes where the page's own
   * number box would send it: By collection year it finds the specimen, in
   * another year if need be (#jump); By field number it adds it to the list
   * (#addNumbers). The text is passed through that box so both behave exactly
   * as if it had been typed there.
   */
  #numberFromBar(text: string) {
    const box = this.querySelector<HTMLInputElement>(this.#batch ? "#determine-add" : ".determine-jump input");
    if (!box || box.disabled) return;
    // A text box drops line breaks and would run a pasted column together.
    // By field number the box takes a list, so what was typed there and not
    // yet added stays; By collection year it takes one number, so it is replaced.
    const numbers = pastedList(text);
    box.value = this.#batch ? appendNumbers(box.value, numbers) : numbers;
    if (this.#batch) void this.#addNumbers(box);
    else this.#jump(box);
    this.#focusNumberBox();
  }

  #undoBulk() {
    if (!this.lastBulk) return;
    void this.#send(this.lastBulk.before);
    this.selection = undoUse(this.selection, this.lastBulk.selection);
    this.lastBulk = null;
  }

  /**
   * The bar's Undo puts back what its rows said before the bar changed them.
   * A row changed in its own cell since, or put back by its own Undo, is no
   * longer the bar's to put back: naming ten rows Bombus, refining three to
   * species and then pressing Undo took the three species away as well.
   */
  #dropFromBulkUndo(r: EntryRow) {
    if (!this.lastBulk) return;
    const before = this.lastBulk.before.filter((w) => w.specimenId !== r.id);
    this.lastBulk = before.length > 0 ? { ...this.lastBulk, before } : null;
  }

  /** Back to what the row said before today: its earlier determination, or nothing. */
  #undoRow(r: EntryRow) {
    this.#dropFromBulkUndo(r);
    const p = r.prior;
    void this.#send([{ specimenId: r.id, animalId: p?.animalId ?? null, ecdysisTid: null, sex: p?.sex ?? null, caste: p?.caste ?? null, sendName: true, sendSex: true }]);
  }

  /**
   * A name or a sex given in a ticked row's own cell finishes the selection
   * as one given from the bar does. Otherwise going to ten field numbers and
   * naming each in its cell leaves all ten ticked, and the next name given
   * from the bar reaches every one. An Undo of the last bar change must not
   * reopen it either.
   */
  #rowChanged(r: EntryRow) {
    this.#dropFromBulkUndo(r);
    if (!this.selected.has(r.id)) return;
    if (this.lastBulk?.selection.ids === this.selection.ids) this.lastBulk = { ...this.lastBulk, selection: markUsed(this.lastBulk.selection) };
    this.selection = markUsed(this.selection);
  }

  #toggle(list: EntryRow[], index: number, shift: boolean) {
    const id = list[index]!.id;
    const sel = this.selection;
    // A block runs from the row last clicked in this selection, if it is
    // still listed; a row that starts a new selection starts its block too.
    const from = shift && sel.anchor !== null && !startsNew(sel, id) ? list.findIndex((r) => r.id === sel.anchor) : -1;
    const block = from === -1 ? [id] : list.slice(Math.min(from, index), Math.max(from, index) + 1).map((r) => r.id);
    const anchor = from === -1 ? id : undefined;
    this.selection = sel.ids.has(id) ? deselect(sel, block, anchor) : selectMore(sel, block, anchor);
  }

  /**
   * On a phone the bar pins itself once something is selected (determine.css), so the row just ticked near the top of
   * the window would be under it. If it is, the page scrolls until it is clear; anywhere else nothing moves.
   */
  #keepClear(e: Event) {
    const row = (e.currentTarget as HTMLElement).closest("tr");
    void this.updateComplete.then(() => {
      const bar = this.#pinnedBar();
      if (row && bar && row.getBoundingClientRect().top < bar.getBoundingClientRect().bottom) row.scrollIntoView({ block: "start" });
    });
  }

  #toggleAll(group: EntryRow[]) {
    const ids = group.map((r) => r.id);
    this.selection = ids.every((id) => this.selected.has(id)) ? deselect(this.selection, ids) : selectMore(this.selection, ids);
  }

  /**
   * Change the list and read it back. The answer replaces every row on
   * screen, so the request waits its turn behind the saves: sent beside one,
   * it could read a row before the save reached the store and be answered
   * after it, and the row would then show without the name just given. A sex
   * chosen on that row was sent without the name and replaced the saved draft
   * (beeline-rt6h).
   */
  async #batchRequest(body: object) {
    const out = await this.#queue.run(async () => {
      try {
        const res = await fetch("/determinations/batch", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as {
          addition: null | { entries: { text: string; found: number; problem: NumberProblem | null }[]; added: number; already: number; named: number[] };
          rows: EntryRow[];
          taxa: Record<number, TaxonInfo>;
        };
      } catch (err) {
        this.#failures++;
        throw err;
      }
    });
    for (const [id, t] of Object.entries(out.taxa)) this.taxa.set(Number(id), t);
    // The view links carry the count; keep it true without a reload.
    const link = document.querySelector<HTMLAnchorElement>('a[href="/determinations?view=batch"]');
    if (link) link.textContent = d.mode.batch(out.rows.length);
    return out;
  }

  async #addNumbers(input: HTMLInputElement) {
    const typed = input.value.trim();
    if (typed === "" || this.data.readOnly) return;
    try {
      const out = await this.#batchRequest({ add: typed });
      // Unless more was typed or scanned while this waited its turn.
      if (input.value.trim() === typed) input.value = "";
      const a = out.addition!;
      // The rows, and what follows from them, change together: inside a transition where there is one.
      const last = a.named[a.named.length - 1];
      await this.#animate(
        out.rows,
        () => {
          this.rows = out.rows;
          if (last !== undefined) {
            this.selection = selectAdded(this.selection, a.named);
            this.flash = new Set(a.named);
            if (this.rows.length > this.limit) this.limit = this.rows.length;
          }
        },
        () => {
          if (last !== undefined) this.querySelector(`[data-row="${last}"]`)?.scrollIntoView({ block: "nearest" });
        },
      );
      this.problems = [
        ...this.problems,
        ...a.entries.filter((e) => e.problem !== null).map((e) => ({ text: e.text, why: problemText(e.problem!) })),
      ];
      const one = a.named.length === 1 ? this.rows.find((r) => r.id === a.named[0]) : undefined;
      this.message =
        a.added === 0 && a.already === 1 && one?.fieldNumber
          ? d.batch.alreadyOne(one.fieldNumber)
          : a.added === 0 && a.already > 1
            ? d.batch.alreadyAll(a.already)
            : a.already > 0
            ? d.batch.addedSome(a.added, a.already)
            : a.added > 0
              ? d.batch.added(a.added)
              : "";
    } catch {
      this.message = d.batch.failed;
    }
  }

  async #addTickedToBatch() {
    try {
      const out = await this.#batchRequest({ addIds: this.rows.filter((r) => this.selected.has(r.id)).map((r) => r.id) });
      this.message = d.batch.added(this.selected.size);
      void out;
    } catch {
      this.message = d.batch.failed;
    }
  }

  async #removeFromBatch(ids: number[] | "all") {
    try {
      const out = await this.#batchRequest({ remove: ids });
      const left = new Set(out.rows.map((r) => r.id));
      await this.#animate(out.rows, () => {
        this.rows = out.rows;
        this.selection = deselect(this.selection, [...this.selected].filter((id) => !left.has(id)));
        if (ids === "all") this.problems = [];
      });
    } catch {
      this.message = d.batch.failed;
    }
  }

  /** The transition now running, so an older one's end does not clear the names a newer one set. */
  #transition: ViewTransition | null = null;

  /**
   * Change the rows, drawing the change as a view transition where the browser
   * has them and the reader has not asked for less motion (transition.ts).
   * Without that it is only `change()` and a wait for the redraw. The names go
   * on before the old picture is taken and stay through the new one, so
   * `change` is all that runs inside. A transition started while another
   * runs ends the earlier one early; its promises reject then, and neither
   * rejection matters: `change` has run either way, so no row is lost.
   * `after` runs once the new rows are drawn, before the new picture is taken.
   */
  async #animate(rows: EntryRow[], change: () => void, after: () => void = () => {}) {
    const plan = rowChange(this.rows.map((r) => r.id), rows.map((r) => r.id));
    const changes = plan.entering.length + plan.leaving.length > 0;
    if (!changes || !canTransition()) {
      change();
      await this.updateComplete;
      after();
      return;
    }
    const onScreen = (id: number) => {
      const box = this.querySelector(`[data-row="${id}"]`)?.getBoundingClientRect();
      return box !== undefined && box.bottom > 0 && box.top < window.innerHeight;
    };
    this.named = namedRows(plan, onScreen);
    await this.updateComplete;
    let started: ViewTransition;
    try {
      started = document.startViewTransition(async () => {
        change();
        await this.updateComplete;
        after();
      });
    } catch {
      change();
      await this.updateComplete;
      after();
      return;
    }
    this.#transition = started;
    started.ready.catch(() => {});
    started.finished.catch(() => {}).then(() => {
      if (this.#transition === started) {
        this.#transition = null;
        this.named = new Set();
      }
    });
    await started.updateCallbackDone.catch(() => {});
  }

  /** Counts searches, so a lookup answered after a newer search is ignored. */
  #search = 0;

  #jump(input: HTMLInputElement) {
    const typed = input.value.trim();
    if (typed === "") return;
    this.#search++;
    const entry = new NumberIndex(this.rows).resolve(typed);
    if (entry.problem?.code === "ambiguous") {
      this.message = problemText(entry.problem);
      return;
    }
    if (entry.problem === null && entry.ids.length > 1) {
      this.message = d.jump.oneNumber;
      return;
    }
    if (entry.problem !== null) {
      void this.#locate(typed);
      return;
    }
    input.value = "";
    this.#select(entry.ids[0]!, typed);
  }

  /** Select a row of this year, scroll it to the middle of the window, and say so. */
  #select(id: number, typed: string) {
    const index = this.rows.findIndex((r) => r.id === id);
    if (index < 0) return;
    if (index >= this.limit) this.limit = index + CHUNK;
    this.message = d.jump.found(this.rows[index]!.fieldNumber ?? typed);
    this.flash = new Set([id]);
    this.selection = selectMore(this.selection, [id], id);
    void this.updateComplete.then(() => this.querySelector(`[data-row="${id}"]`)?.scrollIntoView({ block: "center" }));
  }

  /**
   * A number not in this year: ask the server, which looks in every year,
   * and open the year it is in with the specimen selected (beeline-mjml).
   * It leaves only once every change here has been sent (#leaveFor).
   */
  async #locate(typed: string) {
    const search = this.#search;
    this.message = d.jump.looking(typed);
    try {
      const res = await fetch(`/determinations/locate?number=${encodeURIComponent(typed)}`, { credentials: "same-origin" });
      if (!res.ok) throw new Error(String(res.status));
      const found = (await res.json()) as Located;
      if (search !== this.#search) return;
      if ("several" in found) {
        this.message = d.jump.oneNumber;
        return;
      }
      if ("problem" in found) {
        this.message = problemText(found.problem);
        return;
      }
      // Here the box adds what it finds to what is ticked, so the reader may
      // mean to name them together. Moving would drop the ticks without a
      // word, so ask instead.
      if (holdsWork(this.selection)) {
        this.message = html`${d.jump.elsewhere(typed, found.season)}
          <button type="button" class="outlined small" @click=${() => void this.#leaveFor(found.specimen, found.season, typed, ++this.#search)}>
            ${d.jump.open(found.season)}</button>`;
        return;
      }
      await this.#leaveFor(found.specimen, found.season, typed, search);
    } catch {
      if (search === this.#search) this.message = d.jump.lookupFailed;
    }
  }

  /**
   * Open another year at one specimen. Leave only once every change made
   * here has saved: wait for writes still in flight, including any made while
   * waiting, and stay if any failed, so it can be tried again. A newer search
   * started meanwhile cancels the move.
   */
  async #leaveFor(specimen: number, season: number, typed: string, search: number) {
    await this.#queue.idle();
    if (search !== this.#search) return;
    if (this.failed.size > 0) {
      this.message = d.jump.unsaved(typed, season);
      return;
    }
    // determineSpecimenHref's address, written out: the view module is server code.
    window.location.assign(`/determinations?specimen=${specimen}`);
  }

  #sexControl(animalId: number | null, current: EntryValue | null, onPick: (sex: EntryValue["sex"], caste: EntryValue["caste"]) => void, label: string, disabled = false) {
    const s = d.sex;
    const choices: { label: string; sex: "female" | "male"; caste: EntryValue["caste"] }[] = this.#castes(animalId)
      ? [
          { label: s.queen, sex: "female", caste: "gyne" },
          { label: s.worker, sex: "female", caste: "worker" },
          { label: s.drone, sex: "male", caste: "drone" },
        ]
      : [
          { label: s.female, sex: "female", caste: null },
          { label: s.male, sex: "male", caste: null },
        ];
    return html`<div class=${`determine-sex determine-sex-${choices.length}`} role="group" aria-label=${label}
      title=${choices.length === 3 ? s.castesHint : nothing}>
      ${choices.map((c) => {
        const on = current?.sex === c.sex && (current?.caste ?? null) === c.caste;
        return html`<button type="button" aria-pressed=${on} ?disabled=${disabled || this.data.readOnly}
          @click=${() => (on ? onPick(null, null) : onPick(c.sex, c.caste))}>${c.label}</button>`;
      })}
    </div>`;
  }

  #saved(r: EntryRow): TemplateResult {
    const s = d.saved;
    if (this.saving.has(r.id)) return html`<span class="meta">${s.saving}</span>`;
    // The page is sending it again on its own, so there is nothing to press.
    if (this.#waiting.has(r.id)) return html`<span class="chip warning">${s.waiting}</span>`;
    const failed = this.failed.get(r.id);
    if (failed)
      return html`<span class="chip blocking">${s.failed}</span>
        <button type="button" class="outlined small" @click=${() => void this.#send([failed])}>${s.retry}</button>`;
    if (r.draft)
      return html`<span class="chip" title=${s.todayHint}>${s.today}</span>
        ${this.data.readOnly ? nothing : html`<button type="button" class="outlined small" title=${s.undoHint} @click=${() => this.#undoRow(r)}>${s.undo}</button>`}`;
    if (r.prior) {
      if (r.prior.channel === "legacy_import") return html`<span class="meta">${s.beforeBeeline}</span>`;
      if (r.prior.determinedOn) return html`<span class="meta">${m.format.date(localDate(r.prior.determinedOn))}</span>`;
    }
    return absent(s.nothing);
  }

  #row(r: EntryRow, list: EntryRow[], index: number, position: number | null) {
    const t = d.table;
    const cur = this.#current(r);
    const ro = this.data.readOnly;
    const number = r.fieldNumber ?? t.noNumber;
    const key = this.#nameKey(cur);
    const named = key !== null ? this.taxa.get(key) : undefined;
    const classes = [this.selected.has(r.id) ? "selected" : "", this.flash.has(r.id) ? "flash" : ""].join(" ");
    const name = this.named.has(r.id) ? `view-transition-name: ${rowTransitionName(r.id)}; view-transition-class: batch-row` : nothing;
    return html`<tr role="row" data-row=${r.id} class=${classes} style=${name}>
      <td role="cell" class="tick">
        <input type="checkbox" .checked=${this.selected.has(r.id)} ?disabled=${ro} aria-label=${t.tick(r.fieldNumber ?? t.noNumber)}
          @click=${(e: MouseEvent) => {
            this.#toggle(list, index, e.shiftKey);
            this.#keepClear(e);
          }} />
      </td>
      ${position !== null ? html`<td role="cell" class="position meta">${m.format.number(position)}</td>` : nothing}
      <td role="cell" class="field-number">${r.fieldNumber ?? html`<span class="meta absent">${t.noNumber}</span>`}</td>
      ${position !== null ? html`<td role="cell" class="sample" title=${this.#sampleText(r)}>${this.#sampleText(r)}</td>` : nothing}
      <td role="cell" class="name">
        ${this.editing === r.id
          ? html`<determine-taxon-picker autofocus label=${t.nameOf(number)}
              @pick=${(e: CustomEvent<PickerTaxon>) => {
                this.taxa.set(e.detail.id, e.detail);
                this.#closeEditor(r);
                this.#rowChanged(r);
                void this.#write([r], namePatch(e.detail));
              }}
              @cancel=${() => this.#closeEditor(r)}></determine-taxon-picker>`
          : html`<button type="button" class="name-cell" ?disabled=${ro} aria-label=${named ? t.changeName(`${named.name} ${named.rank}`, number) : t.addNameTo(number)}
              @click=${() => (this.editing = r.id)}>
              ${key !== null ? this.#name(key) : html`<span class="meta">${t.addName}</span>`}
            </button>`}
      </td>
      <td role="cell" class="sex">${this.#sexControl(cur.animalId, cur, (sex, caste) => {
        this.#rowChanged(r);
        void this.#send([this.#next(r, { sex, caste })]);
      }, t.sexOf(number))}</td>
      <td role="cell" class="saved">${this.#saved(r)}</td>
      ${position !== null
        ? html`<td role="cell" class="tick remove-cell"><button type="button" class="remove" ?disabled=${ro} aria-label=${d.batch.remove(r.fieldNumber ?? t.noNumber)}
            title=${d.batch.remove(r.fieldNumber ?? t.noNumber)} @click=${() => void this.#removeFromBatch([r.id])}>×</button></td>`
        : nothing}
    </tr>`;
  }

  #name(key: number) {
    const t = this.taxa.get(key);
    return t ? html`${nameTemplate(t)} <span class="determine-rank">${t.rank}</span>` : nothing;
  }

  #when(r: EntryRow) {
    return m.format.dateRange(localDate(r.sample.dateStart), localDate(r.sample.dateEnd));
  }

  #sampleText(r: EntryRow) {
    return `${d.table.sampleHeading(r.sample.number, this.#when(r))} · ${m.format.place([r.sample.locality, r.sample.county])}`;
  }

  #sampleHeading(r: EntryRow) {
    const t = d.table;
    const s = r.sample;
    return html`<a href=${`/samples/${s.id}`}>${t.sampleHeading(s.number, this.#when(r))}</a>
      · ${m.format.place([s.locality, s.county])}
      ${s.host ? html` · ${s.hostNearTrap ? t.nearHost : t.onHost} <i>${s.host}</i>` : nothing}
      ${s.observation
        ? html` ${t.viaInat.before}<a href=${`https://www.inaturalist.org/observations/${s.observation}`}>${t.viaInat.link}</a>${t.viaInat.after}`
        : nothing}`;
  }

  #bulkBar() {
    const b = d.bulk;
    const ticked = this.rows.filter((r) => this.selected.has(r.id));
    const n = ticked.length;
    const currents = ticked.map((r) => this.#current(r));
    const social = n > 0 && currents.every((c) => this.#castes(c.animalId));
    const first = currents[0] ?? null;
    const same = n > 0 && currents.every((c) => c.sex === first?.sex && c.caste === first?.caste) ? first : null;
    const off = n === 0 || this.data.readOnly;
    return html`<div class="determine-bulk" ?data-empty=${n === 0}>
      <span class="count">${n === 0 ? html`${b.none} <span class="determine-shift-hint">${b.shiftHint}</span>` : html`<strong>${b.ticked(n)}</strong>`}</span>
      <determine-taxon-picker numbers placeholder=${b.namePlaceholder(n)} label=${b.nameLabel} ?disabled=${off}
        @pick=${(e: CustomEvent<PickerTaxon>) => {
          this.taxa.set(e.detail.id, e.detail);
          this.#bulk(namePatch(e.detail), b.named(n, e.detail.name));
          this.#focusNumberBox();
        }}
        @number=${(e: CustomEvent<string>) => this.#numberFromBar(e.detail)}></determine-taxon-picker>
      ${this.#sexControl(social ? first!.animalId : null, same, (sex, caste) => {
        this.#bulk({ sex, caste }, b.sexSet(n));
        this.#focusNumberBox();
      }, b.sexLabel, off)}
      <span class="done">
        <span class="meta" role="status">${this.lastBulk?.text ?? ""}</span>
        ${this.lastBulk
          ? html`<button type="button" class="outlined small" @click=${() => { this.#undoBulk(); this.#focusNumberBox(); }}>${b.undo}</button>`
          : nothing}
      </span>
      ${this.#batch
        ? html`<button type="button" class="outlined small" ?disabled=${off} @click=${() => void this.#removeFromBatch(ticked.map((r) => r.id))}>${b.removeFromBatch}</button>`
        : html`<button type="button" class="outlined small" ?disabled=${off} @click=${() => void this.#addTickedToBatch()}>${b.addToBatch}</button>`}
      <button type="button" class="outlined small" ?disabled=${n === 0} @click=${() => (this.selection = emptySelection)}>${b.untick}</button>
    </div>`;
  }

  #toolbar() {
    if (this.#batch) {
      const bt = d.batch;
      return html`<div class="determine-numbers">
        <label for="determine-add">${bt.add}</label>
        <div class="determine-numbers-box"
          @click=${(e: MouseEvent) => {
            // The empty part of the box is part of the input: a click there, not on a chip or its remove button, focuses it.
            if (e.target === e.currentTarget) this.querySelector<HTMLInputElement>("#determine-add")?.focus();
          }}>
          ${this.problems.map(
            (p) => html`<span class="chip warning">${p.text} — ${p.why}
              <button type="button" class="remove" aria-label=${bt.dismiss(p.text)} @click=${() => (this.problems = this.problems.filter((x) => x !== p))}>×</button></span>`,
          )}
          <input id="determine-add" type="text" inputmode="numeric" autocomplete="off" ?disabled=${this.data.readOnly} placeholder=${bt.placeholder}
            @keydown=${(e: KeyboardEvent) => {
              if (e.key === "Enter") void this.#addNumbers(e.target as HTMLInputElement);
            }}
            @paste=${(e: ClipboardEvent) => {
              // Pasting is typing, not Enter: a pasted number may start a
              // range. Only a pasted column is rewritten, since a text field
              // would drop its line breaks and run the numbers together.
              const text = e.clipboardData?.getData("text") ?? "";
              if (!/[\r\n\t]/.test(text)) return;
              e.preventDefault();
              const input = e.target as HTMLInputElement;
              input.setRangeText(pastedList(text), input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length, "end");
            }} />
        </div>
        <button type="button" class="tonal" ?disabled=${this.data.readOnly}
          @click=${() => void this.#addNumbers(this.querySelector<HTMLInputElement>("#determine-add")!)}>${bt.addButton}</button>
        ${this.rows.length > 0
          ? html`<button type="button" class="outlined small" ?disabled=${this.data.readOnly} @click=${() => void this.#removeFromBatch("all")}>${bt.emptyBatch}</button>`
          : nothing}
        <p class="meta determine-hint">${bt.hint}</p>
      </div>`;
    }
    return html`<div class="determine-toolbar">
      <div class="determine-jump">
        <label for="determine-jump-input">${d.jump.label}</label>
        <!-- The listings' search box (.search in components.css): a rounded input with its magnifying-glass button, so this reads as the place to find a specimen and not as the bar's name box below. The button does what Enter does. -->
        <div class="search">
          <input id="determine-jump-input" type="text" inputmode="numeric" autocomplete="off" aria-describedby="determine-jump-hint"
            @keydown=${(e: KeyboardEvent) => { if (e.key === "Enter") this.#jump(e.target as HTMLInputElement); }}
            @paste=${(e: ClipboardEvent) => {
              // Here a paste is the whole question, so it goes at once. A
              // pasted column would run together into one long number, so
              // more than one entry is refused with the one-number message.
              e.preventDefault();
              const input = e.target as HTMLInputElement;
              const entries = pastedEntries(e.clipboardData?.getData("text") ?? "");
              if (entries.length > 1) {
                // A new question, though refused: a lookup still on its way must not replace this message or move the page.
                this.#search++;
                this.message = d.jump.oneNumber;
                return;
              }
              input.value = entries[0] ?? "";
              this.#jump(input);
            }} />
          <button type="button" aria-label=${d.jump.label}
            @click=${(e: Event) => {
              this.#jump((e.currentTarget as HTMLElement).parentElement!.querySelector("input")!);
              // The cursor must not stay on the button: a scan's Enter would press it again.
              this.#focusNumberBox();
            }}>
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"
              ><path stroke-linecap="round" stroke-linejoin="round" d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z" /></svg>
          </button>
        </div>
      </div>
      <span id="determine-jump-hint" class="meta determine-hint">${d.jump.hint}</span>
    </div>`;
  }

  override render() {
    const t = d.table;
    const list = this.rows;
    const shown = list.slice(0, this.limit);
    const batch = this.#batch;
    const allTicked = list.length > 0 && list.every((r) => this.selected.has(r.id));
    let index = 0;
    const groups: EntryRow[][] = [];
    if (!batch) for (const r of shown) (groups.length > 0 && groups[groups.length - 1]![0]!.sample.id === r.sample.id ? groups[groups.length - 1]!.push(r) : groups.push([r]));
    // By season, the field number box stays in view with the naming row, so
    // several numbers can be looked up without scrolling back (GitHub #316).
    // By field number only the naming row does: that toolbar is tall, and the
    // rows it adds arrive at the bottom of the list.
    const controls = html`${this.#toolbar()}
      <p class="determine-message meta" role="status">${this.message}</p>
      ${this.#bulkBar()}`;
    // The roles are stated because a phone lays the rows out as blocks (determine.css), and some browsers stop
    // treating a table as one when CSS changes how it is displayed.
    return html`
      ${batch ? controls : html`<div class="determine-pinned">${controls}</div>`}
      <div class="table-scroll">
        <table role="table" class=${batch ? "determine-grid batch" : "determine-grid"}>
          <colgroup>
            <col class="tick" />
            ${batch ? html`<col class="position" />` : nothing}
            <col class="field-number" />
            ${batch ? html`<col class="sample" />` : nothing}
            <col /><col class="sex" /><col class="saved" />
            ${batch ? html`<col class="tick" />` : nothing}
          </colgroup>
          <thead role="rowgroup">
            <tr role="row">
              <th role="columnheader" class="tick"><input type="checkbox" .checked=${allTicked} ?disabled=${this.data.readOnly || list.length === 0}
                aria-label=${t.tickAll(list.length)} title=${t.tickAll(list.length)} @click=${(e: Event) => {
                  this.#toggleAll(list);
                  this.#keepClear(e);
                }} /></th>
              ${batch ? html`<th role="columnheader" class="position">${t.position}</th>` : nothing}
              <th role="columnheader" class="field-number">${t.fieldNumber}</th>
              ${batch ? html`<th role="columnheader" class="sample">${t.sample}</th>` : nothing}
              <th role="columnheader" class="name">${t.name}</th><th role="columnheader" class="sex">${t.sex}</th><th role="columnheader" class="saved">${t.saved}</th>
              ${batch ? html`<th role="columnheader" class="remove-cell"><span class="visually-hidden">${d.batch.emptyBatch}</span></th>` : nothing}
            </tr>
          </thead>
          ${batch
            ? html`<tbody role="rowgroup">
                ${shown.length === 0
                  ? html`<tr role="row"><td role="cell" colspan="8" class="meta">${d.batch.empty}</td></tr>`
                  : shown.map((r, i) => this.#row(r, list, i, i + 1))}
              </tbody>`
            : shown.length === 0
              ? html`<tbody role="rowgroup"><tr role="row"><td role="cell" colspan="5" class="meta">${d.emptySeason}</td></tr></tbody>`
              : groups.map(
                  (group) => html`<tbody role="rowgroup">
                    <tr role="row" class="sample-heading">
                      <td role="cell" class="tick"><input type="checkbox" .checked=${group.every((r) => this.selected.has(r.id))} ?disabled=${this.data.readOnly}
                        aria-label=${t.tickSample} title=${t.tickSample} @click=${(e: Event) => {
                          this.#toggleAll(group);
                          this.#keepClear(e);
                        }} /></td>
                      <td role="cell" colspan="4">${this.#sampleHeading(group[0]!)}</td>
                    </tr>
                    ${group.map((r) => this.#row(r, list, index++, null))}
                  </tbody>`,
                )}
        </table>
      </div>
      ${list.length > shown.length
        ? html`<p><button type="button" class="tonal" @click=${() => (this.limit += CHUNK)}>${t.showMore(Math.min(CHUNK, list.length - shown.length), list.length - shown.length)}</button></p>`
        : nothing}
      <dialog
        id="determine-unavailable"
        aria-labelledby="determine-unavailable-heading"
        @cancel=${() => this.#unavailableDismissed()}
        @close=${() => this.#unavailableClosed()}
      >
        <h2 id="determine-unavailable-heading">${d.unavailable.heading}</h2>
        <p>${d.unavailable.body(this.#waiting.size)}</p>
        <form method="dialog" @submit=${() => this.#unavailableDismissed()}><button autofocus>${d.unavailable.ok}</button></form>
      </dialog>
    `;
  }

  override updated() {
    this.#clearPinned();
    this.#unavailable();
  }

  /** Where focus was when the dialog opened, to put it back when it closes. */
  #focusBefore: HTMLElement | null = null;
  /** The dialog was closed by the person during this outage, so failed retries leave it closed. */
  #dismissed = false;

  /**
   * When a change has to wait for Beeline, a modal dialog covers the page and
   * says so (beeline-ipu5): it is in the top layer and the page behind it is
   * inert until it closes. OK or Escape closes it, which stops nothing: the
   * rows stay waiting and are still sent again on schedule. Once closed it
   * stays closed for the rest of that outage, and opens again only when a
   * save fails after everything waiting had saved. It closes by itself once
   * nothing waits.
   */
  #unavailable() {
    const dialog = this.querySelector<HTMLDialogElement>("#determine-unavailable");
    if (!dialog) return;
    if (this.#waiting.size === 0) {
      this.#dismissed = false;
      if (dialog.open) dialog.close();
    } else if (!dialog.open && !this.#dismissed) {
      this.#focusBefore = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      // The OK button takes focus (autofocus).
      dialog.showModal();
    }
  }

  /**
   * The person closed it, with OK or Escape. Recorded as they do, not when
   * the close event arrives: that event comes as a later task, and a redraw
   * in between found the dialog closed but not yet dismissed, and opened it
   * again.
   */
  #unavailableDismissed() {
    if (this.#waiting.size > 0) this.#dismissed = true;
  }

  /** Closed by the person, or by itself: focus goes back where it was. */
  #unavailableClosed() {
    const back = this.#focusBefore;
    this.#focusBefore = null;
    if (back?.isConnected) back.focus({ preventScroll: true });
  }
}
customElements.define("determine-grid", DetermineGrid);
