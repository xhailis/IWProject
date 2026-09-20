"""
app.py -- the entire backend for the AI-student learning app.

The whole server is one file on purpose. It only has three jobs:

  1. Serve the single HTML page.
  2. Accept a conversation from the browser.
  3. Forward that conversation (plus the student system prompt) to the
     Princeton AI Sandbox and hand the reply back to the browser.

Anything more structured than this (blueprints, service classes, a models
layer) would be more scaffolding than logic, so we don't do it.
"""

import os

from flask import Flask, jsonify, render_template, request
from openai import AzureOpenAI

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
# These are module-level constants rather than a config file or class because
# there are only four of them and you will want to edit them in place while
# experimenting. A constant at the top of the file is the most discoverable
# place for a setting in a project this size.

SANDBOX_ENDPOINT = "https://api-ai-sandbox.princeton.edu/"
SANDBOX_API_VERSION = "2025-03-01-preview"

# The Sandbox deployment name to talk to. Swap this string to try another
# model (e.g. "gpt-4o-mini", "o3-mini"). Note that o3-mini ignores
# temperature, so if you switch to it you should also drop TEMPERATURE below.
MODEL_NAME = "gpt-4o"

# How creative the student is. 0 = very predictable, 1 = very loose.
TEMPERATURE = 0.7

# Upper bound on the length of a single student reply, in tokens.
MAX_TOKENS = 800

# Where the student's personality lives. Kept as a path (not an inlined
# string) so you can edit the prompt in a text editor without touching code.
PROMPT_PATH = os.path.join(os.path.dirname(__file__), "prompts", "student.txt")

# Safety valve: refuse absurdly long histories so one runaway browser tab
# can't send a megabyte of text to the API on your account's dime.
MAX_MESSAGES = 100
MAX_MESSAGE_CHARS = 10000


app = Flask(__name__)


# ---------------------------------------------------------------------------
# Talking to the AI Sandbox
# ---------------------------------------------------------------------------

def get_client():
    """Build an AzureOpenAI client pointed at the Princeton Sandbox.

    Why a function instead of a module-level `client = AzureOpenAI(...)`?
    Because reading the API key at import time means a missing key crashes
    the whole server on startup with a KeyError traceback. Building the
    client per request lets us catch the missing key and turn it into a
    readable error message in the UI instead. The cost is negligible --
    constructing the client object does no network I/O.
    """
    api_key = os.environ.get("AI_SANDBOX_KEY")
    if not api_key:
        # A plain exception type we can recognize in the route below.
        raise RuntimeError(
            "AI_SANDBOX_KEY is not set. Run `export AI_SANDBOX_KEY=your-key` "
            "in the terminal you start the server from, then restart it."
        )

    return AzureOpenAI(
        api_key=api_key,
        azure_endpoint=SANDBOX_ENDPOINT,
        api_version=SANDBOX_API_VERSION,
    )


def load_student_prompt():
    """Read prompts/student.txt fresh on every request.

    Re-reading the file each time (rather than caching it at startup) is a
    deliberate trade: one tiny disk read per message buys you the ability to
    edit the prompt and just send another message -- no server restart. For
    a prototype whose whole point is prompt iteration, that's the right side
    of the trade.
    """
    try:
        with open(PROMPT_PATH, "r", encoding="utf-8") as f:
            return f.read().strip()
    except FileNotFoundError:
        raise RuntimeError(
            "Could not find prompts/student.txt. The AI needs that file to "
            "know how to behave."
        )


