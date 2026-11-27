/*
  subgraph.js -- the conversation map.

  When a long enough conversation ends, review.js calls startMap(thread)
  here, and this file:
    1. sends the thread to POST /api/subgraph in the background, while you
       read the conversation window,
    2. opens the corkboard window when review.js asks (openMapWindow, after
       the conversation window's "See the map" button) -- "Noa is
       mapping..." if the answer isn't back yet,
    3. pins the answer to the board: one paper note per topic, its AREA
       proportional to its share of the conversation, placed in rings
       around the main topic by how many Wikipedia links away it is, with
       string between every two topics within 5 links of each other
       (the darker the string, the closer: red, orange, yellow, light
       gray, off-white). The strings are hidden until you hover a topic:
       then that topic's strings appear (see lightStringsOf).
    4. clicking a topic asks "Do you want to talk about X with Noa?" in a
       thought bubble on top of the map (askAboutTopic). "No" goes back to
       the map; "Yes!" is reported as "map-talk-about" (review.js does the
       rest).

  The conversation window and the map are one "review", and review.js
  runs it -- including the rule for which conversations get a map. This
  file only knows its own window, and reports what happens in it as events
  on `document`: "map-back" (the "Back" button), "map-closed" (the window
  closed, for any reason) and "map-talk-about" (with the topic: "Yes!" in
  the question bubble). parseConvo.js has the same shape for the
  conversation window.

  The question bubble is the shared thought bubble (cloud.js, loaded
  before this file, opens it; cloud.css draws it).

  The request goes through callModel() (callModel.js), the helper chat.js
  uses too. Drawing uses D3 v7, loaded from a CDN in index.html as the
  global `d3`.
  Positions come from a d3-force simulation that is run to the end before
  anything is drawn, so the map appears already settled and stays still.
  The simulation is kept in `mapSimulation`, and drawing is split into
  "create the elements" and "move them to node.x/node.y" (positionMap),
  so making it interactive later -- dragging a note and letting the others
  make room -- is a matter of reheating the simulation and calling
  positionMap on every tick.
*/

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const SUBGRAPH_URL = "/api/subgraph";

/*
  Sizes are in SVG units. The map is laid out to fit the board it's drawn
  on, measured in screen pixels, so one unit is one pixel -- unless a map
  is too big to fit, in which case the viewBox shrinks it to fit.

  A note's side is NOTE_SCALE * sqrt(value), which makes its AREA
  proportional to its value: a topic with 4x the share gets a note 2x as
  wide, and 4x the paper. (Side proportional to value would exaggerate big
  topics, because the eye judges size by area.) The scale is fixed rather
  than fitted, so a 30% topic looks the same size in every map.
*/
const NOTE_SCALE = 17;          // 100% -> 170px wide, 25% -> 85px, 4% -> 34px
const CAPTION_GAP = 4;          // between a note and its name tag
const CAPTION_MAX_WIDTH = 140;  // longer names wrap onto more lines
const CAPTION_PAD_X = 7;
const CAPTION_PAD_Y = 3;
const TOPIC_SPACING = 14;       // minimum empty space between two topics
const RING_GAP = 18;            // ...and between neighbouring rings
const MAX_ASPECT = 1.8;         // how much wider than tall (or taller than wide) rings may get
const PIN_RADIUS = 6;
const PIN_INSET = 9;            // how far below a note's top edge its pin is
const STRING_SAG = 0.08;        // how much a string droops, as a share of its length
// How many string colours there are: subgraph.css has a class for each,
// .links-1 (1 link apart, red) to .links-5 (5 links apart, off-white).
// They must match.
const STRING_SHADES = 5;
const VIEW_PADDING = 20;        // margin around the map
const LAYOUT_TICKS = 300;       // force-simulation steps (d3's default run length)

// Paper and pin colours, given out in turn. Pins use the block paints
// from style.css, so the board matches the rest of the desk.
const PAPER_COLORS = ["#fff1a6", "#ffd9e2", "#d3e9ff", "#d8f2d2", "#ffe2bf", "#e7dcff"];
const PIN_COLORS = ["var(--red)", "var(--blue)", "var(--green)", "var(--yellow)", "var(--orange)", "var(--purple)"];

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/*
  The latest map, exactly as the server sent it:
    { center, maxHops, nodes: [{id, value, hops}],
      edges: [{source, target, distance}], unmatched: [{title, value}] }
  Kept for later features; nothing else reads it yet.
*/
let lastSubgraph = null;

