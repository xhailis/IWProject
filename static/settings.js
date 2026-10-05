/*
  settings.js -- owns the user's settings for this page session.

  Two jobs:
    1. DATA:  hold the settings in one global object, `appSettings`, and be
              the only code that changes it.
    2. UI:    run the Settings overlay (the wooden busy board). It opens
              through openSettings(), which pinball.js calls when the
              steel ball is clicked.

  How other files use this one
  ----------------------------
  - They READ `appSettings` directly (it's a global, since classic scripts
    share one global scope).
  - They never WRITE to it. Every change goes through one of the functions
    in the "Changing settings" section below.
  - To find out when something changed, they listen for a
    "settings-changed" event on `document`:

        document.addEventListener("settings-changed", myRenderFunction);

  That event is the whole communication channel. settings.js never calls
  into research.js (or any future file) -- it just announces "something
  changed" and whoever cares re-reads `appSettings`. So adding a new
  settings-driven feature later means adding a listener in that feature's
  file; this file doesn't need to know it exists.

  Nothing here is saved: a page refresh rebuilds `appSettings` from the
  defaults in settings.py.

  Must be loaded BEFORE research.js and pinball.js: research.js reads
  `appSettings` as soon as it runs, and pinball.js calls openSettings().
*/

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/*
  The paint colours for the research sites' ABC blocks, handed out in
  order: the 1st site gets red, the 2nd blue, and so on, wrapping around
  after 8. Yellow is left out on purpose: a yellow letter on light wood is
  too faint to read.

  These are plain hex strings (not CSS variables) because research.js also
  paints them onto the roulette wheel's <canvas>, and a canvas can't read
  CSS variables. The first five match --red, --blue, --green, --orange and
  --purple in style.css; if you change one, change both.
*/
const SITE_COLORS = [
  "#d8443a",  // red
  "#2f6db3",  // blue
  "#3a9a57",  // green
  "#ee7a2b",  // orange
  "#7c55b6",  // purple
  "#1f8a8a",  // teal
  "#c8418a",  // pink
  "#8a5a2b",  // brown
];

// ---------------------------------------------------------------------------
// Building site objects
// ---------------------------------------------------------------------------

/*
  Two counters that only ever go up.

  Why give each site an `id` instead of identifying it by name or position?
  Names can repeat (you could add two sites both called "Notes"), and
  positions shift whenever a site is deleted. An id that is never reused is
  the one reliable way to say "*this* site" -- which is exactly what the
  delete button and the roulette lock need.

  The colour counter works the same way. Colours are handed out once, at
  creation, and stored on the site. If colours were computed from list
  position instead, deleting the first site would repaint every site after
  it -- confusing when the colour is how you recognise a button.
*/
let nextSiteId = 1;
let nextColorIndex = 0;

/**
 * The letter painted on a site's block: the first letter or digit of its
 * name ("3Blue1Brown" -> "3"), or "?" if the name has neither.
 * \p{L} and \p{N} mean "any letter" and "any digit" in any alphabet; the
 * `u` flag at the end is what makes them work.
 */
function blockLetterFor(name) {
  const match = name.match(/[\p{L}\p{N}]/u);
  return match ? match[0].toUpperCase() : "?";
}

/** Create a new site object with a fresh id, paint colour and block letter. */
function createSite(name, url) {
  const site = {
    id: nextSiteId,
    name: name,
    url: url,
    enabled: true,
    color: SITE_COLORS[nextColorIndex % SITE_COLORS.length],
    letter: blockLetterFor(name),
  };
  nextSiteId += 1;
  nextColorIndex += 1;
  return site;
}

/**
 * Read the defaults that Flask wrote into index.html (from settings.py).
 *
 * They arrive as text inside <script id="default-settings"
 * type="application/json">, so we parse that text into a real array.
 * The try/catch means a malformed settings.py produces an empty sidebar
 * plus a console message, rather than an exception that would stop the
 * rest of this file (and therefore the Settings overlay) from working.
 */
function readDefaultSites() {
  const dataTag = document.getElementById("default-settings");
  try {
    return JSON.parse(dataTag.textContent);
  } catch (error) {
    console.error("Could not read the default research sites:", error);
    return [];
  }
}

// ---------------------------------------------------------------------------
// The settings object
// ---------------------------------------------------------------------------

/*
  The single source of truth for settings on this page.

  It's an object with one key rather than a bare array so that future
  settings (anything unrelated to research sites) have an obvious home:
  add another key next to `researchSites`.

  `const` here means the variable always points at this same object; the
  object's contents can still change. That matters because other files
  hold on to this reference -- replacing the object would leave them
  looking at a stale copy.
*/
const appSettings = {
  researchSites: readDefaultSites().map((site) => createSite(site.name, site.url)),
};

// ---------------------------------------------------------------------------
// Changing settings
// ---------------------------------------------------------------------------
// These are the ONLY functions that modify appSettings. Each one makes its
// change and then calls notifySettingsChanged(). Funnelling every change
// through the same exit point means no change can be made without the rest
// of the page hearing about it.

