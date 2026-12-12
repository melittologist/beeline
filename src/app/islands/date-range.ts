/**
 * The Date column's filter has two date boxes, From and To. When a person
 * picks a From date and To is still empty, this fills To with the same date,
 * since the usual question is "this one day" and the person can then change
 * To to widen it. A To that already has a value is never overwritten, and
 * clearing From leaves To alone. Nothing happens until From holds a complete
 * date (a date box reports an empty value while it is part typed).
 * (Peter, 2026-12-12, beeline-72x8.)
 */

document.addEventListener("change", (e) => {
  const from = e.target;
  if (!(from instanceof HTMLInputElement) || from.type !== "date" || from.name !== "from") return;
  if (from.value === "") return;
  const to = from.form?.elements.namedItem("to");
  if (to instanceof HTMLInputElement && to.type === "date" && to.value === "") to.value = from.value;
});
