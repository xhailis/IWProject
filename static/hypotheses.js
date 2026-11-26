/*
  hypotheses.js -- the rows of the "Evaluating Hypotheses" table (the
  conversation window in Scientist Mode).

  Each row is one claim you made, as the AI rewrote it, with:
    - Verify: a book with a "?" on its cover, in a random old-book colour.
      Clicking it opens the Verify window (verify.js) for that hypothesis:
      onVerifyClicked() announces "verify-requested", and review.js swaps
      the windows. Once that hypothesis has both its answers, verify.js
      announces "verify-done" and the book gets a little red ribbon.
    - Still true?: a pencil tickbox, empty to start. Ticking is pure
      HTML + CSS (a real checkbox; hypotheses.css draws it), so nothing
      here keeps track of it.

  Only the rows live here. The window around them -- asking the server,
  "reading...", problems, switching modes, the map button -- is
  parseConvo.js, which calls renderHypothesisRows() with the server's
  answer. This file calls nothing in parseConvo.js, so the dependency only
  points one way (parseConvo.js -> hypotheses.js). That's why it loads
  before parseConvo.js. It talks to verify.js only through events.
*/

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/*
  The book covers: old cloth-bound colours. All are dark enough for the
  white "?" (at least 4.2:1; the "?" is large bold text, which needs 3:1).
  Here and not in the CSS because this is the file that picks one: one
  list, one pick, nothing to keep in sync. The pick reaches the CSS as the
  --book variable on each button.
*/
const BOOK_COLOURS = [
  "#7b2d26",   // oxblood
  "#1f3a5f",   // navy
  "#2f5d3a",   // forest green
  "#9c7420",   // mustard
  "#1f6267",   // teal
  "#5b2f57",   // plum
  "#9a4a22",   // rust
  "#5c6526",   // olive
  "#3e5170",   // slate blue
  "#5a3a22",   // chocolate
];

/*
  The pencil drawings for the tickbox, in a 34 x 34 box.
  The box is drawn in one go, with wobbly sides and corners that don't
  quite meet; then two of its sides get a lighter second pass, the way a
  quick pencil box usually does. The tick is a short down-stroke and a long
  flick up, out past the top of the box.
*/
const TICK_BOX = "M8.4 9.7 C12.9 8.6 18.8 9.4 25.5 8.3 C26 13.6 24.8 19.9 25.8 25.7 C19.5 26.3 13.3 25 7.5 26 C8 20.3 7 14.1 7.7 7.7";
const TICK_BOX_AGAIN = "M7.2 9.2 C13.4 9.7 19.3 8.5 26.1 9.3 M25.1 8.8 C25.6 15.1 25.7 20.5 25.2 26.4";
const TICK_MARK = "M10.2 16.6 C11.9 18.3 13.4 20.4 14.8 22.8 C18.1 15.7 22.7 8.5 31.4 1.6";

// ---------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------

const hypothesisRows = document.getElementById("hypothesis-rows");

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

/**
 * A Verify book was clicked: ask for the Verify window (review.js swaps
 * it in for this one; verify.js fills it).
 * The book itself goes along: verify.js remembers each hypothesis' questions
 * by its book, and hands it back in "verify-done" for the ribbon.
 */
function onVerifyClicked(book, hypothesis, colour) {
  document.dispatchEvent(new CustomEvent("verify-requested", {
    detail: { book, hypothesis, colour },
  }));
}

// ---------------------------------------------------------------------------
// The rows
// ---------------------------------------------------------------------------

/**
 * Fill the table with the server's rows: [{hypothesis}, ...].
 * `complete` is false when the AI ran out of room part-way.
 *
 * Called once per answer, so the book colours are picked once per table:
 * going to the map and back doesn't redraw anything, so the colours (and
 * your ticks) stay put. "Try again" is a new answer, so a new table.
 */
