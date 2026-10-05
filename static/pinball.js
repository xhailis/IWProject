/*
  pinball.js -- the settings ball and the two spring platforms under it.

  The bottom of the research tray is split into a left and a right
  platform, each on a spring. The round button under a platform pops it
  up; if the ball is on it (or just about to land on it), the ball is
  thrown up into the tray. It rolls over the blocks, bounces off the
  tray's walls, and comes to rest on whichever platform it lands on.

  The ball is also the Settings button: clicking it calls openSettings()
  from settings.js (which must load first).

  Everything here is a small, hand-rolled physics loop -- position,
  velocity and gravity updated once per animation frame -- rather than a
  physics library, because one ball and four walls don't need one.
*/

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

const BALL_RADIUS = 19;       // px; half the ball's 38px size in pinball.css
const GRAVITY = 1500;         // px/s², pulling the ball back down to the floor
const LAUNCH_SPEED = 1750;    // every pop throws the ball with the same force
const CATCH_WINDOW = 40;      // px above a platform where a falling ball is hit by it rising
const EARLY_PRESS_MS = 150;   // a press this soon before the ball lands still counts
const WALL_BOUNCE = 0.78;     // share of sideways speed kept after hitting a wall
const FLOOR_BOUNCE = 0.35;    // share of falling speed kept after hitting a platform
const TRAY_INSET_X = 10;      // how far inside the tray's edges the walls are
const TRAY_INSET_TOP = 12;

// ---------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------

const pinballTray = document.getElementById("research-bar");
const pinballFloor = document.getElementById("pinball-floor");
const settingsBall = document.getElementById("settings-ball");
const platformParts = {
  left: {
    platform: document.getElementById("platform-left"),
    spring:   document.getElementById("spring-left"),
    button:   document.getElementById("pop-left"),
  },
  right: {
    platform: document.getElementById("platform-right"),
    spring:   document.getElementById("spring-right"),
    button:   document.getElementById("pop-right"),
  },
};

// On narrow screens the tray is a row across the top with no room to
// bounce, so the ball is just a plain settings button (see pinball.css).
const narrowScreen = window.matchMedia("(max-width: 760px)");

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

// Ball position (its centre) and velocity, in px and px/s, measured from
// the tray's top-left corner.
let ballX = 0, ballY = 0, ballVX = 0, ballVY = 0;
let ballMode = "rest";        // "rest" (on a platform) | "flying"
let walls = null;             // filled in by measureTray()
let lastFrameTime = null;
// A press made while the ball was still in the air: { side, until }.
let pendingPop = null;

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/**
 * Work out the walls, ceiling and resting height inside the tray.
 *
 * offsetTop is used rather than getBoundingClientRect() on purpose: it
 * ignores CSS transforms, so a platform that happens to be mid-pop doesn't
 * throw the numbers off.
 */
function measureTray() {
  walls = {
    left:   TRAY_INSET_X + BALL_RADIUS,
    right:  pinballTray.clientWidth - TRAY_INSET_X - BALL_RADIUS,
    top:    TRAY_INSET_TOP + BALL_RADIUS,
    middle: pinballTray.clientWidth / 2,
    // the ball's centre when it sits on a platform
    restY:  pinballFloor.offsetTop + platformParts.left.platform.offsetTop - BALL_RADIUS,
  };
}

function sideUnderBall() {
  return ballX < walls.middle ? "left" : "right";
}

function drawBall() {
  settingsBall.style.transform = `translate(${ballX - BALL_RADIUS}px, ${ballY - BALL_RADIUS}px)`;
}

// ---------------------------------------------------------------------------
// Popping and launching
// ---------------------------------------------------------------------------

/** Restart a CSS animation, even if it's already running. */
function replayAnimation(element, className) {
  element.classList.remove(className);
  void element.offsetWidth;        // makes the browser notice the class was gone
  element.classList.add(className);
}

/** Throw the ball up from `side`, slightly toward the other side. */
function launchBall(side) {
  ballY = Math.min(ballY, walls.restY);
  ballVY = -LAUNCH_SPEED * (0.92 + Math.random() * 0.12);
  ballVX = (side === "left" ? 1 : -1) * (110 + Math.random() * 190);
  if (ballMode !== "flying") {
    ballMode = "flying";
    settingsBall.classList.add("flying");
    lastFrameTime = null;          // taken from the first frame's own timestamp
    requestAnimationFrame(stepBall);
  }
}

