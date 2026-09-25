/*
  settings.js -- owns the user's settings for this page session.

  Two jobs:
    1. DATA:  hold the settings in one global object, `appSettings`, and be
              the only code that changes it.
    2. UI:    run the Settings overlay (the gear button's dialog).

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

  Must be loaded BEFORE research.js, which reads `appSettings` as soon as
  it runs.
*/

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/*
  The colours handed out to research sites, in order: the 1st site gets
  red, the 2nd orange, and so on, wrapping around after 8. They are all
  fairly light so that dark text ("?" on tiles, names on the roulette
  wheel) is readable on every one of them -- including yellow, where white
  text would not be.

  research.js also reads this list, for the roulette title's letters.
  If you change these, also update the rainbow gradient on the roulette
  button in research.css so the two still match.
*/
const SITE_COLORS = [
  "#ff5d5d",  // red
  "#ff9f43",  // orange
  "#ffd23f",  // yellow
  "#3ddc84",  // green
  "#2ec5ff",  // cyan
  "#5b8cff",  // blue
  "#b57bff",  // purple
  "#ff6fd8",  // pink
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

/** Create a new site object with a fresh id and the next palette colour. */
function createSite(name, url) {
  const site = {
    id: nextSiteId,
    name: name,
    url: url,
    enabled: true,
    color: SITE_COLORS[nextColorIndex % SITE_COLORS.length],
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
// The Settings overlay
// ---------------------------------------------------------------------------

const settingsButton = document.getElementById("settings-button");
const settingsDialog = document.getElementById("settings-dialog");
const settingsCloseButton = document.getElementById("settings-close");
const settingsSiteList = document.getElementById("settings-site-list");
const addSiteForm = document.getElementById("add-site-form");
const newSiteNameInput = document.getElementById("new-site-name");
const newSiteUrlInput = document.getElementById("new-site-url");
const addSiteError = document.getElementById("add-site-error");

/**
 * Rebuild the list of sites inside the overlay from appSettings.
 *
 * "Throw it all away and rebuild" is simpler than finding and patching the
 * one row that changed, and at a handful of rows it's instant.
 *
 * The one cost of rebuilding is that whatever had keyboard focus (say, a
 * switch you just toggled with the space bar) gets destroyed and replaced.
 * So we remember the focused element's id and focus its replacement
 * afterwards -- every switch has a stable id based on its site's id.
 */
function renderSettingsSiteList() {
  const focusedId = document.activeElement ? document.activeElement.id : "";

  settingsSiteList.replaceChildren();   // remove all existing rows

  if (appSettings.researchSites.length === 0) {
    const emptyNote = document.createElement("li");
    emptyNote.className = "settings-empty";
    emptyNote.textContent = "No research websites. Add one below.";
    settingsSiteList.appendChild(emptyNote);
  }

  for (const site of appSettings.researchSites) {
    settingsSiteList.appendChild(createSettingsRow(site));
  }

  if (focusedId) {
    const replacement = document.getElementById(focusedId);
    if (replacement) replacement.focus();
  }
}

/**
 * Build one row:  [?] Name / url   [switch]  [✕]
 *
 * Every piece of user-supplied text is set with textContent, never
 * innerHTML, so a site named "<img src=x onerror=...>" is shown literally
 * rather than run.
 */
function createSettingsRow(site) {
  const row = document.createElement("li");
  row.className = "settings-site-row";

  /*
    A small colour swatch with a "?", echoing the sidebar tile. It's built
    here with its own class rather than borrowing research.js's tile
    function, so that settings.js never depends on research.js -- the
    dependency only runs the other way. Three lines of duplication is a
    fair price for that.
  */
  const swatch = document.createElement("span");
  swatch.className = "settings-swatch";
  swatch.style.backgroundColor = site.color;
  swatch.textContent = "?";
  swatch.setAttribute("aria-hidden", "true");

  const text = document.createElement("div");
  text.className = "settings-site-text";
  const name = document.createElement("span");
  name.className = "settings-site-name";
  name.textContent = site.name;
  const url = document.createElement("span");
  url.className = "settings-site-url";
  url.textContent = site.url;
  text.append(name, url);

  /*
    The switch is a real <input type="checkbox"> underneath, so it keeps
    everything a checkbox already knows how to do: clicking, the space
    bar, being read out by screen readers. role="switch" tells assistive
    tech to announce it as on/off rather than checked/unchecked. The
    sliding pill is pure CSS drawn on the <span> after it (settings.css).
    Wrapping both in a <label> makes clicking the pill toggle the input.
  */
  const switchLabel = document.createElement("label");
  switchLabel.className = "switch";
  const toggle = document.createElement("input");
  toggle.type = "checkbox";
  toggle.id = "site-toggle-" + site.id;
  toggle.setAttribute("role", "switch");
  toggle.setAttribute("aria-label", "Show " + site.name);
  toggle.checked = site.enabled;
  toggle.addEventListener("change", () => {
    setResearchSiteEnabled(site.id, toggle.checked);
  });
  const track = document.createElement("span");
  track.className = "switch-track";
  switchLabel.append(toggle, track);

  const deleteButton = document.createElement("button");
  deleteButton.type = "button";
  deleteButton.className = "settings-delete";
  deleteButton.textContent = "✕";   // ✕
  deleteButton.setAttribute("aria-label", "Delete " + site.name);
  deleteButton.title = "Delete " + site.name;
  deleteButton.addEventListener("click", () => {
    deleteResearchSite(site.id);
  });

  row.append(swatch, text, switchLabel, deleteButton);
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

settingsButton.addEventListener("click", openSettings);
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
  addSiteForm.reset();          // empty both inputs
  clearAddSiteError();
  newSiteNameInput.focus();     // ready to add another
});

/*
  The overlay's list is just another consumer of the event: when anything
  changes (including changes made from this overlay), it re-renders. The
  `settingsDialog.open` check skips pointless work while the overlay is
  hidden -- openSettings() renders fresh every time it opens anyway.
*/
document.addEventListener("settings-changed", () => {
  if (settingsDialog.open) renderSettingsSiteList();
});
