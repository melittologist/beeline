/** A matrix of cells as a CSV file, the way a spreadsheet saves one: quoted where it must be. */
export const csvOf = (matrix: readonly (readonly string[])[], options: { eol?: string; bom?: boolean } = {}): Uint8Array => {
  const field = (t: string) => (/[",\r\n]|^\s|\s$/.test(t) ? `"${t.replaceAll('"', '""')}"` : t);
  const text = matrix.map((r) => r.map(field).join(",")).join(options.eol ?? "\n") + (options.eol ?? "\n");
  return new TextEncoder().encode((options.bom === true ? "\uFEFF" : "") + text);
};

