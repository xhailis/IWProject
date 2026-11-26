/*
  verify.js -- the Verify window (Scientist Mode).

  Clicking a hypothesis' book (hypotheses.js) opens this window in place of
  the "Evaluating Hypotheses" window. You get two questions to try to
  debunk that hypothesis, answered by an AI that only answers exactly what
  was asked (POST /api/verify). It looks like an encyclopedia: you write on
  an index card, and each question gets a page of the open book.

  The rules it keeps (all by decision):
    - Two answered questions per hypothesis. A refused question doesn't
      count: it stays on its page crossed out, with the reason, and your
      next question takes its place.
    - The questions and answers are remembered per hypothesis until the
      review ends, so reopening a book shows them (and the limit holds).
    - The index card disappears once both answers are in.
    - If asking fails, the page says so with "Try again"; that question
      isn't used up.
    - Only the X closes the window: no Esc, no click outside.

  Who does what:
    - review.js swaps the windows: it calls openVerifyWindow() when a book
      fires "verify-requested", and closeVerifyWindow() when this file
      fires "verify-back" (the X). It also ends everything with
      cancelVerify() when the review is over.
    - This file fires "verify-back" (the X), "verify-closed" (the window
      closed) and "verify-done" (a hypothesis got both its answers; with
      the book, so hypotheses.js can put a ribbon on it).
  It never calls hypotheses.js or review.js.

  Loaded after callModel.js (it uses callModel) and before review.js.
*/

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const VERIFY_URL = "/api/verify";

// Answered questions per hypothesis (by decision). Also the number of pages.
const QUESTIONS_PER_HYPOTHESIS = 2;

// The longest question (by decision). app.py has the same number
// (VERIFY_MAX_QUESTION_CHARS there must match); the textarea's maxlength
// in index.html is set from it below, so it's written down only twice.
const VERIFY_MAX_QUESTION_CHARS = 500;

// How long the riffle takes: the last leaf's delay + its turn in
// verify.css (.21s + .42s), plus a little.
const RIFFLE_MS = 700;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/*
  Every hypothesis' questions and answers, tied to its book button (by
  decision). A WeakMap holds an entry only as long as its key exists, so
  when a new table is drawn (a new review, or "Try again"), the old buttons
  are gone and their entries go with them: no clean-up code needed.

  An entry: { hypothesis, colour, pages: [page, page] }
  A page:   null (nothing asked yet), or
            { question, status, text }
              status "waiting"  -- asked, no answer yet
                     "answered" -- text = the answer
                     "refused"  -- text = the AI's reason
                     "failed"   -- text = what went wrong
*/
const verifyMemory = new WeakMap();

// The book whose entry the window is showing (null while it's closed).
let shownBook = null;

// True while the leaves are turning: the page being asked waits for them
// before it shows "Looking it up..." or the answer.
let riffling = false;

// The requests in flight, so the end of the review can stop them all.
const verifyControllers = new Set();

// ---------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------

const verifyDialog = document.getElementById("verify-dialog");
const verifyHypothesis = document.getElementById("verify-hypothesis");
const verifyCloseButton = document.getElementById("verify-close");
const verifyCard = document.getElementById("verify-card");
const verifyInput = document.getElementById("verify-input");
const verifyAskButton = document.getElementById("verify-ask");
const verifySpread = document.getElementById("verify-spread");
const verifyPages = [document.getElementById("verify-page-1"), document.getElementById("verify-page-2")];

verifyInput.maxLength = VERIFY_MAX_QUESTION_CHARS;

// ---------------------------------------------------------------------------
// Reading an entry
// ---------------------------------------------------------------------------

function answeredCount(entry) {
  return entry.pages.filter((page) => page && page.status === "answered").length;
}

/** The page the next question goes on: the first without an answer (-1: none left). */
function nextPageIndex(entry) {
  return entry.pages.findIndex((page) => !page || page.status !== "answered");
}