/**
 * Tell the rest of the page that appSettings changed.
 *
 * `document` is used as the "notice board" because every script can reach
 * it. `new Event(...)` creates a custom event, and dispatchEvent delivers
 * it to every listener registered for that name, synchronously and in the
 * order they were added.
 */
function notifySettingsChanged() {
  document.dispatchEvent(new Event("settings-changed"));
}

function findSite(siteId) {
  return appSettings.researchSites.find((site) => site.id === siteId);
}

function addResearchSite(name, url) {
  appSettings.researchSites.push(createSite(name, url));
  notifySettingsChanged();
}

function setResearchSiteEnabled(siteId, isEnabled) {
  const site = findSite(siteId);
  if (!site) return;
  site.enabled = isEnabled;
  notifySettingsChanged();
}

function deleteResearchSite(siteId) {
  /*
    filter() builds a new array with everything except this site. We then
    assign it back onto the SAME appSettings object, so other files that
    hold a reference to appSettings still see the update.
  */
  appSettings.researchSites = appSettings.researchSites.filter(
    (site) => site.id !== siteId
  );
  notifySettingsChanged();
}

// ---------------------------------------------------------------------------
// Checking a link typed by the user
// ---------------------------------------------------------------------------

/**
 * Turn what the user typed into a proper web address, or return null.
 *
 *   "britannica.com"          -> "https://britannica.com/"
 *   "http://example.org/wiki" -> "http://example.org/wiki"
 *   "hello"                   -> null  (no dot, so not a real site)
 *   "javascript:alert(1)"     -> null
 *
 * The heavy lifting is done by the browser's built-in URL class: `new
 * URL(text)` either returns a parsed address or throws if the text isn't
 * one. We only add two rules on top of it.
 *
 * This check is also a security measure, not just a typo catcher. Without
 * it, a "link" like `javascript:...` would become a button that runs code
 * on this page when clicked. Only allowing http and https rules that out.
 */
function normalizeUrl(rawText) {
  let text = rawText.trim();
  if (text === "") return null;

  // No "something://" at the front? Assume the user left off https://.
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  if (!hasScheme) {
    text = "https://" + text;
  }

  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }

  const isWebAddress = url.protocol === "https:" || url.protocol === "http:";
  const looksLikeRealHost = url.hostname.includes(".");
  if (!isWebAddress || !looksLikeRealHost) return null;

  return url.href;
}

// ---------------------------------------------------------------------------
// The Settings overlay: a wooden busy board
// ---------------------------------------------------------------------------

const settingsDialog = document.getElementById("settings-dialog");
const settingsCloseButton = document.getElementById("settings-close");
const settingsSiteList = document.getElementById("settings-site-list");
const addSiteForm = document.getElementById("add-site-form");
const newSiteNameInput = document.getElementById("new-site-name");
const newSiteUrlInput = document.getElementById("new-site-url");
const addSiteError = document.getElementById("add-site-error");

/**
 * Bring the list of rows in line with appSettings.
 *
 * Two cases:
 *   - The same sites as before (only on/off changed): just update each
 *     row in place. Rebuilding would restart the rows from scratch, and the
 *     bead you just flicked would jump to its new spot instead of sliding.
 *   - Sites were added or removed: throw the rows away and rebuild. At a
 *     handful of rows that's instant, and far simpler than patching.
 *
 * The list's `dataset.siteIds` remembers which site ids the current rows
 * were built for, which is how we tell the two cases apart.
 */
function renderSettingsSiteList() {
  const siteIds = appSettings.researchSites.map((site) => site.id).join(",");

  if (settingsSiteList.dataset.siteIds === siteIds) {
    for (const row of settingsSiteList.querySelectorAll(".site-row")) {
      const site = findSite(Number(row.dataset.siteId));
      row.classList.toggle("off", !site.enabled);
      row.querySelector("input").checked = site.enabled;
    }
    return;
  }

  settingsSiteList.dataset.siteIds = siteIds;
  settingsSiteList.replaceChildren();

  if (appSettings.researchSites.length === 0) {
    const emptyNote = document.createElement("li");
    emptyNote.className = "site-rows-empty";
    emptyNote.textContent = "No research websites. Add one below.";
    settingsSiteList.appendChild(emptyNote);
  }

  for (const site of appSettings.researchSites) {
    settingsSiteList.appendChild(createSettingsRow(site));
  }
}

/**
 * Build one row:   [block]  Name / url   off o---● on   (✕)
 *
 * Every piece of user-supplied text is set with textContent, never
 * innerHTML, so a site named "<img src=x onerror=...>" is shown literally
 * rather than run.
 */
