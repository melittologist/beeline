/**
 * The islands bundle: every Lit component the server may emit a tag for.
 * Vite builds this entry (with a manifest the server reads for the hashed
 * URL); registering here is what makes a component available to pages.
 */
import "./demo-counter.js";
import "./menus.js";
import "./copy.js";
import "./date-range.js";
import "./carousel.js";
import "./bulk-select.js";
import "./combobox.js";
import "./place-filter.js";
import "./taxon-filter.js";
import "./determine/grid.js";
import { installRecordTransition } from "./record-transition.js";

installRecordTransition();
