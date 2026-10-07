/*
  drawers.js -- the topic drawers and the thought bubble they open.

  Clicking a drawer calls openTopicDrawer(label), which:
    1. keeps that drawer pulled out and opens the thought bubble straight
       away, thinking, with a trail of little bubbles back to the drawer;
    2. asks the server (POST /api/drawer, through callModel) for a random
       topic: the word sent is the label + " History" ("Any" sends just
       "History");
    3. writes the topic in the bubble, with a button that puts
       "Did you know that [topic]... (hint)" into the doodle pad, the hint
       selected so whatever you type replaces it.

  Closing the bubble (a click outside it, or Esc) works at any time; if it
  is still thinking, the request is cancelled.

  The drawers themselves are plain HTML written by index.html from
  settings.py; this file only adds behaviour. Needs callModel.js (loaded
  before it) and the doodle pad (#input) from index.html.
*/

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const DRAWER_URL = "/api/drawer";

// The hint put into the doodle pad after "Did you know that [topic]... ".
// It is selected, so your first keystroke replaces it.
const CHAT_HINT = "(know anything about this? If not, just take as educated a guess as you can, and see where it takes you)";

/*
  The trail: about one bubble every TRAIL_SPACING px between the drawer
  and the cloud (at least TRAIL_MIN, at most TRAIL_MAX), growing from
  TRAIL_SIZE_START px at the drawer to TRAIL_SIZE_END px at the cloud.
*/
const TRAIL_SPACING = 42;
const TRAIL_MIN = 4;
const TRAIL_MAX = 12;
const TRAIL_SIZE_START = 10;
const TRAIL_SIZE_END = 30;
const TRAIL_STAGGER_MS = 45;     // the bubbles pop in one after another, drawer first

/*
  The cloud drawing's geometry, in the coordinates of its SVG viewBox
  (index.html: viewBox="0 0 640 400"). Its bumps sit on an ellipse 262 x
  146 around the middle (320, 200) and reach about 38 further out; the
  trail ends just outside them. If the cloud path is ever redrawn, these
  are the numbers to update.
*/
const CLOUD_VIEW_WIDTH = 640;
const CLOUD_CENTRE_X = 320;
const CLOUD_CENTRE_Y = 200;
const CLOUD_REACH_X = 262 + 38;
const CLOUD_REACH_Y = 146 + 38;

// ---------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------

const drawerShelf = document.getElementById("topic-drawers");
const cloudDialog = document.getElementById("topic-cloud");
const cloudBubble = cloudDialog.querySelector(".cloud");
const cloudTopicText = document.getElementById("cloud-topic");
const cloudErrorText = document.getElementById("cloud-error-text");
const cloudChatButton = document.getElementById("cloud-chat");
const cloudRetryButton = document.getElementById("cloud-retry");
const cloudTrail = document.getElementById("cloud-trail");
const chatPad = document.getElementById("input");          // the doodle pad

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let openDrawer = null;       // the drawer <button> whose bubble is showing
let drawerWord = "";         // what that drawer asks for, e.g. "Ancient History"
let drawerTopic = "";        // the topic the bubble is showing

/*
  The request in flight, if any. Its AbortController's signal goes to
  callModel(); closing the bubble calls abort(), and callModel then throws
  an error with `aborted: true`, which is ignored.
*/
let drawerRequest = null;

// ---------------------------------------------------------------------------
// The word each drawer sends
// ---------------------------------------------------------------------------

/**
 * The label + " History" ("Ancient" -> "Ancient History"). "Any" is the
 * one exception: it sends just "History", which already means any period.
 */
function requestWordFor(label) {
  return label === "Any" ? "History" : `${label} History`;
}

// ---------------------------------------------------------------------------
// Opening a drawer
// ---------------------------------------------------------------------------

/**
 * What clicking a drawer does. `label` is the text on its tape, e.g.
 * "Ancient".
 */
function openTopicDrawer(label) {
  // The drawer button with this label: needed to keep it pulled out and
  // to aim the trail at it. CSS.escape makes any label safe in a selector.
  const drawer = drawerShelf.querySelector(`.drawer[data-label="${CSS.escape(label)}"]`);
  if (!drawer) return;

  openDrawer = drawer;
  drawerWord = requestWordFor(label);
  drawer.classList.add("is-open");

  cloudDialog.showModal();
  drawCloudTrail();
  askForTopic();
}

/**
 * Ask the server for a topic for `drawerWord`, and show the answer (or
 * the problem) in the bubble. Also what "Try again" runs.
 */
async function askForTopic() {
  if (drawerRequest) drawerRequest.abort();       // only one request at a time
  const controller = new AbortController();
  drawerRequest = controller;
  showCloudState("thinking");

  try {
    const data = await callModel(DRAWER_URL, { word: drawerWord }, {
      signal: controller.signal,
    });
    // A newer request replaced this one, or the bubble was closed: ignore it.
    if (controller !== drawerRequest) return;

    drawerTopic = data.topic;
    cloudTopicText.textContent = drawerTopic;   // textContent: the topic is untrusted text
    showCloudState("topic");
    // For keyboard users: the next Tab or Enter lands on the chat button.
    cloudChatButton.focus({ preventScroll: true });

  } catch (error) {
    // Closing the bubble cancels the request on purpose: nothing to show.
    if (error.aborted || controller !== drawerRequest) return;

    if (error instanceof ModelCallError) {
      cloudErrorText.textContent = error.message;
    } else {
      // Not a failed request but a bug in this file: details in the console.
      console.error(error);
      cloudErrorText.textContent = "Something went wrong. The details are in the browser console.";
    }
    showCloudState("error");

  } finally {
    if (controller === drawerRequest) drawerRequest = null;
  }
}

