"""
settings.py -- app-wide configuration that the *frontend* starts from:
the default research websites, and the topic drawers.

Why a separate file instead of more constants at the top of app.py?
app.py's constants (MODEL_NAME, TEMPERATURE, ...) configure the server's
conversation with the AI. The values in here configure what the user sees
and can change in the Settings overlay. Keeping them apart means app.py
stays about "talking to the AI", and this file can grow as more settings
are added without cluttering the request-handling code.

How the research sites reach the browser (the drawers are simpler; see
DEFAULT_TOPICS below):
  1. app.py imports DEFAULT_RESEARCH_SITES from here.
  2. The index() route passes it into render_template(...).
  3. index.html writes it into a <script type="application/json"> tag
     using Jinja's `tojson` filter.
  4. static/settings.js parses that tag once on page load, and from then
     on the browser owns its own copy. Toggling or deleting a site in the
     Settings overlay changes that copy only -- this file is never
     modified, so a page refresh always starts from these defaults again.
"""

# The research websites shown in the left sidebar when the page loads.
# Only used while the research tools are switched on (RESEARCH_TOOLS_ENABLED
# in app.py -- currently off). Every entry starts toggled ON. Colours are NOT set here: the frontend
# hands them out from its palette in list order (see SITE_COLORS in
# static/settings.js).
#
# To add a default site, add one more dict with a "name" and a "url".
# Keep names short (roughly 12 characters or fewer) -- they appear under
# a 40px tile in a narrow sidebar and on the roulette wheel.
DEFAULT_RESEARCH_SITES = [
    {"name": "Google",       "url": "https://www.google.com"},
    {"name": "Scholar",      "url": "https://scholar.google.com"},
    {"name": "Wikipedia",    "url": "https://en.wikipedia.org"},
    {"name": "Encyclopedia", "url": "https://www.encyclopedia.com"},
]


# The topic drawers on the shelf across the top of the page, left to right.
# Unlike the research sites these never change while the page is open, so
# they don't travel as JSON: index.html draws them directly with a Jinja
# {% for %} loop over this list.
#
#   label  : written on the drawer's tape. What the drawer sends to the model
#            when it's clicked is set by label in DRAWER_REQUESTS (drawers.js),
#            e.g. "Ancient" sends "History before ~300 AD".
#   toys   : the name of the macro in templates/toys.html that draws the
#            toys sticking out of this drawer.
#   width  : the drawer's share of the shelf's width (they're all different,
#            on purpose).
#   height : the height of the drawer's front, in px (the shelf is 125px
#            tall; shorter fronts show more of their toys).
#   tilt   : the slant of the tape label, in degrees.
DEFAULT_TOPICS = [
    {"label": "Any",         "toys": "any",         "width": 1.00, "height": 60, "tilt": -3},
    {"label": "Ancient",     "toys": "ancient",     "width": 1.15, "height": 70, "tilt": 2},
    {"label": "Middle Ages", "toys": "middle_ages", "width": 1.30, "height": 52, "tilt": -2},
    {"label": "Pre-Modern",  "toys": "pre_modern",  "width": 1.20, "height": 76, "tilt": 3},
    {"label": "Modern",      "toys": "modern",      "width": 1.05, "height": 64, "tilt": -3},
]