/*
  Topics Noa named that aren't pages in the dataset, with their shares:
  [{title, value}]. They are not drawn on the board (there is no node to
  pin them to), but they are listed under it and kept here for later use.
*/
let lastUnmatchedTopics = [];

// The d3-force simulation behind the current map (see the top comment).
let mapSimulation = null;

// The thread being mapped, so "Try again" can resend it.
let threadToMap = null;

// The topic the question bubble is asking about (a Wikipedia title).
let askedTopic = null;

/*
  A map that arrived while its window was closed, waiting to be drawn.
  drawMap() measures the board to fit the map to it, and a closed
  <dialog> has no size (everything measures 0), so drawing waits until
  openMapWindow() shows the board.
*/
let pendingMap = null;

/*
  The request in flight, if any. An AbortController is the browser's way
  to cancel a fetch: its `signal` goes to callModel(), which hands it to
  fetch(), and calling abort() then makes callModel throw an error with
  `aborted: true`. Ending the review calls cancelMap(), which calls
  abort(), so a map nobody is waiting for is never drawn.
*/
let mapController = null;

// ---------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------

const mapDialog = document.getElementById("subgraph-dialog");
const mapCloseButton = document.getElementById("subgraph-close");
const mapLoading = document.getElementById("subgraph-loading");
const mapProblem = document.getElementById("subgraph-problem");
const mapProblemText = document.getElementById("subgraph-problem-text");
const mapRetryButton = document.getElementById("subgraph-retry");
const mapArea = document.getElementById("subgraph-map");
const mapSvg = document.getElementById("subgraph-svg");
const mapFooter = document.getElementById("subgraph-footer");
const mapLegend = document.getElementById("subgraph-legend");
const mapUnmatched = document.getElementById("subgraph-unmatched");
const mapUnmatchedList = document.getElementById("subgraph-unmatched-list");
const mapBackButton = document.getElementById("subgraph-back");
const questionDialog = document.getElementById("map-question");
const questionTopic = document.getElementById("map-question-topic");
const questionNoButton = document.getElementById("map-question-no");
const questionYesButton = document.getElementById("map-question-yes");

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** "34%" for whole numbers, "12.5%" otherwise. */
function formatShare(value) {
  return (Number.isInteger(value) ? value : value.toFixed(1)) + "%";
}

/**
 * A small, repeatable tilt (-4..4 degrees) for a note, from its title.
 * A hash rather than Math.random(), so the same topic always hangs at the
 * same slant -- redrawing the map doesn't make every note jump.
 */
function tiltFor(title) {
  let hash = 0;
  for (const char of title) hash = (hash * 31 + char.codePointAt(0)) | 0;
  return ((Math.abs(hash) % 81) - 40) / 10;
}

/** Plural-aware ring names: "1 link away", "3 links away". */
function ringName(hops, maxHops) {
  if (hops > maxHops) return `more than ${maxHops} links away`;
  return hops === 1 ? "1 link away" : `${hops} links away`;
}

// ---------------------------------------------------------------------------
// The window's states
// ---------------------------------------------------------------------------

/*
  The board shows one of three things: "loading", "problem", or "map".
  One function switches between them, so no two can ever show at once.
  The footer (legend + "also discussed") is controlled separately because
  it also appears with the "nothing matched" problem.
*/
function showState(state) {
  mapLoading.hidden = state !== "loading";
  mapProblem.hidden = state !== "problem";
  mapArea.hidden = state !== "map";
  if (state !== "map") mapFooter.hidden = true;
}

function showProblem(message, { canRetry = true } = {}) {
  mapProblemText.textContent = message;     // textContent: the message may come from the server
  mapRetryButton.hidden = !canRetry;
  showState("problem");
}

/** The legend and the list of topics that couldn't be pinned. */
function renderFooter(unmatched, { showLegend }) {
  mapLegend.hidden = !showLegend;
  mapUnmatchedList.replaceChildren(...unmatched.map((topic) => {
    const item = document.createElement("li");
    item.textContent = `${topic.title} · ${formatShare(topic.value)}`;
    item.style.setProperty("--tilt", tiltFor(topic.title) / 2 + "deg");
    return item;
  }));
  mapUnmatched.hidden = unmatched.length === 0;
  mapFooter.hidden = !showLegend && unmatched.length === 0;
}

// ---------------------------------------------------------------------------
// Asking the server
// ---------------------------------------------------------------------------

/**
 * Start mapping a thread in the background. The window stays closed
 * (openMapWindow shows it). Which threads get a map is review.js's call.
 */
