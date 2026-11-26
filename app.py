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
      random topic in that period of history -- or, in Challenge Mode,
      two different ones (POST /api/drawer).
  6. When a conversation ends, ask the AI to read it for the review
      window (POST /api/parseConvo), in one of two modes: an AI's comments
      on what was said ("AI comments"), or, in Scientist Mode, the claims
      you made, as hypotheses ("Evaluating Hypotheses"). Both come back as
      table rows.
  7. When a hypothesis' Verify book is opened, answer one question about
      it, strictly, or refuse it (POST /api/verify).

All the AI calls go through one helper, call_model(), so the details of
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

# --- Page features -----------------------------------------------------------
# The research tools: the tray of research websites down the left side (with
# the Research Roulette), the Settings board, and the pinball ball that opens
# it. Switched off: the page shows only the topic drawers and the chat.
# Nothing is deleted -- research.*, settings.* and pinball.* stay in static/,
# and index.html keeps their markup inside {% if research_tools_enabled %}
# blocks, so the browser simply never receives them. True brings them all
# back, layout included (research.css adds the tray's column to the desk).
RESEARCH_TOOLS_ENABLED = False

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

# --- Reading a finished conversation (POST /api/parseConvo) ----------------
# One route, two modes, picked by the browser with "scientist" (true/false):
#   - off: "AI comments": a comment from an AI on each thing that was said,
#     with no right/wrong verdict (by decision, 2026-11).
#   - on (Scientist Mode): "Evaluating Hypotheses": the claims you made in
#     the conversation, one per row.
# It started out as a fact check (POST /api/factcheck) and was renamed
# parseConvo, a name that fits both modes, when the second one arrived.
# Both answers are rows under "rows", read by the same forgiving helper
# (read_json_rows); only the fields of a row differ.
#
# Runs on every ended conversation with at least one reply. Same model as the
# chat, in both modes (by decision). No temperature, as for the other calls
# to this model (it doesn't take one).
PARSE_CONVO_MODEL_NAME = MODEL_NAME
# Room for a long conversation's worth of rows. It was 3000, and long
# conversations ran out of room mid-JSON (the reply was cut off, so it
# couldn't be parsed). Only the tokens actually written are paid for, so a
# high ceiling costs nothing on short conversations. If a reply still hits
# it, read_json_rows() keeps every row that arrived complete.
PARSE_CONVO_MAX_TOKENS = 8000

# The editable halves: each mode's instructions, in its own text file.
COMMENTS_PROMPT_PATH = os.path.join(os.path.dirname(__file__), "prompts", "comments.txt")
HYPOTHESES_PROMPT_PATH = os.path.join(os.path.dirname(__file__), "prompts", "hypotheses.txt")

# The fixed halves: the reply format each parser relies on. In code, not in
# the text files, for the same reason as SUBGRAPH_JSON_CONTRACT: rewording a
# prompt must never be able to break its parser.
#
# Format only, on purpose. WHAT the comments or the hypotheses should be is
# up to the instructions in the text files. (For the comments that means no
# "accurate / inaccurate", no null for "right": every citation simply comes
# with a comment.)
#
# Both are a list of OBJECTS under "rows" (by decision): the rescue for a
# reply that was cut off (complete_objects) reads objects, and a row can
# grow more fields later.
COMMENTS_JSON_CONTRACT = (
    "Respond with JSON only (no prose, no code fences), exactly: "
    '{"rows": [{"said": "<a citation from the conversation>", '
    '"comment": "<your comment on it>"}]} '
    "Every citation has a comment. "
    'If there is nothing in the conversation to comment on, respond {"rows": []}.'
)
HYPOTHESES_JSON_CONTRACT = (
    "Respond with JSON only (no prose, no code fences), exactly: "
    '{"rows": [{"hypothesis": "<one hypothesis>"}]} '
    'If there are no hypotheses in the conversation, respond {"rows": []}.'
)

# What the parsers trim off the ends of a citation or a hypothesis. The page
# adds its own quotation marks around a citation, so quotes the AI added
# would show up twice; hypotheses are shown without any (by decision).
QUOTE_MARKS = "\"\u201c\u201d"

