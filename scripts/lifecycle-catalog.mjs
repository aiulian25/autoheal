// What scripts/update-lifecycle.mjs takes from endoflife.date, checked before any of it is written: one answer that
// cannot be trusted stops the whole refresh, and the catalog in the source stays as it was, with its date.

export const PRODUCTS = [
  "debian",
  "ubuntu",
  "proxmox-ve",
  "fedora",
  "rhel",
  "almalinux",
  "rocky-linux",
  "centos-stream",
  "oracle-linux",
];

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
// A day that exists: 2026-02-31 has the shape of one and is none.
const isCalendarDay = (value) =>
  typeof value === "string" &&
  DAY_PATTERN.test(value) &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString().startsWith(value);

// An end is a day, or yes or no: no date announced yet, or ended on a day endoflife.date does not give.
function endOf(product, cycle, field, value) {
  if (typeof value === "boolean" || isCalendarDay(value)) return value;
  throw new Error(`${product} ${cycle}: ${field} is ${JSON.stringify(value)}, neither a day nor true or false`);
}

/** One product's releases as the catalog keeps them, from what endoflife.date answered for it. Throws on any doubt. */
export function cyclesFrom(product, answered) {
  if (!Array.isArray(answered) || answered.length === 0) {
    throw new Error(`${product}: endoflife.date answered no releases`);
  }
  const seen = new Set();
  return answered.map((entry) => {
    const named = typeof entry?.cycle === "string" || typeof entry?.cycle === "number";
    const cycle = named ? String(entry.cycle).trim() : "";
    if (cycle === "") throw new Error(`${product}: a release has no name`);
    if (seen.has(cycle)) throw new Error(`${product} ${cycle}: listed twice`);
    seen.add(cycle);
    return {
      cycle,
      eol: endOf(product, cycle, "eol", entry.eol ?? false),
      extendedSupport: endOf(product, cycle, "extendedSupport", entry.extendedSupport ?? false),
    };
  });
}

/** The whole catalog from every product's answer, or nothing: a product with no answer stops it too. */
export function catalogFrom(answers) {
  return Object.fromEntries(PRODUCTS.map((product) => [product, cyclesFrom(product, answers[product])]));
}
