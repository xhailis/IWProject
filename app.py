"""
app.py -- the entire backend for the AI-student learning app.

The whole server is one file on purpose. It only has these jobs:

  1. Serve the single HTML page.
  2. Accept a conversation from the browser.
  3. Forward that conversation (plus the student system prompt) to the
      AI Sandbox and hand the reply back to the browser.
  4. When a conversation ends, ask the AI which Wikipedia topics it was
      about, and turn those into a map (POST /api/subgraph). The graph
      work itself lives in wiki_graph.py; this file only does the HTTP and
      AI parts of it.

"""

import json
import math
import os

from flask import Flask, jsonify, render_template, request
from portkey_ai import Portkey

# Frontend defaults (the research websites, and any future user-facing
# settings) live in their own module so this file stays about talking to
# the AI. See settings.py for how the values travel to the browser.
from settings import DEFAULT_RESEARCH_SITES

# The Wikipedia link graph: loading it and measuring distances in it.
import wiki_graph

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
# These are module-level constants rather than a config file or class because
# there are only three of them and you will want to edit them in place while
# experimenting. A constant at the top of the file is the most discoverable
# place for a setting in a project this size.
#
# Note: unlike the AzureOpenAI approach, the Portkey client needs no endpoint
# URL and no api_version. Portkey is an AI *gateway* -- a routing layer that
# sits in front of many providers. Your AI_SANDBOX_KEY identifies you to that
# gateway, and the gateway already knows where each model lives. That's the
# practical payoff here: one client reaches OpenAI, Anthropic, Google and Meta
# models through an identical call, so switching MODEL_NAME below is genuinely
# a one-word change.

# The Sandbox model to talk to. Valid values, per the Portkey model list:
#   gpt-5-mini, gpt-4o-mini,
#   gemini-3.1-pro-preview,
#   claude-opus-4-7, claude-sonnet-4-6, claude-haiku-4-5,
#   Llama-3.3-70B-Instruct, Llama-4-Scout-17B-16E-Instruct,
#   mistral-small-2503, mistral-medium-2505
MODEL_NAME = "claude-sonnet-4-6"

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

# --- The conversation map (POST /api/subgraph) ------------------------------
# Kept separate from the chat settings above: this call wants the opposite
# temperament. Noa's chat should be lively; picking topics should be
# consistent, so the temperature is low.
SUBGRAPH_MODEL_NAME = MODEL_NAME     # same model as the chat, by decision
SUBGRAPH_TEMPERATURE = 0.2
SUBGRAPH_MAX_TOKENS = 1500           # 20 titles + values fit with room to spare
SUBGRAPH_MAX_TOPICS = 20

# The editable half of the instructions (what to look for, how to score it).
SUBGRAPH_PROMPT_PATH = os.path.join(os.path.dirname(__file__), "prompts", "subgraph.txt")

# The fixed half: the exact reply format parse_topics() below relies on.
# It lives in code, not in subgraph.txt, because it is a contract between
# the AI and this file -- editing the prompt's wording must never be able
# to break the parser.
SUBGRAPH_JSON_CONTRACT = (
    "Respond with JSON only (no prose, no code fences), exactly: "
    '{"topics": [{"title": "<exact English Wikipedia article title>", "value": <number>}]} '
    f"At most {SUBGRAPH_MAX_TOPICS} topics, no duplicates; values > 0, sum = 100. "
    'Use canonical article titles, e.g. "Rayleigh scattering".'
)


app = Flask(__name__)


# ---------------------------------------------------------------------------
# Talking to the AI Sandbox
# ---------------------------------------------------------------------------

