# Claude for Home Assistant

Chat with Claude directly inside Home Assistant to read, explain, write and
validate your configuration. Claude works on your real `/config` directory with
the same file tools as Claude Code, plus a set of Home Assistant tools — and it
asks before it changes anything, refuses to read your secrets, and takes a git
checkpoint before its first edit so you can roll back.

## Requirements

- Home Assistant OS or Supervised (this runs as a Supervisor add-on).
- One of:
  - A **Claude subscription** (Pro, Max, Team or Enterprise) — recommended.
  - An **Anthropic API key** (usage-based billing).

## Authentication

Set `auth_method` in the **Configuration** tab.

### Subscription (recommended)

1. On any computer with [Claude Code](https://code.claude.com/) installed and
   signed in to your Claude account, run:

   ```bash
   claude setup-token
   ```

2. Approve the browser login. It prints a token valid for about a year.
3. Set `auth_method: oauth`, paste the token into `oauth_token`, and restart the
   add-on.

### API key

Set `auth_method: api_key` and paste your key into `anthropic_api_key`, then
restart. Usage is billed to your Anthropic account.

## Using it

Open **Claude** from the sidebar and type a request, for example:

- "List all my lights and which ones are on."
- "Create an automation that turns off all lights at 23:00 and validate the config."
- "Why isn't my `binary_sensor.front_door` automation firing? Check the logs."

**Permission modes** (bottom-left of the composer):

- **Ask every time** — Claude asks before every write, service call, reload or restart.
- **Auto-approve edits** — file edits run without asking; Home Assistant writes still ask.
- **Plan only** — Claude plans without changing anything.

You can also pick a **model** per chat, and file changes are shown as a
red/green **diff** before you approve them. When Claude needs to choose between
options it asks with a short multiple-choice card instead of a wall of text, and
a summary of its **reasoning** streams into a collapsible "Thinking" panel.

**Screenshots and files**: paste a screenshot into the message box, drag
files onto it, or use the paperclip button. Claude sees images (PNG, JPEG, GIF,
WebP, up to 5 MB each) and PDFs (up to 20 MB), and reads text files such as
YAML, logs and JSON (up to 1 MB). Up to 10 files per message. Uploads are
stored under the add-on's `/data/uploads` and deleted together with the chat.

**Usage limits** (subscription only): the sidebar shows how much of your
plan's current 5-hour session and weekly limits you have used, and when each
resets, the same numbers as Claude Code's `/usage`. Accounts without a 5-hour
limit (verified Ultra plans) only see the weekly one. The numbers update with every
reply at no extra cost. The refresh button fetches them on demand by sending a
one-token request, which counts (negligibly) toward your usage. A warning
appears when you are close to a limit. Hidden when you use an API key.

**Language**: the panel uses the language set in your Home Assistant profile,
or your browser's, and falls back to English. Available: English, French and
Norwegian (Bokmål). Claude itself replies in the language you write in.

## Your own instructions

Claude reads `CLAUDE.md` in your configuration folder (`/config/CLAUDE.md`)
at the start of every chat and follows it. Put your house conventions there:
how you name things, which entities or integrations to prefer, the language
for comments. For example:

```markdown
# House conventions

- I write to you in French, but write all YAML comments, aliases and
  descriptions in English.
- Use the cached sensors (`sensor.cache_*`) instead of the original ones.
- Name automations `<Area> - <Trigger> - <Action>`, for example
  "Kitchen - Motion - Lights on".
- Store persistent values with <your integration>; do not create helpers or
  files for that.
```

Edit the file with the File editor or Studio Code Server, or simply ask
Claude: "Remember that I name automations like this, add it to CLAUDE.md."
For longer setups you can split the rules into several Markdown files under
`/config/.claude/rules/`. Changes apply to chats started (or woken from idle)
after you save the file. When change tracking is on, `CLAUDE.md` is
versioned with the rest of your configuration.

## Configuration options

| Option                        | Default  | Description                                                                                     |
| ----------------------------- | -------- | ----------------------------------------------------------------------------------------------- |
| `auth_method`                 | `oauth`  | `oauth` (subscription token) or `api_key`.                                                       |
| `oauth_token`                 | —        | Token from `claude setup-token` (when `auth_method: oauth`).                                     |
| `anthropic_api_key`           | —        | Anthropic API key (when `auth_method: api_key`).                                                |
| `model`                       | —        | Optional default model id/alias (e.g. `opus`, `sonnet`). Switchable per chat.                    |
| `anthropic_base_url`          | —        | Optional. Route requests through an Anthropic-compatible gateway.                               |
| `log_level`                   | `info`   | `debug`, `info`, `warning`, `error`.                                                            |
| `auto_approve_readonly_tools` | `true`   | Run read-only Home Assistant tools (states, services, areas, logs, templates) and the offline YAML check without a prompt. |
| `send_while_working`          | `true`   | Allow sending while Claude is working; it reads the message at its next step or right after finishing. Off: wait for the reply. |
| `idle_sleep_minutes`          | `10`     | Stop a chat's Claude Code process (a few hundred MB) after this many idle minutes; the next message resumes the conversation. `0`: never; at most `1440`. |
| `usage_refresh_minutes`       | `10`     | How often the sidebar's usage meter fetches fresh numbers (one-token request) when no chat has updated them meanwhile. `0`: only during chats and on refresh. |

## Letting Claude see your dashboards

Install and start the **Claude Browser** add-on from the same repository; there
is nothing to set up. Claude can then take screenshots of Home Assistant to
check its own changes, for example "make the kitchen view fit my phone, and
check how it looks". The pictures appear in the chat and are sent to Claude, so
they include whatever the page shows, cameras too. The browser can only look.

## Dashboards

Claude can change dashboards made in the Home Assistant UI: "move the lights to
the top of the kitchen view" or "add a card for the washing machine". You approve
each change, and it takes effect at once. The git checkpoint and the **Revert**
button do not cover these dashboards; ask Claude to undo instead. It keeps the
last ten versions of each. A dashboard that Home Assistant generates by itself
must first be made editable: open it, choose **Edit dashboard** and take control.

## Safety

- **Secrets guard** — `secrets.yaml`, the auth store, the add-on's own `/data`
  (which holds your token) and credential environment variables are blocked from
  every tool. Claude can see secret *names* but never their values.
- **YAML check** — after editing, Claude runs `ha-yaml-check` on the changed
  files: a fast offline check that understands `!include`, `!secret` and the
  other Home Assistant tags and reports syntax errors, duplicate keys, missing
  include targets and unknown secret names with line numbers (never secret
  values). `yamllint` is also installed; put a `.yamllint` in `/config` to use
  your own rules. Home Assistant's own config check still runs afterwards.
- **Config check** — `Reload` and `Restart Core` run a configuration check first
  and refuse if it fails.
- **Git checkpoint** — before its first edit in a session, the add-on commits a
  checkpoint of `/config`, and you can revert it from the header.
- **Audit log** — every tool call is recorded (secrets redacted) under `/data`.
- The Supervisor token is never exposed to the model's shell.

## Troubleshooting

- **"Not signed in" banner** — no credential configured. Follow
  [Authentication](#authentication) and restart the add-on.
- **A tool call fails** — check the add-on **Log**; set `log_level: debug` for
  detail. The startup log shows `mcp=ha:connected` when the Home Assistant tools
  are ready.
- **The add-on crashed** — send a message once it is running again. In the first
  chat, Claude reads the crash details and the add-on log and starts its reply
  with a short crash report. Turn on **Watchdog** on the add-on's Info tab to
  have Home Assistant restart it by itself.
- **Nothing happens on send** — usually a missing or expired token. Re-run
  `claude setup-token` and update the option.
