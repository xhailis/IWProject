/*
  parseConvo.js -- the conversation window: what an AI made of a finished
  conversation, in one of two modes.

    - Scientist Mode off: "AI comments". A table of what was said, and an
      AI's comment on it. No right or wrong: every row is just a citation
      and a comment. Those rows are drawn here.
    - Scientist Mode on: "Evaluating Hypotheses". The claims you made, one
      per row, each with a Verify book and a "Still true?" tickbox. Those
      rows are drawn by hypotheses.js (renderHypothesisRows); this file
      runs the window around them.

  Both modes ask the same route, POST /api/parseConvo, with
  "scientist": true/false; the answer is table rows either way.

  (It started out as a fact check, "factcheck.js", and was renamed
  parseConvo when the second mode arrived. "pConvo" is the short form used
  for the window's parts: pConvoDialog, #pconvo-rows...)

  It does NOT decide when the window opens, which mode it's in, or what the
  "See the map" button leads to. review.js does: it calls the functions
  below, and listens for the two events this file fires:
    "pconvo-to-map"  the "See the map" button was clicked
    "pconvo-closed"  this window closed (for any reason, a switch too)
  subgraph.js has the same shape for the map window.

  Loaded after callModel.js (it uses callModel) and hypotheses.js (it uses
  renderHypothesisRows), and before review.js.
*/

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const PARSE_CONVO_URL = "/api/parseConvo";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/*
  The latest rows, exactly as the server sent them:
    AI comments : [{said, comment}]   every row has both (the server drops any without)
    hypotheses  : [{hypothesis}]
  Kept for later features (like lastSubgraph); nothing else reads it yet.
*/
let lastPConvoRows = null;

// The thread being read, and in which mode, so "Try again" can resend both.
let threadToParse = null;
let pConvoScientist = false;

// The request in flight, if any (see mapController in subgraph.js).
let pConvoController = null;

// ---------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------

const pConvoDialog = document.getElementById("pconvo-dialog");
const pConvoCloseButton = document.getElementById("pconvo-close");
const pConvoLoading = document.getElementById("pconvo-loading");
const pConvoProblem = document.getElementById("pconvo-problem");
const pConvoProblemText = document.getElementById("pconvo-problem-text");
const pConvoRetryButton = document.getElementById("pconvo-retry");
const pConvoResult = document.getElementById("pconvo-result");
const pConvoRows = document.getElementById("pconvo-rows");     // the AI comments' rows
const pConvoMapButton = document.getElementById("pconvo-to-map");
const pConvoMapNote = document.getElementById("pconvo-map-note");

// ---------------------------------------------------------------------------
// The window's states
// ---------------------------------------------------------------------------

/* "loading", "problem" or "table": one function, so two never show at once. */
function showPConvoState(state) {
  pConvoLoading.hidden = state !== "loading";
  pConvoProblem.hidden = state !== "problem";
  pConvoResult.hidden = state !== "table";
}

function showPConvoProblem(message) {
  pConvoProblemText.textContent = message;   // textContent: it may come from the server
  showPConvoState("problem");
}

/*
  The mode. Every fixed word of both modes is written in index.html, side
  by side (.for-comments / .for-hypotheses: the title, the loading line,
  the close button's name, and a table each). This one class on the window
  picks which half shows; parseConvo.css hides the other. So switching
  modes never rewrites any text.
*/
function setPConvoMode(scientist) {
  pConvoScientist = scientist;
  pConvoDialog.classList.toggle("is-scientist", scientist);
}

/** Fill the current mode's table with the server's rows. */
function renderPConvoRows(rows, { complete = true } = {}) {
  if (pConvoScientist) renderHypothesisRows(rows, { complete });   // hypotheses.js
  else renderCommentRows(rows, { complete });
}

/**
 * Fill the AI comments' table: one row per citation.
 * Everything goes in with textContent -- the citations are the AI's text,
 * and the AI's text is never trusted as HTML.
 */
function renderCommentRows(rows, { complete = true } = {}) {
  if (rows.length === 0) {
    // Valid answer: the AI found nothing to comment on.
    pConvoRows.replaceChildren(noteRow("pconvo-empty", "The AI had no comments on this conversation."));
    return;
  }

  pConvoRows.replaceChildren(...rows.map((item) => {
    const row = document.createElement("tr");

    const said = document.createElement("td");
    said.className = "pconvo-said";           // CSS adds the quotation marks
    said.textContent = item.said;

    // The AI's comment. Every row is written the same way (purple ink,
    // parseConvo.css): there's no verdict to colour.
    const comment = document.createElement("td");
    comment.className = "pconvo-comment";
    comment.textContent = item.comment;

    row.append(said, comment);
    return row;
  }));

  // The AI ran out of room part-way (the server could only read the rows
  // before that point): say so, so a missing end doesn't look deliberate.
  if (!complete) {
    pConvoRows.append(noteRow("pconvo-cutoff", "The AI ran out of room here, so the end of the conversation has no comments."));
  }
}

