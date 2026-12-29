import type { Child } from "hono/jsx";
import { ColumnMenu, currentOrder, type ColumnMenuSpec } from "./listing.js";

/**
 * What a column holds, which decides how its heading and cells are set
 * (components.css, `.align-*`):
 *  - `text`: words, left-aligned and free to wrap. The default.
 *  - `number`: a count or an amount, right-aligned with digits of one width,
 *    so the figures in a column line up.
 *  - `date`: a date or time, kept on one line.
 *  - `code`: an identifier such as OBAS-00657, in the monospace face, kept on
 *    one line.
 * The name is not `kind`: a listing column's `kind` already picks the words
 * of its sort menu.
 */
export type Align = "text" | "number" | "date" | "code";

const alignClass = (align: Align | undefined): string | undefined =>
  align === undefined || align === "text" ? undefined : `align-${align}`;

const areaClass = (area: string | undefined): string | undefined => (area === undefined ? undefined : `at-${area}`);

const joinClass = (...names: Array<string | undefined>): string | undefined => {
  const joined = names.filter((n) => n !== undefined && n !== "").join(" ");
  return joined === "" ? undefined : joined;
};

/** A column of a table that draws its own cells: the heading and how to draw each row's cell. */
export interface CellColumn<Row> extends TableColumn {
  cell: (row: Row) => Child;
  /** A class for every cell of the column (`actions`), beside the alignment's. */
  cellClass?: string;
}

/**
 * A column with more to it than a heading: a menu to sort or filter by, or
 * a heading that is read aloud and never shown (a column of links out).
 */
export interface TableColumn {
  label: string;
  /** What the column holds, which sets its alignment and wrapping (see `Align`). */
  align?: Align;
  /** Sort orders and a filter, opened from the heading. */
  menu?: ColumnMenuSpec;
  /** A heading that is not words (a tick box), drawn in place of the label. */
  heading?: Child;
  /** The heading is this accessible name only; nothing is drawn. */
  hidden?: boolean;
  /**
   * In a `stacked` table, the column's place in a row laid out on a phone: a
   * grid area (components.css, `.at-*`). The heading and the cells take the
   * same place.
   */
  area?: string;
}

const isSpec = (column: Child | TableColumn): column is TableColumn =>
  typeof column === "object" && column !== null && "label" in column && !("tag" in column);

/**
 * A table that survives a phone.
 *
 * Wide tables scroll inside their own wrapper rather than making the page
 * scroll sideways, and a min-width keeps columns readable instead of
 * crushed. Every table in the app goes through here, so that behavior is
 * not something a screen can forget.
 *
 * The heading row is the table's too. A column is a plain heading, or a
 * TableColumn: the table draws the menu, the one mark that says a menu is
 * there, and the `aria-sort` that says which column orders the rows, and the
 * `data-filtered` that says which columns narrow them — so a
 * listing describes its columns and cannot draw them differently from the
 * next one.
 */
export function DataTable<Row = never>(
  props: {
    /**
     * Lay each row out as a block on a phone, rather than scroll sideways: the listing whose places
     * (`TableColumn.area`) components.css arranges. The table then states its roles, since some browsers stop
     * treating a table as one when CSS changes how it is displayed.
     */
    stacked?: "samples" | "specimens";
    /** A table of two short columns, which fits a phone as it is: no least width, so it never scrolls sideways. */
    narrow?: boolean;
  } & (
    | {
        /** Heading cells. A column with no heading (an actions column) passes "". */
        columns: ReadonlyArray<Child | TableColumn>;
        /** The `<tr>` rows. */
        children: Child;
        rows?: undefined;
      }
    | {
        /** Each column's heading and the cell it draws for a row, from one definition. */
        columns: ReadonlyArray<CellColumn<Row>>;
        rows: ReadonlyArray<Row>;
        children?: undefined;
      }
  ),
) {
  const { columns } = props;
  const role = (name: "table" | "rowgroup" | "row" | "columnheader" | "cell") => (props.stacked === undefined ? undefined : name);
  return (
    <div class="table-scroll">
      <table class={props.stacked ? `stacked-table ${props.stacked}-table` : props.narrow ? "narrow-table" : undefined} role={role("table")}>
        <thead role={role("rowgroup")}>
          <tr role={role("row")}>
            {columns.map((column) => {
              if (!isSpec(column)) return <th role={role("columnheader")}>{column}</th>;
              const cls = joinClass(alignClass(column.align), areaClass(column.area));
              if (column.hidden) return <th class={cls} role={role("columnheader")} aria-label={column.label} />;
              if (column.menu === undefined) return <th class={cls} role={role("columnheader")}>{column.heading ?? column.label}</th>;
              const current = currentOrder(column.menu.sort, column.menu.moreSorts);
              return (
                <th
                  class={cls}
                  role={role("columnheader")}
                  aria-sort={current === null ? undefined : current === "asc" ? "ascending" : "descending"}
                  data-filtered={column.menu.filtered ? "true" : undefined}
                >
                  <ColumnMenu label={column.label} spec={column.menu} />
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody role={role("rowgroup")}>
          {props.rows === undefined
            ? props.children
            : props.rows.map((row) => (
                <tr role={role("row")}>
                  {(props.columns as ReadonlyArray<CellColumn<Row>>).map((column) => (
                    <td class={joinClass(alignClass(column.align), column.cellClass, areaClass(column.area))} role={role("cell")}>{column.cell(row)}</td>
                  ))}
                </tr>
              ))}
        </tbody>
      </table>
    </div>
  );
}