function startMap(thread) {
  threadToMap = thread;
  pendingMap = null;                     // a map of an older thread is no use

  // index.html loads D3 from a CDN; without it nothing can be drawn, so
  // say so (when the window opens) instead of spending an AI request on a
  // map that can't appear.
  if (typeof d3 === "undefined") {
    showProblem(
      "The graph library (D3) couldn't load, so the map can't be drawn. " +
      "Check your internet connection and refresh the page.",
      { canRetry: false },
    );
    return;
  }
  requestMap();
}

/**
 * Show the map window: the map if it's drawn, "Noa is mapping..." if it's
 * still on its way, or the problem if it failed. If the map arrived while
 * the window was closed, this is where it finally gets drawn.
 */
function openMapWindow() {
  if (!mapDialog.open) mapDialog.showModal();
  if (pendingMap) {
    const data = pendingMap;
    pendingMap = null;
    drawMap(data);
  }
}

function closeMapWindow() {
  mapDialog.close();
}

/** Stop waiting for a map: the review is over. */
function cancelMap() {
  if (mapController) mapController.abort();
  mapController = null;
  pendingMap = null;
}

/** For review.js, which needs to know when a close is really a switch. */
function mapWindowIsOpen() {
  return mapDialog.open;
}

/**
 * Send `threadToMap` to the server and draw what comes back.
 * Also what "Try again" runs.
 */
async function requestMap() {
  if (mapController) mapController.abort();          // only one request at a time
  const controller = new AbortController();
  mapController = controller;
  showState("loading");

  try {
    // callModel (callModel.js) returns the parsed map or throws a
    // ModelCallError whose message is ready to show.
    const data = await callModel(SUBGRAPH_URL, { messages: threadToMap }, {
      signal: controller.signal,
    });

    // A newer request replaced this one while it was running: ignore it.
    if (controller !== mapController) return;

    lastSubgraph = data;
    lastUnmatchedTopics = data.unmatched;
    // Draw now if the board is showing; otherwise when it's opened.
    if (mapDialog.open) drawMap(data);
    else pendingMap = data;

  } catch (error) {
    // Ending the review aborts the request on purpose: nothing to show.
    if (error.aborted || controller !== mapController) return;

    if (error instanceof ModelCallError) {
      showProblem(error.message);
    } else {
      // Anything else is a bug in the drawing code, not a failed request:
      // keep the details in the console, show a plain sentence.
      console.error(error);
      showProblem("The map couldn't be drawn. The details are in the browser console.");
    }

  } finally {
    if (controller === mapController) mapController = null;
  }
}

// ---------------------------------------------------------------------------
// Layout: rings by hop count
// ---------------------------------------------------------------------------
/*
  Every topic is treated as a box: its note with the name tag underneath.
    node.w, node.h : the box's size
    node.x, node.y : the box's CENTRE (what the forces move)
  The centre topic sits at (0, 0); the board's middle.

  The rings are ellipses rather than circles, stretched to the board's
  shape (up to MAX_ASPECT either way), so a wide window gets used side to
  side and a phone top to bottom, instead of leaving a third of the board
  empty. An ellipse with semi-axes a (across) and b (down) is described by
  a = b * aspect, so each ring only needs its b.
*/

/**
 * Give every node a ring, and a starting position on it.
 *
 * One ring per hop count that actually occurs, closest first, with
 * "more than maxHops / not linked" last. Empty hop counts get no ring, so
 * a map whose topics are all 1 or 2 links away isn't mostly empty space;
 * each ring is labelled with its real hop count, so nothing is lost.
 *
 * Each ring's size b is the largest of:
 *   evenB  - its share of the board, so the rings spread out to fill it,
 *   clearB - far enough out to clear the previous ring's boxes,
 *   roomB  - long enough around for all of its own boxes to fit.
 * That leaves room for everything, so the forces only have to tidy up.
 *
 * Returns the rings: [{ hops, a, b, members }].
 */
