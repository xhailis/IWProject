/*
  callModel.js -- the one way the browser asks for something from the AI.

  The browser never talks to the model itself: the API key lives on the
  server. It POSTs to a Flask route, app.py calls the model, and the
  route answers with JSON. Every such request goes through callModel(),
  so the rules of that exchange live here, once:

    - send the body as JSON,
    - treat an HTTP error status as a failure (fetch doesn't),
    - read the server's {"error": "..."} message,
    - turn "no response at all" and "cancelled" into errors too.

  Callers (chat.js, subgraph.js) get either the parsed reply or a thrown
  ModelCallError with a message ready to show on screen, so each of them
  is left with only its own job: what to send, and what to draw.

  Loaded as a classic script before both of them, so callModel and
  ModelCallError are globals, the same way openSettings() is.
*/

// Shown when there was never a response to read.
const SERVER_UNREACHABLE_MESSAGE = "Could not reach the server. Is it still running?";

// Shown when the server reported a failure without saying why.
const UNKNOWN_FAILURE_MESSAGE = "Something went wrong.";

/**
 * The error callModel throws. A subclass of Error (rather than a plain
 * Error with extra properties tacked on) so it is recognisable: its name
 * shows in the console, and `instanceof ModelCallError` tells it apart
 * from a bug elsewhere if a caller ever needs to.
 *
 *   message : a sentence fit to show the user
 *   status  : the HTTP status code, or null if no response arrived
 *   aborted : true if the caller cancelled the request on purpose
 */
class ModelCallError extends Error {
  constructor(message, { status = null, aborted = false } = {}) {
    super(message);
    this.name = "ModelCallError";
    this.status = status;
    this.aborted = aborted;
  }
}

/**
 * POST `body` as JSON to `url` and return the server's JSON reply.
 *
 * @param {string} url            - the Flask route, e.g. "/api/chat"
 * @param {object} body           - sent as the JSON request body
 * @param {object} [options]
 * @param {AbortSignal} [options.signal] - from an AbortController, to cancel
 * @returns {Promise<object>} the parsed reply, when the status is 2xx
 * @throws {ModelCallError} on every kind of failure
 */
async function callModel(url, body, { signal } = {}) {
  // --- 1. Send ---------------------------------------------------------------
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,                       // undefined is fine: then it can't be cancelled
    });
  } catch (error) {
    // fetch() itself only rejects when no response arrived at all: the
    // server is down, the connection dropped, or the caller aborted.
    if (error.name === "AbortError") {
      throw new ModelCallError("The request was cancelled.", { aborted: true });
    }
    throw new ModelCallError(SERVER_UNREACHABLE_MESSAGE);
  }

  // --- 2. Read ---------------------------------------------------------------
  // Reading the body can fail too: the server may have answered with
  // something that isn't JSON (e.g. an HTML crash page), or the caller
  // may abort while the body is still arriving.
  let data;
  try {
    data = await response.json();
  } catch (error) {
    if (error.name === "AbortError") {
      throw new ModelCallError("The request was cancelled.", { aborted: true });
    }
    data = null;
  }

  // --- 3. Judge ---------------------------------------------------------------
  /*
    fetch resolves successfully for ANY HTTP response, 500s included -- the
    single most common fetch gotcha. So the status is checked here, and
    the server's own explanation (app.py always sends {"error": "..."}) is
    used when there is one.
  */
  if (!response.ok) {
    throw new ModelCallError((data && data.error) || UNKNOWN_FAILURE_MESSAGE, {
      status: response.status,
    });
  }
  if (data === null) {
    throw new ModelCallError("The server's answer couldn't be read.", {
      status: response.status,
    });
  }
  return data;
}
