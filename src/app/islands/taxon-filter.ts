/**
 * The Taxon box in a listing's column menu (beeline-xngl.1): a text box that
 * suggests taxa as someone types, and sends the rank of the one picked beside
 * the text, which is then that taxon's exact scientific name (the `taxon_rank`
 * parameter, so that `taxon=Nomada&taxon_rank=genus` is exactly that taxon and
 * everything filed under it; a node is addressed by rank and name, never by
 * entity id). With no pick the text filters by the start of a name, as it always
 * did, and a genus and a subgenus written alike are told apart by the rank.
 *
 * The list is Identify specimens' plus the subgenera it leaves out, which
 * nobody should be unable to filter by (`loadBrowseTaxa`, determine/picker.ts;
 * beeline-2zst), fetched once per page and ranked the same way (`searchTaxa`), with
 * bees and bycatch both. The box is the general combobox (./combobox.ts) in its
 * `free` mode, so Enter with nothing highlighted submits the text as typed and
 * Escape behaves as it does on the Collector box. This element adds only the
 * rank: it holds the rank the page was drawn with and the last pick's, each with
 * its text, and a rank goes along only while the box holds exactly its text, so
 * editing the text after a pick (and putting it back with Escape) can never
 * send the rank of a different name, nor lose the page's own.
 *
 * Server-drawn fallback: a plain <input> that this element takes over, as the
 * combobox does. Without scripting the box is that text box.
 */
import { html, LitElement } from "lit";
import type { ComboboxOption } from "./combobox-model.js";
import { loadBrowseTaxa, nameTemplate, placeOf, type PickerTaxon } from "./determine/picker.js";
import { searchTaxa } from "./determine/taxon-search.js";
import "./combobox.js";
import { messagesFor } from "../messages/index.js";

const m = messagesFor(null);

export class TaxonFilterBox extends LitElement {
  static properties = {
    rankName: { attribute: "rank-name" },
    picked: {},
    inputId: { attribute: "input-id" },
    name: {},
    initial: {},
    taxa: { state: true },
    failed: { state: true },
    text: { state: true },
  };
  /** The parameter the picked taxon's rank goes under. */
  declare rankName: string;
  /** The rank the page was drawn with (the address held a pick); empty for none. */
  declare picked: string;
  declare inputId: string;
  declare name: string;
  /** The text the box held when the page was drawn. */
  declare initial: string;
  declare taxa: PickerTaxon[] | null;
  declare failed: boolean;
  /** What the box holds now, as far as this element has been told. */
  declare text: string;
  /** The pick the page was drawn with (a rank, and the name its box showed) and the last pick's. A text the box holds goes with the rank of whichever of the two named it. */
  #page = { rank: "", text: "" };
  #pick = { rank: "", text: "" };

  constructor() {
    super();
    this.rankName = "taxon_rank";
    this.picked = "";
    this.inputId = "";
    this.name = "";
    this.initial = "";
    this.taxa = null;
    this.failed = false;
    this.text = "";
  }

  override createRenderRoot() {
    return this; // light DOM, by convention for all islands
  }

  override connectedCallback() {
    if (!this.hasUpdated) {
      const input = this.querySelector<HTMLInputElement>(":scope input");
      if (input !== null) {
        this.inputId ||= input.id;
        this.name ||= input.name;
        this.initial ||= input.value;
        this.replaceChildren();
      }
      this.text = this.initial;
      if (this.picked !== "") this.#page = { rank: this.picked, text: this.initial };
    }
    super.connectedCallback();
    this.closest("form")?.addEventListener("formdata", this.#onFormData);
  }

  override disconnectedCallback() {
    this.closest("form")?.removeEventListener("formdata", this.#onFormData);
    super.disconnectedCallback();
  }

  /**
   * The rank that goes with what the box holds: that of the last pick while the text is still what was picked, else the
   * page's own while the text is what the page showed (Escape puts it back after another pick), else none.
   */
  #rankNow(text = this.#boxText()): string {
    if (this.#pick.rank !== "" && text === this.#pick.text) return this.#pick.rank;
    return this.#page.rank !== "" && text === this.#page.text ? this.#page.rank : "";
  }

  #boxText(): string {
    return this.querySelector<HTMLInputElement>("input[role=combobox]")?.value ?? this.text;
  }

  /** Read at the last moment, so a text put back by Escape is judged as the box holds it, not as it was last told. */
  readonly #onFormData = (e: FormDataEvent) => {
    e.formData.set(this.rankName, this.#rankNow());
  };

  /** Ask for the list when the box is first used, and again if it did not come. */
  #load() {
    if (this.taxa !== null) return;
    this.failed = false;
    loadBrowseTaxa().then(
      (list) => (this.taxa = list),
      () => (this.failed = true),
    );
  }

  readonly #search = (query: string): ComboboxOption<PickerTaxon>[] =>
    this.taxa === null ? [] : searchTaxa(this.taxa, query, true).map((t) => ({ value: t.name, data: t }));

  override render() {
    const empty = this.taxa !== null ? m.combobox.noMatches : this.failed ? m.combobox.loadFailed : m.combobox.loading;
    return html`<beeline-combobox
        free
        input-id=${this.inputId}
        name=${this.name}
        value=${this.initial}
        empty-text=${empty}
        .search=${this.#search}
        .renderOption=${(o: ComboboxOption) => {
          const t = o.data as PickerTaxon;
          // One run of text: the name, then the rank and the family in the muted style right after it ("Bombus genus · Apidae").
          return html`${nameTemplate(t)} <span class="meta">${[t.rank, placeOf(t)].filter((x) => x !== "").join(" · ")}</span>`;
        }}
        @focusin=${() => this.#load()}
        @input=${(e: Event) => {
          if (e.target instanceof HTMLInputElement) this.text = e.target.value;
        }}
        @pick=${(e: CustomEvent<ComboboxOption>) => {
          const t = e.detail.data as PickerTaxon;
          this.#pick = { rank: t.rank, text: e.detail.value };
          this.text = e.detail.value;
        }}
      ></beeline-combobox>
      <input type="hidden" name=${this.rankName} .value=${this.#rankNow(this.text)} />`;
  }
}
customElements.define("taxon-filter-box", TaxonFilterBox);
