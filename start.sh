#!/bin/sh
# Starts the tool and opens it in your browser.
cd "$(dirname "$0")" || exit 1
command -v node >/dev/null || { echo "Node.js was not found. Install it from https://nodejs.org"; exit 1; }
exec node src/start.js
