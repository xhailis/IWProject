/*
  research.js -- everything the Research Websites do on the page.

  Two parts:
    1. TRAY:      draw one ABC block per enabled site in the wooden tray,
                  and enforce the roulette lock: every compartment except
                  the winner gets a sliding wooden lid, and tugging at a lid
                  shows the "no cheating" note.
    2. ROULETTE:  the pinwheel block, the wheel overlay, the spin, and
                  choosing the one site you're allowed to use.

  What it reads from settings.js (which must load first):
    - appSettings.researchSites  the site list: name, url, colour, letter,
                                 and which ones are enabled
    - the "settings-changed" event, to know when to redraw

  It never modifies appSettings. The roulette lock below is kept here,
  not in settings, because it isn't a setting: the user doesn't choose it,
  can't change it, and it only lasts until the page is refreshed.
*/

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const CHEAT_MESSAGE =
  "No cheating the roulette! Lady luck has spoken and has assigned to you " +
  "thy sole source of information. No easy-way out - make do with what you got!";

const NOT_ENOUGH_SITES_MESSAGE =
  "Research Roulette needs at least 2 research websites switched on. " +
  "Turn more on in Settings (click the steel ball at the bottom of the tray).";

const MIN_SITES_FOR_ROULETTE = 2;

// How long the "no cheating" note stays up.
const CHEAT_NOTE_MS = 5000;

/*
  The bright colours for the letters of "RESEARCH ROULETTE" in the wheel
  overlay. These are the wheel's original colours, kept separate from the
  blocks' paint (SITE_COLORS) so the overlay looks exactly as before --
  the darker block paint would be hard to see on its dark background.
*/
const ROULETTE_TITLE_COLORS = [
  "#ff5d5d", "#ff9f43", "#ffd23f", "#3ddc84",
  "#2ec5ff", "#5b8cff", "#b57bff", "#ff6fd8",
];

// Spin feel. Longer duration or more turns = more suspense.
const SPIN_DURATION_MS = 5500;
const EXTRA_FULL_TURNS = 6;           // whole turns before it settles
const PAUSE_BEFORE_SPIN_MS = 600;     // let the overlay appear first

// Wheel size in CSS pixels (the canvas is drawn sharper; see sizeCanvas).
const WHEEL_SIZE = 320;

// Angles on a canvas are in radians, measured clockwise from "3 o'clock".
// A full turn is 2π; straight up (where our pointer is) is -π/2.
const FULL_TURN = Math.PI * 2;
const POINTER_ANGLE = -Math.PI / 2;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

// The id of the site the roulette chose, or null if it hasn't been spun.
// Once set, it stays set until the page is refreshed.
let lockedSiteId = null;

// Roulette-in-progress state. These only matter while the overlay is open.
let wheelSites = [];           // the sites on the wheel for this spin
let wheelAngle = 0;            // current rotation of the wheel, in radians
let pointerTilt = 0;           // how far the pointer is knocked sideways
let pendingWinnerId = null;    // chosen at spin start, locked in on close
let spinDelayTimerId = null;   // the short pause before the spin starts
let animationFrameId = null;

// ---------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------

const researchSitesContainer = document.getElementById("research-sites");
const rouletteButton = document.getElementById("roulette-button");
const cheatNote = document.getElementById("cheat-note");
const rouletteDialog = document.getElementById("roulette-dialog");
const rouletteTitle = document.getElementById("roulette-title");
const rouletteCanvas = document.getElementById("roulette-canvas");
const rouletteResult = document.getElementById("roulette-result");
const rouletteAcceptButton = document.getElementById("roulette-accept");

// The "2d context" is the object you actually draw with: it has all the
// methods like fillRect, arc and fillText. The <canvas> is just the surface.
const wheelContext = rouletteCanvas.getContext("2d");

// ===========================================================================
// 1. TRAY
// ===========================================================================

function getEnabledSites() {
  return appSettings.researchSites.filter((site) => site.enabled);
}

/**
 * Rebuild the tray's compartments from appSettings.
 *
 * Called once on load, on every "settings-changed" event, and when the
 * roulette locks. It rebuilds from scratch rather than patching, which
 * keeps the lock logic in one place: each compartment's look is decided
 * fresh in createCompartment().
 */
