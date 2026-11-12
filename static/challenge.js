/*
  challenge.js -- Challenge Mode: the slinky toggle, and the "goal" note.

  1. The toggle. A slinky on two wooden steps, right of the drawers. Click
     it and it walks over from the left step (OFF, grey-blue) to the right
     step (ON, rainbow), and back. The state itself is one boolean,
     `challengeMode`; drawers.js asks for it with challengeModeIsOn() when a
     drawer is clicked. Nothing is remembered: a refresh starts OFF.

  2. The goal note. When you start a challenge from one of the two topics,
     drawers.js calls pinGoalNote(otherTopic): a sticky note with the
     topic you're heading for gets slapped onto the middle of the chat
     board. You can drag it anywhere in the window (Pointer Events, see
     "Dragging the goal note"). It comes off when the board is wiped (the
     conversation ended).
*/

// ---------------------------------------------------------------------------
// Settings: the slinky's drawing (SVG units, see the toggle in index.html)
// ---------------------------------------------------------------------------

const SLINKY_COILS = 16;           // how many rings the slinky is drawn with
const SLINKY_RX = 19;              // a ring's half-width...
const SLINKY_RY = 5;               // ...and half-height (rings seen slightly from above)
const SLINKY_GAP = 2.6;            // vertical space between two stacked rings
const SLINKY_LEFT = { x: 38, top: 70 };     // the left (OFF) step: centre x, top edge y
const SLINKY_RIGHT = { x: 112, top: 90 };   // the right (ON) step
const SLINKY_ARC = 34;             // how high a ring arcs above the straight line between steps
const SLINKY_WALK_MS = 1100;       // how long a whole walk-over takes
const SLINKY_RING_SHARE = 0.45;    // the share of the walk each single ring spends in the air

const SLINKY_OFF_COLOUR = "#7f97b2";        // grey-blue
const SLINKY_RAINBOW = ["var(--red)", "var(--orange)", "var(--yellow)", "var(--green)", "var(--blue)", "var(--purple)"];

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let challengeMode = false;         // the toggle's state: what everything else reads

/*
  Where the slinky is drawn: 0 = all on the left step, 1 = all on the
  right step, in between = walking. It follows `challengeMode` over
  SLINKY_WALK_MS, so a click in the middle of a walk just turns it round.
*/
let slinkyProgress = 0;
let slinkyFrame = null;            // the pending requestAnimationFrame, if walking
let slinkyLastTime = null;

// Where the goal note is: its left/top in window coordinates (it's
// position: fixed). Kept here rather than read back from the style, so
// the drag maths never has to parse "123px".
const goalPosition = { x: 0, y: 0 };

/*
  While the goal note is held: which pointer holds it, and where on the
  note it was grabbed (the offset from the note's corner to the pointer),
  so the note doesn't jump to put its corner under the mouse.
*/
let goalGrab = null;               // { pointerId, offsetX, offsetY } or null

// ---------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------

const challengeToggle = document.getElementById("challenge-toggle");
const slinkyGroup = document.getElementById("slinky-rings");
const goalNote = document.getElementById("goal-note");
const goalNoteText = document.getElementById("goal-note-text");
const chatBoard = document.querySelector(".board");          // where a new goal note lands
const reduceSlinkyMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

// ---------------------------------------------------------------------------
// What other files call
// ---------------------------------------------------------------------------

/** Is Challenge Mode on? (drawers.js asks when a drawer is clicked.) */
function challengeModeIsOn() {
  return challengeMode;
}

/**
 * Slap the goal note onto the middle of the chat board with `topic` on it,
 * replacing any earlier one (a new note always starts in the middle, by
 * decision). Restarting the animation (remove the class, force a layout,
 * add it back) makes a second note get slapped on too.
 */
