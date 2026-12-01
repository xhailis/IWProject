/*
  chat.js -- the conversation with Noa.

  Responsibilities:
    1. Keep the conversation history (in a plain array, in memory).
    2. Draw messages on the magnetic board, and ask Noa for replies
       (through callModel() from callModel.js, which must load first).
    3. Start over when the board is fully wiped: eraser.js announces that
       with an "endConvo" event, and this file listens for it.
    4. Hand the finished thread on: after saving it, this file announces
       "conversation-saved" (with the thread attached) for anyone who
       wants it -- today, review.js (the conversation window and the map).
    5. startTopicChat(topic): put "Did you know that [topic]... (hint)"
       into the doodle pad. The topic drawers and the map's "talk about
       this?" question both use it, so the wording lives here, once.

  chat.js never talks to eraser.js directly (and vice versa). The eraser
  only knows "the board was wiped end to end"; what that MEANS for the
  conversation is decided here. That keeps each file about one thing, the
  same way settings.js announces "settings-changed" without knowing who
  listens.
*/

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/*
  The conversation, in exactly the shape the backend (and the AI API)
  expects: [{role: "user"|"assistant", content: "..."}].

  Storing it in the API's own format means we never have to translate
  between a "UI message" type and an "API message" type -- we just POST the
  array as-is. Refreshing the page wipes it.

  Note the vocabulary split: the API says user/assistant, the page says
  You/Noa. The mapping lives in exactly one place (addMessage).

  It stays `const` (always the same array) even when a conversation ends:
  endConversation() empties it in place rather than replacing it.
*/
const conversation = [];

/*
  The thread that was on the board when it was last wiped end to end.
  Only the most recent one is kept; the next full wipe replaces it.
  It is also sent along with the "conversation-saved" event (see
  endConversation), which is how review.js gets it.
*/
let lastEndedConversation = null;

/*
  Counts conversations. It goes up every time one ends, and each request
  to Noa remembers the number it started under. If a reply arrives after
  the board was wiped, the numbers no longer match and the reply is
  dropped -- otherwise an answer from the old conversation would appear
  on the fresh board.
*/
let conversationNumber = 1;

// Guards against double-sending while a request is in flight.
let waitingForReply = false;

// The Flask route that returns Noa's next reply.
const CHAT_URL = "/api/chat";

// The line Noa "draws" on an empty board. Drawn by the page only, never
// added to `conversation` -- putting words in the model's mouth would
// quietly change how it behaves on the first real turn.
const GREETING = "Hi! I'm Noa. I will help you explore history by guiding you to form your own 'educated guess' hypotheses about what might have happened. Don't worry if you don't know the facts - that's not the point of this! Just try to build a plausible story. Pick one of the drawers above to get started. Oh and don't forget to turn the top-left flask rainbow!";

// How long after a full wipe before the greeting reappears on the board.
const GREETING_DELAY_MS = 400;

// The hint startTopicChat() puts after "Did you know that [topic]... ".
// It is selected, so your first keystroke replaces it.
const CHAT_HINT = "(try to guess and make up plausible narratives, facts, and insights about this topic - they don't need to be right, just plausible!)";

// ---------------------------------------------------------------------------
// Element references
// ---------------------------------------------------------------------------
// Grabbed once at load rather than re-querying the DOM on every keystroke.

const chatEl = document.getElementById("chat");
const formEl = document.getElementById("chat-form");
const inputEl = document.getElementById("input");
const sendButton = document.getElementById("send-button");

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

/**
 * Draw one message on the board and scroll to it.
 *
 * @param {string} role - "teacher" (you), "student" (Noa), or "error".
 *                        These are also the CSS class names.
 * @param {string} text - the message body.
 * @returns {HTMLElement} the element, so callers can remove or update it.
 *
 * The text goes into a `.stipple` span, which is what gives it the dotted
 * "magnetic ink" look (see style.css).
 */
function addMessage(role, text) {
  const wrapper = document.createElement("div");
  wrapper.className = "message " + role;

  const label = document.createElement("span");
  label.className = "label";
  label.textContent =
    role === "teacher" ? "You" :
    role === "student" ? "Noa" : "Oops";

  const body = document.createElement("span");
  body.className = "stipple";
  /*
    textContent, never innerHTML. The AI's reply is untrusted text; assigning
    it to innerHTML would let a response containing <script> or an onerror
    attribute execute in the page. textContent renders it literally.
  */
  body.textContent = text;

  wrapper.append(label, body);
  chatEl.appendChild(wrapper);

  scrollToBottom();
  return wrapper;
}

/**
 * Add Noa's "thinking" bubble and return it so it can be removed later.
 * innerHTML is fine here: it's a fixed string we wrote, with no outside
 * data in it.
 */
function addThinkingBubble() {
  const wrapper = document.createElement("div");
  wrapper.className = "message student";
  wrapper.innerHTML =
    '<span class="label">Noa</span>' +
    '<span class="thinking"><span></span><span></span><span></span></span>';
  chatEl.appendChild(wrapper);
  scrollToBottom();
  return wrapper;
}

function drawGreeting() {
  addMessage("student", GREETING);
}

