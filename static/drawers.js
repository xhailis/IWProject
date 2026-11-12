/*
  drawers.js -- the topic drawers and the thought bubble they open.

  Clicking a drawer calls openTopicDrawer(label), which:
    1. keeps that drawer pulled out and opens the thought bubble straight
       away, thinking, with a trail of little bubbles back to the drawer;
    2. asks the server (POST /api/drawer, through callModel) for a random
       topic: what each drawer sends is a period of history with rough
       dates, e.g. "History before ~300 AD" (see requestWordFor);
    3. writes the topic on a green note in a web of red string; clicking
       the note puts "So, about [topic]... (hint)" into the doodle pad
       (startTopicChat, chat.js), and a dice button asks the same drawer
       again for something different (a "reroll", which tells the model
       which topics to avoid).

  In Challenge Mode (the slinky, challenge.js) the bubble shows TWO
  different topics instead: you start from one, and the other is slapped
  on the desk as your goal (pinGoalNote, challenge.js).

  Closing the bubble (a click outside it, or Esc) works at any time; if it
  is still thinking, the request is cancelled.

  The bubble itself -- opening it, its trail, closing on an outside click
  -- is shared with the map's question, in cloud.js (and cloud.css,
  templates/cloud.html). The pad text is written by startTopicChat() in
  chat.js, which the map uses too. This file is only what's specific to
  the drawers: which topic to ask for, rerolls, and the bubble's states.

  The drawers themselves are plain HTML written by index.html from
  settings.py; this file only adds behaviour. Needs callModel.js, chat.js
  and cloud.js, all loaded before it.
*/

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const DRAWER_URL = "/api/drawer";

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
const cloudErrorText = document.getElementById("cloud-error-text");
const cloudRetryButton = document.getElementById("cloud-retry");
// The topic notes: the first one always, the second only in Challenge Mode.
const topicNotes = [document.getElementById("topic-note-a"), document.getElementById("topic-note-b")];
const cloudDiceButton = document.getElementById("cloud-dice");

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let openDrawer = null;       // the drawer <button> whose bubble is showing
let drawerWord = "";         // what that drawer asks for, e.g. "History before ~300 AD"
let drawerTopics = [];       // the topic(s) the bubble is showing: one, or two in Challenge Mode
let shownTopics = [];        // every topic this bubble has shown, oldest first
let pairMode = false;        // is this bubble a Challenge Mode one (two topics)?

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

  // Challenge Mode is read once, here: the bubble keeps its kind until it
  // closes, even if the slinky is flipped meanwhile. .is-challenge makes
  // it the bigger two-topic bubble (challenge.css).
  pairMode = challengeModeIsOn();
  cloudDialog.classList.toggle("is-challenge", pairMode);
  // The dice says what it'll do (screen readers and its tooltip).
  const diceLabel = pairMode ? "Roll two other topics" : "Roll another topic";
  cloudDiceButton.setAttribute("aria-label", diceLabel);
  cloudDiceButton.title = diceLabel;

  // Open the bubble (cloud.js), with a trail of little bubbles back to
  // this drawer.
  openCloud(cloudDialog, { from: drawer });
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
 *   focusAfter    : the button to focus once the topic is shown (the
 *                   first note by default), so keyboard users can keep going.
 */
async function askForTopic({ thinkingDelay = 0, focusAfter = null } = {}) {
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
    // Same route and message either way. In Challenge Mode it also says
    // count: 2, and the server answers {topics: [a, b]} -- two DIFFERENT
    // topics -- instead of {topic}.
    const data = await callModel(DRAWER_URL, { word: drawerMessage(), count: pairMode ? 2 : 1 }, {
      signal: controller.signal,
    });
    // A newer request replaced this one, or the bubble was closed: ignore it.
    if (controller !== drawerRequest) return;

    // One shape from here on: a list of one topic, or two.
    drawerTopics = pairMode ? data.topics : [data.topic];
    shownTopics.push(...drawerTopics);          // a reroll avoids them all
    topicNotes.forEach((note, i) => {
      note.textContent = drawerTopics[i] ?? "";   // textContent: the topics are untrusted text
    });
    showCloudState("notes");
    // For keyboard users: the next Tab or Enter lands on a sensible button.
    (focusAfter ?? topicNotes[0]).focus({ preventScroll: true });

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

/**
 * The dice: throw the die and ask the same drawer for something else (one
 * topic, or a new pair in Challenge Mode).
 */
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

/** Show one of the bubble's three states: "thinking", "notes" or "error". */
function showCloudState(state) {
  cloudBubble.dataset.state = state;
  // The dice is hidden in the other states; a tumble still going on it is
  // over (in case the browser doesn't report the cancel, see Events).
  if (state !== "notes") cloudDiceButton.classList.remove("rolling");
}

// ---------------------------------------------------------------------------
// Clicking a note: start talking about it
// ---------------------------------------------------------------------------

/**
 * A topic note was clicked. Close the bubble and put "So, about
 * [topic]... (hint)" into the doodle pad (startTopicChat, chat.js). It
 * isn't sent: you finish the sentence and press Send. The conversation on
 * the board carries on.
 *
 * In Challenge Mode there's a second topic: the one you DIDN'T click is
 * where you're heading, so it's slapped on the desk as the goal
 * (pinGoalNote, challenge.js) and stays in sight for the conversation.
 *
 * The bubble closes FIRST: while a modal <dialog> is open, nothing
 * outside it can take the keyboard focus.
 */
function startFromNote(index) {
  cloudDialog.close();
  startTopicChat(drawerTopics[index]);
  if (drawerTopics.length === 2) pinGoalNote(drawerTopics[1 - index]);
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

// Arrow functions, so the click event isn't passed in as askForTopic's options.
cloudRetryButton.addEventListener("click", () => askForTopic());
cloudDiceButton.addEventListener("click", rollAgain);
topicNotes.forEach((note, i) => note.addEventListener("click", () => startFromNote(i)));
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
  "close" fires however the bubble was closed: a click outside (cloud.js
  handles that for every bubble), Esc (which <dialog> handles by itself),
  or a note. Cancel a request still in flight and let the drawer
  slide back in. (cloud.js clears the trail on its own "close" listener.)
*/
cloudDialog.addEventListener("close", () => {
  if (drawerRequest) drawerRequest.abort();
  drawerRequest = null;
  if (openDrawer) openDrawer.classList.remove("is-open");
  openDrawer = null;
});