function pinGoalNote(topic) {
  goalNoteText.textContent = topic;          // textContent: the topic is the AI's text
  goalNote.hidden = false;                   // first, so it has a size to centre
  centreGoalNoteOnBoard();
  goalNote.classList.remove("slapped");
  void goalNote.offsetWidth;
  goalNote.classList.add("slapped");
}

function removeGoalNote() {
  goalGrab = null;
  goalNote.classList.remove("is-held");
  goalNote.hidden = true;
}

// ---------------------------------------------------------------------------
// Dragging the goal note
// ---------------------------------------------------------------------------
/*
  Pointer Events: one set of events for mouse, pen and touch.
    pointerdown : remember where on the note it was grabbed, and capture
                  the pointer -- from then on every pointermove/pointerup
                  of that pointer comes to the note, even if the mouse
                  moves faster than the note and leaves it for a moment.
    pointermove : while held, put the note's corner at pointer - offset.
    pointerup   : let go (pointercancel too, e.g. the window lost focus).
  Positions are clamped, so the note always stays fully in the window.
*/

/** Put the note's top-left corner at (x, y), kept inside the window. */
function moveGoalNote(x, y) {
  // The note's own size, without its tilt: close enough for keeping it
  // on screen (a 9-degree tilt only pokes its corners out a few pixels).
  const maxX = window.innerWidth - goalNote.offsetWidth;
  const maxY = window.innerHeight - goalNote.offsetHeight;
  goalPosition.x = Math.max(0, Math.min(maxX, x));
  goalPosition.y = Math.max(0, Math.min(maxY, y));
  goalNote.style.left = goalPosition.x + "px";
  goalNote.style.top = goalPosition.y + "px";
}

/** Centre the note on the chat board (where every new goal note starts). */
function centreGoalNoteOnBoard() {
  const board = chatBoard.getBoundingClientRect();
  moveGoalNote(
    board.left + (board.width - goalNote.offsetWidth) / 2,
    board.top + (board.height - goalNote.offsetHeight) / 2,
  );
}

function grabGoalNote(event) {
  if (event.button !== 0) return;            // left button / a touch / a pen tip only
  event.preventDefault();                    // no text selection or native drag image
  goalGrab = {
    pointerId: event.pointerId,
    offsetX: event.clientX - goalPosition.x,
    offsetY: event.clientY - goalPosition.y,
  };
  goalNote.setPointerCapture(event.pointerId);
  goalNote.classList.add("is-held");         // picked up: lifts (challenge.css)
}

function dragGoalNote(event) {
  if (!goalGrab || event.pointerId !== goalGrab.pointerId) return;
  moveGoalNote(event.clientX - goalGrab.offsetX, event.clientY - goalGrab.offsetY);
}

function dropGoalNote(event) {
  if (!goalGrab || event.pointerId !== goalGrab.pointerId) return;
  goalGrab = null;
  goalNote.classList.remove("is-held");      // put down again
}

// ---------------------------------------------------------------------------
// The toggle
// ---------------------------------------------------------------------------

function setChallengeMode(on) {
  challengeMode = on;
  // role="switch" + aria-checked: screen readers announce it as an on/off
  // switch. (No visible label or tooltip, by decision.)
  challengeToggle.setAttribute("aria-checked", String(on));
  challengeToggle.classList.toggle("is-on", on);
  walkSlinky();
}

// ---------------------------------------------------------------------------
// The slinky walking over
// ---------------------------------------------------------------------------

