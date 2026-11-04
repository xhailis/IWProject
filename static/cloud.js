/*
  cloud.js -- the comic thought bubble's behaviour, shared by the topic
  drawers (drawers.js) and the map's "talk about this?" question
  (subgraph.js).

  A bubble is a <dialog class="cloud-dialog"> (markup: the cloud.shape()
  macro in templates/cloud.html, look: cloud.css). This file gives every
  such dialog the same behaviour:
    - openCloud(dialog, {from}) shows it, optionally with a trail of
      little bubbles leading back to the element it came from;
    - a click outside the cloud closes it (set up once, below, for every
      .cloud-dialog in the page);
    - closing removes the trail, and resizing the window redraws it.

  What's INSIDE a bubble, and what closing it means (cancel a request,
  slide a drawer back in...), stays with each feature: they listen for
  the dialog's own "close" event.

  Loaded before drawers.js and subgraph.js, which call openCloud().
*/

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/*
  The trail: about one bubble every TRAIL_SPACING px between the element
  and the cloud (at least TRAIL_MIN, at most TRAIL_MAX), growing from
  TRAIL_SIZE_START px at the element to TRAIL_SIZE_END px at the cloud.
*/
const TRAIL_SPACING = 42;
const TRAIL_MIN = 4;
const TRAIL_MAX = 12;
const TRAIL_SIZE_START = 10;
const TRAIL_SIZE_END = 30;
const TRAIL_STAGGER_MS = 45;     // the bubbles pop in one after another, element first

/*
  The cloud drawing's geometry, in the coordinates of its SVG viewBox
  (templates/cloud.html: viewBox="0 0 640 400"). Its bumps sit on an
  ellipse 262 x 146 around the middle (320, 200) and reach about 38
  further out; the trail ends just outside them. If the cloud path is
  ever redrawn, these are the numbers to update.
*/
const CLOUD_VIEW_WIDTH = 640;
const CLOUD_CENTRE_X = 320;
const CLOUD_CENTRE_Y = 200;
const CLOUD_REACH_X = 262 + 38;
const CLOUD_REACH_Y = 146 + 38;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/*
  For each open bubble that has a trail: the element the trail starts
  from, so a window resize can redraw it. A Map (dialog -> element)
  rather than one variable, because nothing stops two bubbles being open
  at once in the future.
*/
const trailSources = new Map();

// ---------------------------------------------------------------------------
// Opening
// ---------------------------------------------------------------------------

/**
 * Show a thought bubble.
 *
 * @param {HTMLDialogElement} dialog - a <dialog class="cloud-dialog">
 * @param {object}  [options]
 * @param {Element} [options.from] - draw a trail from this element (e.g.
 *                                   the clicked drawer). Leave it out for
 *                                   a bubble without a trail.
 */
function openCloud(dialog, { from = null } = {}) {
  if (!dialog.open) dialog.showModal();
  if (from) {
    trailSources.set(dialog, from);
    drawCloudTrail(dialog, from);
  }
}

// ---------------------------------------------------------------------------
// The trail
// ---------------------------------------------------------------------------

/**
 * Lay a line of small bubbles from just under `from` to the edge of the
 * cloud, more of them for a longer way.
 *
 * The cloud's edge is found on its ellipse (see the CLOUD_ settings) in
 * the direction of the element. Positions are window coordinates, because
 * the bubbles are position: fixed. They go into the dialog's own
 * .cloud-trail element, so they're part of the dialog (and of the top
 * layer it's shown in).
 */
function drawCloudTrail(dialog, from) {
  const trail = dialog.querySelector(".cloud-trail");
  if (!trail) return;

  const start = from.getBoundingClientRect();
  // The dialog's box rather than the cloud's: the cloud is in the middle
  // of its grow-in animation, and its scaled-down box would put the trail
  // in the wrong place. The dialog has no padding, so the boxes match.
  const box = dialog.getBoundingClientRect();
  const scale = box.width / CLOUD_VIEW_WIDTH;
  const centreX = box.left + CLOUD_CENTRE_X * scale;
  const centreY = box.top + CLOUD_CENTRE_Y * scale;

  const startX = start.left + start.width / 2;
  const startY = start.bottom + 8;
  // The angle on the ellipse that points at the element, then that point.
  const angle = Math.atan2((startY - centreY) / CLOUD_REACH_Y, (startX - centreX) / CLOUD_REACH_X);
  const endX = centreX + Math.cos(angle) * CLOUD_REACH_X * scale;
  const endY = centreY + Math.sin(angle) * CLOUD_REACH_Y * scale;

  const distance = Math.hypot(endX - startX, endY - startY);
  const count = Math.max(TRAIL_MIN, Math.min(TRAIL_MAX, Math.round(distance / TRAIL_SPACING)));

  trail.replaceChildren();
  for (let i = 0; i < count; i++) {
    const t = (i + 0.5) / count;                   // 0 = at the element, 1 = at the cloud
    const bubble = document.createElement("span");
    bubble.className = "trail";
    bubble.style.setProperty("--s", TRAIL_SIZE_START + (TRAIL_SIZE_END - TRAIL_SIZE_START) * t + "px");
    bubble.style.left = startX + (endX - startX) * t + "px";
    bubble.style.top = startY + (endY - startY) * t + "px";
    bubble.style.animationDelay = i * TRAIL_STAGGER_MS + "ms";
    trail.append(bubble);
  }
}

// ---------------------------------------------------------------------------
// Events, for every bubble in the page
// ---------------------------------------------------------------------------

for (const dialog of document.querySelectorAll(".cloud-dialog")) {
  /*
    Close on a click outside the cloud. A click on the dimmed backdrop is
    reported as a click on the <dialog> itself, and so is a click on the
    transparent corners around the cloud drawing (cloud.css lets those
    fall through). Clicks on the cloud or its buttons have a different
    target, so they don't close it.
  */
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });

  // However it closed (outside click, Esc, a button): forget the trail.
  // The feature's own "close" listener runs as well, for its own clean-up.
  dialog.addEventListener("close", () => {
    trailSources.delete(dialog);
    const trail = dialog.querySelector(".cloud-trail");
    if (trail) trail.replaceChildren();
  });
}

// The window changing size moves both the element and the cloud.
window.addEventListener("resize", () => {
  for (const [dialog, from] of trailSources) {
    if (dialog.open) drawCloudTrail(dialog, from);
  }
});