# What the window says when the AI's reply can't be read at all, per mode.
COMMENTS_FORMAT_ERROR = "The AI's comments weren't in the expected format. Try again."
HYPOTHESES_FORMAT_ERROR = "An error occurred with the format of the AI response. Try again."

# --- Verify: one question about a hypothesis (POST /api/verify) -------------
# The Verify window (Scientist Mode): you try to debunk one of your own
# hypotheses with two questions to an AI that answers strictly, and only
# what was asked. It refuses a question that asks for too many things, or
# that asks about the hypothesis directly; a refusal doesn't use up one of
# the two questions (by decision), so the page has to know about it: hence
# the "refused" flag in the reply format below.
#
# Each question is asked on its own: the AI sees the hypothesis (so it can
# refuse questions about it) and that one question, never the other
# question or answer (by decision). The two-question limit itself is kept
# by the page (verify.js), not here: this route answers one question.
#
# Same model as the chat (by decision), no temperature (it doesn't take one).
VERIFY_MODEL_NAME = MODEL_NAME
# A few strict sentences at most (by decision). A reply cut off at this
# point can't be read (its JSON is broken), so the page offers "Try again".
VERIFY_MAX_TOKENS = 400

# The longest question the page lets you write (by decision). verify.js
# has the same number (VERIFY_MAX_QUESTION_CHARS there must match).
VERIFY_MAX_QUESTION_CHARS = 500
# Hypotheses come from the AI (the hypotheses table), not from your typing;
# this only stops something absurd being sent along.
VERIFY_MAX_HYPOTHESIS_CHARS = 1000

# The editable half: the instructions, in prompts/verify.txt.
VERIFY_PROMPT_PATH = os.path.join(os.path.dirname(__file__), "prompts", "verify.txt")

# The fixed half: the reply format parse_verify_reply() relies on (by
# decision: a JSON flag, not a marker word).
VERIFY_JSON_CONTRACT = (
    "Respond with JSON only (no prose, no code fences), exactly: "
    '{"refused": false, "answer": "<your answer>"} '
    "or, when you refuse the question: "
    '{"refused": true, "answer": "<why, in one short sentence>"}'
)

# What the page says when the AI's reply can't be read (the same words as
# the hypotheses' message, which Chris wrote).
VERIFY_FORMAT_ERROR = "An error occurred with the format of the AI response. Try again."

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

# Challenge Mode asks for two topics (count: 2). The second is asked for
# with exactly the same prompt as the first, and asked again if it comes
# back the same (ignoring case and spacing) -- at most this many extra
# times, so a model stuck on one answer can't keep the bubble thinking
# forever.
DRAWER_PAIR_MAX_RETRIES = 5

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
    failed (chat, subgraph, parseConvo, verify or drawer).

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
        choice = response.choices[0]
        reply = choice.message.content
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

    # finish_reason "length" means the model hadn't finished: it ran into
    # max_tokens and the reply was cut off mid-sentence (or mid-JSON). Not an
    # error by itself -- the caller still gets the text -- but worth a line in
    # the terminal, because it's the usual reason a structured reply breaks.
    # getattr: in case a gateway ever leaves the field out.
    if getattr(choice, "finish_reason", None) == "length":
        print(f"[AI Sandbox, {purpose}] model={model}: reply cut off at max_tokens={max_tokens}")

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
# parseConvo: a finished conversation in, table rows out (AI comments, or
# the hypotheses in Scientist Mode)
# ---------------------------------------------------------------------------

def load_parse_convo_prompt(scientist):
    """One mode's prompt for /api/parseConvo, read fresh each time.

      scientist False: prompts/comments.txt   + COMMENTS_JSON_CONTRACT
      scientist True : prompts/hypotheses.txt + HYPOTHESES_JSON_CONTRACT

    Same split as the map's prompt: you edit the instructions in the text
    file (no restart needed); the format half stays in code.
    """
    if scientist:
        path, contract, job = HYPOTHESES_PROMPT_PATH, HYPOTHESES_JSON_CONTRACT, "find the hypotheses in a conversation"
    else:
        path, contract, job = COMMENTS_PROMPT_PATH, COMMENTS_JSON_CONTRACT, "comment on a conversation"
    try:
        with open(path, "r", encoding="utf-8") as f:
            instructions = f.read().strip()
    except FileNotFoundError:
        raise RuntimeError(
            f"Could not find prompts/{os.path.basename(path)}. The AI needs "
            f"that file to know how to {job}."
        )
    return instructions + "\n\n" + contract


