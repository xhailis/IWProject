/*
  stuck.js -- the "stuck?" sticky note, left of the doodle pad.

  For now the note doesn't do anything: its click is already wired to
  onStuckClicked(), which is empty. The feature it's meant for (most
  likely: asking you a question to get the conversation moving again)
  only has to fill that function in -- the button, its look and the
  wiring are all in place.

  Loaded after callModel.js, so callModel() is there if the feature ends
  up asking the AI for its question.
*/

// ---------------------------------------------------------------------------
// Elements
// ---------------------------------------------------------------------------

const stuckButton = document.getElementById("stuck-button");

// ---------------------------------------------------------------------------
// The feature (to come)
// ---------------------------------------------------------------------------

/**
 * Runs when the "stuck?" note is clicked. Empty on purpose, for now.
 *
 * Why a named function instead of an inline arrow in addEventListener?
 * So the feature has an obvious place to grow, and other code (or you, in
 * the browser console) can call it directly to try it out.
 */
function onStuckClicked() {
  // Nothing yet.
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

stuckButton.addEventListener("click", onStuckClicked);
