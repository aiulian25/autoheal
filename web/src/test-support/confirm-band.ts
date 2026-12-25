import { fireEvent } from "@testing-library/react";

/** The one question open in a band, as a test finds it. */
export function openBand(): HTMLElement {
  const bands = document.querySelectorAll<HTMLElement>(".ask-band");
  if (bands.length !== 1) throw new Error(`expected one open question, found ${bands.length}`);
  return bands[0]!;
}

/** Says yes to the one open question, by the button that names what it does; hands the band back to look at. */
export function sayYesToBand(): HTMLElement {
  const band = openBand();
  const yes = band.querySelector<HTMLButtonElement>("button.primary, button.warning-button");
  if (yes === null) throw new Error("the open question has no yes");
  fireEvent.click(yes);
  return band;
}
