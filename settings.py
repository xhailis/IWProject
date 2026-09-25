"""
settings.py -- app-wide configuration that the *frontend* starts from.

Why a separate file instead of more constants at the top of app.py?
app.py's constants (MODEL_NAME, TEMPERATURE, ...) configure the server's
conversation with the AI. The values in here configure what the user sees
and can change in the Settings overlay. Keeping them apart means app.py
stays about "talking to the AI", and this file can grow as more settings
are added without cluttering the request-handling code.

How these values reach the browser:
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
# Every entry starts toggled ON. Colours are NOT set here: the frontend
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
