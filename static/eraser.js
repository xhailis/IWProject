/*
  eraser.js -- the yellow slider under the magnetic board.

  Like the real toy, dragging the knob wipes the strip of board it passes
  over, in either direction. What it wipes is ONLY visual: Noa keeps
  remembering every message, wiped or not.

  Dragging it all the way to the far end is different: that clears the
  whole board and announces it with an "endConvo" event on `document`.
  chat.js listens for that event and decides what it means (save the
  thread, start a new conversation). This file never touches the
  conversation itself.

  Which end is "far": the knob starts on the left, so the right end is far.
  After a full sweep the knob stays where it ended up, and the OTHER end
  becomes the far one -- so the next full sweep goes back the other way.
*/

// ---------------------------------------------------------------------------
// Elements and constants
// ---------------------------------------------------------------------------

const eraserBoard = document.getElementById("chat");         // where the messages are
const eraserRail = document.getElementById("eraser-rail");
const eraserKnob = document.getElementById("eraser-knob");
const eraserSweep = document.getElementById("eraser-sweep");  // the light "magnet bar"

const SOFT_EDGE = 6;          // px of fade on each side of a wiped strip

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let homeSide = "left";        // the end the knob last completed a full sweep at
let draggingKnob = false;
let grabOffset = 0;           // where on the knob the pointer grabbed it
let fullSweepDone = false;    // this drag already reached the far end
let lastWipeX = null;         // page-x of the knob's centre at the previous move

/*
  For each message on the board: the strips (in the message's own px) that
  the eraser has already passed over. A WeakMap is a Map whose keys are
  objects; when a message element is removed from the page and nothing
  else refers to it, its entry disappears on its own -- no clean-up needed.
*/
const wipedStrips = new WeakMap();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function farSide() {
  return homeSide === "left" ? "right" : "left";
}

/** How far the knob can travel along the rail, in px. */
function knobTravel() {
  return eraserRail.clientWidth - eraserKnob.offsetWidth;
}

/** The page-x of the knob's centre when its left edge is at `left`. */
function knobCentreX(left) {
  return eraserRail.getBoundingClientRect().left + left + eraserKnob.offsetWidth / 2;
}

/** Add [from, to] to a list of strips, merging any that overlap. */
function addStrip(strips, from, to) {
  const sorted = [...strips, [from, to]].sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const strip of sorted) {
    const last = merged[merged.length - 1];
    if (last && strip[0] <= last[1]) last[1] = Math.max(last[1], strip[1]);
    else merged.push([...strip]);
  }
  return merged;
}

/**
 * A CSS mask that hides each wiped strip of a message.
 *
 * A mask shows the element where the mask is opaque (#000) and hides it
 * where it's transparent. This builds a left-to-right gradient that is
 * opaque everywhere except the wiped strips, with a soft fade at each
 * strip's edge -- except where a strip runs off the message's own edge,
 * which is cut clean so no sliver of the dotted outline is left behind.
 */
function maskFor(strips, width) {
  const stops = [];
  for (const [from, to] of strips) {
    if (from <= 0) stops.push("transparent 0px");
    else stops.push(`#000 ${from - SOFT_EDGE}px`, `transparent ${from + SOFT_EDGE}px`);
    if (to >= width) stops.push(`transparent ${width}px`);
    else stops.push(`transparent ${to - SOFT_EDGE}px`, `#000 ${to + SOFT_EDGE}px`);
  }
  if (!stops[0].startsWith("transparent")) stops.unshift("#000 0px");
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}

/**
 * Wipe the strip of board between page-x `a` and page-x `b`: exactly what
 * the knob just passed over. Messages drawn later, behind where the knob
 * already went, stay until it passes over them again.
 */
function wipeBetween(a, b) {
  const from = Math.min(a, b);
  const to = Math.max(a, b);
  for (const message of eraserBoard.querySelectorAll(".message")) {
    const box = message.getBoundingClientRect();
    const localFrom = Math.max(0, from - box.left);
    const localTo = Math.min(box.width, to - box.left);
    if (localTo <= localFrom) continue;               // the strip missed this message

    const strips = addStrip(wipedStrips.get(message) || [], localFrom, localTo);
    wipedStrips.set(message, strips);

    const fullyWiped = strips.length === 1 && strips[0][0] <= 0 && strips[0][1] >= box.width;
    if (fullyWiped) {
      message.style.visibility = "hidden";            // keeps its space, like ink wiped off
      continue;
    }
    const mask = maskFor(strips, box.width);
    message.style.webkitMaskImage = mask;
    message.style.maskImage = mask;
  }
}

/** Move the light magnet bar to page-x `x` over the screen. */
function moveSweepTo(x) {
  const screenLeft = eraserSweep.parentElement.getBoundingClientRect().left;
  eraserSweep.style.left = (x - screenLeft) + "px";
}

// ---------------------------------------------------------------------------
// Dragging the knob
// ---------------------------------------------------------------------------

/*
  Pointer events cover mouse, touch and pen with one set of listeners.
  setPointerCapture keeps sending moves to the knob even when the pointer
  slides off it, which is what makes a quick drag feel solid.
*/
eraserKnob.addEventListener("pointerdown", (event) => {
  draggingKnob = true;
  fullSweepDone = false;
  grabOffset = event.clientX - eraserKnob.getBoundingClientRect().left;
  lastWipeX = knobCentreX(eraserKnob.offsetLeft);
  eraserKnob.setPointerCapture(event.pointerId);
  moveSweepTo(lastWipeX);
  eraserSweep.classList.add("on");
});

eraserKnob.addEventListener("pointermove", (event) => {
  // After a full sweep the knob stays put until you let go.
  if (!draggingKnob || fullSweepDone) return;

  const railLeft = eraserRail.getBoundingClientRect().left;
  const left = Math.max(0, Math.min(knobTravel(), event.clientX - railLeft - grabOffset));
  eraserKnob.style.left = left + "px";

  const wipeX = knobCentreX(left);
  moveSweepTo(wipeX);

  const reachedFarEnd = farSide() === "right" ? left >= knobTravel() - 1 : left <= 1;
  if (reachedFarEnd) {
    fullSweepDone = true;
    homeSide = farSide();          // the knob stays here; now the other end is far
    for (const message of eraserBoard.querySelectorAll(".message")) message.remove();
    document.dispatchEvent(new CustomEvent("endConvo"));
  } else {
    wipeBetween(lastWipeX, wipeX);
    lastWipeX = wipeX;
  }
});

/** Letting go: the knob simply stays where it is. */
function releaseKnob() {
  if (!draggingKnob) return;
  draggingKnob = false;
  eraserSweep.classList.remove("on");
}
eraserKnob.addEventListener("pointerup", releaseKnob);
eraserKnob.addEventListener("pointercancel", releaseKnob);

/*
  If the window is resized, the rail changes length. Keep the knob on the
  same end (or the same proportion of the way along) rather than letting
  it float past the end of a shorter rail.
*/
let lastTravel = knobTravel();
window.addEventListener("resize", () => {
  const travel = knobTravel();
  if (lastTravel > 0) {
    const share = eraserKnob.offsetLeft / lastTravel;
    eraserKnob.style.left = Math.max(0, Math.min(travel, share * travel)) + "px";
  }
  lastTravel = travel;
});