function scrollToBottom() {
  // scrollHeight is the full content height; assigning it to scrollTop pins
  // the view to the bottom.
  chatEl.scrollTop = chatEl.scrollHeight;
}

/** Enable/disable the controls so you can't send while Noa is thinking. */
function setWaiting(isWaiting) {
  waitingForReply = isWaiting;
  sendButton.disabled = isWaiting;
  inputEl.disabled = isWaiting;
  if (!isWaiting) inputEl.focus();
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

/**
 * The main flow: show your message, ask the server, show Noa's reply.
 *
 * It's `async` so the network call reads as a straight sequence with
 * `await`, in the same order the steps actually happen.
 */
async function sendMessage() {
  const text = inputEl.value.trim();

  // Nothing to send, or a request is already running.
  if (!text || waitingForReply) return;

  // Which conversation this request belongs to (see conversationNumber).
  const sentDuring = conversationNumber;

  // 1. Show it and record it immediately, so the page feels instant and
  //    the history is right even if the request later fails.
  addMessage("teacher", text);
  conversation.push({ role: "user", content: text });

  inputEl.value = "";
  setWaiting(true);
  const thinkingBubble = addThinkingBubble();

  try {
    // 2. Send the whole conversation. The server is stateless, so the full
    //    history goes over the wire every time -- that's how Noa remembers
    //    what you said three messages ago. callModel() returns the reply
    //    or throws a ModelCallError with a message ready to show.
    const data = await callModel(CHAT_URL, { messages: conversation });

    // 3. Remove the placeholder. (If the eraser already wiped it, remove()
    //    on a detached element simply does nothing.)
    thinkingBubble.remove();

    // The board was wiped while we waited: this reply belongs to a
    // conversation that no longer exists, so drop it.
    if (sentDuring !== conversationNumber) return;

    // 4. Success: show it and remember it as Noa's turn.
    addMessage("student", data.reply);
    conversation.push({ role: "assistant", content: data.reply });

  } catch (error) {
    // Any failure -- the server's own error, or no server at all. The
    // message was already written for people by callModel (or the server).
    thinkingBubble.remove();
    if (sentDuring !== conversationNumber) return;
    addMessage("error", error.message);
    // Roll back the failed turn so a retry doesn't send it twice.
    conversation.pop();

  } finally {
    // `finally` runs on every path, so the controls can never stay stuck.
    setWaiting(false);
  }
}

// ---------------------------------------------------------------------------
// Starting on a topic
// ---------------------------------------------------------------------------

/**
 * Put "Did you know that [topic]... (hint)" into the doodle pad, replacing
 * whatever was there, and select the hint so your first keystroke replaces
 * it. Nothing is sent: you finish the sentence and press Send.
 *
 * Called by the drawers (drawers.js) and by the map's question
 * (review.js). One function for both, so a change to the wording or the
 * selection happens in one place.
 *
 * Callers close their windows first: while a modal <dialog> is open,
 * focus() on anything outside it doesn't stick.
 */
function startTopicChat(topic) {
  const opening = `So, about ${topic}... `;
  inputEl.value = opening + CHAT_HINT;
  inputEl.focus();
  // Select from the end of the opening to the end of the hint.
  inputEl.setSelectionRange(opening.length, opening.length + CHAT_HINT.length);
}

// ---------------------------------------------------------------------------
// Ending a conversation
// ---------------------------------------------------------------------------

/**
 * Runs when eraser.js reports the board was wiped end to end.
 *
 * Partial wipes never reach this function: they only hide messages
 * visually, and Noa keeps remembering them.
 */
function endConversation() {
  // Keep a copy of the finished thread. slice() copies the array, because
  // the very next line empties the original.
  lastEndedConversation = conversation.slice();
  conversation.length = 0;          // empty the same array in place
  conversationNumber += 1;          // any reply still on its way gets dropped

  // The eraser has already cleared the board; make sure nothing is left
  // (e.g. a thinking bubble drawn a split second later), then let Noa
  // "draw" the opening line again on the fresh board.
  chatEl.replaceChildren();
  setTimeout(drawGreeting, GREETING_DELAY_MS);

  /*
    Announce the saved thread. Why a second event instead of having
    review.js listen to "endConvo" too? Two listeners on the same event
    run in the order they were added -- i.e. in <script> order -- so the
    review could start before this function had saved anything. Firing
    "conversation-saved" from HERE, after the save, makes the order part
    of the design rather than an accident of the HTML. The thread rides in
    event.detail, so listeners don't have to reach into this file's
    variables.
  */
  document.dispatchEvent(new CustomEvent("conversation-saved", {
    detail: { thread: lastEndedConversation },
  }));
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/*
  Listening on the form's submit event rather than the button's click covers
  both ways of submitting at once (clicking the stylus, and the browser's
  built-in Enter-submits behaviour). preventDefault stops the page reloading.
*/
formEl.addEventListener("submit", (event) => {
  event.preventDefault();
  sendMessage();
});

/*
  A <textarea> inserts a newline on Enter instead of submitting, so we wire
  that up by hand: Enter sends, Shift+Enter keeps its normal meaning.
*/
inputEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    sendMessage();
  }
});

// eraser.js dispatches this on `document` when the board is wiped end to end.
document.addEventListener("endConvo", endConversation);

// ---------------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------------

drawGreeting();
