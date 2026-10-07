/*
  drawers.js -- the topic drawers and the thought bubble they open.

  Clicking a drawer calls openTopicDrawer(label), which:
    1. keeps that drawer pulled out and opens the thought bubble straight
       away, thinking, with a trail of little bubbles back to the drawer;
    2. asks the server (POST /api/drawer, through callModel) for a random
       topic: what each drawer sends is a period of history with rough
       dates, e.g. "History before ~300 AD" (see requestWordFor);
    3. writes the topic in the bubble, with a button that puts
       "Did you know that [topic]... (hint)" into the doodle pad, the hint
       selected so whatever you type replaces it, and a dice button that
       asks the same drawer again for something different (a "reroll",
       which tells the model which topics to avoid).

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

/*
  Rerolling. A reroll sends the drawer's usual text plus a second line:
    Do NOT give me "A", "B" or "C". <REROLL_INSTRUCTION>
  listing the last REROLL_AVOID_COUNT topics this bubble has shown. The
  whole message must fit in DRAWER_MAX_MESSAGE_CHARS, which has to match
  DRAWER_MAX_WORD_CHARS in app.py (the server refuses anything longer);
  if a list of long topics wouldn't fit, the oldest ones are left out.
*/
const REROLL_INSTRUCTION = "Try to give me something relatively far away, but still within the same era of history.";
const REROLL_AVOID_COUNT = 5;
const DRAWER_MAX_MESSAGE_CHARS = 300;

// How long the die's tumble lasts (matches die-roll in drawers.css). The
// thinking dots wait until it's over, so the throw can be seen.
const DIE_TUMBLE_MS = 500;
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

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
const cloudDiceButton = document.getElementById("cloud-dice");
const cloudTrail = document.getElementById("cloud-trail");
const chatPad = document.getElementById("input");          // the doodle pad

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let openDrawer = null;       // the drawer <button> whose bubble is showing
let drawerWord = "";         // what that drawer asks for, e.g. "History before ~300 AD"
let drawerTopic = "";        // the topic the bubble is showing
let shownTopics = [];        // every topic this bubble has shown, oldest first

/*
  The request in flight, if any. Its AbortController's signal goes to
  callModel(); closing the bubble calls abort(), and callModel then throws
  an error with `aborted: true`, which is ignored.
*/
let drawerRequest = null;

// ---------------------------------------------------------------------------
// The word each drawer sends
// ---------------------------------------------------------------------------

/*
  What each drawer sends to the model, by the label on its tape. Names
  like "Pre-Modern" mean different things to different people (and to the
  model), so each period is spelled out with rough dates instead. "Any"
  just sends "History", which already means any period.
*/
const DRAWER_REQUESTS = {
  "Any":         "History",
  "Ancient":     "History before ~300 AD",
  "Middle Ages": "History between ~300 AD and ~1450 AD",
  "Pre-Modern":  "History between ~1450 AD and ~1800",
  "Modern":      "History between ~1800 and the present",
};

/**
 * The text a drawer sends, e.g. "Ancient" -> "History before ~300 AD".
 * A drawer added to settings.py without an entry above falls back to
 * label + " History", so it still works.
 */
function requestWordFor(label) {
  return DRAWER_REQUESTS[label] ?? `${label} History`;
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
  shownTopics = [];                               // a fresh bubble avoids nothing yet
  drawer.classList.add("is-open");

  cloudDialog.showModal();
  drawCloudTrail();
  askForTopic();
}

/**
 * Ask the server for a topic for this drawer, and show the answer (or the
 * problem) in the bubble. Also what "Try again" and the dice run.
 *
 * Options (both used by the dice):
 *   thinkingDelay : wait this many ms before swapping to the thinking
 *                   dots, so the die's tumble stays visible. If the
 *                   answer arrives first, the dots never show at all.
 *   focusAfter    : the button to focus once the topic is shown (the chat
 *                   button by default), so keyboard users can keep going.
 */
