# External tool routing

Check installed tools and authorization first. For authenticated web interaction prefer ego-browser, for isolated regression prefer Playwright, for browser debugging use Chrome DevTools. Desktop interactions use cua-driver with explicit permission. Use read-only gh or available connectors for GitHub, Context7 for documentation and Sentry for permitted error traces. Missing tools justify suggesting setup only for the actual task. Never authorize, install, sign in or send messages based on a keyword match.
