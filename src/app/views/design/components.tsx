import type { Messages } from "../../messages/index.js";
import {
  Absent,
  BUTTON_VARIANTS,
  Breadcrumbs,
  Button,
  Callout,
  Card,
  Chip,
  DataTable,
  DetailList,
  EmptyState,
  FilterBar,
  InlineEdit,
  LinkButton,
  Pager,
  PanelRow,
  Progress,
  Step,
  Steps,
  CheckboxField,
  Combobox,
  SegmentedField,
  SelectField,
  Meta,
  Quiet,
  PhotoCarousel,
  SuggestedLocality,
  TONES,
  TaxonName,
  Term,
  TextField,
} from "../components/index.js";
import { ArrowDownTrayIcon, ChevronDownIcon } from "../icons.js";
import { PROGRAM_PHOTOS } from "../../program-photos.js";
import { DesignPage, DoDont, Specimen } from "./shell.js";

export function DesignComponents({ m }: { m: Messages }) {
  return (
    <DesignPage
      current="/design/components"
      title="Components"
      lede="Every treatment the product uses, in every state it can be in. If a screen needs something that is not here, it gets added here first."
    >
      <h2>What is and isn't a component</h2>
      <p>
        Everything on this page is a plain server-rendered function — none of them needs client-side behaviour, so none
        of them is an island. An island is for behaviour a page genuinely cannot have without scripting, and most of
        what the bundle adds is a convenience on something that works without it: dismissal for the header dropdowns,
        and Previous and Next on a photo carousel. Reach for a
        component first, semantic HTML second, and an island only when neither will do.
      </p>

      <h2>Page header</h2>
      <p>
        Every page opens the same way — title, an optional sentence saying what the screen is for, optional meta
        beneath. The title is the only <code>h1</code> on the page.
      </p>

      <h2>Meta</h2>
      <p>
        Secondary text that qualifies its neighbour: a place and specimen count under a sample title, a job's
        description under its name. This was the most-repeated treatment in the application before it had a name — the
        same two declarations retyped inline in five places.
      </p>
      <Specimen>
        <h3 class="row baseline">
          Sample 4 · Jul 15, 2026 <Meta>Alsea Falls, BentonCo, OR · 12 specimens</Meta>
        </h3>
        <Meta block>Data last synced from iNaturalist Aug 21, 2026, 2:50 AM.</Meta>
      </Specimen>

      <h2>Quiet</h2>
      <p>
        Supporting detail next to a value: the determiner and date after a name, a missing value written in words
        where it repeats down a column and the words say which thing is missing, and hints in menus and panels. It is
        the label size at regular weight in a lighter colour than <code>Meta</code>, which stays for headings, chips
        and labels. See <a href="/design/type">Typography</a> for the rule. A missing value is still drawn by{" "}
        <code>Absent</code> (below), so that every absence is marked the same way for a screen reader; quiet is how its
        words look when they are written out in a column, which the Determination column of the Specimens listing does:
        <code> &lt;Absent spelled quiet /&gt;</code>.
      </p>
      <Specimen>
        <p>
          <i>Andrena prunorum</i> <Quiet>(Ana Bee, Mar 3, 2026)</Quiet>
        </p>
        <p>
          <Absent label="no expert determination" spelled quiet />
        </p>
        <Quiet block>Holds the specimens these filters select, so filter first.</Quiet>
      </Specimen>

      <h2>Suggested locality</h2>
      <p>
        A locality named from the sample's coordinates, with why it was chosen and, for the sample's collector, a
        button that makes it the sample's locality. It sits under the place on a sample page. In order: offered, already in use, on a sample whose labels have printed, and shown to someone
        who may not change the sample. Each sits in a <code>div</code>, since a paragraph cannot hold the button's
        form.
      </p>
      <Specimen>
        <div class="suggested-locality-line">
          <SuggestedLocality
            m={m}
            locality="Finley NWR"
            basis="refuge"
            action={{ kind: "use", action: "/design/components" }}
          />
        </div>
        <div class="suggested-locality-line">
          <SuggestedLocality m={m} locality="Corvallis" basis="town_limits" action={{ kind: "inUse" }} />
        </div>
        <div class="suggested-locality-line">
          <SuggestedLocality m={m} locality="51km W Hines" basis="distance" action={{ kind: "printed" }} />
        </div>
        <div class="suggested-locality-line">
          <SuggestedLocality m={m} locality="Takhlakh Lake" basis="feature" action={{ kind: "none" }} />
        </div>
      </Specimen>

      <h2>Absence</h2>
      <p>
        A value that is not there is drawn by <code>Absent</code>, never left to the screen. The app used to do it three
        ways — words in one place, a bare em dash in another, an empty cell in a third — and the empty cell is the
        worst, because nobody can tell “there is none” from “it failed to load”.
      </p>
      <ul>
        <li>
          <strong>Never blank.</strong> Every absence is drawn.
        </li>
        <li>
          <strong>Every absence means something.</strong> The <code>label</code> is that meaning, in the catalog’s
          words, and a screen reader always hears it.
        </li>
        <li>
          <strong>Spelled out where it is the exception, or tells the reader something</strong>: “not determined”,
          “obscured”, “No account”, “outside”. A record page has the room, so it always spells.
        </li>
        <li>
          <strong>An em dash where the same absence repeats down a dense column</strong> and the words would be
          noise: a job that breached nothing, a person with no membership recorded.
        </li>
        <li>
          <strong>Secondary text either way</strong>, so an absence never reads as a value. A count of 0 is a number,
          not an absence.
        </li>
      </ul>
      <Specimen>
        <DataTable
          rows={[
            { id: "26100121", name: "Bombus vosnesenskii", by: "F. Fisher", host: "Phacelia", atlas: "OBA" },
            { id: "26100122", name: null, by: null, host: null, atlas: null },
          ]}
          columns={[
            { label: "Specimen", align: "code", cell: (r) => r.id },
            {
              label: "Determination",
              cell: (r) =>
                r.name === null ? (
                  <Absent label="not determined" spelled />
                ) : (
                  <TaxonName rank="species" scientificName={r.name} />
                ),
            },
            { label: "Determined by", cell: (r) => r.by ?? <Absent label="none" /> },
            {
              label: "Host plant",
              cell: (r) => (r.host === null ? <Absent label="none" /> : <TaxonName rank="genus" scientificName={r.host} />),
            },
            { label: "Atlas", cell: (r) => r.atlas ?? <Absent label="outside" spelled /> },
          ]}
        />
      </Specimen>
      <DoDont
        dos={[
          <>
            <Absent label="never" /> for someone who has never signed in: a dash the eye skips, and “never” for a
            screen reader.
          </>,
          <>
            <Absent label="not determined" spelled /> on a specimen still waiting for a name, because that one tells
            the reader something.
          </>,
        ]}
        donts={[
          <>An empty cell. Nobody can tell it from a value that failed to load.</>,
          <>A bare “—” typed into a view. It says nothing about what is missing, and a screen reader says “dash”.</>,
        ]}
      />

      <h2>Chips</h2>
      <p>Status in one word. Tone names the meaning, not the colour.</p>
      <Specimen>
        <p class="row">
          {TONES.map((tone) => (
            <Chip tone={tone}>{tone}</Chip>
          ))}
        </p>
        <p class="row">
          <Chip tone="blocking">blocks printing</Chip>
          <Chip tone="warning">heads-up</Chip>
          <Chip tone="success">succeeded</Chip>
          <Chip>running…</Chip>
        </p>
      </Specimen>

      <h2>Levels</h2>
      <p>
        A level is said in words, never by colour alone and never by an icon. <strong>Blocks printing</strong> is a
        flag that keeps a sample's labels from printing until it is fixed. <strong>Heads-up</strong> is a flag that is
        worth a look and holds nothing back. A callout carries its level in its coloured left rule and its wording, and
        a screen reader is also told it first (“Problem” for a blocking callout, “Heads-up” for a warning one).
      </p>
      <Specimen>
        <p class="row">
          <Chip tone="blocking">blocks printing</Chip>
          <Chip tone="warning">heads-up</Chip>
        </p>
      </Specimen>

      <h2>Buttons</h2>
      <p>
        Variant is about weight on the page, not about what the action does. A screen has at most one filled button.
        Navigations stay real links so they can be middle-clicked and copied.
      </p>
      <p>
        A form's actions go after its fields, left-aligned with them, in a <code>row</code>: the main action first, then
        anything secondary with less weight, an outlined button or a plain link (Cancel is a link back to where the person
        came from). Someone finishing the last field is already looking down that left edge, so the button is where
        their eye is; this is also what the GOV.UK Design System and form-usability research recommend. Right-aligned
        actions are a dialog convention, marking the end of a boxed task, and a form on a page or an editor in a table
        cell is not a dialog.
      </p>
      <Specimen>
        <p class="row">
          {BUTTON_VARIANTS.map((variant) => (
            <Button variant={variant} type="button">
              {variant}
            </Button>
          ))}
        </p>
        <p class="row">
          {BUTTON_VARIANTS.map((variant) => (
            <LinkButton variant={variant} href="/design/components">
              link · {variant}
            </LinkButton>
          ))}
        </p>
      </Specimen>

      <h2>Cards</h2>
      <p>Cards frame anything that is not a table row. Consecutive cards space themselves.</p>
      <Specimen>
        <Card>
          <h3>Sample 4 — Alsea Falls</h3>
          <p>Outlined, never elevated.</p>
        </Card>
        <Card>
          <h3>Sample 7 — Corvallis</h3>
          <p>The second card sets its own top margin, so no caller ever passes one.</p>
        </Card>
      </Specimen>

      <h2>Photo carousel</h2>
      <p>
        A program's photographs, in a row the reader scrolls through. Every photo is drawn at one height and its own
        width, so a portrait is never cropped to a landscape frame, and each carries its credit and licence. The row
        scrolls and stops on each photo with no script at all; the islands bundle adds Previous and Next, which are
        drawn hidden until it does, and disables each at its end of the row. One photo gets no buttons, and no photos
        draws nothing. The specimen page uses the same carousel for a specimen's labels, one label at a time.
      </p>
      <Specimen>
        <PhotoCarousel m={m} photos={PROGRAM_PHOTOS.WaBA ?? []} />
      </Specimen>
      <Specimen>
        <PhotoCarousel m={m} photos={(PROGRAM_PHOTOS.WaBA ?? []).slice(1, 2)} />
      </Specimen>

      <h2>Detail lists</h2>
      <p>
        The facts about one thing, labelled. A listing puts a heading above many values; a record page puts a label
        beside one, and that is a different treatment rather than a one-column table. Real <code>&lt;dl&gt;</code>
        markup, so the label is announced with its value, and two columns that stack on a narrow screen. A null entry
        is dropped, so the caller decides row by row whether an absence is worth saying — "Elevation — not yet worked
        out" is a gap made visible, while a floral-host row on a sample taken off no flower would invent one.
      </p>
      <Specimen>
        <DetailList
          items={[
            { term: "Collected by", value: "Gretchen Pederson and Robert Pederson" },
            { term: "Collected", value: "Jul 12 – Jul 19, 2026" },
            { term: "Method", value: "Trap" },
            { term: "Coordinates", value: <span class="mono">44.5646, -123.262</span> },
            { term: "Elevation", value: <Meta>Not worked out yet.</Meta> },
            null,
          ]}
        />
      </Specimen>

      <h2>Steps</h2>
      <p>
        A sequence of things a person does, in order: how a sample gets from the field to a taxonomist, or the files to
        upload to Ecdysis. A real <code>&lt;ol&gt;</code>, so the numbers come from the list and a screen reader says
        which step it is on. Never type a number into a step's text. Steps sit with room between them so that each
        reads as its own thing, and the list is set in from the margin so the numbers hang beside the text.
      </p>
      <Specimen>
        <Steps note="Good to know: you can leave and come back. Nothing is lost until you press Save.">
          <Step
            below={
              <form method="post" action="/design/components">
                <Button variant="tonal">Check now</Button>
              </form>
            }
          >
            Check what the museum has. Press the button, wait a few minutes, then reload this page.
          </Step>
          <Step>Download the file and upload it today, once. Then delete it.</Step>
          <Step>
            Read the report before going on. If it does not say "Records to be updated: 0", stop: nothing has changed
            yet.
          </Step>
        </Steps>
      </Specimen>
      <Specimen>
        <Steps>
          <Step title="Collect">
            Catch bees and note where you caught them. <a href="/glossary">The glossary</a> says what a sample is.
          </Step>
          <Step title="Label">Print the labels for the season's samples and pin one beside each bee.</Step>
        </Steps>
      </Specimen>
      <p>
        The second list shows a step with a title, which is for steps that are stages with something to read, as on How
        Beeline works. A step that is only an instruction has no title.
      </p>
      <DoDont
        dos={[
          "Start each step with what to do: Press, Download, Open, Check.",
          "Give each step one thing to do, on one screen. If a step moves to another screen, it is two steps.",
          "Put the control under the step it belongs to, and what the control says back under the control.",
          "Put what is good to know about the whole sequence in the note under the list.",
        ]}
        donts={[
          "Don't use steps for a list of facts. That is a plain list, or a detail list.",
          "Don't use steps for a ranked list. The order there is a result, not something to follow.",
          "Don't use steps for a single action. Say it, and give it a button.",
          "Don't number the steps in their own text, or write “Step 1:”. The list numbers them.",
        ]}
      />

      <h2>Progress</h2>
      <p>
        Where a person is in a task that takes several pages, such as choosing specimens, deciding where their labels
        go, and marking them. The steps are named in order, the page the person is on is filled in and marked
        <code> aria-current="step"</code>, the ones before it are done and the ones after it are faint. It sits at the top of
        each page of the task, above the page's own heading. It is a heading, not the way to move: each page has its own
        button forward and its own way back, and nothing here remembers anything, so the ticked specimens or the file's
        id travel from page to page in the form. Each way into a task names its own steps: the caller passes them, so a task entered from a page where nothing was chosen leaves the first step out. A real <code>&lt;ol&gt;</code>, so a screen reader says "2 of 3".
      </p>
      <Specimen>
        <Progress label="Marking labels for reprint" steps={["Choose specimens", "Decide where they go", "Done"]} current={1} />
        <Progress label="Marking labels for reprint" steps={["Choose specimens", "Decide where they go", "Done"]} current={0} />
        <Progress label="Marking one label for reprint" steps={["Decide where it goes", "Done"]} current={1} />
      </Specimen>
      <DoDont
        dos={[
          "Name each step for what the person does on it, in two to four words.",
          "Keep it to the pages of one task, three to five steps.",
          "Put it above the page heading, on every page of the task.",
        ]}
        donts={[
          "Don't make the steps links: going back keeps what was chosen only where the page says so.",
          "Don't use it for a list of instructions to follow. That is Steps.",
          "Don't number the steps in their own text. The list numbers them.",
        ]}
      />

      <h2>Callouts</h2>
      <p>An aside: why this screen behaves as it does, when the data was last refreshed. Never an interruption.</p>
      <Specimen>
        {TONES.map((tone) => (
          <Callout tone={tone}>
            <Meta block>A {tone} callout — the left rule carries the tone.</Meta>
          </Callout>
        ))}
      </Specimen>

      <h2>Dialogs</h2>
      <p>
        A native <code>dialog</code> opened with <code>showModal()</code>, for news that stops the page: the page behind is
        inert until it closes. A heading, named by the dialog's <code>aria-labelledby</code>, one paragraph, and a filled
        button at the bottom right in a <code>form method="dialog"</code>, which closes it with no script; the button takes
        focus when it opens, and Escape closes it too. Every dialog can be dismissed. Identify specimens shows this one when
        Beeline is unavailable; closing it stops nothing, and it also closes by itself once the changes have saved.
      </p>
      <Specimen>
        <dialog open aria-labelledby="design-dialog-heading">
          <h2 id="design-dialog-heading">{m.determine.unavailable.heading}</h2>
          <p>{m.determine.unavailable.body(2)}</p>
          <form method="dialog">
            <Button>{m.determine.unavailable.ok}</Button>
          </form>
        </dialog>
      </Specimen>

      <h2>Empty states</h2>
      <p>
        Says what would be here and why it is not. "All clear" is a result, so it reads like one rather than like a
        failure to load.
      </p>
      <Specimen>
        <EmptyState heading="All clear">
          Nothing needs your attention — every one of your samples is clean. Thank you!
        </EmptyState>
      </Specimen>

      <h2>Fields</h2>
      <p>
        A real <code>&lt;label for&gt;</code> every time. Placeholder-as-label is not a pattern here: it disappears
        exactly when someone needs it.
      </p>
      <Specimen>
        <div class="form-column">
          <TextField id="demo-locality" name="locality" label="Locality" value="Corvallis" />
          <TextField
            id="demo-note"
            name="note"
            label="Note (optional)"
            placeholder="Why the change, if it isn't obvious"
            hint="Hints sit under the control, not inside it."
          />
          <CheckboxField
            id="demo-settled"
            name="settled"
            label="Include settled seasons"
            hint="A checkbox takes its label after the control: it reads as a sentence, not as a slot."
          />
        </div>
      </Specimen>

      <h2>Segmented choices</h2>
      <p>
        A choice among a few, all visible at once. Two forms of it read as one kind of control.
        The <strong>scope toggle</strong> above a listing is a row of links, so choosing a segment applies at once:
        each segment is a listing of its own, and the current one is marked with <code>aria-current</code>. The{" "}
        <strong>segmented field</strong> is radio buttons in a fieldset with a legend, so it waits for Apply with the
        rest of its form, works without script, and moves between segments with the arrow keys. Reach for the field
        when there are two or three choices, their labels are short enough to sit on one line in a column menu, and
        one of them is “no filter”. Each listing words its own choices (the Labels filter reads Any, Waiting, All
        printed on Samples and Any, Not printed yet, Printed on Specimens). A longer list, or longer labels, stay a
        select: “Expected in Ecdysis, not there” does not fit a segment. The sex buttons on Identify specimens are a
        third segmented look, with their own rules (<code>.determine-sex</code>): they are toggles pressed on a grid
        cell, where pressing the chosen one clears it, and not a choice in a form.
      </p>
      <h3>Scope toggle</h3>
      <Specimen>
        <nav class="segmented" aria-label="Whose records">
          <a href="#" aria-current="page">
            My records
          </a>
          <a href="#">All records</a>
        </nav>
      </Specimen>
      <h3>Segmented field</h3>
      <Specimen>
        <form class="form-column" method="get" action="/design/components">
          <SegmentedField
            name="demo-labels"
            label="Labels"
            value="any"
            options={[
              ["any", "Any"],
              ["waiting", "Not printed yet"],
              ["printed", "Printed"],
            ]}
            hint="A hint sits under the control, as for any field."
          />
          <Button>Apply</Button>
        </form>
      </Specimen>

      <h2>Combobox</h2>
      <p>
        One text box with a list of known values under it, for any field that has values worth offering: a locality
        suggested from the coordinates, a person, a taxon. It replaces a <code>&lt;select&gt;</code> beside a text box,
        and a bare text box someone has to guess into. Each choice is a value, which fills the box and is what the form
        submits, and may carry a note in secondary text saying where it came from. A <em>free</em> combobox lets any
        text stand; without it only a choice will do, and the route refuses anything else.
      </p>
      <p>
        Focusing the box opens the list, and so does the chevron at its right, which shows every choice whatever is
        typed. Typing narrows it to the choices every typed word begins a word of; an empty
        box, or one holding a choice exactly, shows them all. Down and Up move the highlight, Enter takes it (and with
        nothing highlighted submits free text as typed), Escape closes the list and a second Escape puts back what the
        box held, and Tab moves on without choosing. Focus never leaves the box. Without scripting it is the same box
        with a native <code>&lt;datalist&gt;</code>, submitting the same field. A list too long to send with the page,
        such as the taxonomy, is searched instead, through the island's <code>search</code>, which is how the taxon
        picker on Identify specimens is built.
      </p>
      <p>
        A list the server holds, such as the collectors' names, is named by the combobox's <code>src</code>: the page
        carries none of it, the island fetches it once when the box first takes focus (<code>/suggestions/&lt;kind&gt;.json</code>)
        and searches it as the person types, showing nothing until something is typed. While it loads the box says so,
        and if it does not come the box says that and offers Try again; either way it stays a text box. Without
        scripting it is a plain text box with no <code>&lt;datalist&gt;</code>. In a <em>free</em> box nothing is
        highlighted as the person types, so Enter submits the text as typed and Down then Enter picks. In a column menu
        the first Escape closes the list, the second puts back the text, and only a third closes the menu. A suggestion
        may carry a note, shown beside it in quieter text, and the box finds a word in the note as well as in the
        suggestion itself (typing a plant's common name finds its scientific name), with suggestions that match
        in their own words first. At most fifty are shown at once.
      </p>
      <p>
        A suggestion may also say what kind of thing it is, and then picking it filters by exactly that thing, not by
        the words in the box. The Place box does so: a state, a county, a locality or a named area is exact, and text
        typed without a pick stays the word match. Editing the box after a pick drops the pick. A state is offered
        by its full name with its code in the note, and a state whose name or code starts with the typed text comes
        before everything else.
      </p>
      <p>
        A box that picks a record rather than text carries the pick's rank beside the text. The Taxon filter's box
        (<code>TaxonFilterField</code>) suggests taxa from the list Identify specimens searches and sends the picked
        taxon's rank under <code>taxon_rank</code> beside its name, the text. The rank goes only while the box still
        holds exactly the text that was picked, so editing the name never sends the rank of another, and without scripting the box is
        a plain text box that sends the text alone.
      </p>
      <Specimen>
        <div class="form-column">
          <Combobox
            id="demo-combobox-free"
            name="locality"
            label="Locality (free: staff may write one in)"
            value="26208 Finley Refuge Rd"
            choices={[
              { value: "Finley NWR", note: "suggested from the coordinates" },
              { value: "Muddy Creek CG", note: "also suggested" },
              { value: "26208 Finley Refuge Rd", note: "as it is" },
            ]}
            free
            hint="Choose a name, or write one in."
          />
          <Combobox
            id="demo-combobox-closed"
            name="locality-closed"
            label="Locality (choices only)"
            value=""
            choices={[
              { value: "Finley NWR", note: "suggested from the coordinates" },
              { value: "Muddy Creek CG", note: "also suggested" },
            ]}
          />
        </div>
      </Specimen>
      <DoDont
        dos={[
          "Offer the values the page already knows, each with a note saying where it came from.",
          "Submit the text, and let the route decide what the text means.",
          "Make it free only where the reader may write any value, and enforce that on the server too.",
        ]}
        donts={[
          "Don't put a write-in box beside a combobox: free text is the combobox's own.",
          "Don't use it for a few fixed codes nobody would type, such as a status: that is a select.",
          "Don't send a long list with the page: search it through the island instead.",
        ]}
      />

      <h2>Filters and paging</h2>
      <p>
        A listing's furniture. The filter bar is a plain GET form, so applying filters writes them into the query
        string and the result is a URL a staff member can send someone — which is the point of a staff view at all.
        The pager deliberately has no page numbers: with tens of thousands of rows, "page 27" means nothing, while
        "of 1,340" tells you to go back and filter.
      </p>
      <Specimen>
        <FilterBar
          action="/design/components"
          actions={
            <>
              <Button>Apply</Button>
              <a href="/design/components">Clear</a>
            </>
          }
        >
          <SelectField
            id="demo-scope"
            name="scope"
            label="Show"
            value="OBA"
            options={[
              ["mine", "My records"],
              ["OBA", "Oregon Bee Atlas"],
              ["all", "All atlases"],
            ]}
          />
          <TextField id="demo-search" name="q" label="Search" value="" hint="Sample number, collector, or field number" />
          <SelectField
            id="demo-qc"
            name="qc"
            label="Flags"
            value="any"
            options={[
              ["any", "Any"],
              ["blocking", "Blocks printing"],
              ["clean", "Clean"],
            ]}
          />
        </FilterBar>
        <Pager
          summary="Page 3 of 1,340"
          previousHref="/design/components"
          nextHref="/design/components"
          previousLabel="← Previous"
          nextLabel="Next →"
        />
      </Specimen>

      <h2>Panel row with a hint</h2>
      <p>
        A button that opens a panel of rows, such as the download button above a listing's table. A row is a link in the
        link colour with its icon in a slot of fixed width, which is what a row of a column menu is. What a reader needs to
        know before choosing it goes under the row as <code>Quiet</code> hints, lined up with the row's words: one or two
        short sentences, and a further hint where something else is true of this row, such as a limit the file has. The
        panel is a <code>details</code> element, so it opens without scripting; the menus script closes it on a click
        elsewhere or Escape. It is as wide as its words need, up to 24rem, and on a phone it spans the row.
      </p>
      <Specimen>
        <div class="row" style="min-height: 15rem; align-items: flex-start; justify-content: flex-end">
          <details class="menu download-menu">
            <summary class="button tonal">
              <ArrowDownTrayIcon /> Download 1,240 specimens <ChevronDownIcon />
            </summary>
            <div class="menu-panel floating-panel">
              <div class="menu-section">
                <PanelRow
                  href="/design/components"
                  icon={<ArrowDownTrayIcon />}
                  hints={[
                    "Holds the specimens these filters select, so filter first, for example to one collection year. Give specimens their names or record what became of them, then upload the file.",
                    "These filters select 24,000 specimens, and an upload reads at most 20,000 rows. Filter further before you edit.",
                  ]}
                >
                  Excel file, for editing
                </PanelRow>
              </div>
            </div>
          </details>
        </div>
      </Specimen>

      <h2>Floating panel</h2>
      <p>
        The box that opens over a page and closes again: a column menu's panel, the download menu's panel above, and the
        editor that a table cell's pencil opens. All three are one style (<code>floating-panel</code> in the stylesheet:
        colour, border, corners and shadow), so a change to it changes every one of them. The two inside a table also
        share one placement (<code>panel-anchored</code>): the panel hangs below its button with their left edges
        aligned, moves to their right edges where it would run off the window, opens above the button where it would run
        off the bottom, and on a phone takes its sides from the window. It is fixed to the window rather than to the
        table, so the table's sideways scroll cannot cut it off. Every one is a <code>details</code> element, so it
        opens without scripting, and the menus script closes it on Escape, on a click elsewhere, and when another opens;
        Cancel in an editor closes it and puts the form back as it was drawn.
      </p>
      <p>
        An editor opens in a panel when its value is in a table cell: the value stays where it is, the row keeps its
        height and the table does not reflow. In a details list, such as the sample page's, it opens in place instead,
        taking the value's room, since nothing below it needs to hold still. Pass <code>popover</code> to{" "}
        <code>InlineEdit</code> for the table case.
      </p>
      <Specimen>
        <div style="min-height: 12rem">
          <table>
            <thead>
              <tr>
                <th>Sample</th>
                <th>Place</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>412</td>
                <td>
                  <span class="inline-edit-text">Alsea Falls Recreation Site, BentonCo, OR</span>
                  <InlineEdit label="Change the place of sample 412" action="/design/components" back="/design/components" save="Save" cancel="Cancel" popover>
                    <Combobox id="design-place" name="locality" label="Place" labelHidden value="Alsea Falls Recreation Site" choices={[{ value: "Alsea Falls Recreation Site", label: "Alsea Falls Recreation Site, BentonCo, OR" }]} free />
                  </InlineEdit>
                </td>
              </tr>
              <tr>
                <td>413</td>
                <td>Corvallis, BentonCo, OR</td>
              </tr>
            </tbody>
          </table>
        </div>
      </Specimen>
      <p>The same editor in a details list, opening in place:</p>
      <Specimen>
        <DetailList
          items={[
            {
              term: "Place",
              value: (
                <>
                  <span class="inline-edit-text">Alsea Falls Recreation Site, BentonCo, OR</span>
                  <InlineEdit label="Change the place" action="/design/components" back="/design/components" save="Save" cancel="Cancel">
                    <Combobox id="design-place-in-place" name="locality" label="Place" labelHidden value="Alsea Falls Recreation Site" choices={[{ value: "Alsea Falls Recreation Site", label: "Alsea Falls Recreation Site, BentonCo, OR" }]} free />
                  </InlineEdit>
                </>
              ),
            },
          ]}
        />
      </Specimen>

      <h2>Breadcrumbs</h2>
      <p>
        Where a page sits in a hierarchy — today, where a name is filed in the taxonomy. The trail is the ancestors
        only, because the page title already says where you are; the separators are drawn by the stylesheet, so a
        screen reader reads the path rather than the punctuation.
      </p>
      <Specimen>
        <Breadcrumbs
          label="Filed under"
          trail={[
            { href: "/taxonomy", label: "Taxonomy" },
            { href: "/taxonomy/class/Insecta", label: <TaxonName rank="class" scientificName="Insecta" /> },
            { href: "/taxonomy/family/Halictidae", label: <TaxonName rank="family" scientificName="Halictidae" /> },
            { href: "/taxonomy/genus/Lasioglossum", label: <TaxonName rank="genus" scientificName="Lasioglossum" /> },
          ]}
        />
      </Specimen>

      <h2>Tables</h2>
      <p>
        Every table goes through <code>DataTable</code>, so scrolling inside the wrapper — rather than making the page
        scroll sideways on a phone — is not something a screen can forget.
      </p>
      <p>
        A table also draws its own cells. It is given the rows and, for each column, a heading and a function that
        draws the cell, so the heading and its cells cannot disagree. A column says what it holds with{" "}
        <code>align</code>: <code>text</code> (the default) is left-aligned and wraps; <code>number</code> is
        right-aligned, in digits of one width, so figures line up, and its heading is right-aligned with it;{" "}
        <code>date</code> stays on one line; <code>code</code> is an identifier such as a sample number, in the
        monospace face and on one line. A count followed by a noun, such as “12 records”, is a <code>number</code>.
        A table whose rows do not fit that, such as one with a row that spans every column, keeps writing its own
        rows.
      </p>
      <Specimen>
        <DataTable
          rows={[
            { sample: "OBAS-00003", date: "Jul 14, 2026", place: "Corvallis", specimens: 3, finding: null },
            { sample: "OBAS-00004", date: "Jul 15, 2026", place: "Alsea Falls", specimens: 12, finding: "missing host" },
          ]}
          columns={[
            { label: "Sample", align: "code", cell: (r) => r.sample },
            { label: "Date", align: "date", cell: (r) => r.date },
            { label: "Locality", cell: (r) => r.place },
            { label: "Specimens", align: "number", cell: (r) => r.specimens },
            {
              label: "Findings",
              cell: (r) => (r.finding === null ? <Absent label={m.absence.none} /> : <Chip tone="blocking">{r.finding}</Chip>),
            },
          ]}
        />
      </Specimen>

      <h3>Columns that sort and filter</h3>
      <p>
        A listing describes its columns and the table draws them: a column with a <code>menu</code> gets a heading
        that opens one, holding that column's orders (two, or one with a hint saying what it puts first) and its own
        filter. Every such heading wears the same chevron, at a size that reads; the order in force is a separate
        arrow beside the label, which points to where the later or larger values are (newest first, highest first and Z to A are the up arrow; oldest first, lowest first and A to Z the down arrow), and the heading cell carries <code>aria-sort</code>. A row of the menu that you
        follow, an order, is told from the copy around it: the link colour, medium weight, and its arrow in a slot of
        fixed width (the arrow is decoration, the words name the order). A hint under a row is <code>Quiet</code>,
        lined up with the row's words. The order in force is bold. The filter's Apply is a real button — it submits a form, where everything
        else in a menu is a row. A heading that is read aloud and never drawn, for a column of links out, is{" "}
        <code>hidden</code>.
      </p>
      <Specimen>
        <DataTable
          columns={[
            {
              label: "Sample",
              menu: {
                menuLabel: "Sample: sort",
                sort: { current: null, ascHref: "#", descHref: "#", ascLabel: "Lowest first", descLabel: "Highest first" },
              },
            },
            {
              label: "Date",
              menu: {
                menuLabel: "Date: sort and filter",
                sort: { current: "desc", ascHref: "#", descHref: "#", ascLabel: "Oldest first", descLabel: "Newest first" },
                filter: {
                  action: "#",
                  params: new URLSearchParams(),
                  fields: ["from"],
                  applyLabel: "Apply",
                  controls: <TextField id="proof-from" name="from" label="Collected from" value="" />,
                },
              },
            },
            {
              label: "Recently determined",
              menu: {
                menuLabel: "Recently determined: sort",
                sort: {
                  current: null,
                  ascHref: "#",
                  descHref: "#",
                  ascLabel: "Oldest first",
                  descLabel: "Recently determined",
                  onlyDesc: { hint: "Puts first what experts named most recently." },
                },
              },
            },
            {
              label: "Admin",
              menu: {
                menuLabel: "Admin: filter",
                filter: {
                  action: "#",
                  params: new URLSearchParams(),
                  fields: ["admin"],
                  applyLabel: "Apply",
                  controls: <CheckboxField id="proof-admin" name="admin" label="Only admins" checked={false} />,
                },
              },
            },
            "Locality",
            {
              label: "Specimens",
              align: "number",
              menu: {
                menuLabel: "Specimens: sort",
                sort: { current: null, ascHref: "#", descHref: "#", ascLabel: "Fewest first", descLabel: "Most first" },
              },
            },
            { label: "Links", hidden: true },
          ]}
        >
          <tr>
            <td>3</td>
            <td>Jul 14, 2026</td>
            <td>Jul 20, 2026</td>
            <td>
              <Absent label={m.people.notAdmin} />
            </td>
            <td>Corvallis</td>
            <td class="align-number">12</td>
            <td>
              <a href="#">Edit</a>
            </td>
          </tr>
        </DataTable>
      </Specimen>

      <h2>Taxon names</h2>
      <p>
        Set by construction from rank and ancestry. The rules and the full worked set are at{" "}
        <a href="/design/names">Names</a>.
      </p>
      <Specimen>
        <p>
          <TaxonName rank="species" scientificName="Bombus insularis" subgenus="Psithyrus" />
          {" · "}
          <TaxonName rank="genus" scientificName="Andrena" qualifier="sp." />
          {" · "}
          <TaxonName rank="family" scientificName="Halictidae" />
        </p>
      </Specimen>

      <h2>Terms</h2>
      <p>
        Links a technical word to its definition, so copy can gloss on first use by linking rather than by
        re-explaining.
      </p>
      <Specimen>
        <p>
          Your <Term m={m} slug="sample" /> has a flag because its{" "}
          <Term m={m} slug="floral-host">
            floral host
          </Term>{" "}
          is not a vascular plant, and the <Term m={m} slug="obscured-coordinates">coordinates are obscured</Term>.
        </p>
      </Specimen>

      <h2>Islands</h2>
      <p>
        A Lit component hydrated client-side, rendered in light DOM so this same stylesheet reaches in. If the counter
        counts, the Vite island build and the hydration chain both work.
      </p>
      <Specimen>
        <demo-counter></demo-counter>
      </Specimen>

      <DoDont
        dos={[
          "Add a component when a treatment appears twice.",
          "Proof a new component here, in every state, before a screen uses it.",
          "Keep components pure functions of their props, so every state is reachable without data gymnastics.",
          "Let the CSS own the spacing between siblings rather than passing margins in.",
        ]}
        donts={[
          <>
            Don't write an inline <code>style</code> in a product view. If you need one, you need a component.
          </>,
          "Don't build an island for something that renders fine on the server.",
          "Don't pass a class name into a component to vary it — add a named variant instead.",
        ]}
      />
    </DesignPage>
  );
}
