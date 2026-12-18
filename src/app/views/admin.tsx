import type { Messages } from "../messages/index.js";
import { PageHeader } from "./components/index.js";
import { AlertIcon } from "./icons.js";

/**
 * The Beeline admin page (beeline-dha8.3): staff's way to the tools that look
 * after Beeline itself rather than its records, so the menu keeps to the
 * pages people use for the program's work. Each link says in a sentence what
 * it opens. The alert that a job is failing, beside Admin in the menu, is
 * repeated beside Jobs here, so the trail leads to the page.
 */
export function AdminPage({ m, jobsFailing }: { m: Messages; jobsFailing: boolean }) {
  const a = m.admin;
  return (
    <>
      <PageHeader title={a.heading} lede={a.intro} />
      <section class="admin-link">
        <h2>
          <a href="/jobs">{a.jobs}</a>
          {jobsFailing && (
            <>
              {" "}
              <AlertIcon />
              <span class="visually-hidden">{m.layout.jobsFailing}</span>
            </>
          )}
        </h2>
        <p>{a.jobsAbout}</p>
      </section>
      <section class="admin-link">
        <h2>
          <a href="/design">{a.design}</a>
        </h2>
        <p>{a.designAbout}</p>
      </section>
    </>
  );
}