/** Show one of the bubble's three states: "thinking", "topic" or "error". */
function showCloudState(state) {
  cloudBubble.dataset.state = state;
}

// ---------------------------------------------------------------------------
// The trail back to the drawer
// ---------------------------------------------------------------------------

/**
 * Lay a line of small bubbles from just under the open drawer to the edge
 * of the cloud, more of them for a longer way.
 *
 * The cloud's edge is found on its ellipse (see the CLOUD_ settings) in
 * the direction of the drawer. Positions are window coordinates, because
 * the bubbles are position: fixed.
 */
function drawCloudTrail() {
  if (!openDrawer) return;

  const from = openDrawer.getBoundingClientRect();
  // The dialog's box rather than the cloud's: the cloud is in the middle
  // of its grow-in animation, and its scaled-down box would put the trail
  // in the wrong place. The dialog has no padding, so the boxes match.
  const box = cloudDialog.getBoundingClientRect();
  const scale = box.width / CLOUD_VIEW_WIDTH;
  const centreX = box.left + CLOUD_CENTRE_X * scale;
  const centreY = box.top + CLOUD_CENTRE_Y * scale;

  const startX = from.left + from.width / 2;
  const startY = from.bottom + 8;
  // The angle on the ellipse that points at the drawer, then that point.
  const angle = Math.atan2((startY - centreY) / CLOUD_REACH_Y, (startX - centreX) / CLOUD_REACH_X);
  const endX = centreX + Math.cos(angle) * CLOUD_REACH_X * scale;
  const endY = centreY + Math.sin(angle) * CLOUD_REACH_Y * scale;

  const distance = Math.hypot(endX - startX, endY - startY);
  const count = Math.max(TRAIL_MIN, Math.min(TRAIL_MAX, Math.round(distance / TRAIL_SPACING)));

  cloudTrail.replaceChildren();
  for (let i = 0; i < count; i++) {
    const t = (i + 0.5) / count;                   // 0 = at the drawer, 1 = at the cloud
    const bubble = document.createElement("span");
    bubble.className = "trail";
    bubble.style.setProperty("--s", TRAIL_SIZE_START + (TRAIL_SIZE_END - TRAIL_SIZE_START) * t + "px");
    bubble.style.left = startX + (endX - startX) * t + "px";
    bubble.style.top = startY + (endY - startY) * t + "px";
    bubble.style.animationDelay = i * TRAIL_STAGGER_MS + "ms";
    cloudTrail.append(bubble);
  }
}

// ---------------------------------------------------------------------------
// "Chat about this with Noa"
// ---------------------------------------------------------------------------

/**
 * Close the bubble and put "Did you know that [topic]... (hint)" into the
 * doodle pad, replacing whatever was there, with the hint selected so
 * your first keystroke replaces it. It isn't sent: you finish the
 * sentence and press Send. The conversation on the board carries on.
 */
function chatAboutTopic() {
  const opening = `Did you know that ${drawerTopic}... `;
  chatPad.value = opening + CHAT_HINT;
  cloudDialog.close();
  chatPad.focus();
  chatPad.setSelectionRange(opening.length, opening.length + CHAT_HINT.length);
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

// One listener for the whole shelf (event delegation): a click anywhere in
// a drawer -- its toys, its tape -- finds the drawer with closest().
drawerShelf.addEventListener("click", (event) => {
  const drawer = event.target.closest(".drawer");
  if (drawer) openTopicDrawer(drawer.dataset.label);
});

cloudChatButton.addEventListener("click", chatAboutTopic);
cloudRetryButton.addEventListener("click", askForTopic);

/*
  Close on a click outside the bubble. A click on the dimmed backdrop is
  reported as a click on the <dialog> itself, and so is a click on the
  transparent corners around the cloud drawing (drawers.css lets those
  fall through). Clicks on the cloud or its buttons have a different
  target, so they don't close it.
*/
cloudDialog.addEventListener("click", (event) => {
  if (event.target === cloudDialog) cloudDialog.close();
});

/*
  "close" fires however the bubble was closed: a click outside, Esc (which
  <dialog> handles by itself), or the chat button. Cancel a request still
  in flight and let the drawer slide back in.
*/
cloudDialog.addEventListener("close", () => {
  if (drawerRequest) drawerRequest.abort();
  drawerRequest = null;
  if (openDrawer) openDrawer.classList.remove("is-open");
  openDrawer = null;
});

// The window changing size moves both the drawer and the cloud.
window.addEventListener("resize", () => {
  if (cloudDialog.open) drawCloudTrail();
});
