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
  5. When a topic drawer is clicked, ask a small, cheap model for one
      random topic in that period of history (POST /api/drawer).

All three AI calls go through one helper, call_model(), so the details of
talking to the Sandbox (and of reporting its failures) live in one place.

"""

import json
import math
import os

from flask import Flask, jsonify, render_template, request
from portkey_ai import Portkey

# Frontend defaults (the research websites, and any future user-facing
# settings) live in their own module so this file stays about talking to
# the AI. See settings.py for how the values travel to the browser.
from settings import DEFAULT_RESEARCH_SITES, DEFAULT_TOPICS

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

# The model to talk to. Check Portkey model list for available models
MODEL_NAME = "claude-sonnet-5-5"

# # How creative the student is. 0 = very predictable, 1 = very loose.
# TEMPERATURE = 0.7 
# sonnet 5-5 doesn't take TEMPERATURE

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
# SUBGRAPH_TEMPERATURE = 0.2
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

# --- The topic drawers (POST /api/drawer) -----------------------------------
# A tiny job (name one topic in under three words), so a different, much
# cheaper model than the chat's, and a reply capped at a handful of tokens.
DRAWER_MODEL_NAME = "gpt-4o-mini"
DRAWER_TEMPERATURE = 1.0       # high on purpose: a different pick on each click
DRAWER_MAX_TOKENS = 10         # "less than three words" fits with room to spare

# The longest text the browser may send as "the word". A first request is
# one short line ("History between ~300 AD and ~1450 AD" is the longest, at
# 37 characters); a reroll adds a second line naming up to 5 topics to
# avoid. drawers.js keeps its messages under this (DRAWER_MAX_MESSAGE_CHARS
# there must match).
DRAWER_MAX_WORD_CHARS = 300

DRAWER_PROMPT_PATH = os.path.join(os.path.dirname(__file__), "prompts", "drawer.txt")

# What tidy_topic() strips off the ends of the model's answer.
TOPIC_WRAPPERS = "\"'`*\u201c\u201d\u2018\u2019 "    # quotes, backticks, bold stars, spaces
TOPIC_END_PUNCTUATION = ".!"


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


class ModelCallError(Exception):
    """An AI call failed. The message is written for the person using the app.

    Its own exception type (rather than returning an error value) so each
    route can write the happy path as a straight line and handle failure in
    one `except` -- the same shape as callModel()/ModelCallError in
    static/callModel.js on the browser side.
    """


def call_model(model, messages, max_tokens, temperature=None, purpose="chat"):
    """Send `messages` to `model` through the Sandbox and return the reply text.

    temperature=None leaves the setting out of the request altogether.
    That matters: some models (like claude-sonnet-5-5) reject a request
    that includes one, so "no temperature" has to mean "don't send it",
    not "send the default".

    `purpose` only labels the log line, so the terminal says which feature
    failed (chat, subgraph or drawer).

    Raises RuntimeError if the server isn't set up (no API key) and
    ModelCallError if the call itself fails or comes back empty.
    """
    client = get_client()

    # Build the arguments as a dict so optional ones can simply be left out.
    request_args = {"model": model, "messages": messages, "max_tokens": max_tokens}
    if temperature is not None:
        request_args["temperature"] = temperature

    try:
        # Portkey mirrors the OpenAI SDK's method signature, so this is the
        # same call the AzureOpenAI version made.
        response = client.chat.completions.create(**request_args)
        reply = response.choices[0].message.content
    except Exception as e:
        # A broad except is normally a smell, but here it is the point: any
        # failure from the network or the gateway (timeout, bad key, rate
        # limit, unknown model name) should become one clear sentence in the
        # UI rather than a 500 page. The real error goes to the terminal,
        # with the model name, since a renamed model is a common cause.
        #
        # Portkey's own exceptions carry a `.message` attribute holding the
        # gateway's explanation, which is usually more specific than str(e).
        # getattr with a fallback handles both Portkey errors and ordinary
        # Python exceptions (a ConnectionError has no .message).
        detail = getattr(e, "message", None) or str(e)
        print(f"[AI Sandbox error, {purpose}] model={model} {type(e).__name__}: {detail}")
        # `from e` keeps the original error attached, for debugging.
        raise ModelCallError(
            "The AI Sandbox request failed. Check the terminal running this "
            "server for details."
        ) from e

    if not reply:
        print(f"[AI Sandbox error, {purpose}] model={model} returned an empty reply")
        raise ModelCallError("The AI returned an empty response.")

    return reply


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
# The topic drawers: one word in, one topic out
# ---------------------------------------------------------------------------

def load_drawer_prompt():
    """Read prompts/drawer.txt fresh on every request (edit it, click again)."""
    try:
        with open(DRAWER_PROMPT_PATH, "r", encoding="utf-8") as f:
            return f.read().strip()
    except FileNotFoundError:
        raise RuntimeError(
            "Could not find prompts/drawer.txt. The AI needs that file to "
            "know what the drawers ask for."
        )


def tidy_topic(reply):
    """Clean up the short answer the model gives for a drawer.

    Small models often wrap a one-line answer: "Roman Aqueducts." in quotes,
    **bold**, or with a full stop. This removes those wrappers and any
    line breaks, and leaves everything else as it is -- a reply longer than
    the prompt asked for is still shown, by decision.

    The loop repeats until nothing changes, because the wrappers can be
    nested ('"Roman Aqueducts."' has a period inside the quotes).
    """
    topic = " ".join(reply.split())          # line breaks and runs of spaces -> one space
    previous = None
    while topic != previous:
        previous = topic
        topic = topic.strip(TOPIC_WRAPPERS).rstrip(TOPIC_END_PUNCTUATION)
    return topic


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
        # The drawers are drawn by Jinja straight from this list (a {% for %}
        # loop in index.html), so they are on the page before any JS runs.
        topics=DEFAULT_TOPICS,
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
    except RuntimeError as e:
        # Configuration problems (missing prompt file). 500 is right: the
        # request was fine, the server isn't set up.
        return jsonify({"error": str(e)}), 500

    full_messages = [{"role": "system", "content": student_prompt}] + messages

    # --- 3. Call the Sandbox ------------------------------------------------
    try:
        reply = call_model(
            MODEL_NAME,
            full_messages,
            MAX_TOKENS,
            # temperature=TEMPERATURE, chosen model doesn't support temperature
            purpose="chat",
        )
    except RuntimeError as e:
        # No API key: the server isn't set up (500).
        return jsonify({"error": str(e)}), 500
    except ModelCallError as e:
        # The gateway or the model failed (502 "Bad Gateway": the problem is
        # upstream of this server). The details are already in the terminal.
        return jsonify({"error": str(e)}), 502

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
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 500

    # --- 3. Ask the AI for the topics ---------------------------------------
    try:
        reply = call_model(
            SUBGRAPH_MODEL_NAME,
            [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": transcript_of(messages)},
            ],
            SUBGRAPH_MAX_TOKENS,
            # temperature=SUBGRAPH_TEMPERATURE, chosen model doesn't support temperature
            purpose="subgraph",
        )
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 500
    except ModelCallError as e:
        return jsonify({"error": str(e)}), 502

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


@app.route("/api/drawer", methods=["POST"])
def drawer():
    """Pick a random topic for a topic drawer.

        request  : {"word": "History before ~300 AD"}
                   or, for a reroll, two lines:
                   {"word": "History before ~300 AD\nDo NOT give me \"Roman Aqueducts\". Try ..."}
        response : {"topic": "Roman Aqueducts"}   or {"error": str}

    drawers.js decides the word (DRAWER_REQUESTS there); this route
    accepts any short text, so a new drawer needs no change here.
    """
    # --- 1. Validate the word ---------------------------------------------------
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"error": "Request body must be JSON."}), 400

    word = payload.get("word")
    if not isinstance(word, str) or not word.strip():
        return jsonify({"error": "Expected a 'word' to find a topic for."}), 400
    # Tidy the spacing but keep the line breaks: a reroll is two lines.
    lines = (" ".join(line.split()) for line in word.strip().splitlines())
    word = "\n".join(line for line in lines if line)
    if len(word) > DRAWER_MAX_WORD_CHARS:
        return jsonify({"error": "That word is too long."}), 400

    # --- 2. Ask the small model -------------------------------------------------
    try:
        system_prompt = load_drawer_prompt()
        reply = call_model(
            DRAWER_MODEL_NAME,
            [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": word},
            ],
            DRAWER_MAX_TOKENS,
            temperature=DRAWER_TEMPERATURE,
            purpose="drawer",
        )
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 500
    except ModelCallError as e:
        return jsonify({"error": str(e)}), 502

    # --- 3. Tidy the answer -----------------------------------------------------
    topic = tidy_topic(reply)
    if not topic:
        # The model answered with nothing but quotes or punctuation.
        print(f"[Drawer] Nothing left of the reply after tidying: {reply!r}")
        return jsonify({"error": "Noa couldn't think of a topic. Try again."}), 502

    return jsonify({"topic": topic})


if __name__ == "__main__":
    # debug=True gives you auto-reload on save and tracebacks in the browser.
    # Fine for local prototyping; you would turn it off before exposing this
    # to anyone else.
    app.run(debug=True, port=5000)