function layoutRings(nodes, maxHops, boardWidth, boardHeight) {
  const farHops = maxHops + 1;
  const ringOf = (node) => (node.hops === null ? farHops : node.hops);
  const aspect = Math.min(Math.max(boardWidth / boardHeight, 1 / MAX_ASPECT), MAX_ASPECT);
  // An ellipse's perimeter has no exact formula; Ramanujan's approximation
  // is within a fraction of a percent. With a = aspect * b, it is simply
  // b times this number.
  const perimeterPerB = Math.PI * (3 * (aspect + 1) - Math.sqrt((3 * aspect + 1) * (aspect + 3)));

  const centre = nodes.find((node) => node.isCentre);
  centre.x = 0;
  centre.y = 0;

  const others = nodes.filter((node) => !node.isCentre);
  const ringHops = [...new Set(others.map(ringOf))].sort((a, b) => a - b);
  const rings = ringHops.map((hops) => {
    const members = others.filter((node) => ringOf(node) === hops);
    return {
      hops,
      members,
      tallest: Math.max(...members.map((node) => node.h)),
      widest: Math.max(...members.map((node) => node.w)),
      // How much of the ring's length the boxes need. A box at the top of
      // a ring lies along it with its width, one at the side with its
      // height, so (w + h) / 2 is a fair average footprint.
      length: members.reduce((sum, node) => sum + (node.w + node.h) / 2 + TOPIC_SPACING, 0),
    };
  });
  if (rings.length === 0) return rings;     // just the centre topic

  // The largest b at which the outer ring's boxes still fit on the board,
  // both top-to-bottom and side-to-side.
  const outer = rings[rings.length - 1];
  const fitB = Math.min(
    boardHeight / 2 - VIEW_PADDING - outer.tallest / 2,
    (boardWidth / 2 - VIEW_PADDING - outer.widest / 2) / aspect,
  );

  let previousB = 0;
  let previousTallest = centre.h;
  rings.forEach((ring, ringIndex) => {
    const evenB = fitB * (ringIndex + 1) / rings.length;
    const clearB = previousB + (previousTallest + ring.tallest) / 2 + RING_GAP;
    const roomB = ring.length / perimeterPerB;
    ring.b = Math.max(evenB, clearB, roomB);
    ring.a = ring.b * aspect;

    // Starting positions: share the ring out by footprint, so big boxes
    // get a longer stretch. Each ring starts at a different angle, so
    // boxes on neighbouring rings don't all line up on one spoke.
    let angle = -Math.PI / 2 + ringIndex * 0.9;
    for (const node of ring.members) {
      const stretch = ((node.w + node.h) / 2 + TOPIC_SPACING) / ring.length * 2 * Math.PI;
      angle += stretch / 2;
      node.ring = ring;
      node.x = ring.a * Math.cos(angle);
      node.y = ring.b * Math.sin(angle);
      angle += stretch / 2;
    }

    previousB = ring.b;
    previousTallest = ring.tallest;
  });

  return rings;
}

/*
  Two hand-made forces. A d3 force is just a function the simulation calls
  on every tick with the current `alpha` (the "temperature", which cools
  from 1 towards 0), that nudges the nodes' velocities vx/vy; d3 then
  moves each node by its velocity. `initialize` is how the simulation
  hands the force its node list.
*/

/**
 * Pull each topic onto its ring's ellipse. (d3's own forceRadial does
 * the same for circles only.) The target is where the line from the
 * centre through the node meets the ellipse.
 */
function forceOntoRing(strength) {
  let nodes = [];
  function force(alpha) {
    for (const node of nodes) {
      const ring = node.ring;
      if (!ring) continue;                       // the centre has no ring
      const angle = Math.atan2(node.y / ring.b, node.x / ring.a);
      node.vx += (ring.a * Math.cos(angle) - node.x) * strength * alpha;
      node.vy += (ring.b * Math.sin(angle) - node.y) * strength * alpha;
    }
  }
  force.initialize = (simulationNodes) => { nodes = simulationNodes; };
  return force;
}

/**
 * Keep the topic boxes from overlapping. (d3's forceCollide treats every
 * node as a circle, which wastes a lot of room around wide name tags.)
 *
 * With at most 20 topics, simply checking every pair (190 checks) is
 * cheaper than anything clever. Two boxes overlap only if they overlap
 * on BOTH axes; they are then pushed apart along whichever axis needs
 * the smaller move. Like d3's collide, it looks at where the boxes are
 * about to be (position + velocity), not where they were.
 */
function forceBoxCollide() {
  let nodes = [];
  function force() {
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i];
        const b = nodes[j];
        const dx = (b.x + b.vx) - (a.x + a.vx);
        const dy = (b.y + b.vy) - (a.y + a.vy);
        const overlapX = (a.w + b.w) / 2 + TOPIC_SPACING - Math.abs(dx);
        const overlapY = (a.h + b.h) / 2 + TOPIC_SPACING - Math.abs(dy);
        if (overlapX <= 0 || overlapY <= 0) continue;

        const alongX = overlapX < overlapY;
        const direction = Math.sign(alongX ? dx : dy) || 1;
        const push = (alongX ? overlapX : overlapY) * direction;
        // A pinned node (the centre, fx set) can't move, so the other one
        // takes the whole push; otherwise they share it.
        const aShare = a.fx != null ? 0 : b.fx != null ? 1 : 0.5;
        if (alongX) { a.vx -= push * aShare; b.vx += push * (1 - aShare); }
        else        { a.vy -= push * aShare; b.vy += push * (1 - aShare); }
      }
    }
  }
  force.initialize = (simulationNodes) => { nodes = simulationNodes; };
  return force;
}

