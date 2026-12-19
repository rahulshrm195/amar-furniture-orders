# Amar Furniture orders MCP server

Lets an AI agent such as **Hermes** look up, create and update orders in the order tracker
(orders.amarfurniture.in) directly, with no browser. Orders it saves appear in the app with the next
`#` number and a 🤖 chip, and get their workshop cut list exactly like the app's.

Together with the [LathePro MCP](https://github.com/rahulshrm195/lathepro-amar/tree/main/mcp), Hermes can
read a LathePro quote (`get_quote LP-076`) and save it as a Lathe Work order here, with no screenshot.

## Tools

| Tool | What it does |
|---|---|
| `daily_summary` | Running orders per section, overdue, due today and this week, drawings pending, and the workshop workload (busy until, orders that will miss their date, carpenters needed) |
| `list_orders` | Search by #number, client, description or phone, or list a section (woodwork, lathe, ready, hold…) |
| `get_order` | One order in full: dates, stage, amounts, items, specs, notes and cut list progress |
| `cut_list` | The workshop cut list: each piece, its next step and whether it's cut / turned / on hold |
| `create_order` | Save a new order (next #number, end of its section) and its cut list, copied from the items or from your own cutting rows (`pieces`); refuses an accidental repeat |
| `update_order` | Stage, carpenter, dates, client details, job size, hold, specs, amounts, add items |
| `add_note` | Add a note to the order (marked with the bot's name) |
| `create_cut_list` | Make the cut list for an order that has none: from the items, or from your own cutting rows (`pieces`: cutting sizes with allowances, wood, note, next step, "=" cut-size sides, the item it is for, and products made of parts). Never changes an existing list |

In a Lathe Work order every piece goes to the lathe unless its item is `cut_only` (e.g. timber-only items).

**What the bot can't do** (the Firestore rules enforce this on Google's servers): delete or archive orders,
change the received amount or payments, change a cut list (so the workshop's ticks are safe), or change Settings.

## Setup (once)

**1. Publish the rules.** Copy [`../firestore.rules`](../firestore.rules) into Firebase → Firestore → Rules →
**Publish**. The bot login only works with these rules.

**2. Create the bot login.** In the order tracker → **Settings → AI Assistant Access**: type a name (e.g.
`hermes`) and press **Create Bot Login**. Copy the email and password shown (the password isn't shown again).
**Switch off** cuts it off instantly.

**3. On the Mac (or Linux server) that runs Hermes**, open **Terminal** and run:

```bash
curl -fsSL https://raw.githubusercontent.com/rahulshrm195/amar-furniture-orders/main/mcp/setup.sh | bash
```

It checks Node.js (20+), downloads this server to `~/amar-orders-mcp`, asks for the bot password (hidden),
checks the login works, then saves it in `~/.hermes/.env` and adds `amar_orders` to `~/.hermes/config.yaml`
(keeping a backup). If the login check fails it changes nothing.

For a separate Hermes bot (profile), such as **Lathe Order Entry**, put its folder in front:

```bash
HERMES_HOME="$HOME/.hermes/profiles/lathe-order-entry" bash ~/amar-orders-mcp/mcp/setup.sh
```

**4. Restart Hermes** (or type `/reload mcp` in a Hermes chat), then ask e.g. *"What's overdue today?"*

<details><summary>Manual setup (what the script does)</summary>

```bash
git clone --depth 1 https://github.com/rahulshrm195/amar-furniture-orders.git ~/amar-orders-mcp
cd ~/amar-orders-mcp/mcp && npm install --omit=dev
```

`~/.hermes/.env`:

```
ORDERS_EMAIL=hermes@bots.orders.amarfurniture.in
ORDERS_PASSWORD=paste-the-generated-password
```

`~/.hermes/config.yaml` (use the output of `which node` and your real home path):

```yaml
mcp_servers:
  amar_orders:
    command: "/opt/homebrew/bin/node"
    args: ["/Users/YOU/amar-orders-mcp/mcp/server.js"]
    env:
      ORDERS_EMAIL: "${ORDERS_EMAIL}"
      ORDERS_PASSWORD: "${ORDERS_PASSWORD}"
```

Check the login: `ORDERS_EMAIL=… ORDERS_PASSWORD=… node ~/amar-orders-mcp/mcp/server.js --check`
</details>

## Updating

Run `bash ~/amar-orders-mcp/mcp/setup.sh` (press Enter at the email prompt and paste the password), then
`/reload mcp` in Hermes.

## Testing

`npm test` checks the order logic. `lib/sizes.js` and `lib/orders.js` copy the app's size handling, order
fields and cut-list rules from `index.html`; if those change in the app, change them here too.
