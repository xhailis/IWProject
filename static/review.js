/*
  review.js -- what happens after a conversation ends: the "review".

  A review is two windows -- the conversation window (parseConvo.js: "AI
  comments", or "Evaluating Hypotheses" in Scientist Mode) and the
  conversation map (subgraph.js) -- with a button in each that switches to
  the other. In Scientist Mode there's a third: the Verify window
  (verify.js), opened from a hypothesis' book in place of the conversation
  window, and left with its X back to it. Those files each only know their
  own window: how to fetch its answer, show it, open and close. Everything
  ABOUT the review lives here:
    - the rules: which conversations get a review, which get a map, and
      which mode the conversation window is in,
    - starting it: both requests at once, the conversation window on screen,
    - switching between the windows,
    - ending it: closing the conversation window or the map (the knob or
      Esc) cancels anything still loading in all of them,
    - and ending it on purpose: "Yes!" in the map's "talk about X?"
      question closes everything and starts a chat about X.

  How the three files talk:
    - review.js -> the windows: plain function calls (startParseConvo,
      openMapWindow, cancelMap...), because review.js is the one in charge.
    - the windows -> review.js: events on `document` ("pconvo-to-map",
      "map-back", "verify-requested", "verify-back", and "pconvo-closed",
      "map-closed", "verify-closed"). The windows announce what happened;
      they never call review.js, or each other.
    - review.js -> chat.js: startTopicChat(topic) fills the doodle pad.
    - review.js -> scientist.js: scientistModeIsOn() picks the mode.
  So the dependencies only point one way: review.js -> parseConvo.js,
  subgraph.js, verify.js and scientist.js. That's also why this file loads
  after them.
*/

// ---------------------------------------------------------------------------
// The rules
// ---------------------------------------------------------------------------

/*
  Only map conversations where you wrote at least this many messages; with
  fewer there isn't enough to map. The conversation window still opens,
  and its "See the map" button is disabled with this note.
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
  // time you've read the conversation window. Its window stays closed until
  // asked for.
  const mapComing = yourMessages >= MIN_USER_MESSAGES;
  if (mapComing) startMap(thread);
  setMapAvailable(mapComing, mapComing ? "" : MAP_TOO_SHORT_NOTE);

  // The conversation window: requested now, and shown straight away
  // ("Reading..." / "Gathering..."). Its mode is Scientist Mode as it is
  // right now, when the conversation ended (the flasks, scientist.js). It
  // can't change during the review: the window is modal, so the flasks
  // can't be clicked while it's open.
  startParseConvo(thread, { scientist: scientistModeIsOn() });
  openPConvoWindow();
}

/** Stop everything still loading. Both windows are already closed. */
function endReview() {
  cancelParseConvo();
  cancelMap();
  cancelVerify();
}

/** Is any window of the review open? (If not, the review is over.) */
function reviewWindowIsOpen() {
  return pConvoWindowIsOpen() || mapWindowIsOpen() || verifyWindowIsOpen();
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
document.addEventListener("pconvo-to-map", () => {
  closePConvoWindow();
  openMapWindow();
});

document.addEventListener("map-back", () => {
  closeMapWindow();
  openPConvoWindow();
});

// A hypothesis' book (hypotheses.js) -> its Verify window, in place of the
// table. The table only closes: its rows, colours and ticks stay as they
// are, ready for the X to bring it back (by decision).
document.addEventListener("verify-requested", (event) => {
  closePConvoWindow();
  openVerifyWindow(event.detail);
});

document.addEventListener("verify-back", () => {
  closeVerifyWindow();
  openPConvoWindow();
});

/*
  Telling a switch from a real close.

  A <dialog>'s "close" event doesn't fire inside close() -- the browser
  queues it, and it fires a moment later. By then a switch (above) has
  already opened the other window. So when a window reports it closed,
  "is another window of the review open?" answers "was that a switch?":
    - yes: a switch, the review goes on;
    - no:  the knob or Esc, the review is over.
  (The Verify window only closes with its X, which always brings the table
  back, so its "verify-closed" never ends the review in practice; it's
  handled the same way so the rule has no exceptions.)
*/
document.addEventListener("pconvo-closed", () => {
  if (!reviewWindowIsOpen()) endReview();
});

document.addEventListener("map-closed", () => {
  if (!reviewWindowIsOpen()) endReview();
});

document.addEventListener("verify-closed", () => {
  if (!reviewWindowIsOpen()) endReview();
});

/*
  "Yes!" in the map's question (subgraph.js has already closed the
  question bubble). Closing the map window is all it takes to end the
  review: its "map-closed" event arrives with neither window open, so the
  listener above runs endReview(). The conversation window is never open
  at the same time as the map, so there's nothing else to close.

  The conversation needs no reset: the review only exists because the
  eraser just wiped the board, which already started a fresh one.

  The pad is filled AFTER the close, because while a modal window is open,
  the doodle pad can't take the keyboard focus.
*/
document.addEventListener("map-talk-about", (event) => {
  closeMapWindow();
  startTopicChat(event.detail.topic);
});