function createSettingsRow(site) {
  const row = document.createElement("li");
  row.className = "site-row" + (site.enabled ? "" : " off");
  row.dataset.siteId = site.id;

  /*
    A small copy of the site's ABC block. It's built here rather than
    borrowed from research.js so settings.js never depends on research.js
    -- the dependency only runs the other way. The block's look itself is
    shared, in style.css.
  */
  const block = document.createElement("span");
  block.className = "block mini";
  block.style.setProperty("--c", site.color);
  block.setAttribute("aria-hidden", "true");
  const glyph = document.createElement("span");
  glyph.className = "glyph";
  glyph.textContent = site.letter;
  block.appendChild(glyph);

  const text = document.createElement("div");
  text.className = "site-text";
  const name = document.createElement("span");
  name.className = "site-name";
  name.textContent = site.name;
  const url = document.createElement("span");
  url.className = "site-url";
  url.textContent = site.url;
  text.append(name, url);

  /*
    On/off: a painted bead on a wooden rod.

    Underneath is a real <input type="checkbox">, invisible and stretched
    over the whole rod, so it keeps everything a checkbox already does:
    clicking anywhere on the rod, the space bar, being read out by screen
    readers. role="switch" makes those announce "on/off". The bead's
    position simply follows the checkbox's :checked state in CSS.
  */
  const rod = document.createElement("label");
  rod.className = "bead-rod";
  rod.style.setProperty("--c", site.color);
  const toggle = document.createElement("input");
  toggle.type = "checkbox";
  toggle.setAttribute("role", "switch");
  toggle.setAttribute("aria-label", "Show " + site.name);
  toggle.checked = site.enabled;
  toggle.addEventListener("change", () => {
    setResearchSiteEnabled(site.id, toggle.checked);
  });
  // Fixed decoration only (no user text), so innerHTML is safe here.
  const parts = document.createElement("span");
  parts.innerHTML =
    '<span class="rod"></span><span class="bead"></span>' +
    '<span class="rod-word off">off</span><span class="rod-word on">on</span>';
  // The checkbox must come BEFORE the bead: the CSS selector
  // `input:checked ~ .bead` only looks at later siblings.
  rod.append(toggle, ...parts.childNodes);

  /*
    Delete: a little red peg. The row slides out first (the "removing"
    animation in settings.css), and only when that finishes is the site
    actually deleted -- which re-renders the list and the tray.
  */
  const peg = document.createElement("button");
  peg.type = "button";
  peg.className = "peg";
  peg.textContent = "✕";   // ✕
  peg.setAttribute("aria-label", "Delete " + site.name);
  peg.title = "Delete " + site.name;
  peg.addEventListener("click", () => {
    row.classList.add("removing");
    row.addEventListener("animationend", () => deleteResearchSite(site.id), { once: true });
  });

  row.append(block, text, rod, peg);
  return row;
}

function showAddSiteError(message) {
  addSiteError.textContent = message;
  addSiteError.hidden = false;
}

function clearAddSiteError() {
  addSiteError.textContent = "";
  addSiteError.hidden = true;
}

/**
 * Open the busy board. Global on purpose: pinball.js calls it when the
 * steel ball is clicked.
 */
function openSettings() {
  clearAddSiteError();
  renderSettingsSiteList();
  settingsDialog.showModal();   // showModal (not show) = dimmed backdrop + blocks the page
}

function closeSettings() {
  settingsDialog.close();
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

settingsCloseButton.addEventListener("click", closeSettings);

/*
  Close when the dimmed backdrop is clicked.

  The backdrop isn't a separate element you can attach a listener to: a
  click on it is reported as a click on the <dialog> itself. But so is a
  click on the dialog's own padding. So we check both that the click
  target is the dialog AND that the pointer was outside its rectangle.
*/
settingsDialog.addEventListener("click", (event) => {
  if (event.target !== settingsDialog) return;
  const box = settingsDialog.getBoundingClientRect();
  const clickedOutside =
    event.clientX < box.left || event.clientX > box.right ||
    event.clientY < box.top  || event.clientY > box.bottom;
  if (clickedOutside) closeSettings();
});

// The Esc key needs no code: <dialog> opened with showModal() closes on Esc
// by itself.

addSiteForm.addEventListener("submit", (event) => {
  event.preventDefault();   // stop the browser from reloading the page

  const name = newSiteNameInput.value.trim();
  const url = normalizeUrl(newSiteUrlInput.value);

  if (name === "") {
    showAddSiteError("Give the site a name.");
    newSiteNameInput.focus();
    return;
  }
  if (url === null) {
    showAddSiteError("That doesn't look like a web address. Try something like nasa.gov");
    newSiteUrlInput.focus();
    return;
  }

  addResearchSite(name, url);
  addSiteForm.reset();          // empty both fields
  clearAddSiteError();
  settingsSiteList.scrollTop = settingsSiteList.scrollHeight;   // show the new row
  newSiteNameInput.focus();     // ready to add another
});

/*
  The overlay's list is just another consumer of the event: when anything
  changes (including changes made from this overlay), it catches up. The
  `settingsDialog.open` check skips the work while the overlay is closed
  -- openSettings() renders fresh every time it opens anyway.
*/
document.addEventListener("settings-changed", () => {
  if (settingsDialog.open) renderSettingsSiteList();
});