/**
 * Settle the layout with d3-force, then stop.
 *
 *   ring    -- pulls each box onto its ring (forceOntoRing)
 *   boxes   -- keeps boxes from overlapping (forceBoxCollide)
 *   string  -- a gentle pull between topics joined by a string, stronger
 *              for closer ones, so related topics on the same ring drift
 *              next to each other (d3's forceLink)
 * The centre topic is pinned in place with fx/fy.
 *
 * .stop() keeps d3 from animating on its own timer; tick() is then called
 * by hand, which runs the whole simulation instantly.
 */
function settleLayout(nodes, links) {
  const centre = nodes.find((node) => node.isCentre);
  centre.fx = 0;
  centre.fy = 0;

  mapSimulation = d3.forceSimulation(nodes)
    .force("ring", forceOntoRing(0.8))
    .force("boxes", forceBoxCollide())
    .force("string", d3.forceLink(links)
      .id((node) => node.id)                     // links name their ends by title
      .distance(0)
      .strength((link) => 0.01 / link.distance))
    .stop();

  for (let i = 0; i < LAYOUT_TICKS; i++) mapSimulation.tick();
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

/**
 * Shared SVG definitions: the soft shadow under notes and name tags, and
 * the faint one under strings.
 */
function addDefs(svg) {
  const defs = svg.append("defs");
  defs.append("filter")
      .attr("id", "paper-shadow")
      .attr("x", "-20%").attr("y", "-20%")
      .attr("width", "150%").attr("height", "150%")
    .append("feDropShadow")
      .attr("dx", 1.5).attr("dy", 2.5)
      .attr("stdDeviation", 2)
      .attr("flood-color", "#3d2410")
      .attr("flood-opacity", 0.35);

  /*
    The string shadow: faint and close, so the pale strings (yellow, light
    gray, off-white) stand out from the light cork (by decision).
    Its area is fixed in the map's own units (userSpaceOnUse) rather than
    sized to each string: a filter's default area is its shape's bounding
    box, and a string that runs nearly straight across has almost no
    height -- the shadow, and with it the string, would be cut away.
  */
  defs.append("filter")
      .attr("id", "string-shadow")
      .attr("filterUnits", "userSpaceOnUse")
      .attr("x", -5000).attr("y", -5000)
      .attr("width", 10000).attr("height", 10000)
    .append("feDropShadow")
      .attr("dx", 0).attr("dy", 1)
      .attr("stdDeviation", 0.6)
      .attr("flood-color", "#3d2410")
      .attr("flood-opacity", 0.45);
}

/**
 * The class that colours a string by its distance: "links-1" (closest,
 * red) to "links-5" (farthest, off-white). A distance outside 1..5 takes
 * the nearest end (by decision).
 */
function stringShadeClass(distance) {
  const shade = Math.min(Math.max(Math.round(distance), 1), STRING_SHADES);
  return "links-" + shade;
}

/**
 * Write a topic name into an SVG <text>, wrapped to CAPTION_MAX_WIDTH.
 *
 * SVG text never wraps by itself, so words are added one at a time to a
 * <tspan> (one per line), and a word that makes the line too long starts
 * the next one. getComputedTextLength() measures with the real font.
 */
function writeWrapped(textElement, words) {
  const text = d3.select(textElement);
  let tspan = text.append("tspan").attr("x", 0).attr("dy", 0);
  let line = [];
  for (const word of words) {
    line.push(word);
    tspan.text(line.join(" "));
    if (line.length > 1 && tspan.node().getComputedTextLength() > CAPTION_MAX_WIDTH) {
      line.pop();
      tspan.text(line.join(" "));
      line = [word];
      tspan = text.append("tspan").attr("x", 0).attr("dy", "1.1em").text(word);
    }
  }
}

// Where the parts of a topic's box are, from its centre (node.x, node.y).
const noteCentreY = (node) => node.y - node.h / 2 + node.side / 2;
const captionTopY = (node) => node.y - node.h / 2 + node.side + CAPTION_GAP;

/** Where a note's pin is: near its top edge, turned with the note's tilt. */
function pinPoint(node) {
  const reach = node.side / 2 - PIN_INSET;
  const tilt = node.tilt * Math.PI / 180;
  return [node.x + reach * Math.sin(tilt), noteCentreY(node) - reach * Math.cos(tilt)];
}

/** A string between two pins, drooping a little in the middle. */
function stringPath(link) {
  const [x1, y1] = pinPoint(link.source);
  const [x2, y2] = pinPoint(link.target);
  const droop = STRING_SAG * Math.hypot(x2 - x1, y2 - y1);
  // A quadratic curve: start, one control point below the midpoint, end.
  return `M${x1},${y1} Q${(x1 + x2) / 2},${(y1 + y2) / 2 + droop} ${x2},${y2}`;
}

/**
 * Move every element to its node's current position. Called once now;
 * the hook for animation and dragging later (see the top comment).
 */
/**
 * Show the strings attached to `node`, and hide all the others. Pass null
 * to hide every string. Runs when the mouse moves onto or off a topic.
 *
 * It only decides WHICH strings: it toggles the .is-lit class, and what a
 * lit (or unlit) string looks like -- visible, hidden, the fade between --
 * is up to subgraph.css. That keeps the look in the stylesheet, where the
 * rest of the map's look already is.
 *
 * link.source and link.target are the node objects themselves here (d3's
 * forceLink swapped the titles for the objects in settleLayout), so a
 * plain === tells whether a string ends at this topic.
 */
function lightStringsOf(node) {
  d3.select(mapSvg).selectAll(".string")
    .classed("is-lit", (link) => node !== null && (link.source === node || link.target === node));
}

/**
 * A topic on the map was clicked: ask "Do you want to talk about X with
 * Noa?" in the thought bubble, on top of the map. No trail (by decision):
 * the bubble just appears over the dimmed corkboard.
 */
function askAboutTopic(title) {
  askedTopic = title;
  questionTopic.textContent = title;      // textContent: the title is the AI's text
  openCloud(questionDialog);               // cloud.js
}

function positionMap(svg) {
  svg.selectAll(".note").attr("transform", (d) => `translate(${d.x},${noteCentreY(d)}) rotate(${d.tilt})`);
  svg.selectAll(".pin").attr("transform", (d) => `translate(${pinPoint(d)})`);
  svg.selectAll(".caption").attr("transform", (d) => `translate(${d.x},${captionTopY(d)})`);
  svg.selectAll(".string").attr("d", stringPath);
}

/**
 * The point on a ring for its label: the middle of the widest empty
 * stretch between its topics, so the label isn't hidden under a note.
 */
function labelPoint(ring) {
  const angles = ring.members
    .map((node) => Math.atan2(node.y / ring.b, node.x / ring.a))
    .sort((p, q) => p - q);
  let bestGap = -1;
  let bestAngle = -Math.PI / 2;
  angles.forEach((angle, i) => {
    // the gap from this topic to the next one round the ring
    const next = i + 1 < angles.length ? angles[i + 1] : angles[0] + 2 * Math.PI;
    if (next - angle > bestGap) {
      bestGap = next - angle;
      bestAngle = angle + (next - angle) / 2;
    }
  });
  return [ring.a * Math.cos(bestAngle), ring.b * Math.sin(bestAngle)];
}

/**
 * Set the viewBox: the board's own size (1 unit = 1px), centred on the
 * map -- or, if the map came out bigger than the board, the map's size,
 * which shrinks it to fit. Never zooms IN, so notes keep their true size.
 */
function fitView(svg, nodes, rings, boardWidth, boardHeight) {
  const outer = rings[rings.length - 1];
  let minX = outer ? -outer.a : 0, maxX = outer ? outer.a : 0;
  let minY = outer ? -outer.b : 0, maxY = outer ? outer.b : 0;
  for (const node of nodes) {
    minX = Math.min(minX, node.x - node.w / 2);
    maxX = Math.max(maxX, node.x + node.w / 2);
    minY = Math.min(minY, node.y - node.h / 2);
    maxY = Math.max(maxY, node.y + node.h / 2);
  }
  const width = Math.max(maxX - minX + 2 * VIEW_PADDING, boardWidth);
  const height = Math.max(maxY - minY + 2 * VIEW_PADDING, boardHeight);
  const left = (minX + maxX) / 2 - width / 2;
  const top = (minY + maxY) / 2 - height / 2;
  svg.attr("viewBox", [left, top, width, height].join(" "));
}

/** Draw the server's subgraph on the corkboard. */
function drawMap(data) {
  if (data.nodes.length === 0) {
    // Noa named topics, but none of them is a page in the dataset.
    showProblem("None of the topics Noa found are pages in the Wikipedia graph, so there's nothing to pin up.");
    renderFooter(data.unmatched, { showLegend: false });
    return;
  }

  showState("map");
  renderFooter(data.unmatched, { showLegend: true });

  // The board's size in pixels -- measurable now that it's showing.
  const boardWidth = mapArea.clientWidth;
  const boardHeight = mapArea.clientHeight;

  const svg = d3.select(mapSvg);
  svg.selectAll("*").remove();           // start from an empty board
  addDefs(svg);

  const centreTitle = data.center;

  // --- 1. One object per topic: the server's fields plus drawing info ----
  const nodes = data.nodes.map((node, i) => ({
    id: node.id,
    value: node.value,
    hops: node.hops,
    isCentre: node.id === centreTitle,
    side: NOTE_SCALE * Math.sqrt(node.value),
    tilt: tiltFor(node.id),
    paper: PAPER_COLORS[i % PAPER_COLORS.length],
    pinColor: PIN_COLORS[i % PIN_COLORS.length],
  }));
  // Copies, because forceLink replaces source/target titles with the node
  // objects themselves -- lastSubgraph should keep the server's version.
  const links = data.edges.map((edge) => ({ ...edge }));

  // --- 2. Layers, back to front ------------------------------------------
  // Strings run over the paper but under the pins and name tags, so the
  // names stay readable however many strings cross them.
  const ringLayer = svg.append("g").attr("class", "rings");
  const noteLayer = svg.append("g").attr("class", "notes");
  const stringLayer = svg.append("g").attr("class", "strings");
  const pinLayer = svg.append("g").attr("class", "pins");
  const captionLayer = svg.append("g").attr("class", "captions");

  // --- 3. Name tags first: their size is needed for the layout -----------
  const captions = captionLayer.selectAll(".caption")
    .data(nodes, (d) => d.id)            // keyed by title: ready for updates later
    .join("g")
      .attr("class", (d) => "caption" + (d.isCentre ? " centre" : ""));
  const tagPaper = captions.append("rect").attr("filter", "url(#paper-shadow)");
  captions.append("text").each(function (d) { writeWrapped(this, d.id.split(/\s+/)); });

  captions.each(function (d) {
    const text = this.querySelector("text");
    const box = text.getBBox();
    // Move the text down so its top sits CAPTION_PAD_Y below the tag's top.
    text.setAttribute("y", CAPTION_PAD_Y - box.y);
    d.captionWidth = box.width + 2 * CAPTION_PAD_X;
    d.captionHeight = box.height + 2 * CAPTION_PAD_Y;
    // The topic's box: the note with its name tag underneath.
    d.w = Math.max(d.side, d.captionWidth);
    d.h = d.side + CAPTION_GAP + d.captionHeight;
  });
  tagPaper
    .attr("x", (d) => -d.captionWidth / 2)
    .attr("width", (d) => d.captionWidth)
    .attr("height", (d) => d.captionHeight)
    .attr("rx", 2);

  // --- 4. Layout ------------------------------------------------------------
  const rings = layoutRings(nodes, data.maxHops, boardWidth, boardHeight);
  settleLayout(nodes, links);

  // --- 5. Rings (guides) with labels ---------------------------------------
  ringLayer.selectAll("ellipse")
    .data(rings)
    .join("ellipse")
      .attr("class", (ring) => "ring" + (ring.hops > data.maxHops ? " far" : ""))
      .attr("rx", (ring) => ring.a)
      .attr("ry", (ring) => ring.b);
  ringLayer.selectAll("text")
    .data(rings)
    .join("text")
      .attr("class", "ring-label")
      .attr("transform", (ring) => `translate(${labelPoint(ring)})`)
      .text((ring) => ringName(ring.hops, data.maxHops));

  // --- 6. Notes ---------------------------------------------------------------
  const notes = noteLayer.selectAll(".note")
    .data(nodes, (d) => d.id)
    .join("g")
      .attr("class", (d) => "note" + (d.isCentre ? " centre" : ""));
  notes.append("title").text((d) => {
    const where = d.isCentre ? "the main topic"
      : d.hops === null ? `more than ${data.maxHops} links from ${centreTitle}`
      : `${d.hops} link${d.hops === 1 ? "" : "s"} from ${centreTitle}`;
    return `${d.id}: ${formatShare(d.value)} of the conversation, ${where}`;
  });
  notes.append("rect")
    .attr("x", (d) => -d.side / 2)
    .attr("y", (d) => -d.side / 2)
    .attr("width", (d) => d.side)
    .attr("height", (d) => d.side)
    .attr("fill", (d) => d.paper)
    .attr("filter", "url(#paper-shadow)");
  notes.append("text")
    .attr("class", "share")
    .attr("y", (d) => d.side * 0.1)      // a little below centre, clear of the pin
    .style("font-size", (d) => Math.max(10, d.side * 0.3) + "px")
    .text((d) => formatShare(d.value));

  // --- 7. Strings: the closer the topics, the darker the string --------------
  // Every string is the same width; its colour shows the distance (by
  // decision): a class per distance, coloured in subgraph.css. They all
  // start hidden (subgraph.css) -- see step 10 for what shows them.
  stringLayer.selectAll(".string")
    // farthest first, so the closest (darkest) strings are drawn on top
    .data([...links].sort((a, b) => b.distance - a.distance))
    .join("path")
      .attr("class", (link) => "string " + stringShadeClass(link.distance))
      .attr("filter", "url(#string-shadow)");

  // --- 8. Pins ------------------------------------------------------------------
  const pins = pinLayer.selectAll(".pin")
    .data(nodes, (d) => d.id)
    .join("g")
      .attr("class", "pin");
  pins.append("circle").attr("class", "head").attr("r", PIN_RADIUS).style("fill", (d) => d.pinColor);
  pins.append("circle").attr("class", "shine").attr("r", PIN_RADIUS * 0.35)
    .attr("cx", -PIN_RADIUS * 0.3).attr("cy", -PIN_RADIUS * 0.3);

  // --- 9. Put everything in place and fit the view -----------------------------
  positionMap(svg);
  fitView(svg, nodes, rings, boardWidth, boardHeight);

  // --- 10. Hover a topic to see its strings, click it to talk about it -------
  // A topic is drawn as three separate elements in three layers -- its note,
  // its pin and its name tag -- so all three get the same listeners; each
  // carries the topic's node object as its d3 datum (the `d` below).
  //
  // Moving from a topic's note onto its own pin fires mouseleave (hide all)
  // and then mouseenter (show them again) within the same mouse move, so the
  // browser only ever paints the end result: no flicker.
  svg.selectAll(".note, .pin, .caption")
    .on("mouseenter", (event, d) => lightStringsOf(d))
    .on("mouseleave", () => lightStringsOf(null))
    .on("click", (event, d) => askAboutTopic(d.id));

  // A one-sentence description for screen readers.
  svg.attr("aria-label",
    `Map of our conversation around ${centreTitle}: ` +
    nodes.map((d) => `${d.id} ${formatShare(d.value)}`).join(", "));
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

mapRetryButton.addEventListener("click", requestMap);

mapCloseButton.addEventListener("click", closeMapWindow);

/*
  The question bubble. "No" just closes it, back to the map underneath (a
  click outside or Esc do the same: cloud.js and <dialog> handle those).
  Closing the bubble doesn't touch the map's window, so nothing else
  happens.

  "Yes!" closes it too, then announces the topic. review.js listens: it
  ends the review (closing the map) and fills the doodle pad. The bubble
  closes first so the "map-talk-about" listener runs with only the map
  left to close.
*/
questionNoButton.addEventListener("click", () => questionDialog.close());

questionYesButton.addEventListener("click", () => {
  questionDialog.close();
  document.dispatchEvent(new CustomEvent("map-talk-about", { detail: { topic: askedTopic } }));
});

// "Back" (to the conversation window): announce it; review.js does the switching.
mapBackButton.addEventListener("click", () => {
  document.dispatchEvent(new CustomEvent("map-back"));
});

/*
  "close" fires however the window closed: the knob, Esc (which <dialog>
  handles by itself), or review.js switching back to the conversation
  window. This file doesn't decide what that means; it reports it, and
  review.js decides (a switch, or the end of the review -- see review.js).

  Unlike Settings, clicking the dimmed backdrop does NOT close this
  window (nor the conversation window): a stray click shouldn't end the
  review.

  Note that aborting (in cancelMap) only stops the BROWSER waiting. The
  server still finishes the AI call it already started; its answer is
  just never used.
*/
mapDialog.addEventListener("close", () => {
  document.dispatchEvent(new CustomEvent("map-closed"));
});