function renderResearchSites() {
  researchSitesContainer.replaceChildren();

  for (const site of getEnabledSites()) {
    researchSitesContainer.appendChild(createCompartment(site));
  }

  updateRouletteButton();
}

/** An ABC block in the site's paint colour, showing its letter. */
function createBlock(site) {
  const block = document.createElement("span");
  block.className = "block";
  // The colour goes to CSS as the --c variable, which both the painted
  // border and the letter use (see .block in style.css).
  block.style.setProperty("--c", site.color);
  block.setAttribute("aria-hidden", "true");
  const glyph = document.createElement("span");
  glyph.className = "glyph";
  glyph.textContent = site.letter;
  block.appendChild(glyph);
  return block;
}

/**
 * A sliding wooden lid for a closed compartment: the name carved in, and a
 * finger notch on the side you'd pull from.
 */
function createLid(name) {
  const lid = document.createElement("span");
  lid.className = "lid";
  lid.setAttribute("aria-hidden", "true");
  const notch = document.createElement("span");
  notch.className = "notch";
  const carved = document.createElement("span");
  carved.className = "carved";
  carved.textContent = name;
  lid.append(notch, carved);
  return lid;
}

/**
 * Build one compartment:  [block]
 *                          Name
 *
 * Normally it's an <a> that opens the site in a new tab. When the roulette
 * has locked the tray to a different site, it becomes a closed
 * compartment instead -- see "CLOSED" below.
 */
function createCompartment(site) {
  const label = document.createElement("span");
  label.className = "cell-label";
  label.textContent = site.name;

  const isClosed = lockedSiteId !== null && site.id !== lockedSiteId;

  if (isClosed) {
    /*
      CLOSED. This is a plain <div>, not a link, and it has no href at all.
      Blocking a link's click alone would leave loopholes: middle-click,
      Cmd/Ctrl+click and right-click -> "Open in New Tab" all open a link
      without a normal click. With no link, there's nothing to open.

      role="button" + tabindex="0" still let keyboard users reach it and
      "try" the lid (see the keydown listener further down).
    */
    const cell = document.createElement("div");
    cell.className = "cell lidded";
    cell.setAttribute("role", "button");
    cell.tabIndex = 0;
    cell.setAttribute("aria-disabled", "true");
    cell.setAttribute("aria-label", site.name + " (closed by the Research Roulette)");
    cell.append(createBlock(site), label, createLid(site.name));
    return cell;
  }

  const link = document.createElement("a");
  link.className = "cell";
  link.href = site.url;
  // New tab, so the conversation in this tab survives. noopener/noreferrer:
  // the new tab gets no handle back to this page.
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.title = "Open " + site.name;
  link.append(createBlock(site), label);
  return link;
}

// ---------------------------------------------------------------------------
// Tugging at a closed lid
// ---------------------------------------------------------------------------

/**
 * The lid tries to slide open, catches, and snaps shut (the "rattle"
 * animation in research.css), and the "no cheating" note pops up beside it.
 */
function tugLid(cell) {
  // Removing and re-adding the class restarts the animation if you click
  // again mid-rattle. Reading offsetWidth in between forces the browser to
  // notice the class was gone.
  cell.classList.remove("rattle");
  void cell.offsetWidth;
  cell.classList.add("rattle");
  showCheatNote(cell);
}

/**
 * Show the paper note just to the right of `cell`, vertically centred on
 * it but kept inside the window. It hides itself after CHEAT_NOTE_MS, or
 * when clicked.
 */
