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
| `update_order` | Stage, carpenter, dates, client details, job size, hold, amounts, add items. Replacing Notes / Specs or internal notes needs `notes_mode: "replace"` (v2.0.0); to add to them use `append_note` |
| `add_note` | Add a note to the order's card (marked with the bot's name) |
| `create_cut_list` | Make the cut list for an order that has none: from the items, or from your own cutting rows (`pieces`: cutting sizes with allowances, wood, note, next step, "=" cut-size sides, the item it is for, and products made of parts). Never changes an existing list |
| `preview_order_change` | **v2.0.0.** Shows exactly what `apply_order_change` would do (before / after, linked cut rows, money, cut counts, new revisions) and saves nothing |
| `apply_order_change` | **v2.0.0.** One all-or-nothing change to an order and its cut list: order fields (`order_set`), items (`item_ops`), cut rows (`cut_ops`), the workshop note. Returns a fresh read |
| `update_order_items` | **v2.0.0.** Add, patch, move or remove order items by id; every other field stays |
| `update_cut_list` | **v2.0.0.** Edit an existing cut list in place: add / patch / move / remove rows, products made of parts, finished size + allowance or preset, route, hold, "=" marks |
| `append_note` | **v2.0.0.** Add to one note without replacing it: `card`, `specs`, `internal`, `item` (optionally its cut pieces too), `workshop`, `piece`. Deduped; returns the stored note |
| `get_order_history` | **v2.0.0.** Who changed what and when (bot and app edits), with before / after |
| `ensure_drive_folder` | **v2.0.0.** Ask for the order's Drive folder if it has none (safe to repeat) |

In a Lathe Work order every piece goes to the lathe unless its item is `cut_only` (e.g. timber-only items).

**What the bot can't do** (the Firestore rules enforce this on Google's servers): delete or archive orders,
change the received amount or payments, tick or untick pieces, change a cut list's name, dates or flags, or change Settings.

## Editing orders and cut lists (v2.0.0)

The safe way to change something that already exists:

1. `get_order { "order": "#1231", "detail": "full" }`: item ids, piece ids, product ids, raw sizes and the
   `revision` of the order and of its cut list.
2. `preview_order_change` with the change and those revisions. Show the owner the before / after.
3. On a yes, the same request to `apply_order_change` (or `update_order_items` / `update_cut_list`) with an
   `idempotency_key`. A retry with the same key returns the first result and writes nothing twice.

Safeguards, all inside one Firestore transaction:

- **Stale reads are refused.** If the order or the cut list changed since your read (e.g. the workshop ticked a
  piece), the call fails with "changed since you read it"; read again and redo it.
- **Processed pieces are locked** (cut, turned or CNC done): only their note can change. More Nos becomes a new
  "Extra" line under them; they can't be removed, moved out of a product or unticked. Same as the app's editor.
- **Only what you send changes.** Unknown fields on items and pieces are kept; `workDays`, `advance`, payments
  and archive are never touched; a price correction (`order_set.amount`) recomputes the balance and keeps receipts.
- **Sizes are inches**: `34 1/2`, `34½`, `34.5`, `69/2` all work and are stored as `34 1/2`. Feet, mm and cm are
  refused. Cut lists hold **stock** sizes; send the finished size with `preset` (`lathe_blank`: +1″ L, "=" on W and T;
  `cnc_mehrab`: +1″ L, "=" on T; `exact`) or `allowance`, and the stock size is worked out from the finished size,
  so saving again never adds the allowance twice.
- **History.** Every change (bot or app) is recorded in `projects/{id}/history`; read it with `get_order_history`.

Examples (Hermes sends JSON like this):

```json
{ "tool": "apply_order_change", "order": "#1231",
  "order_set": { "amount": 1208.5 },
  "item_ops": [{ "op": "patch", "ref": "i3k9x2m", "set": { "b": "6 3/4" } }],
  "cut_ops":  [{ "op": "patch", "id": "p7", "set": { "w": "6 3/4" } }],
  "expected_order_revision": "a1b2c3d4e5f6", "expected_cut_revision": "0f9e8d7c6b5a",
  "idempotency_key": "1231-width-fix-2026-12-20" }
```

```json
{ "tool": "update_cut_list", "order": "#1218", "expected_revision": "0f9e8d7c6b5a",
  "ops": [{ "op": "add", "rows": [{ "name": "Pillar", "finished": { "l": 30, "w": 3, "t": 3 },
            "preset": "lathe_blank", "qty": 2, "wood": "Teak", "route": "lathe", "from_item": "i3k9x2m" }] }],
  "idempotency_key": "1218-two-more-pillars" }
```

```json
{ "tool": "append_note", "order": "#1203", "destination": "item", "item_id": "i8d2", "text": "किनारे गोल करने हैं",
  "also_linked_pieces": true, "dedupe_key": "1203-round-edges" }
```

**Who can do what**

| | Owner / admins (app) | Manager (app) | Designer (app) | Workshop tablet | Bot (MCP) |
|---|---|---|---|---|---|
| Edit order fields and items | ✓ | as before | — | — | ✓ (not payments, archive, order no.) |
| Edit a cut list | ✓ | as before | create only | ticks only | rows, products, notes (not ticks) |
| Tick / untick pieces | — | — | — | ✓ | — |
| Notes | ✓ | ✓ | card notes | — | append only |
| History | read, written by the app | read | written by the app | — | read, written by the MCP |

**Changes from v1.2.0.** `update_order` no longer replaces Notes / Specs or internal notes silently: send
`notes_mode: "replace"` or use `append_note`. New order items get a permanent `id` (the app v5.1.0 keeps it);
older items get one the first time they are edited. Everything else is unchanged.

**Rollback.** Re-run the setup with the v1.2.0 code (`git -C ~/amar-orders-mcp checkout <v1.2.0 commit>`, then
`/reload mcp`). The extra rules (bot cut-list edits, `history`, `botOps`) can stay: v1.2.0 never uses them. The data
stays readable by both versions; item ids and history records are only extra fields.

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

To v2.0.0: **publish the new [`../firestore.rules`](../firestore.rules) first** (without them every v2.0.0
change fails with "permission denied"), then run `bash ~/amar-orders-mcp/mcp/setup.sh` (press Enter at the email prompt and paste the password), then
`/reload mcp` in Hermes.

## Testing

`npm test` checks the order logic and the v2.0.0 edit rules (`test/edit.test.js`). The v2.0.0 tools were also
run end to end against the Firebase emulator with copies of the brief's orders (#1231, #1218, #1226, #1230,
#1199, #1203) and the real rules, as the bot, owner, designer and workshop. `lib/sizes.js` and `lib/orders.js` copy the app's size handling, order
fields and cut-list rules from `index.html`; if those change in the app, change them here too.
