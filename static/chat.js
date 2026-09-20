/*
  chat.js -- everything the browser does.

  Two responsibilities:
    1. Keep the conversation history (in a plain array, in memory).
    2. Draw messages and talk to Flask.

  There is no framework and no state library because the entire state of
  this app is one array and one boolean. Reaching for anything more would
  add concepts without removing work.
*/

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/*
  The conversation, in exactly the shape the backend (and the OpenAI API)
  expects: [{role: "user"|"assistant", content: "..."}].

  Storing it in the API's own format means we never have to translate
  between a "UI message" type and an "API message" type -- we just POST the
  array as-is. Because it's an ordinary variable, refreshing the page wipes
  it, which is the intended behaviour for now.

  Note the vocabulary split: the API calls them user/assistant, the UI calls
  them Teacher/Student. The mapping lives in exactly one place (addMessage).
*/
const conversation = [];

// Guards against double-sending while a request is in flight.
let waitingForReply = false;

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
 * Append one message bubble to the chat and scroll to it.
 *
 * @param {string} role - "teacher", "student", or "error" (CSS class names).
 * @param {string} text - the message body.
 * @returns {HTMLElement} the element, so callers can remove or update it.
 *
 * Returning the element is what makes the typing indicator simple: we add a
 * placeholder bubble, hold on to the reference, and swap its contents when
 * the real answer arrives -- no id lookups, no searching the DOM.
 */
function addMessage(role, text) {
  const wrapper = document.createElement("div");
  wrapper.className = "message " + role;

  const label = document.createElement("span");
  label.className = "label";
  label.textContent =
    role === "teacher" ? "Teacher (you)" :
    role === "student" ? "Student" : "Error";

  const body = document.createElement("div");
  /*
    textContent, never innerHTML. The AI's reply is untrusted text; assigning
    it to innerHTML would let a response containing <script> or an onerror
    attribute execute in the page. textContent renders it literally.
  */
  body.textContent = text;

  wrapper.appendChild(label);
  wrapper.appendChild(body);
  chatEl.appendChild(wrapper);

  scrollToBottom();
  return wrapper;
}

/**
 * Add the animated "..." bubble and return it so it can be replaced later.
 * This one does use innerHTML, but with a fixed literal string we wrote --
 * no external data is involved, so there is nothing to inject.
 */
function addThinkingBubble() {
  const wrapper = document.createElement("div");
  wrapper.className = "message student";
  wrapper.innerHTML =
    '<span class="label">Student</span>' +
    '<div class="thinking"><span></span><span></span><span></span></div>';
  chatEl.appendChild(wrapper);
  scrollToBottom();
  return wrapper;
}

function scrollToBottom() {
  // scrollHeight is the full content height; assigning it to scrollTop pins
  // the view to the bottom.
  chatEl.scrollTop = chatEl.scrollHeight;
}

/** Enable/disable the controls so you can't send while the student thinks. */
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
 * The main flow: show the teacher's message, ask the server, show the reply.
 *
 * It's declared `async` so the network call can be written as a straight
 * sequence with `await` instead of a chain of .then() callbacks -- the code
 * then reads in the same order the steps actually happen.
 */
async function sendMessage() {
  const text = inputEl.value.trim();

  // Nothing to send, or a request is already running.
  if (!text || waitingForReply) return;

  // 1. Show it and record it immediately, so the UI feels instant and the
  //    history is correct even if the request later fails.
  addMessage("teacher", text);
  conversation.push({ role: "user", content: text });

  inputEl.value = "";
  setWaiting(true);
  const thinkingBubble = addThinkingBubble();

  try {
    // 2. POST the whole conversation. The server is stateless, so the full
    //    history goes over the wire every time -- that is what lets the
    //    student remember what you taught it three messages ago.
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: conversation }),
    });

    const data = await response.json();

    // 3. Remove the placeholder before drawing the outcome.
    thinkingBubble.remove();

    /*
      fetch only rejects on a network-level failure; an HTTP 500 still
      resolves successfully. So we have to check response.ok ourselves --
      this is the single most common gotcha with fetch.
    */
    if (!response.ok) {
      addMessage("error", data.error || "Something went wrong.");
      // The failed turn is rolled back so the next attempt doesn't send the
      // same question twice in the history.
      conversation.pop();
      return;
    }

    // 4. Success: show it and remember it as the assistant's turn.
    addMessage("student", data.reply);
    conversation.push({ role: "assistant", content: data.reply });

  } catch (error) {
    // Reached when the server is down or the connection dropped -- i.e.
    // there was never a response to inspect.
    thinkingBubble.remove();
    addMessage("error", "Could not reach the server. Is it still running?");
    conversation.pop();

  } finally {
    // `finally` runs on every path, so the UI can never get stuck disabled.
    setWaiting(false);
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/*
  Listening on the form's submit event rather than the button's click covers
  both ways of submitting at once (clicking Send, and the browser's built-in
  Enter-submits behaviour). preventDefault stops the page from reloading.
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

// A greeting drawn purely in the UI. It is deliberately NOT pushed into
// `conversation`, because the AI didn't write it -- putting words in the
// model's mouth would quietly change how it behaves on the first real turn.
addMessage("student", "Hi! I'm your student. What are we learning today?");
