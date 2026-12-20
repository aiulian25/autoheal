import { getConfig } from "@testing-library/react";
import { expect, it } from "vitest";
import { WAIT_MILLISECONDS } from "../test/support/patient-waits.js";

it("lets a test look for a part of a page for as long as any other wait, not the library's one second", () => {
  expect(getConfig().asyncUtilTimeout).toBe(WAIT_MILLISECONDS);
});