def get_client():
    """Build a Portkey client pointed at the Princeton Sandbox gateway.

    Why a function instead of a module-level `client = Portkey(...)`?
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

    return Portkey(api_key=api_key)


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
# The conversation map: prompt in, topics out
# ---------------------------------------------------------------------------

def load_subgraph_prompt():
    """prompts/subgraph.txt plus the fixed JSON contract, read fresh each time.

    Read per request for the same reason as the student prompt: edit the
    file, end another conversation, see the effect -- no restart.
    """
    try:
        with open(SUBGRAPH_PROMPT_PATH, "r", encoding="utf-8") as f:
            instructions = f.read().strip()
    except FileNotFoundError:
        raise RuntimeError(
            "Could not find prompts/subgraph.txt. The AI needs that file to "
            "know how to map a conversation."
        )
    return instructions + "\n\n" + SUBGRAPH_JSON_CONTRACT


def transcript_of(messages):
    """The conversation as one plain-text transcript, in the page's words.

    Why one user message holding a transcript, instead of resending the
    original user/assistant turns? Because this is a different task: the AI
    is *reading* a finished conversation, not continuing it. Sent as turns,
    the model would tend to reply as Noa. As a transcript, the whole thing
    is clearly material to analyse.

    Turns are separated by a blank line, since a single message can itself
    contain line breaks.
    """
    speaker = {"user": "You", "assistant": "Noa"}
    return "\n\n".join(f"{speaker[m['role']]}: {m['content']}" for m in messages)


def parse_topics(reply):
    """Pull the topic list out of the AI's reply.

    Returns [{"title": str, "value": number}, ...], highest value first, or
    raises ValueError.

    Models don't always follow "JSON only" -- they may wrap it in ```json
    fences or add a sentence before it. Rather than trust the format,
    take the text from the first "{" to the last "}" and parse that, which
    handles all of those cases.

    Then every entry is checked on its own, and a bad one is skipped
    rather than failing the whole map: one malformed topic shouldn't cost
    you the other nineteen.
    """
    start, end = reply.find("{"), reply.rfind("}")
    if start == -1 or end < start:
        raise ValueError("no JSON object in the reply")
    data = json.loads(reply[start:end + 1])      # raises ValueError if invalid

    raw_topics = data.get("topics") if isinstance(data, dict) else None
    if not isinstance(raw_topics, list):
        raise ValueError("the reply has no 'topics' list")

    topics = []
    seen = set()
    for item in raw_topics:
        if not isinstance(item, dict):
            continue
        title = item.get("title")
        value = item.get("value")
        if not isinstance(title, str) or not title.strip():
            continue
        # bool is a subclass of int in Python, so True would otherwise pass
        # as the number 1. isfinite() rejects NaN and Infinity, which
        # Python's json module accepts.
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            continue
        if not math.isfinite(value) or value <= 0:
            continue
        # Case-insensitive duplicates ("Light" and "light") keep the first.
        key = title.strip().casefold()
        if key in seen:
            continue
        seen.add(key)
        topics.append({"title": title.strip(), "value": value})

    if not topics:
        raise ValueError("the reply contained no usable topics")

    # Highest value first, then cap. sort() is stable, so ties keep the
    # order the AI gave them -- which also decides the centre on a tie.
    topics.sort(key=lambda t: t["value"], reverse=True)
    return topics[:SUBGRAPH_MAX_TOPICS]


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

@app.route("/")
def index():
    """Serve the one and only page.

    render_template looks in the templates/ folder by Flask convention.
    Every keyword argument becomes a variable the template can use: here
    index.html receives `default_research_sites` and writes it into the page
    as JSON, which is how settings.py's list reaches settings.js.

    This is the "door" the original version left open by using
    render_template rather than send_file -- a static file can't have
    server-side values injected into it.
    """
    return render_template(
        "index.html",
        default_research_sites=DEFAULT_RESEARCH_SITES,
    )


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
        # Portkey deliberately mirrors the OpenAI SDK's method signature, so
        # this call is byte-for-byte what the AzureOpenAI version was. Only
        # the client construction above had to change.
        response = client.chat.completions.create(
            model=MODEL_NAME,
            messages=full_messages,
            temperature=TEMPERATURE,
            max_tokens=MAX_TOKENS,
        )
        reply = response.choices[0].message.content
    except Exception as e:
        # A broad except is normally a smell, but here it is the point: any
        # failure from the network or the gateway (timeout, bad key, rate
        # limit, model name typo) should become one clear sentence in the UI
        # rather than a 500 page. We log the real error to the terminal.
        #
        # Portkey's own exceptions carry a `.message` attribute holding the
        # gateway's explanation, which is usually more specific than str(e).
        # getattr with a fallback means this one line handles both Portkey
        # errors and ordinary Python exceptions -- note that the Portkey
        # sample code's bare `e.message` would itself crash on, say, a
        # ConnectionError, which is exactly the case we must not crash on.
        detail = getattr(e, "message", None) or str(e)
        print(f"[AI Sandbox error] {type(e).__name__}: {detail}")
        return jsonify({
            "error": "The AI Sandbox request failed. Check the terminal "
                     "running this server for details."
        }), 502

    if not reply:
        return jsonify({"error": "The AI returned an empty response."}), 502

    return jsonify({"reply": reply})


@app.route("/api/subgraph", methods=["POST"])
def subgraph():
    """Map a finished conversation onto the Wikipedia link graph.

        request  : {"messages": [...]}   the ended thread, same shape as /api/chat
        response : {"center", "maxHops", "nodes", "edges", "unmatched"}
                   (see wiki_graph.build_subgraph), or {"error": str}

    The AI never sees the graph: it would be millions of links. It only
    names the topics (as Wikipedia titles) and how much of the
    conversation each took up. Finding those titles in the graph and
    counting the links between them happens here, exactly, in wiki_graph.
    """
    # --- 1. Validate the conversation (same rules as the chat) -------------
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"error": "Request body must be JSON."}), 400
    try:
        messages = validate_messages(payload.get("messages"))
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    # --- 2. Make sure the graph is there BEFORE paying for an AI call ------
    # 503 "Service Unavailable": the request is fine, a setup step is missing.
    try:
        graph = wiki_graph.load_graph()
    except wiki_graph.GraphNotReady as e:
        return jsonify({"error": str(e)}), 503

    try:
        system_prompt = load_subgraph_prompt()
        client = get_client()
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 500

    # --- 3. Ask the AI for the topics ---------------------------------------
    try:
        response = client.chat.completions.create(
            model=SUBGRAPH_MODEL_NAME,
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": transcript_of(messages)},
            ],
            temperature=SUBGRAPH_TEMPERATURE,
            max_tokens=SUBGRAPH_MAX_TOKENS,
        )
        reply = response.choices[0].message.content or ""
    except Exception as e:
        # Same reasoning as in chat(): any gateway/network failure becomes
        # one readable sentence, with the details in the terminal.
        detail = getattr(e, "message", None) or str(e)
        print(f"[AI Sandbox error, subgraph] {type(e).__name__}: {detail}")
        return jsonify({
            "error": "The AI Sandbox request failed. Check the terminal "
                     "running this server for details."
        }), 502

    # --- 4. Read the topics out of the reply ---------------------------------
    try:
        topics = parse_topics(reply)
    except ValueError as e:
        # Log the raw reply: when a prompt edit breaks the format, this is
        # the line you'll want to see.
        print(f"[Subgraph] Could not read the AI's topics ({e}). Reply was:\n{reply}")
        return jsonify({
            "error": "Noa's answer wasn't in the expected format, so there "
                     "was nothing to map. Try again."
        }), 502

    # --- 5. Find them in the graph and measure the distances ---------------
    return jsonify(wiki_graph.build_subgraph(graph, topics))


if __name__ == "__main__":
    # debug=True gives you auto-reload on save and tracebacks in the browser.
    # Fine for local prototyping; you would turn it off before exposing this
    # to anyone else.
    app.run(debug=True, port=5000)
