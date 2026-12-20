import { configure } from "@testing-library/react";
import { WAIT_MILLISECONDS } from "../test/support/patient-waits.js";

// What looks for a part of a page that is yet to be drawn waits as long as any other wait, not the library's one second.
configure({ asyncUtilTimeout: WAIT_MILLISECONDS });

// jsdom has <dialog> but neither opens nor closes one.
HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
  this.setAttribute("open", "");
};
// Nor does it lay anything out, so it has nothing to scroll into view.
Element.prototype.scrollIntoView = function scrollIntoView() {};
