/*
  factcheck.js -- the "AI comments" window.

  It knows how to do one thing: ask POST /api/factcheck about a thread and
  show the answer as a table -- what was said, and an AI's comment on it.
  No right or wrong: every row is just a citation and a comment.

  (It started out as a fact check with corrections and a green "Right!";
  the file, ids, route and function names kept the old "fact" wording.)

  It does NOT decide when that happens, or what the "See the map" button
  leads to. review.js does: it calls the functions below, and listens for
  the two events this file fires:
    "factcheck-to-map"  the "See the map" button was clicked
    "factcheck-closed"  this window closed (for any reason, a switch too)
  subgraph.js has the same shape for the map window.

  Loaded after callModel.js (it uses callModel) and before review.js.
*/

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const FACTCHECK_URL = "/api/factcheck";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/*
  The latest comments, exactly as the server sent them:
    [{said, comment}]   every row has both (the server drops any without)
  Kept for later features (like lastSubgraph); nothing else reads it yet.
*/
let lastFactCheck = null;

// The thread being checked, so "Try again" can resend it.
let threadToCheck = null;

// The request in flight, if any (see mapController in subgraph.js).
let factController = null;

// ---------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------

const factDialog = document.getElementById("factcheck-dialog");
const factCloseButton = document.getElementById("factcheck-close");
const factLoading = document.getElementById("factcheck-loading");
const factProblem = document.getElementById("factcheck-problem");
const factProblemText = document.getElementById("factcheck-problem-text");
const factRetryButton = document.getElementById("factcheck-retry");
const factResult = document.getElementById("factcheck-result");
const factRows = document.getElementById("factcheck-rows");
const factMapButton = document.getElementById("factcheck-to-map");
const factMapNote = document.getElementById("factcheck-map-note");

// ---------------------------------------------------------------------------
// The window's states
// ---------------------------------------------------------------------------

/* "loading", "problem" or "table": one function, so two never show at once. */
function showFactState(state) {
  factLoading.hidden = state !== "loading";
  factProblem.hidden = state !== "problem";
  factResult.hidden = state !== "table";
}

function showFactProblem(message) {
  factProblemText.textContent = message;     // textContent: it may come from the server
  showFactState("problem");
}

/**
 * Fill the table: one row per citation.
 * Everything goes in with textContent -- the citations are the AI's text,
 * and the AI's text is never trusted as HTML.
 */
function renderFactRows(rows, { complete = true } = {}) {
  if (rows.length === 0) {
    // Valid answer: the AI found nothing to comment on.
    factRows.replaceChildren(noteRow("fact-empty", "The AI had no comments on this conversation."));
    return;
  }

  factRows.replaceChildren(...rows.map((fact) => {
    const row = document.createElement("tr");

    const said = document.createElement("td");
    said.className = "fact-said";             // CSS adds the quotation marks
    said.textContent = fact.said;

    // The AI's comment. Every row is written the same way (purple ink,
    // factcheck.css): there's no verdict to colour.
    const comment = document.createElement("td");
    comment.className = "fact-comment";
    comment.textContent = fact.comment;

    row.append(said, comment);
    return row;
  }));

  // The AI ran out of room part-way (the server could only read the rows
  // before that point): say so, so a missing end doesn't look deliberate.
  if (!complete) {
    factRows.append(noteRow("fact-cutoff", "The AI ran out of room here, so the end of the conversation has no comments."));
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

/** Start checking a thread. The window doesn't have to be open. */
function startFactCheck(thread) {
  threadToCheck = thread;
  requestFactCheck();
}

function openFactWindow() {
  if (!factDialog.open) factDialog.showModal();
}

function closeFactWindow() {
  factDialog.close();
}

function factWindowIsOpen() {
  return factDialog.open;
}

/** Stop waiting for the comments (the review is over). */
function cancelFactCheck() {
  if (factController) factController.abort();
  factController = null;
}

/**
 * Enable or disable "See the map". When it's disabled, `note` says why,
 * next to the button. The wording comes from review.js, which owns the
 * rule (and its number), so the two can't drift apart.
 */
function setMapAvailable(available, note = "") {
  factMapButton.disabled = !available;
  factMapNote.textContent = note;
  factMapNote.hidden = available || !note;
}

// ---------------------------------------------------------------------------
// Asking the server
// ---------------------------------------------------------------------------

/** Send `threadToCheck` to the server and show the table. Also "Try again". */
async function requestFactCheck() {
  if (factController) factController.abort();       // only one request at a time
  const controller = new AbortController();
  factController = controller;
  showFactState("loading");

  try {
    // callModel (callModel.js) returns the parsed reply or throws a
    // ModelCallError whose message is ready to show.
    const data = await callModel(FACTCHECK_URL, { messages: threadToCheck }, {
      signal: controller.signal,
    });
    if (controller !== factController) return;      // replaced by a newer request

    lastFactCheck = data.rows;
    // `complete` is false when the AI's reply was cut off (app.py,
    // parse_fact_rows); `!== false` treats a missing field as complete.
    renderFactRows(data.rows, { complete: data.complete !== false });
    showFactState("table");

  } catch (error) {
    // Ending the review aborts the request on purpose: nothing to show.
    if (error.aborted || controller !== factController) return;

    if (error instanceof ModelCallError) {
      showFactProblem(error.message);
    } else {
      // Anything else is a bug in the code above, not a failed request.
      console.error(error);
      showFactProblem("The AI comments couldn't be shown. The details are in the browser console.");
    }

  } finally {
    if (controller === factController) factController = null;
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

factRetryButton.addEventListener("click", () => requestFactCheck());

/*
  Only the knob and Esc close this window, never a click on the dimmed
  backdrop: the window opens while you're still dragging the eraser, so
  letting go of that drag could otherwise land on the backdrop and close
  it before you've seen it.
*/
factCloseButton.addEventListener("click", closeFactWindow);

// "See the map": announce it; review.js does the switching.
factMapButton.addEventListener("click", () => {
  document.dispatchEvent(new CustomEvent("factcheck-to-map"));
});

/*
  "close" fires however the window closed: the knob, Esc (which <dialog>
  handles by itself), or review.js switching to the map. This file can't
  tell those apart and doesn't need to: it reports the close, and
  review.js, which knows whether it just switched, decides what it means.
*/
factDialog.addEventListener("close", () => {
  document.dispatchEvent(new CustomEvent("factcheck-closed"));
});