function showCheatNote(cell) {
  cheatNote.textContent = CHEAT_MESSAGE;
  cheatNote.hidden = false;

  const cellBox = cell.getBoundingClientRect();
  const noteBox = cheatNote.getBoundingClientRect();
  const fitsBeside = cellBox.right + 18 + noteBox.width <= window.innerWidth - 12;

  if (fitsBeside) {
    // Beside the tray, vertically centred on the compartment but kept on screen.
    const cellMiddle = cellBox.top + cellBox.height / 2;
    const wantedTop = cellMiddle - noteBox.height / 2;
    const top = Math.max(12, Math.min(wantedTop, window.innerHeight - noteBox.height - 12));
    cheatNote.style.left = (cellBox.right + 18) + "px";
    cheatNote.style.top = top + "px";
    // Point the note's little tail at the compartment, even when the note
    // had to be nudged up or down to stay on screen.
    cheatNote.style.setProperty("--tail-y", (cellMiddle - top) + "px");
    cheatNote.classList.remove("below");
  } else {
    // Narrow screens (the tray is a row across the top): drop it underneath.
    const left = Math.max(12, Math.min(cellBox.left, window.innerWidth - noteBox.width - 12));
    cheatNote.style.left = left + "px";
    cheatNote.style.top = (cellBox.bottom + 14) + "px";
    cheatNote.classList.add("below");
  }

  clearTimeout(showCheatNote.timer);
  showCheatNote.timer = setTimeout(hideCheatNote, CHEAT_NOTE_MS);
}

function hideCheatNote() {
  cheatNote.hidden = true;
}

/*
  Event delegation: ONE listener on the container catches clicks on every
  compartment inside it, because clicks "bubble" up from the clicked element
  through its parents. The compartments are thrown away and rebuilt on
  every render, but the container never is, so the listener never needs
  re-attaching. closest(".lidded") walks up from whatever was actually
  clicked (the lid, the notch, the carved name) to the compartment.
*/
researchSitesContainer.addEventListener("click", (event) => {
  const closed = event.target.closest(".lidded");
  if (closed) tugLid(closed);
});
researchSitesContainer.addEventListener("keydown", (event) => {
  const closed = event.target.closest(".lidded");
  if (closed && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();          // stop the space bar scrolling the page
    tugLid(closed);
  }
});
// Tidy up the class when the rattle ends, so it can play again next time.
researchSitesContainer.addEventListener("animationend", (event) => {
  const cell = event.target.closest(".lidded");
  if (cell) cell.classList.remove("rattle");
});
cheatNote.addEventListener("click", hideCheatNote);

// ===========================================================================
// 2. ROULETTE
// ===========================================================================

/**
 * The roulette can be spun once per page load. After that its compartment
 * gets a lid too -- it's spent until a refresh.
 */
function updateRouletteButton() {
  const alreadySpun = lockedSiteId !== null;
  rouletteButton.classList.toggle("lidded", alreadySpun);
  rouletteButton.setAttribute("aria-disabled", alreadySpun ? "true" : "false");
  rouletteButton.title = alreadySpun
    ? "Lady luck has spoken for this session."
    : "Spin the Research Roulette";

  const hasLid = rouletteButton.querySelector(".lid") !== null;
  if (alreadySpun && !hasLid) rouletteButton.appendChild(createLid("Roulette"));
}

/**
 * Turn "RESEARCH ROULETTE" into one <span> per letter, each in the next
 * palette colour. Runs once on load.
 *
 * The heading keeps its readable text in aria-label, and the letter spans
 * are hidden from screen readers -- otherwise it would be read out as
 * "R. E. S. E. A. R. C. H...".
 */
function colorizeRouletteTitle() {
  const text = rouletteTitle.textContent.trim();
  rouletteTitle.textContent = "";
  rouletteTitle.setAttribute("aria-label", text);

  let letterNumber = 0;
  for (const character of text) {
    if (character === " ") {
      rouletteTitle.append(" ");
      continue;
    }
    const letter = document.createElement("span");
    letter.className = "roulette-letter";
    letter.textContent = character;
    letter.setAttribute("aria-hidden", "true");
    letter.style.color = ROULETTE_TITLE_COLORS[letterNumber % ROULETTE_TITLE_COLORS.length];
    // Staggered delays turn one bobbing animation into a wave (research.css).
    letter.style.animationDelay = (letterNumber * 0.07) + "s";
    rouletteTitle.appendChild(letter);
    letterNumber += 1;
  }
}

// ---------------------------------------------------------------------------
// Drawing the wheel
// ---------------------------------------------------------------------------