def validate_messages(raw_messages):
    """Check that what the browser sent looks like a conversation.

    Returns a cleaned list of {"role", "content"} dicts, or raises ValueError
    with a human-readable reason.

    This exists as its own function because it is the one piece of real logic
    in the request path, and separating it keeps the route function readable
    as a straight-line story: validate -> build -> call -> return. It also
    means you never pass unchecked browser input straight to a paid API.
    """
    if not isinstance(raw_messages, list):
        raise ValueError("Expected 'messages' to be a list.")

    if len(raw_messages) == 0:
        raise ValueError("Expected at least one message.")

    if len(raw_messages) > MAX_MESSAGES:
        raise ValueError(
            f"Conversation too long ({len(raw_messages)} messages). "
            "Refresh the page to start over."
        )

    clean = []
    for message in raw_messages:
        if not isinstance(message, dict):
            raise ValueError("Each message must be an object.")

        role = message.get("role")
        content = message.get("content")

        # Only these two roles are allowed through. The "system" role is
        # supplied by us from student.txt -- if the browser could send one,
        # anyone could rewrite the AI's instructions from the console.
        if role not in ("user", "assistant"):
            raise ValueError("Each message role must be 'user' or 'assistant'.")

        if not isinstance(content, str) or not content.strip():
            raise ValueError("Each message needs non-empty text content.")

        if len(content) > MAX_MESSAGE_CHARS:
            raise ValueError("One of the messages is too long.")

        clean.append({"role": role, "content": content})

    return clean


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

@app.route("/")
def index():
    """Serve the one and only page.

    render_template looks in the templates/ folder by Flask convention. We
    aren't passing any variables in -- the page starts empty and JavaScript
    fills it -- but using render_template rather than send_file keeps the
    door open for passing server-side values later.
    """
    return render_template("index.html")


@app.route("/api/chat", methods=["POST"])
def chat():
    """Take a conversation, return the student's next reply.

    The contract with the frontend, kept deliberately boring:

        request  : {"messages": [{"role": "user"|"assistant", "content": str}, ...]}
        response : {"reply": str}            on success
                   {"error": str}            on failure, with an HTTP 4xx/5xx

    Because the frontend always knows to look for `error`, every failure path
    below can surface as a readable message in the chat window instead of a
    silent hang or a raw stack trace.
    """
    # --- 1. Parse and validate the incoming conversation -------------------
    # silent=True makes Flask return None for malformed JSON instead of
    # raising, so we can produce our own message.
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"error": "Request body must be JSON."}), 400

    try:
        messages = validate_messages(payload.get("messages"))
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    # --- 2. Build the full message list ------------------------------------
    # The system prompt is prepended on every call. The Sandbox API is
    # stateless: it has no memory of previous requests, so "conversation
    # history" literally means resending the whole list each time. That is
    # why the browser can be the only place history is stored.
    try:
        student_prompt = load_student_prompt()
        client = get_client()
    except RuntimeError as e:
        # Configuration problems (missing key, missing prompt file). 500 is
        # right: the request was fine, the server isn't set up.
        return jsonify({"error": str(e)}), 500

    full_messages = [{"role": "system", "content": student_prompt}] + messages

    # --- 3. Call the Sandbox ------------------------------------------------
    try:
        response = client.chat.completions.create(
            model=MODEL_NAME,
            messages=full_messages,
            temperature=TEMPERATURE,
            max_tokens=MAX_TOKENS,
        )
        reply = response.choices[0].message.content
    except Exception as e:
        # A broad except is normally a smell, but here it is the point: any
        # failure from the network or the API (timeout, bad key, rate limit,
        # model name typo) should become one clear sentence in the UI rather
        # than a 500 page. We log the real error to the terminal for you.
        print(f"[AI Sandbox error] {type(e).__name__}: {e}")
        return jsonify({
            "error": "The AI Sandbox request failed. Check the terminal "
                     "running this server for details."
        }), 502

    if not reply:
        return jsonify({"error": "The AI returned an empty response."}), 502

    return jsonify({"reply": reply})


if __name__ == "__main__":
    # debug=True gives you auto-reload on save and tracebacks in the browser.
    # Fine for local prototyping; you would turn it off before exposing this
    # to anyone else.
    app.run(debug=True, port=5000)
