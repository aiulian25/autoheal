import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// The refresh's own checks, run as the script runs them: what a product answered goes in, its releases or the reason
// it was refused come out. Every answer here is made up, so nothing depends on what endoflife.date says today.
const PROGRAM = `
  import { PRODUCTS, catalogFrom, cyclesFrom } from "./scripts/lifecycle-catalog.mjs";
  const { whole, product, answered } = JSON.parse(process.argv[1]);
  try {
    const made = whole ? catalogFrom(Object.fromEntries(PRODUCTS.map((name) => [name, answered[name]]))) : cyclesFrom(product, answered);
    console.log(JSON.stringify({ made }));
  } catch (error) {
    console.log(JSON.stringify({ refused: error.message }));
  }
`;
interface Checked {
  made?: unknown;
  refused?: string;
}
const run = (input: object): Checked => {
  const ran = spawnSync(process.execPath, ["--input-type=module", "-e", PROGRAM, JSON.stringify(input)], {
    encoding: "utf8",
  });
  expect(ran.status, ran.stderr).toBe(0);
  return JSON.parse(ran.stdout) as Checked;
};
const cycles = (answered: unknown) => run({ product: "fedora", answered });

describe("what the lifecycle refresh takes from an answer", () => {
  it("takes days and yes or no, names as text, and a missing end as none announced", () => {
    expect(
      cycles([
        { cycle: 43, eol: "2026-12-09", extendedSupport: true },
        { cycle: "42", eol: false },
        { cycle: "41", eol: true, extendedSupport: "2028-02-29" },
      ]).made,
    ).toEqual([
      { cycle: "43", eol: "2026-12-09", extendedSupport: true },
      { cycle: "42", eol: false, extendedSupport: false },
      { cycle: "41", eol: true, extendedSupport: "2028-02-29" },
    ]);
  });

  it.each([
    ["TBD", "eol"],
    ["2026-02-31", "eol"],
    ["2027-02-29", "eol"],
    ["09/12/2026", "eol"],
    [20261209, "eol"],
  ])("refuses an end of free fixes of %j, naming the release and the field", (eol, field) => {
    const { made, refused } = cycles([{ cycle: "43", eol }]);
    expect(made).toBeUndefined();
    expect(refused).toContain("fedora 43");
    expect(refused).toContain(field);
  });

  it("refuses an end of paid support that is no day", () => {
    expect(cycles([{ cycle: "43", eol: true, extendedSupport: "TBD" }]).refused).toContain("extendedSupport");
  });

  it.each([
    ["an answer with no releases", []],
    ["an answer that is no list", { message: "Product not found" }],
    ["nothing at all", null],
  ])("refuses %s", (_what, answered) => {
    expect(cycles(answered).refused).toContain("fedora");
  });

  it.each([
    ["no name", [{ eol: false }]],
    ["an empty name", [{ cycle: " ", eol: false }]],
    [
      "the same name twice",
      [
        { cycle: "43", eol: false },
        { cycle: 43, eol: true },
      ],
    ],
  ])("refuses a release with %s", (_what, answered) => {
    expect(cycles(answered).refused).toBeDefined();
  });

  it("makes the whole catalog or none of it: one product's bad answer refuses them all", () => {
    const good = [{ cycle: "1", eol: false }];
    const names = [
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
    const answers = (fedora: unknown) =>
      Object.fromEntries(names.map((name) => [name, name === "fedora" ? fedora : good]));

    expect(Object.keys(run({ whole: true, answered: answers(good) }).made as object).sort()).toEqual([...names].sort());
    expect(run({ whole: true, answered: answers([{ cycle: "43", eol: "TBD" }]) }).refused).toContain("fedora 43");
    const { fedora: _left, ...withoutOne } = answers(good);
    expect(run({ whole: true, answered: withoutOne }).refused).toContain("fedora");
  });
});