/** A platform button was pressed. */
function popPlatform(side) {
  replayAnimation(platformParts[side].platform, "pop");
  replayAnimation(platformParts[side].spring, "pop");

  if (ballMode === "rest") {
    if (sideUnderBall() === side) launchBall(side);   // otherwise nothing is on this platform
    return;
  }
  // The ball is in the air: remember the press for a moment, so pressing
  // just before it comes down still catches it -- like a real flipper.
  pendingPop = { side: side, until: performance.now() + EARLY_PRESS_MS };
}

/** Use a remembered press if the ball has come low enough, in time. */
function usePendingPop(now) {
  if (!pendingPop) return false;
  if (now > pendingPop.until) {
    pendingPop = null;
    return false;
  }
  const lowEnough = ballY >= walls.restY - CATCH_WINDOW && ballVY > -200;
  if (lowEnough && sideUnderBall() === pendingPop.side) {
    const side = pendingPop.side;
    pendingPop = null;
    launchBall(side);
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// The physics loop
// ---------------------------------------------------------------------------

/**
 * One animation frame of flight.
 *
 * requestAnimationFrame calls this right before the browser paints
 * (~60 times a second) and passes a timestamp. We move the ball by how
 * much time actually passed (dt), so it flies at the same speed on a slow
 * laptop as a fast one.
 */
function stepBall(now) {
  if (ballMode !== "flying") return;

  // rAF timestamps mark the start of the frame, which can be slightly
  // earlier than the moment we launched -- so never let dt go negative.
  // It's also capped, so a long pause (e.g. a background tab) can't make
  // the ball jump through a wall.
  const dt = lastFrameTime === null ? 0 : Math.max(0, Math.min((now - lastFrameTime) / 1000, 1 / 30));
  lastFrameTime = now;

  ballVY += GRAVITY * dt;
  ballX += ballVX * dt;
  ballY += ballVY * dt;

  // Walls and ceiling: put the ball back inside and send it the other way.
  if (ballX < walls.left)  { ballX = walls.left;  ballVX =  Math.abs(ballVX) * WALL_BOUNCE; }
  if (ballX > walls.right) { ballX = walls.right; ballVX = -Math.abs(ballVX) * WALL_BOUNCE; }
  if (ballY < walls.top)   { ballY = walls.top;   ballVY =  Math.abs(ballVY) * 0.6; }

  // A platform popped at the right moment hits the ball back up.
  if (usePendingPop(now)) {
    drawBall();
    requestAnimationFrame(stepBall);
    return;
  }

  // Landing. Only while coming DOWN: a ball that was just launched starts
  // exactly at floor level, and must not count that as a landing.
  if (ballY >= walls.restY && ballVY >= 0) {
    ballY = walls.restY;
    if (Math.abs(ballVY) > 160) {
      ballVY = -Math.abs(ballVY) * FLOOR_BOUNCE;     // a little bounce
    } else {
      ballVY = 0;
      ballVX *= 1 - 3.5 * dt;                        // rolling to a stop
      if (Math.abs(ballVX) < 6) {
        ballVX = 0;
        ballMode = "rest";
        settingsBall.classList.remove("flying");
        drawBall();
        return;                                      // stop the loop
      }
    }
  }

  drawBall();
  requestAnimationFrame(stepBall);
}

// ---------------------------------------------------------------------------
// Start-up and events
// ---------------------------------------------------------------------------

/** Put the ball at rest on the left platform (or clear it on narrow screens). */
function placeBallAtStart() {
  if (narrowScreen.matches) {
    ballMode = "rest";
    settingsBall.style.transform = "";
    return;
  }
  measureTray();
  ballX = walls.middle / 2 + 2;
  ballY = walls.restY;
  ballVX = 0; ballVY = 0;
  ballMode = "rest";
  settingsBall.classList.remove("flying");
  drawBall();
}

for (const side of ["left", "right"]) {
  platformParts[side].button.addEventListener("click", () => popPlatform(side));
}

// The ball is the settings button (openSettings() lives in settings.js).
settingsBall.addEventListener("click", () => openSettings());

// When the window changes size the tray does too: re-measure, and keep the
// ball inside the new walls.
window.addEventListener("resize", () => {
  // Narrow screen, or just coming back from one (the ball has no position
  // yet): start over on the left platform.
  if (narrowScreen.matches || settingsBall.style.transform === "") {
    placeBallAtStart();
    return;
  }
  measureTray();
  ballX = Math.max(walls.left, Math.min(walls.right, ballX));
  if (ballMode === "rest") ballY = walls.restY;
  drawBall();
});

// Web fonts can change the tray's layout once they arrive, so measure again then.
document.fonts.ready.then(placeBallAtStart);
placeBallAtStart();