function isWaiting(entry) {
  return entry.pages.some((page) => page && page.status === "waiting");
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

/*
  The pages are drawn from the entry, one at a time, whenever that page's
  state changes (and both when the window opens). Everything that came from
  you or the AI goes in with textContent, never as HTML.
*/
function drawPage(index) {
  const pageEl = verifyPages[index];
  const page = verifyMemory.get(shownBook).pages[index];

  if (!page) {
    // Nothing asked yet: a faint "Q." on a blank line, faint answer lines.
    pageEl.innerHTML = '<div class="entry-empty"><p class="q-line">Q.</p><div class="a-lines"></div></div>';
    return;
  }

  const question = document.createElement("p");
  question.className = "entry-q";
  question.textContent = "Q. " + page.question;
  pageEl.replaceChildren(question);

  if (page.status === "waiting") {
    // During the riffle the question stands alone; after it, this note.
    if (!riffling) pageEl.append(paragraph("entry-wait", "Looking it up…"));
  } else if (page.status === "answered") {
    pageEl.append(paragraph("entry-a", page.text));          // drop cap: verify.css
  } else if (page.status === "refused") {
    question.classList.add("is-refused");                    // crossed out
    pageEl.append(paragraph("entry-refusal", page.text));
  } else if (page.status === "failed") {
    const problem = document.createElement("div");
    problem.className = "entry-problem";
    problem.setAttribute("role", "alert");
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "block-button";
    retry.textContent = "Try again";
    retry.addEventListener("click", () => askQuestion(shownBook, index, page.question));
    problem.append(paragraph("", page.text), retry);
    pageEl.append(problem);
  }
}

function paragraph(className, text) {
  const p = document.createElement("p");
  if (className) p.className = className;
  p.textContent = text;
  return p;
}

/*
  The index card: gone once both answers are in (by decision); locked
  while an answer is on its way, so the same page can't be asked twice.
*/
function drawCard() {
  const entry = verifyMemory.get(shownBook);
  verifyCard.hidden = answeredCount(entry) >= QUESTIONS_PER_HYPOTHESIS;
  const locked = isWaiting(entry);
  verifyInput.disabled = locked;
  verifyAskButton.disabled = locked;
}

/**
 * The card grows from two lines (its CSS height) up to its CSS max-height,
 * as you write. Only while the window is open: a closed <dialog> isn't
 * laid out, so scrollHeight would be 0 and squash the card to nothing.
 */
function growCard() {
  verifyInput.style.height = "";
  if (verifyDialog.open) verifyInput.style.height = verifyInput.scrollHeight + "px";
}

/** Put the keyboard where you'd want it: the card, or the X when it's gone. */
function focusVerify() {
  if (!verifyCard.hidden && !verifyInput.disabled) verifyInput.focus();
  else verifyCloseButton.focus();
}

/*
  One quick riffle of leaves over the open book (by decision). Resolves
  when it's over. If the CSS hides the leaves (reduced motion, or narrow
  screens where the pages are stacked), it resolves at once: that rule
  lives in verify.css only.

  While it runs, a waiting page shows only its question; when it ends,
  the waiting pages of whichever book is shown get their "Looking it
  up..." (the window may have been closed or switched in between).
*/
function riffle() {
  const leaves = document.createElement("div");
  leaves.className = "riffle";
  leaves.setAttribute("aria-hidden", "true");
  leaves.innerHTML = '<span class="leaf"></span><span class="leaf"></span><span class="leaf"></span><span class="leaf"></span>';
  verifySpread.append(leaves);
  if (getComputedStyle(leaves).display === "none") {
    leaves.remove();
    return Promise.resolve();
  }
  riffling = true;
  return new Promise((resolve) => setTimeout(() => {
    leaves.remove();
    riffling = false;
    if (shownBook) {
      verifyMemory.get(shownBook).pages.forEach((page, index) => {
        if (page && page.status === "waiting") drawPage(index);
      });
    }
    resolve();
  }, RIFFLE_MS));
}

// ---------------------------------------------------------------------------
// Asking
// ---------------------------------------------------------------------------

/**
 * Ask `question` about `book`'s hypothesis, for page `index`.
 * The answer is stored in the entry whatever happens to the window: if
 * you close it (or open another book) while waiting, it's there when you
 * come back.
 */
async function askQuestion(book, index, question) {
  const entry = verifyMemory.get(book);
  entry.pages[index] = { question, status: "waiting", text: "" };

  let riffleDone = Promise.resolve();
  if (book === shownBook) {
    drawCard();
    riffleDone = riffle();   // sets `riffling` first, so...
    drawPage(index);         // ...the question is drawn alone during it
  }

  const controller = new AbortController();
  verifyControllers.add(controller);
  try {
    // callModel (callModel.js) returns the parsed reply or throws a
    // ModelCallError whose message is ready to show.
    const data = await callModel(VERIFY_URL, { hypothesis: entry.hypothesis, question }, {
      signal: controller.signal,
    });
    entry.pages[index] = { question, status: data.refused ? "refused" : "answered", text: data.answer };
  } catch (error) {
    if (error.aborted) return;           // the review ended: nothing to show
    if (!(error instanceof ModelCallError)) console.error(error);   // a bug, not a failed request
    entry.pages[index] = {
      question,
      status: "failed",
      text: error instanceof ModelCallError ? error.message : "The answer couldn't be shown. The details are in the browser console.",
    };
  } finally {
    verifyControllers.delete(controller);
  }

  // Shown? Draw the page (after the riffle, if it's still going) and the card.
  if (book === shownBook) {
    await riffleDone;
    if (book === shownBook) {
      drawPage(index);
      drawCard();
      focusVerify();
    }
  }

  // Both answers in: tell the page (hypotheses.js puts a ribbon on the book).
  if (entry.pages[index].status === "answered" && answeredCount(entry) === QUESTIONS_PER_HYPOTHESIS) {
    document.dispatchEvent(new CustomEvent("verify-done", { detail: { book } }));
  }
}

/** The card was sent: the question goes on the next free page. */
function askFromCard() {
  const entry = verifyMemory.get(shownBook);
  const question = verifyInput.value.trim();
  const index = nextPageIndex(entry);
  if (!question || index === -1 || isWaiting(entry)) return;
  verifyInput.value = "";
  growCard();
  askQuestion(shownBook, index, question);
}

// ---------------------------------------------------------------------------
// What review.js calls
// ---------------------------------------------------------------------------

/**
 * Open the window for a book's hypothesis (the detail of a
 * "verify-requested" event: {book, hypothesis, colour}). The first time a
 * book is opened, its entry is made; after that, it's remembered.
 */
function openVerifyWindow({ book, hypothesis, colour }) {
  if (!verifyMemory.has(book)) {
    verifyMemory.set(book, { hypothesis, colour, pages: Array(QUESTIONS_PER_HYPOTHESIS).fill(null) });
  }
  const entry = verifyMemory.get(book);
  shownBook = book;
  verifyHypothesis.textContent = entry.hypothesis;           // the quotes come from the CSS
  verifyDialog.style.setProperty("--book", entry.colour);   // the cover takes the book's colour
  verifyInput.value = "";
  growCard();
  verifyPages.forEach((_, index) => drawPage(index));
  drawCard();
  if (!verifyDialog.open) verifyDialog.showModal();
  focusVerify();
}

function closeVerifyWindow() {
  verifyDialog.close();
}

function verifyWindowIsOpen() {
  return verifyDialog.open;
}

/** Stop waiting for every answer (the review is over). */
function cancelVerify() {
  for (const controller of verifyControllers) controller.abort();
  verifyControllers.clear();
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

verifyCard.addEventListener("submit", (event) => {
  event.preventDefault();
  askFromCard();
});

// Enter looks it up, Shift+Enter starts a new line (like Noa's doodle pad).
// isComposing: Enter that confirms an accented letter or a character in an
// input method shouldn't send.
verifyInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    askFromCard();
  }
});
verifyInput.addEventListener("input", growCard);

// The X: announce it; review.js swaps back to the table.
verifyCloseButton.addEventListener("click", () => {
  document.dispatchEvent(new CustomEvent("verify-back"));
});

/*
  Only the X closes this window (by decision). closedby="none" in the
  markup already says "no Esc, no click outside" where browsers know it;
  these two cover the ones that don't yet. (A click on the backdrop never
  closes a <dialog> by itself.)
*/
verifyDialog.addEventListener("cancel", (event) => event.preventDefault());
verifyDialog.addEventListener("keydown", (event) => {
  if (event.key === "Escape") event.preventDefault();
});

// Report the close (review.js decides whether the review is over).
verifyDialog.addEventListener("close", () => {
  shownBook = null;
  document.dispatchEvent(new CustomEvent("verify-closed"));
});