/**
 * Make the canvas sharp on high-resolution (e.g. Retina) screens.
 *
 * A canvas is a grid of pixels. On a Retina display, one CSS pixel is 2x2
 * real pixels, so a 320-pixel canvas stretched over it looks blurry. We
 * give the canvas 2x as many real pixels (width/height attributes), keep
 * its on-screen size at 320 CSS pixels, and scale all drawing by 2 so we
 * can keep thinking in CSS pixels.
 */
function sizeCanvas() {
  const pixelRatio = window.devicePixelRatio || 1;
  rouletteCanvas.width = WHEEL_SIZE * pixelRatio;
  rouletteCanvas.height = WHEEL_SIZE * pixelRatio;
  wheelContext.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
}

/**
 * Read a colour variable so the canvas matches the overlay around it.
 * It reads from the roulette dialog itself, because research.css gives the
 * dialog its own (dark) colour variables, separate from the wooden desk's.
 */
function themeColor(variableName) {
  return getComputedStyle(rouletteDialog)
    .getPropertyValue(variableName)
    .trim();
}

/**
 * Dark or white text, whichever reads better on a slice of colour `hex`.
 *
 * The slices use the blocks' paint, which ranges from light (orange) to
 * dark (blue, brown). This uses the standard "relative luminance" formula
 * (how bright a colour looks to the eye -- green counts most, blue least)
 * and picks white text for dark slices, dark text for light ones.
 */
function textColorOn(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const linear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const luminance = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  return luminance > 0.22 ? "#15171c" : "#ffffff";
}

/**
 * Shorten text with "…" until it fits in maxWidth pixels.
 * measureText asks the canvas how wide a string would be in the current font.
 */
function fitText(text, maxWidth) {
  if (wheelContext.measureText(text).width <= maxWidth) return text;
  let shortened = text;
  while (shortened.length > 1 && wheelContext.measureText(shortened + "…").width > maxWidth) {
    shortened = shortened.slice(0, -1);
  }
  return shortened + "…";
}

/**
 * Draw the whole wheel at the current wheelAngle and pointerTilt.
 *
 * A canvas has no memory of "objects" -- it's just paint. So to animate,
 * we wipe it and repaint everything, about 60 times a second. That sounds
 * wasteful but it's how all canvas animation works, and a few pie slices
 * take well under a millisecond.
 */
function drawWheel() {
  const ctx = wheelContext;
  const center = WHEEL_SIZE / 2;
  const radius = WHEEL_SIZE / 2 - 18;        // leave room for the pointer
  const sliceAngle = FULL_TURN / wheelSites.length;
  const panelColor = themeColor("--panel");
  const textColor = themeColor("--text");

  ctx.clearRect(0, 0, WHEEL_SIZE, WHEEL_SIZE);

  // --- the coloured slices, each with its site's name ---
  wheelSites.forEach((site, index) => {
    const startAngle = wheelAngle + index * sliceAngle;

    // A slice = a path from the centre, along an arc, and back.
    ctx.beginPath();
    ctx.moveTo(center, center);
    ctx.arc(center, center, radius, startAngle, startAngle + sliceAngle);
    ctx.closePath();
    ctx.fillStyle = site.color;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = panelColor;             // thin dark gaps between slices
    ctx.stroke();

    /*
      The label. Rather than working out where rotated text should go,
      we move and rotate the *canvas* so that "along the middle of this
      slice" becomes a plain horizontal line, draw ordinary text on it,
      then put the canvas back. save()/restore() bracket that temporary
      change.
    */
    ctx.save();
    ctx.translate(center, center);
    ctx.rotate(startAngle + sliceAngle / 2);
    ctx.fillStyle = textColorOn(site.color);  // dark text on light slices, white on dark
    ctx.font = "700 15px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText(fitText(site.name, radius * 0.62), radius - 14, 0);
    ctx.restore();
  });

  // --- outer rim ---
  ctx.beginPath();
  ctx.arc(center, center, radius, 0, FULL_TURN);
  ctx.lineWidth = 4;
  ctx.strokeStyle = textColor;
  ctx.stroke();

  // --- centre hub ---
  ctx.beginPath();
  ctx.arc(center, center, 24, 0, FULL_TURN);
  ctx.fillStyle = panelColor;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = textColor;
  ctx.stroke();
  ctx.fillStyle = textColor;
  ctx.font = "800 20px system-ui, -apple-system, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("?", center, center + 1);

  // --- the pointer: a triangle at the top, pointing down into the wheel.
  // It's drawn after (on top of) the wheel and does not rotate with it,
  // except for the little knock-back tilt when a slice edge passes it.
  ctx.save();
  ctx.translate(center, 6);
  ctx.rotate(pointerTilt);
  ctx.beginPath();
  ctx.moveTo(-13, 0);
  ctx.lineTo(13, 0);
  ctx.lineTo(0, 30);
  ctx.closePath();
  ctx.fillStyle = textColor;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = panelColor;
  ctx.stroke();
  ctx.restore();
}