def complete_objects(text, start):
    """Every JSON object that arrived COMPLETE in a list cut off part-way.

    For a reply like  {"rows": [{...}, {...}, {"said": "Caesar was th
    (the model ran out of max_tokens), json.loads gives up on the whole
    thing. This walks the list instead: from the first "[" after `start`,
    it reads one object at a time with raw_decode, which parses a single
    JSON value starting at a position and says where it ended, and stops
    at the first object that's broken -- the cut-off one.
    """
    decoder = json.JSONDecoder(strict=False)
    objects = []
    position = text.find("[", start)
    while position != -1:
        position = text.find("{", position)     # the next object's opening brace
        if position == -1:
            break
        try:
            obj, position = decoder.raw_decode(text, position)
        except json.JSONDecodeError:
            break                               # the cut-off one: stop here
        objects.append(obj)
    return objects


def read_json_rows(reply):
    """The list under "rows" in the AI's reply, read as forgivingly as possible.

    Shared by both parseConvo parsers (comments and hypotheses): this part
    doesn't care what a row holds, only how to get the list out. Each
    parser then checks its own fields.

    Returns (raw_rows, complete):
      raw_rows : the list under "rows", its items not checked yet.
      complete : False if the reply was cut off part-way and these are only
                 the rows that arrived whole (see complete_objects).
    Raises ValueError when no list can be read at all.

    Forgiving on purpose, because a model's "JSON only" isn't always:
      - it starts at the first "{", so a sentence or a ```json fence before
        the JSON doesn't matter;
      - raw_decode reads exactly one JSON value and ignores what follows, so
        a remark after the JSON doesn't matter either (even one with braces);
      - strict=False lets a raw line break inside a string through, which
        the strict JSON rules reject;
      - a reply cut off at max_tokens still gives every complete row.
    """
    start = reply.find("{")
    if start == -1:
        raise ValueError("no JSON object in the reply")

    decoder = json.JSONDecoder(strict=False)
    try:
        data, _ = decoder.raw_decode(reply, start)
        complete = True
    except json.JSONDecodeError:
        # Usually: the reply was cut off. Keep the rows that made it.
        data = {"rows": complete_objects(reply, start)}
        complete = False
        if not data["rows"]:
            raise ValueError("the JSON is broken before the first complete row")

    raw_rows = data.get("rows") if isinstance(data, dict) else None
    if not isinstance(raw_rows, list):
        raise ValueError("the reply has no 'rows' list")
    return raw_rows, complete


def parse_comment_rows(reply):
    """Pull the AI comments out of the AI's reply (Scientist Mode off).

    Returns (rows, complete):
      rows     : [{"said": str, "comment": str}, ...] in the AI's order.
                 Every row has a comment: a citation without one is dropped
                 (by decision -- a comment column with gaps would read like
                 a silent verdict). An empty list is a valid answer: the AI
                 found nothing to comment on.
      complete : see read_json_rows.
    Raises ValueError when nothing usable can be read at all. Each row is
    checked on its own; a malformed one is skipped.
    """
    raw_rows, complete = read_json_rows(reply)

    rows = []
    for item in raw_rows:
        if not isinstance(item, dict):
            continue

        # "said" is the field the format line asks for; "citation" and
        # "quote" are accepted too, because the instructions talk about
        # "citations" and a model sometimes names the field after that.
        said = next((item[key] for key in ("said", "citation", "quote") if key in item), None)
        if not isinstance(said, str):
            continue
        said = said.strip().strip(QUOTE_MARKS).strip()
        if not said:
            continue

        # The comment must be real text; anything else (missing, empty,
        # null, a number...) drops the row.
        comment = item.get("comment")
        if not isinstance(comment, str) or not comment.strip():
            continue

        rows.append({"said": said, "comment": comment.strip()})

    # Rows were sent but none of them was usable: that's a broken reply,
    # not "nothing to comment on".
    if raw_rows and not rows:
        raise ValueError("the reply contained no usable rows")
    return rows, complete


