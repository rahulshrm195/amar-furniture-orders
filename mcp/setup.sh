#!/bin/bash
# Amar Furniture orders MCP — one-time setup for Hermes on a Mac (also works on Linux).
# Run in Terminal:
#   curl -fsSL https://raw.githubusercontent.com/rahulshrm195/amar-furniture-orders/main/mcp/setup.sh | bash
# For a separate Hermes bot (profile), put its folder in front:  HERMES_HOME="…" bash ~/amar-orders-mcp/mcp/setup.sh
# Safe to run again (e.g. to update, or to change the bot password).
set -e

REPO_URL="https://github.com/rahulshrm195/amar-furniture-orders.git"
APP_DIR="$HOME/amar-orders-mcp"
HERMES_DIR="${HERMES_HOME:-$HOME/.hermes}"
ENV_FILE="$HERMES_DIR/.env"
CONFIG_FILE="$HERMES_DIR/config.yaml"
DEFAULT_EMAIL="hermes@bots.orders.amarfurniture.in"

say()  { printf '\n\033[1m%s\033[0m\n' "$1"; }
fail() { printf '\n\033[31m✗ %s\033[0m\n' "$1"; exit 1; }
ok()   { printf '\033[32m✓\033[0m %s\n' "$1"; }

# ── 1. Node.js 20+ ──
say "1/5  Checking Node.js"
NODE_BIN="$(command -v node || true)"
[ -n "$NODE_BIN" ] || fail "Node.js is not installed. Install the LTS version from https://nodejs.org (the .pkg installer), then run this again."
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || fail "Node.js $("$NODE_BIN" --version) is too old; install the LTS version from https://nodejs.org, then run this again."
ok "Node.js $("$NODE_BIN" --version) at $NODE_BIN"
command -v git >/dev/null || fail "git is not installed. On a Mac run:  xcode-select --install   then run this again."

# ── 2. Download / update the server ──
say "2/5  Downloading the orders MCP server to $APP_DIR"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" pull --ff-only --quiet
  ok "Updated"
else
  [ ! -e "$APP_DIR" ] || fail "$APP_DIR already exists and isn't this download. Move it away and run this again."
  git clone --quiet --depth 1 "$REPO_URL" "$APP_DIR"
  ok "Downloaded"
fi
(cd "$APP_DIR/mcp" && npm install --omit=dev --no-audit --no-fund --loglevel=error >/dev/null)
ok "Installed packages"
SERVER="$APP_DIR/mcp/server.js"

# ── 3. Bot login → ~/.hermes/.env ──
say "3/5  Bot login (from the order tracker → Settings → AI Assistant Access)"
[ -d "$HERMES_DIR" ] || fail "Can't find $HERMES_DIR. Is Hermes installed for this Mac user? (Set HERMES_HOME if it lives elsewhere.)"
printf 'Bot email [%s]: ' "$DEFAULT_EMAIL"
read -r BOT_EMAIL < /dev/tty || true
BOT_EMAIL="${BOT_EMAIL:-$DEFAULT_EMAIL}"
printf 'Bot password (hidden while you type/paste): '
stty -echo < /dev/tty; read -r BOT_PASS < /dev/tty || true; stty echo < /dev/tty; echo
[ -n "$BOT_PASS" ] || fail "No password entered."

printf '   Checking the login… '
if ! CHECK="$(ORDERS_EMAIL="$BOT_EMAIL" ORDERS_PASSWORD="$BOT_PASS" "$NODE_BIN" "$SERVER" --check 2>/dev/null)"; then
  echo; fail "${CHECK:-Login check failed.} Nothing was changed in Hermes."
fi
echo; ok "$CHECK"

touch "$ENV_FILE"; chmod 600 "$ENV_FILE"
TMP="$(mktemp)"
grep -v -E '^(ORDERS_EMAIL|ORDERS_PASSWORD)=' "$ENV_FILE" > "$TMP" || true
printf 'ORDERS_EMAIL=%s\nORDERS_PASSWORD=%s\n' "$BOT_EMAIL" "$BOT_PASS" >> "$TMP"
cat "$TMP" > "$ENV_FILE"; rm -f "$TMP"
ok "Saved the login in $ENV_FILE"

# ── 4. Register the server in ~/.hermes/config.yaml ──
say "4/5  Adding the orders server to Hermes ($CONFIG_FILE)"
touch "$CONFIG_FILE"
BLOCK="  amar_orders:
    command: \"$NODE_BIN\"
    args: [\"$SERVER\"]
    env:
      ORDERS_EMAIL: \"\${ORDERS_EMAIL}\"
      ORDERS_PASSWORD: \"\${ORDERS_PASSWORD}\""
if grep -q -E '^  amar_orders:' "$CONFIG_FILE"; then
  ok "Already there — left as is"
else
  cp "$CONFIG_FILE" "$CONFIG_FILE.bak-amar-orders"
  if grep -q -E '^mcp_servers:[[:space:]]*$' "$CONFIG_FILE"; then
    # insert right under the existing mcp_servers: line
    TMP="$(mktemp)"
    awk -v block="$BLOCK" '{print} /^mcp_servers:[[:space:]]*$/ && !done {print block; done=1}' "$CONFIG_FILE" > "$TMP"
    cat "$TMP" > "$CONFIG_FILE"; rm -f "$TMP"
  elif grep -q -E '^mcp_servers:' "$CONFIG_FILE"; then
    fail "Your config has 'mcp_servers:' written in a form I can't safely edit. Add the amar_orders block by hand (see $APP_DIR/mcp/README.md). Backup: $CONFIG_FILE.bak-amar-orders"
  else
    printf '\nmcp_servers:\n%s\n' "$BLOCK" >> "$CONFIG_FILE"
  fi
  ok "Added (backup of the old file: $CONFIG_FILE.bak-amar-orders)"
fi

# ── 5. Done ──
say "5/5  Done!"
cat <<EOF
Next:
  • Restart Hermes (or type /reload mcp in a Hermes chat).
  • Then ask it:  "What's overdue today?"  or  "Make a lathe order from LP-076, items 5–7 timber only, due 20 Dec"
To update later:  bash ~/amar-orders-mcp/mcp/setup.sh
EOF
if command -v hermes >/dev/null 2>&1; then
  printf '\nTesting with Hermes…\n'
  hermes mcp test amar_orders < /dev/null || true
fi