// ---------------------------------------------------------------------------
// Spinning
// ---------------------------------------------------------------------------

/**
 * Which slice is under the pointer when the wheel is at `angle`?
 *
 * Slice i covers the angles from (angle + i*slice) to (angle + (i+1)*slice).
 * So we measure how far the pointer is past the start of slice 0, and
 * divide by the slice size. The "% FULL_TURN, + FULL_TURN, % FULL_TURN"
 * dance keeps the result between 0 and one full turn, because JavaScript's
 * % can return negative numbers.
 */
function sliceUnderPointer(angle) {
  const sliceAngle = FULL_TURN / wheelSites.length;
  const distance = (((POINTER_ANGLE - angle) % FULL_TURN) + FULL_TURN) % FULL_TURN;
  return Math.floor(distance / sliceAngle);
}

/**
 * "Ease out": starts fast and slows to a stop, like a real wheel losing
 * momentum. Takes t from 0 to 1 (time) and returns 0 to 1 (distance).
 * At t = 0.5 it has already covered ~94% of the distance.
 */
function easeOutQuart(t) {
  return 1 - Math.pow(1 - t, 4);
}

/**
 * Spin the wheel so it stops with `winnerIndex` under the pointer.
 *
 * Note the order: the winner is picked FIRST, fairly, with Math.random(),
 * and the animation is then worked out backwards to land on it. The
 * spinning is theatre. This is how digital prize wheels generally work,
 * and it guarantees what the wheel shows and what gets locked always agree.
 */
function spinTo(winnerIndex) {
  const sliceAngle = FULL_TURN / wheelSites.length;

  // Stop somewhere inside the winning slice, not always dead centre --
  // anywhere from 20% to 80% of the way across it (never on an edge,
  // where it would look ambiguous).
  const positionInSlice = 0.2 + Math.random() * 0.6;

  // The wheel angle at which that spot sits under the pointer (rearranging
  // the formula in sliceUnderPointer)...
  const landingAngle = POINTER_ANGLE - (winnerIndex + positionInSlice) * sliceAngle;

  // ...then how much further we must turn from where we are to reach it,
  // plus several whole extra turns for drama.
  const startAngle = wheelAngle;
  const remainder = (((landingAngle - startAngle) % FULL_TURN) + FULL_TURN) % FULL_TURN;
  const endAngle = startAngle + EXTRA_FULL_TURNS * FULL_TURN + remainder;

  const startTime = performance.now();
  let lastSlice = sliceUnderPointer(startAngle);

  /*
    requestAnimationFrame(fn) asks the browser to call fn right before it
    next paints the screen (~60 times a second), passing the current time.
    Each frame we compute where the wheel should be *at this moment* from
    the elapsed time, rather than nudging it a fixed amount per frame --
    so the spin takes the same time on a slow laptop as a fast one.
  */
  function animateFrame(now) {
    const progress = Math.min((now - startTime) / SPIN_DURATION_MS, 1);
    wheelAngle = startAngle + (endAngle - startAngle) * easeOutQuart(progress);

    // Every time a slice edge passes the pointer, knock it sideways; it
    // then springs back a bit each frame. That's the "tick-tick-tick".
    const currentSlice = sliceUnderPointer(wheelAngle);
    if (currentSlice !== lastSlice) {
      pointerTilt = 0.35;
      lastSlice = currentSlice;
    }
    pointerTilt *= 0.82;

    drawWheel();

    if (progress < 1) {
      animationFrameId = requestAnimationFrame(animateFrame);
    } else {
      finishSpin();
    }
  }

  animationFrameId = requestAnimationFrame(animateFrame);
}

