#!/bin/bash
# heartbeat-launchd.sh — launchd entry point for the heartbeat scheduler.
#
# Two things about launchd cost an afternoon each to learn, so they are
# written down here rather than left in a commit message.
#
# 1. This MUST run under /bin/bash — not zsh, and not node directly. On
#    macOS, Full Disk Access is granted per-binary. If your agent
#    directories live anywhere macOS considers protected (Desktop,
#    Documents, Downloads), a launchd job can read them only if the binary
#    launchd invokes holds that grant. Granting it once to /bin/bash and
#    letting children inherit it is far simpler than re-granting it to
#    whichever node you upgrade to next. Without it you get exit 127
#    "Operation not permitted", which reads like a missing file rather than
#    a permissions problem, and sends you looking in the wrong place.
#
# 2. launchd starts with a bare environment: no PATH you would recognize,
#    no nvm, and none of your API keys. Both are handled below.

set -euo pipefail

# Resolve the repo from this script's own location, so a checkout anywhere
# works and nothing has to be edited after cloning.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCHEDULER="$HERE/heartbeat-scheduler.js"

# API keys. launchd will not read your shell rc, so pull the export lines
# out of it. bash cannot safely `source` a zshrc (zsh syntax), so extract
# only the lines that are unambiguously simple exports.
for RC in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.profile"; do
  [ -r "$RC" ] || continue
  eval "$(grep -E '^export [A-Z0-9_]+_API_KEY=' "$RC" || true)"
done
# Anything in this file wins over the rc files. Keep it chmod 600.
if [ -r "$HOME/.metaprompt-harness/env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$HOME/.metaprompt-harness/env"
  set +a
fi

# node. Prefer an explicit MPH_NODE, then nvm's current, then newest nvm
# install, then PATH.
if [ -n "${MPH_NODE:-}" ] && [ -x "$MPH_NODE" ]; then
  NODE="$MPH_NODE"
elif [ -x "$HOME/.nvm/current/bin/node" ]; then
  NODE="$HOME/.nvm/current/bin/node"
elif NODE_FROM_NVM="$(ls -1d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1)" \
     && [ -n "$NODE_FROM_NVM" ] && [ -x "$NODE_FROM_NVM" ]; then
  NODE="$NODE_FROM_NVM"
else
  NODE="$(command -v node || true)"
fi

if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  echo "heartbeat-launchd.sh: cannot find a node binary." >&2
  echo "Set MPH_NODE to an absolute path in the plist's EnvironmentVariables." >&2
  exit 127
fi

# Some code paths resolve `node`/`npx` from PATH rather than from argv[0].
export PATH="$(dirname "$NODE"):$PATH"

exec "$NODE" "$SCHEDULER" "$@"
