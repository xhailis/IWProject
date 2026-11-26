/*
  scientist.js -- Scientist Mode: the three flasks left of the drawers.

  The middle (round-bottom) flask shows the mode: grey liquid = off,
  swirling rainbow = on. Off at the start, and on every refresh.
    - the red flask (left) pours into it and turns it grey  -> mode off
    - the green flask (right) pours into it and turns it rainbow -> mode on
    - clicking the middle flask makes it bubble (nothing else)
  A side flask always pours when clicked, even if the mode is already what
  it would set; then the colour simply doesn't change.

  This file only decides WHEN things happen: it puts classes on
  #scientist-box and takes them off again, and keeps the state. HOW each
  thing looks and moves is all in scientist.css (@keyframes). The timings
  below must match the durations there.

  What Scientist Mode DOES isn't built yet; other files will read the
  state through scientistModeIsOn(), like challengeModeIsOn().
*/

// ---------------------------------------------------------------------------
// Timings (must match scientist.css)
// ---------------------------------------------------------------------------

const LAB_POUR_MS = 1600;          // a whole pour: lift, swing, tip, pour, back
const LAB_STREAM_HITS_MS = 720;    // when the stream reaches the middle flask's liquid
const LAB_SPREAD_MS = 500;         // the new colour rising through the liquid
const LAB_SPARK_MS = 900;          // the puff and sparks after turning rainbow
const LAB_REFILL_MS = 3000;        // the side flask's level dropping and refilling
const LAB_BUBBLE_MS = 1500;        // the middle flask bubbling

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let scientistMode = false;         // off at the start (and after every refresh)

/*
  True while an animation is playing: clicks on any flask are ignored
  until it's done (by decision), so nothing overlaps or stops half-way.
*/
let labBusy = false;

// ---------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------

const labBox = document.getElementById("scientist-box");
const labLeft = document.getElementById("lab-left");
const labCentre = document.getElementById("lab-centre");
const labRight = document.getElementById("lab-right");
const reduceLabMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

// ---------------------------------------------------------------------------
// What other files can call
// ---------------------------------------------------------------------------

/** Is Scientist Mode on? (Nothing reads it yet; the feature comes later.) */
function scientistModeIsOn() {
  return scientistMode;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Switch the mode, and the liquid's resting colour with it. */
function setScientistMode(on) {
  scientistMode = on;
  labBox.classList.toggle("is-rainbow", on);
  // The group's name carries the state for screen readers.
  labBox.setAttribute("aria-label", `Scientist mode (${on ? "on" : "off"})`);
}

/**
 * Put a class on the box for `ms`, restarting its animation if it was
 * already there (remove it, force a layout so the browser notices, add it
 * back). Used for the refill, which can still be running when the same
 * flask pours again.
 */
function playClass(name, ms) {
  labBox.classList.remove(name);
  void labBox.offsetWidth;
  labBox.classList.add(name);
  clearTimeout(playClass.timers[name]);
  playClass.timers[name] = setTimeout(() => labBox.classList.remove(name), ms);
}
playClass.timers = {};

// ---------------------------------------------------------------------------
// The three flasks
// ---------------------------------------------------------------------------

/**
 * A side flask pours into the middle one. side is "left" (red: turns the
 * mode off) or "right" (green: turns it on).
 *
 * The sequence, on the clock of LAB_POUR_MS:
 *   0ms                  the flask starts lifting (.pour-*), and its level
 *                        starts its drop-and-refill (.refill-*)
 *   LAB_STREAM_HITS_MS   the stream reaches the liquid: if the colour
 *                        changes, the new one starts rising (.spread-*)
 *   + LAB_SPREAD_MS      the change is done: the mode switches; turning
 *                        rainbow also gives a puff and sparks (.sparking)
 *   LAB_POUR_MS          the flask is back in its place
 */
function pour(side) {
  if (labBusy) return;
  const turnOn = side === "right";
  const changes = turnOn !== scientistMode;

  // Reduced motion: no animation, just the result.
  if (reduceLabMotion.matches) {
    if (changes) setScientistMode(turnOn);
    return;
  }

  labBusy = true;
  playClass(`pour-${side}`, LAB_POUR_MS);
  playClass(`refill-${side}`, LAB_REFILL_MS);

  let busyFor = LAB_POUR_MS;
  if (changes) {
    const spread = turnOn ? "spread-rainbow" : "spread-grey";
    setTimeout(() => labBox.classList.add(spread), LAB_STREAM_HITS_MS);
    setTimeout(() => {
      // The end of the spread looks exactly like the new resting state,
      // so swapping one class for the other shows no jump.
      setScientistMode(turnOn);
      labBox.classList.remove(spread);
      if (turnOn) playClass("sparking", LAB_SPARK_MS);
    }, LAB_STREAM_HITS_MS + LAB_SPREAD_MS);
    if (turnOn) busyFor = Math.max(busyFor, LAB_STREAM_HITS_MS + LAB_SPREAD_MS + LAB_SPARK_MS);
  }
  setTimeout(() => { labBusy = false; }, busyFor);
}

/** The middle flask was clicked: it bubbles for a moment. That's all. */
function bubble() {
  if (labBusy || reduceLabMotion.matches) return;
  labBusy = true;
  playClass("bubbling", LAB_BUBBLE_MS);
  setTimeout(() => { labBusy = false; }, LAB_BUBBLE_MS);
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

labLeft.addEventListener("click", () => pour("left"));
labRight.addEventListener("click", () => pour("right"));
labCentre.addEventListener("click", bubble);