function finishSpin() {
  animationFrameId = null;
  pointerTilt = 0;
  drawWheel();

  const winner = wheelSites.find((site) => site.id === pendingWinnerId);

  // "Lady luck has chosen: <Name>" -- the name in the winner's colour.
  // textContent for the name, since site names can be user-typed.
  rouletteResult.textContent = "Lady luck has chosen: ";
  const winnerName = document.createElement("strong");
  winnerName.textContent = winner.name;
  winnerName.style.color = winner.color;
  rouletteResult.appendChild(winnerName);

  rouletteAcceptButton.hidden = false;
  rouletteAcceptButton.focus();
}

/**
 * Open the overlay and start the spin.
 *
 * `[...getEnabledSites()]` copies the list, so the wheel keeps exactly the
 * sites it started with even if the list changes elsewhere mid-spin.
 */
function startRoulette() {
  wheelSites = [...getEnabledSites()];
  wheelAngle = 0;
  pointerTilt = 0;

  const winnerIndex = Math.floor(Math.random() * wheelSites.length);
  pendingWinnerId = wheelSites[winnerIndex].id;

  rouletteResult.textContent = "";
  rouletteAcceptButton.hidden = true;

  rouletteDialog.showModal();
  sizeCanvas();
  drawWheel();

  spinDelayTimerId = setTimeout(() => {
    spinDelayTimerId = null;
    spinTo(winnerIndex);
  }, PAUSE_BEFORE_SPIN_MS);
}

/**
 * Lock the sidebar to the winner. Runs whenever the overlay closes.
 *
 * Normally that's the "Accept fate" button. But browsers don't always let
 * a page stop Esc from closing a dialog (Chrome closes it anyway on a
 * second Esc press), so instead of fighting that, we make closing the
 * overlay by ANY route mean "accept". The winner was already decided when
 * the spin started, so escaping early just skips the show -- it doesn't
 * dodge the result.
 */
function lockInWinner() {
  // Stop anything still scheduled: the pre-spin pause, or the spin itself.
  if (spinDelayTimerId !== null) {
    clearTimeout(spinDelayTimerId);
    spinDelayTimerId = null;
  }
  if (animationFrameId !== null) {
    cancelAnimationFrame(animationFrameId);
    animationFrameId = null;
  }
  if (pendingWinnerId === null) return;

  lockedSiteId = pendingWinnerId;
  pendingWinnerId = null;
  renderResearchSites();
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

rouletteButton.addEventListener("click", () => {
  // Already spun this session: the roulette's compartment has a lid now.
  if (lockedSiteId !== null) {
    tugLid(rouletteButton);
    return;
  }

  if (getEnabledSites().length < MIN_SITES_FOR_ROULETTE) {
    alert(NOT_ENOUGH_SITES_MESSAGE);
    return;
  }

  startRoulette();
});

rouletteAcceptButton.addEventListener("click", () => {
  rouletteDialog.close();
});

// Ask the browser not to close the overlay on Esc (it may do so anyway on
// a repeat press -- see lockInWinner).
rouletteDialog.addEventListener("cancel", (event) => {
  event.preventDefault();
});

// "close" fires however the dialog closed.
rouletteDialog.addEventListener("close", lockInWinner);

// Let the roulette's lid rattle again next time it's tugged.
rouletteButton.addEventListener("animationend", () => rouletteButton.classList.remove("rattle"));

// Redraw the tray whenever the settings change.
document.addEventListener("settings-changed", renderResearchSites);

// ---------------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------------
// settings.js has already built appSettings by the time this runs, but it
// doesn't announce the initial state with an event -- so draw once now.

colorizeRouletteTitle();
renderResearchSites();
