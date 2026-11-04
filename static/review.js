/*
  review.js -- what happens after a conversation ends: the "review".

  A review is two windows -- the fact check (factcheck.js; on screen it's
  now called "AI comments", with no right/wrong) and the
  conversation map (subgraph.js) -- with a button in each that switches to
  the other. Those two files each only know their own window: how to fetch
  its answer, show it, open and close. Everything ABOUT the review lives
  here:
    - the rules: which conversations get a review, and which get a map,
    - starting it: both requests at once, the fact check on screen,
    - switching between the windows,
    - ending it: closing either window (the knob or Esc) cancels anything
      still loading in both,
    - and ending it on purpose: "Yes!" in the map's "talk about X?"
      question closes everything and starts a chat about X.

  How the three files talk:
    - review.js -> the windows: plain function calls (startFactCheck,
      openMapWindow, cancelMap...), because review.js is the one in charge.
    - the windows -> review.js: events on `document` ("factcheck-to-map",
      "map-back", "factcheck-closed", "map-closed"). The windows announce
      what happened; they never call review.js, or each other.
    - review.js -> chat.js: startTopicChat(topic) fills the doodle pad.
  So the dependencies only point one way: review.js -> factcheck.js and
  subgraph.js. That's also why this file loads after both.
*/

// ---------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------

/*
  Only map conversations where you wrote at least this many messages; with
  fewer there isn't enough to map. The fact check still runs, and its
  "See the map" button is disabled with this note.
*/
const MIN_USER_MESSAGES = 3;
const MAP_TOO_SHORT_NOTE = `Maps need at least ${MIN_USER_MESSAGES} of your messages.`;

// ---------------------------------------------------------------------------
// Starting and ending
// ---------------------------------------------------------------------------

/**
 * A conversation just ended. Review it if anything was discussed: at
 * least one message from you AND a reply from Noa.
 */
function startReview(thread) {
  const yourMessages = thread.filter((message) => message.role === "user").length;
  const noasReplies = thread.filter((message) => message.role === "assistant").length;
  if (yourMessages === 0 || noasReplies === 0) return;

  // The map: requested now, in the background, so it's (often) ready by the
  // time you've read the fact check. Its window stays closed until asked for.
  const mapComing = yourMessages >= MIN_USER_MESSAGES;
  if (mapComing) startMap(thread);
  setMapAvailable(mapComing, mapComing ? "" : MAP_TOO_SHORT_NOTE);

  // The fact check: requested now, and shown straight away ("checking...").
  startFactCheck(thread);
  openFactWindow();
}

/** Stop everything still loading. Both windows are already closed. */
function endReview() {
  cancelFactCheck();
  cancelMap();
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

// chat.js fires this after saving the thread that was just wiped.
document.addEventListener("conversation-saved", (event) => startReview(event.detail.thread));

/*
  Switching. Each switch closes one window and opens the other in the same
  go -- in that order, because two modal dialogs can't sit on top of each
  other nicely (the second one's backdrop would dim the first).
*/
document.addEventListener("factcheck-to-map", () => {
  closeFactWindow();
  openMapWindow();
});

document.addEventListener("map-back", () => {
  closeMapWindow();
  openFactWindow();
});

/*
  Telling a switch from a real close.

  A <dialog>'s "close" event doesn't fire inside close() -- the browser
  queues it, and it fires a moment later. By then a switch (above) has
  already opened the other window. So when a window reports it closed,
  "is the other window open?" answers "was that a switch?":
    - yes: a switch, the review goes on;
    - no:  the knob or Esc, the review is over.
*/
document.addEventListener("factcheck-closed", () => {
  if (!mapWindowIsOpen()) endReview();
});

document.addEventListener("map-closed", () => {
  if (!factWindowIsOpen()) endReview();
});

/*
  "Yes!" in the map's question (subgraph.js has already closed the
  question bubble). Closing the map window is all it takes to end the
  review: its "map-closed" event arrives with neither window open, so the
  listener above runs endReview(). The fact check is never open at the
  same time as the map, so there's nothing else to close.

  The conversation needs no reset: the review only exists because the
  eraser just wiped the board, which already started a fresh one.

  The pad is filled AFTER the close, because while a modal window is open,
  the doodle pad can't take the keyboard focus.
*/
document.addEventListener("map-talk-about", (event) => {
  closeMapWindow();
  startTopicChat(event.detail.topic);
});