/*
  How the walk works. Each ring j (0 = the top one on the left) flies on
  its own little arc from its place in the left stack to its place in the
  right stack, rotating half a turn on the way -- the flip. The top ring
  leaves first and lands at the BOTTOM of the right stack, the next one
  lands on top of it, and so on: that's how a real slinky walks down a
  step, turning itself inside out.

  Everything is a function of one number, slinkyProgress (0..1). Ring j
  is in the air during its own window of that range, starting a little
  after ring j-1. Walking back is the same function run backwards, which
  also happens to be physically right: the ring on top of the right stack
  (the last to land) is the first to leave.
*/
function drawSlinky() {
  const lastStart = 1 - SLINKY_RING_SHARE;             // when the last ring takes off
  [...slinkyGroup.children].forEach((ring, j) => {
    // This ring's own progress: 0 before its window, 1 after it.
    const start = (j / (SLINKY_COILS - 1)) * lastStart;
    const own = Math.min(1, Math.max(0, (slinkyProgress - start) / SLINKY_RING_SHARE));
    const t = (1 - Math.cos(Math.PI * own)) / 2;       // ease in and out

    // Its place in each stack: on the left it's j rings from the top, on
    // the right j rings from the bottom.
    const fromY = SLINKY_LEFT.top - SLINKY_RY - (SLINKY_COILS - 1 - j) * SLINKY_GAP;
    const toY = SLINKY_RIGHT.top - SLINKY_RY - j * SLINKY_GAP;
    const x = SLINKY_LEFT.x + (SLINKY_RIGHT.x - SLINKY_LEFT.x) * t;
    const y = fromY + (toY - fromY) * t - SLINKY_ARC * Math.sin(Math.PI * t);

    ring.setAttribute("transform", `translate(${x.toFixed(2)} ${y.toFixed(2)}) rotate(${(180 * t).toFixed(1)})`);
    // Grey-blue on the left, rainbow on the right: a ring changes colour
    // at the top of its flip. Bands of ~3 rings per colour, like the toy.
    const rainbow = SLINKY_RAINBOW[Math.floor((j * SLINKY_RAINBOW.length) / SLINKY_COILS)];
    ring.style.stroke = t >= 0.5 ? rainbow : SLINKY_OFF_COLOUR;
  });
}

/** Move slinkyProgress towards the toggle's state, one frame at a time. */
function walkSlinky() {
  const target = challengeMode ? 1 : 0;
  if (reduceSlinkyMotion.matches) {                    // no walking: just be there
    slinkyProgress = target;
    drawSlinky();
    return;
  }
  if (slinkyFrame !== null) return;                    // already walking: it'll pick up the new target
  slinkyLastTime = null;

  const step = (now) => {
    const goal = challengeMode ? 1 : 0;
    const elapsed = slinkyLastTime === null ? 0 : now - slinkyLastTime;
    slinkyLastTime = now;
    const move = elapsed / SLINKY_WALK_MS;
    slinkyProgress = goal > slinkyProgress
      ? Math.min(goal, slinkyProgress + move)
      : Math.max(goal, slinkyProgress - move);
    drawSlinky();
    slinkyFrame = slinkyProgress === goal ? null : requestAnimationFrame(step);
  };
  slinkyFrame = requestAnimationFrame(step);
}

// ---------------------------------------------------------------------------
// Start-up and events
// ---------------------------------------------------------------------------

// The rings: SLINKY_COILS ellipses, positioned by drawSlinky().
for (let j = 0; j < SLINKY_COILS; j++) {
  const ring = document.createElementNS("http://www.w3.org/2000/svg", "ellipse");
  ring.setAttribute("rx", SLINKY_RX);
  ring.setAttribute("ry", SLINKY_RY);
  ring.setAttribute("class", "slinky-ring");
  slinkyGroup.append(ring);
}
drawSlinky();

challengeToggle.addEventListener("click", () => setChallengeMode(!challengeMode));

goalNote.addEventListener("pointerdown", grabGoalNote);
goalNote.addEventListener("pointermove", dragGoalNote);
goalNote.addEventListener("pointerup", dropGoalNote);
goalNote.addEventListener("pointercancel", dropGoalNote);

// A smaller window could leave the note partly off screen: pull it back in.
window.addEventListener("resize", () => {
  if (!goalNote.hidden) moveGoalNote(goalPosition.x, goalPosition.y);
});

// The board was wiped: that conversation (and its challenge) is over.
document.addEventListener("conversation-saved", removeGoalNote);
