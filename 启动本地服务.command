#!/bin/zsh
set -euo pipefail
cd "$(dirname "$0")"
if [ -x ".venv/bin/python" ]; then
  exec .venv/bin/python server.py --copy-token "$@"
else
  exec python3 server.py --copy-token "$@"
fi