def parse_hypothesis_rows(reply):
    """Pull the hypotheses out of the AI's reply (Scientist Mode on).

    Returns (rows, complete):
      rows     : [{"hypothesis": str}, ...] in the AI's order. An empty list
                 is a valid answer: no hypotheses in the conversation.
      complete : see read_json_rows.
    Raises ValueError when nothing usable can be read at all. Each row is
    checked on its own; one without usable text is skipped.
    """
    raw_rows, complete = read_json_rows(reply)

    rows = []
    for item in raw_rows:
        if not isinstance(item, dict):
            continue
        # "hypothesis" is the field the format line asks for; "claim" is
        # accepted too, since the instructions may well talk about claims.
        text = next((item[key] for key in ("hypothesis", "claim") if key in item), None)
        if not isinstance(text, str):
            continue
        text = text.strip().strip(QUOTE_MARKS).strip()
        if text:
            rows.append({"hypothesis": text})

    # Same rule as the comments: rows sent, none usable = a broken reply.
    if raw_rows and not rows:
        raise ValueError("the reply contained no usable rows")
    return rows, complete


# ---------------------------------------------------------------------------
# Verify: a hypothesis and one question in, an answer (or a refusal) out
# ---------------------------------------------------------------------------

def load_verify_prompt():
    """prompts/verify.txt plus the fixed JSON contract, read fresh each time.

    Same split as the others: you edit the instructions in the text file
    (no restart needed); the format half stays in code.
    """
    try:
        with open(VERIFY_PROMPT_PATH, "r", encoding="utf-8") as f:
            instructions = f.read().strip()
    except FileNotFoundError:
        raise RuntimeError(
            "Could not find prompts/verify.txt. The AI needs that file to "
            "know how to answer questions about a hypothesis."
        )
    return instructions + "\n\n" + VERIFY_JSON_CONTRACT


def validate_verify_request(payload):
    """Check what the browser sent to /api/verify.

    Returns (hypothesis, question), both stripped, or raises ValueError with
    a reason the page can show. Its own function for the same reason as
    validate_messages: the route stays a straight story, and nothing
    unchecked goes to a paid API.
    """
    if not isinstance(payload, dict):
        raise ValueError("Request body must be JSON.")

    hypothesis = payload.get("hypothesis")
    question = payload.get("question")
    if not isinstance(hypothesis, str) or not hypothesis.strip():
        raise ValueError("Expected a hypothesis.")
    if not isinstance(question, str) or not question.strip():
        raise ValueError("Write a question first.")

    hypothesis, question = hypothesis.strip(), question.strip()
    if len(hypothesis) > VERIFY_MAX_HYPOTHESIS_CHARS:
        raise ValueError("That hypothesis is too long.")
    if len(question) > VERIFY_MAX_QUESTION_CHARS:
        raise ValueError(f"Questions can be at most {VERIFY_MAX_QUESTION_CHARS} characters.")
    return hypothesis, question


def verify_message(hypothesis, question):
    """What the AI is sent: the hypothesis and the one question, labelled.

    One user message, like transcript_of: the AI is handed material to
    work on, not a conversation to carry on.
    """
    return f"Hypothesis: {hypothesis}\n\nQuestion: {question}"


def parse_verify_reply(reply):
    """Read {"refused": bool, "answer": str} out of the AI's reply.

    Returns (refused, answer). Raises ValueError when it can't be read.

    Forgiving in the same ways as read_json_rows (text before or after the
    JSON, raw line breaks inside the answer), but there's no cut-off rescue:
    a half-written answer isn't worth showing, so the page offers
    "Try again" instead.
      - "refused" missing counts as false (an answer); anything that isn't
        true/false is a broken reply, since mistaking a refusal for an
        answer (or the reverse) would cost you a question.
      - "answer" must be real text, refused or not: a refusal needs its
        reason too.
    """
    start = reply.find("{")
    if start == -1:
        raise ValueError("no JSON object in the reply")
    try:
        data, _ = json.JSONDecoder(strict=False).raw_decode(reply, start)
    except json.JSONDecodeError as e:
        raise ValueError(f"broken JSON ({e.msg})")
    if not isinstance(data, dict):
        raise ValueError("the reply isn't a JSON object")

    refused = data.get("refused", False)
    if not isinstance(refused, bool):
        raise ValueError("'refused' isn't true or false")
    answer = data.get("answer")
    if not isinstance(answer, str) or not answer.strip():
        raise ValueError("no answer text")
    return refused, answer.strip()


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