/** A one-line row across both columns, for a short note in the table. */
function noteRow(className, text) {
  const row = document.createElement("tr");
  const cell = document.createElement("td");
  cell.colSpan = 2;                           // one line across both columns
  cell.className = className;
  cell.textContent = text;
  row.append(cell);
  return row;
}

// ---------------------------------------------------------------------------
// What review.js calls
// ---------------------------------------------------------------------------

/**
 * Start reading a thread. The window doesn't have to be open.
 * `scientist`: Scientist Mode at the moment the conversation ended
 * (review.js asks scientist.js). It stays the same for the whole review:
 * the window is modal, so the flasks can't be clicked while it's open.
 */
function startParseConvo(thread, { scientist = false } = {}) {
  threadToParse = thread;
  setPConvoMode(scientist);
  requestParseConvo();
}

function openPConvoWindow() {
  if (!pConvoDialog.open) pConvoDialog.showModal();
}

function closePConvoWindow() {
  pConvoDialog.close();
}

function pConvoWindowIsOpen() {
  return pConvoDialog.open;
}

/** Stop waiting for the answer (the review is over). */
function cancelParseConvo() {
  if (pConvoController) pConvoController.abort();
  pConvoController = null;
}

/**
 * Enable or disable "See the map". When it's disabled, `note` says why,
 * next to the button. The wording comes from review.js, which owns the
 * rule (and its number), so the two can't drift apart.
 */
function setMapAvailable(available, note = "") {
  pConvoMapButton.disabled = !available;
  pConvoMapNote.textContent = note;
  pConvoMapNote.hidden = available || !note;
}

// ---------------------------------------------------------------------------
// Asking the server
// ---------------------------------------------------------------------------

/** Send `threadToParse` to the server and show the table. Also "Try again". */
async function requestParseConvo() {
  if (pConvoController) pConvoController.abort();    // only one request at a time
  const controller = new AbortController();
  pConvoController = controller;
  showPConvoState("loading");

  try {
    // callModel (callModel.js) returns the parsed reply or throws a
    // ModelCallError whose message is ready to show.
    const data = await callModel(PARSE_CONVO_URL, {
      messages: threadToParse,
      scientist: pConvoScientist,
    }, { signal: controller.signal });
    if (controller !== pConvoController) return;     // replaced by a newer request

    lastPConvoRows = data.rows;
    // `complete` is false when the AI's reply was cut off (app.py,
    // read_json_rows); `!== false` treats a missing field as complete.
    renderPConvoRows(data.rows, { complete: data.complete !== false });
    showPConvoState("table");

  } catch (error) {
    // Ending the review aborts the request on purpose: nothing to show.
    if (error.aborted || controller !== pConvoController) return;

    if (error instanceof ModelCallError) {
      showPConvoProblem(error.message);
    } else {
      // Anything else is a bug in the code above (or in hypotheses.js),
      // not a failed request.
      console.error(error);
      showPConvoProblem(pConvoScientist
        ? "The hypotheses couldn't be shown. The details are in the browser console."
        : "The AI comments couldn't be shown. The details are in the browser console.");
    }

  } finally {
    if (controller === pConvoController) pConvoController = null;
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

pConvoRetryButton.addEventListener("click", () => requestParseConvo());

/*
  Only the knob and Esc close this window, never a click on the dimmed
  backdrop: the window opens while you're still dragging the eraser, so
  letting go of that drag could otherwise land on the backdrop and close
  it before you've seen it.
*/
pConvoCloseButton.addEventListener("click", closePConvoWindow);

// "See the map": announce it; review.js does the switching.
pConvoMapButton.addEventListener("click", () => {
  document.dispatchEvent(new CustomEvent("pconvo-to-map"));
});

/*
  "close" fires however the window closed: the knob, Esc (which <dialog>
  handles by itself), or review.js switching to the map. This file can't
  tell those apart and doesn't need to: it reports the close, and
  review.js, which knows whether it just switched, decides what it means.
*/
pConvoDialog.addEventListener("close", () => {
  document.dispatchEvent(new CustomEvent("pconvo-closed"));
});