async function askForTopic({ thinkingDelay = 0, focusAfter = cloudChatButton } = {}) {
  if (drawerRequest) drawerRequest.abort();       // only one request at a time
  const controller = new AbortController();
  drawerRequest = controller;

  // Show the dots now, or after the delay if we're still waiting by then.
  let thinkingTimer = null;
  if (thinkingDelay > 0) {
    thinkingTimer = setTimeout(() => {
      if (controller === drawerRequest) showCloudState("thinking");
    }, thinkingDelay);
  } else {
    showCloudState("thinking");
  }

  try {
    const data = await callModel(DRAWER_URL, { word: drawerMessage() }, {
      signal: controller.signal,
    });
    // A newer request replaced this one, or the bubble was closed: ignore it.
    if (controller !== drawerRequest) return;

    drawerTopic = data.topic;
    shownTopics.push(drawerTopic);
    cloudTopicText.textContent = drawerTopic;   // textContent: the topic is untrusted text
    showCloudState("topic");
    // For keyboard users: the next Tab or Enter lands on a sensible button.
    focusAfter.focus({ preventScroll: true });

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
    clearTimeout(thinkingTimer);
    if (controller === drawerRequest) drawerRequest = null;
  }
}

/**
 * What to send for this drawer. The first time: just its text, e.g.
 * "History before ~300 AD". Once the bubble has shown a topic (so for a
 * reroll, or "Try again" after a failed reroll), a second line says what
 * to avoid:
 *
 *   History before ~300 AD
 *   Do NOT give me "Roman Aqueducts" or "Spartan Agoge". Try to give me ...
 */
function drawerMessage() {
  if (shownTopics.length === 0) return drawerWord;

  let avoid = shownTopics.slice(-REROLL_AVOID_COUNT);    // the most recent ones
  let message = rerollMessage(avoid);
  // Too long for the server? Leave out the oldest topics, but keep at least
  // the one on screen now.
  while (message.length > DRAWER_MAX_MESSAGE_CHARS && avoid.length > 1) {
    avoid = avoid.slice(1);
    message = rerollMessage(avoid);
  }
  return message;
}

/** The two-line reroll message for a list of topics to avoid. */
function rerollMessage(avoid) {
  const quoted = avoid.map((topic) => `"${topic}"`);
  // "A" / "A" or "B" / "A", "B" or "C"
  const list = quoted.length === 1
    ? quoted[0]
    : `${quoted.slice(0, -1).join(", ")} or ${quoted[quoted.length - 1]}`;
  return `${drawerWord}\nDo NOT give me ${list}. ${REROLL_INSTRUCTION}`;
}

/** The dice: throw the die and ask the same drawer for something else. */
function rollAgain() {
  // Restart the tumble even if it's still playing from a quick double click.
  cloudDiceButton.classList.remove("rolling");
  void cloudDiceButton.offsetWidth;               // makes the browser notice the class was gone
  cloudDiceButton.classList.add("rolling");

  askForTopic({
    thinkingDelay: reduceMotion.matches ? 0 : DIE_TUMBLE_MS,
    focusAfter: cloudDiceButton,
  });
}

/** Show one of the bubble's three states: "thinking", "topic" or "error". */
function showCloudState(state) {
  cloudBubble.dataset.state = state;
  // The dice button is hidden in the other states; a tumble still going on
  // it is over (in case the browser doesn't report the cancel, see Events).
  if (state !== "topic") cloudDiceButton.classList.remove("rolling");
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
// Arrow functions, so the click event isn't passed in as askForTopic's options.
cloudRetryButton.addEventListener("click", () => askForTopic());
cloudDiceButton.addEventListener("click", rollAgain);
/*
  Take .rolling off when the tumble ends -- or is cut short, which happens
  when the bubble switches to the thinking dots and hides the button
  ("animationcancel"). Otherwise the class would still be there when the
  button reappears with the new topic, and the die would tumble again.
*/
for (const type of ["animationend", "animationcancel"]) {
  cloudDiceButton.addEventListener(type, () => cloudDiceButton.classList.remove("rolling"));
}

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