function renderHypothesisRows(rows, { complete = true } = {}) {
  if (rows.length === 0) {
    // Valid answer: there were no hypotheses to find.
    hypothesisRows.replaceChildren(hypothesisNoteRow("pconvo-empty", "No hypotheses to test in this conversation."));
    return;
  }

  // Each book's colour is picked with the one above it ruled out, so two
  // books next to each other are never the same colour.
  let colourAbove = null;
  hypothesisRows.replaceChildren(...rows.map((row) => {
    colourAbove = pickBookColour(colourAbove);
    return hypothesisRow(row.hypothesis, colourAbove);
  }));

  // Same idea as the AI comments' note: a missing end shouldn't look deliberate.
  if (!complete) {
    hypothesisRows.append(hypothesisNoteRow("pconvo-cutoff", "AI hit its limits here and could not extract hypotheses from the whole of the conversation."));
  }
}

/** A random book colour, never `avoid` (the colour of the book above). */
function pickBookColour(avoid) {
  const choices = BOOK_COLOURS.filter((colour) => colour !== avoid);
  return choices[Math.floor(Math.random() * choices.length)];
}

/**
 * One table row: the hypothesis, its book, its tickbox.
 *
 * The hypothesis is the AI's text, so it only ever goes in as text
 * (textContent, setAttribute), never as HTML. The one innerHTML below
 * only holds this file's own drawing.
 */
function hypothesisRow(hypothesis, colour) {
  const row = document.createElement("tr");

  // 1. The hypothesis, in the AI's purple (hypotheses.css).
  const text = document.createElement("td");
  text.className = "hyp-text";
  text.textContent = hypothesis;

  // 2. Verify: the book. Its name says what it would verify, for screen
  //    readers; no tooltip (by decision, like the flasks and the slinky).
  const verify = document.createElement("td");
  verify.className = "hyp-verify";
  const book = document.createElement("button");
  book.type = "button";
  book.className = "verify-book";
  book.setAttribute("aria-label", `Verify: ${hypothesis}`);
  book.style.setProperty("--book", colour);          // the cover colour, used by the CSS
  const cover = document.createElement("span");
  cover.className = "book-cover";
  cover.setAttribute("aria-hidden", "true");         // the name above already says it
  cover.textContent = "?";
  book.append(cover);
  book.addEventListener("click", () => onVerifyClicked(book, hypothesis, colour));
  verify.append(book);

  // 3. Still true?: a real checkbox, hidden but still there for the
  //    keyboard and screen readers, followed by its pencil drawing. The
  //    <label> around both makes a click on the drawing tick the box.
  const stillTrue = document.createElement("td");
  stillTrue.className = "hyp-true";
  const label = document.createElement("label");
  label.className = "still-true";
  label.innerHTML =
    '<input type="checkbox" class="visually-hidden">' +
    '<svg viewBox="0 0 34 34" aria-hidden="true">' +
      `<path class="tick-box" d="${TICK_BOX}"/>` +
      `<path class="tick-box-again" d="${TICK_BOX_AGAIN}"/>` +
      // pathLength="1": the CSS can treat the tick as 1 unit long, to draw it in.
      `<path class="tick-mark" pathLength="1" d="${TICK_MARK}"/>` +
    '</svg>';
  label.querySelector("input").setAttribute("aria-label", `Still true: ${hypothesis}`);
  stillTrue.append(label);

  row.append(text, verify, stillTrue);
  return row;
}

/**
 * A one-line row across all three columns, for a short note in the table.
 * The same as noteRow() in parseConvo.js but for three columns. Its own
 * copy, so this file never has to call back into parseConvo.js.
 */
function hypothesisNoteRow(className, text) {
  const row = document.createElement("tr");
  const cell = document.createElement("td");
  cell.colSpan = 3;
  cell.className = className;
  cell.textContent = text;
  row.append(cell);
  return row;
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

// A hypothesis has both its answers (verify.js): its book gets a ribbon
// (hypotheses.css). Here, so only this file changes the table's rows.
document.addEventListener("verify-done", (event) => {
  event.detail.book.classList.add("is-verified");
});