def pick_topic(word):
    """One random topic for `word` (e.g. "History before ~300 AD").

    One call to the small model with drawer.txt as the system prompt and
    the word as the message, then tidy_topic(). This is the single-topic
    step that BOTH kinds of drawer request are made of: the route calls it
    once, and pick_two_topics() calls it as often as it needs.

    Raises RuntimeError (server not set up: no key, no prompt file) or
    ModelCallError (the call failed, or nothing was left after tidying),
    so callers only handle failure in one place.
    """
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
    topic = tidy_topic(reply)
    if not topic:
        # The model answered with nothing but quotes or punctuation.
        print(f"[Drawer] Nothing left of the reply after tidying: {reply!r}")
        raise ModelCallError("Noa couldn't think of a topic. Try again.")
    return topic


def same_topic(a, b):
    """Do two topics count as the same? Case and spacing don't matter:
    "Black Death" and "black  death" are the same topic."""
    def key(topic):
        return " ".join(topic.split()).casefold()
    return key(a) == key(b)


def pick_two_topics(word):
    """Two DIFFERENT random topics for `word`, for Challenge Mode.

    Calls pick_topic() for the first, then again for the second with the
    exact same word; if the second is the same as the first, it asks again,
    up to DRAWER_PAIR_MAX_RETRIES more times. Why retry rather than tell the
    model "not X" the second time? Because the two requests stay identical
    (by decision), so both topics come out of the same distribution.

    Returns [first, second]. Raises like pick_topic(), plus ModelCallError
    if every retry came back the same.
    """
    first = pick_topic(word)
    for attempt in range(1 + DRAWER_PAIR_MAX_RETRIES):
        second = pick_topic(word)
        if not same_topic(first, second):
            return [first, second]
        print(f"[Drawer] Second topic repeated the first ({second!r}); asking again ({attempt + 1}).")
    raise ModelCallError("Noa couldn't think of two different topics. Try again.")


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

    `research_tools_enabled` decides whether the research tools are on the
    page at all (see RESEARCH_TOOLS_ENABLED). The site list is passed either
    way: it costs nothing, and it keeps this call the same whichever way
    the switch is set -- the template just doesn't use it when it's off.

    This is the "door" the original version left open by using
    render_template rather than send_file -- a static file can't have
    server-side values injected into it.
    """
    return render_template(
        "index.html",
        research_tools_enabled=RESEARCH_TOOLS_ENABLED,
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


@app.route("/api/parseConvo", methods=["POST"])
def parse_convo():
    """Read a finished conversation for the review window.

        request  : {"messages": [...], "scientist": false}
                   messages: the ended thread, same shape as /api/chat;
                   scientist: Scientist Mode, true or false (optional,
                   false when missing).
        response : scientist false ("AI comments"):
                     {"rows": [{"said": str, "comment": str}], "complete": bool}
                   scientist true ("Evaluating Hypotheses"):
                     {"rows": [{"hypothesis": str}], "complete": bool}
                   or {"error": str}
                   complete is False when the AI ran out of room and only
                   the rows before that point could be read.

    Like the map, the AI reads the conversation as one transcript (see
    transcript_of), so it analyses it instead of carrying it on as Noa.
    """
    # --- 1. Validate the request (the conversation: same rules as the chat) --
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"error": "Request body must be JSON."}), 400
    try:
        messages = validate_messages(payload.get("messages"))
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    # Missing means off, so a request that doesn't mention it gets the AI
    # comments. Anything but true/false is refused: a typo like "yes" should
    # fail loudly, not quietly pick a mode.
    scientist = payload.get("scientist", False)
    if not isinstance(scientist, bool):
        return jsonify({"error": '"scientist" must be true or false.'}), 400

    # Everything that differs between the modes, picked once: the parser,
    # the label for the terminal's log lines, and the "can't read it" message.
    if scientist:
        parse_rows, label, format_error = parse_hypothesis_rows, "hypotheses", HYPOTHESES_FORMAT_ERROR
    else:
        parse_rows, label, format_error = parse_comment_rows, "AI comments", COMMENTS_FORMAT_ERROR

    # --- 2. Ask the AI ---------------------------------------------------------
    try:
        system_prompt = load_parse_convo_prompt(scientist)
        reply = call_model(
            PARSE_CONVO_MODEL_NAME,
            [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": transcript_of(messages)},
            ],
            PARSE_CONVO_MAX_TOKENS,
            purpose=f"parseConvo, {label}",
        )
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 500
    except ModelCallError as e:
        return jsonify({"error": str(e)}), 502

    # --- 3. Read the rows out of the reply --------------------------------
    try:
        rows, complete = parse_rows(reply)
    except ValueError as e:
        # Log the raw reply: if a prompt edit breaks the format (or the
        # reply was cut off at PARSE_CONVO_MAX_TOKENS), this shows it.
        print(f"[parseConvo, {label}] Could not read the AI's rows ({e}). Reply was:\n{reply}")
        return jsonify({"error": format_error}), 502

    if not complete:
        print(f"[parseConvo, {label}] The reply was cut off; showing the {len(rows)} complete row(s).")
    return jsonify({"rows": rows, "complete": complete})


@app.route("/api/verify", methods=["POST"])
def verify():
    """Answer one question about a hypothesis, strictly -- or refuse it.

        request  : {"hypothesis": str, "question": str}
        response : {"refused": bool, "answer": str}   answer = the reason when refused
                   or {"error": str}
    """
    # --- 1. Validate -----------------------------------------------------------
    try:
        hypothesis, question = validate_verify_request(request.get_json(silent=True))
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    # --- 2. Ask the AI ---------------------------------------------------------
    try:
        system_prompt = load_verify_prompt()
        reply = call_model(
            VERIFY_MODEL_NAME,
            [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": verify_message(hypothesis, question)},
            ],
            VERIFY_MAX_TOKENS,
            purpose="verify",
        )
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 500
    except ModelCallError as e:
        return jsonify({"error": str(e)}), 502

    # --- 3. Read the answer out of the reply -------------------------------
    try:
        refused, answer = parse_verify_reply(reply)
    except ValueError as e:
        print(f"[verify] Could not read the AI's reply ({e}). Reply was:\n{reply}")
        return jsonify({"error": VERIFY_FORMAT_ERROR}), 502
    return jsonify({"refused": refused, "answer": answer})


@app.route("/api/drawer", methods=["POST"])
def drawer():
    """Pick a random topic -- or two -- for a topic drawer.

        request  : {"word": "History before ~300 AD", "count": 1}
                   or, for a reroll, two lines:
                   {"word": "History before ~300 AD\nDo NOT give me \"Roman Aqueducts\". Try ..."}
                   count is 1 (the default) or 2 (Challenge Mode).
        response : count 1: {"topic": "Roman Aqueducts"}
                   count 2: {"topics": ["Roman Aqueducts", "Spartan Agoge"]}  (always different)
                   or {"error": str}

    One route for both, with a count (by decision): the request is the
    same, only how many topics come back differs. drawers.js decides the
    word (DRAWER_REQUESTS there); this route accepts any short text, so a
    new drawer needs no change here.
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

    # How many topics. `type(count) is int` rather than isinstance: in
    # Python, True is an int too, and {"count": true} shouldn't pass as 1.
    count = payload.get("count", 1)
    if type(count) is not int or count not in (1, 2):
        return jsonify({"error": "Expected 'count' to be 1 or 2."}), 400

    # --- 2. Ask the small model (once, or until there are two different) ----
    try:
        if count == 1:
            return jsonify({"topic": pick_topic(word)})
        return jsonify({"topics": pick_two_topics(word)})
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 500
    except ModelCallError as e:
        return jsonify({"error": str(e)}), 502


if __name__ == "__main__":
    # debug=True gives you auto-reload on save and tracebacks in the browser.
    # Fine for local prototyping; you would turn it off before exposing this
    # to anyone else.
    app.run(debug=True, port=5000)
