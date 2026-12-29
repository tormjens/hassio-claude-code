# Implementation notes and open questions

This file records every place where a judgement call was made or where the
documentation was ambiguous or contradicted the original brief. Docs were
checked on 2026-09-06 against the Agent SDK reference, the Home Assistant
add-on (now "apps") developer docs and the Supervisor and Core source code.

## Status and handoff

Implemented and committed so far:

- Phase 1, skeleton: repository manifest, `config.yaml`, Dockerfile, s6 service,
  static + WebSocket server reachable through ingress.
- Phase 2, agent loop: Agent SDK `query()` in streaming-input mode, live text
  and tool streaming to the browser, permission prompts round-tripped to the UI,
  per-session permission mode, sessions persisted under `/data/sessions` and
  resumable after a restart, bare-bones Vue UI.
- Phase 3, HA tools and hooks: in-process MCP server with all requested tools,
  config-check guard before reload and restart, secrets guard, git checkpoint
  before the first edit, audit log, unit tests with mocked HTTP and WebSocket.

Remaining (planned for a local machine, see the brief):

- Phase 4, UI polish: sidebar actions (rename, delete, revert), Markdown and
  code highlighting, tool cards, unified diffs for Edit and Write, inline
  permission cards, HA theme polish, companion-app check.
- Phase 5, packaging and docs: GitHub Actions workflow with the new
  `home-assistant/builder` composite actions, DOCS.md, README.md, CHANGELOG.md,
  icon.png and logo.png.

Verified in this environment: server typecheck and unit tests, Vue build, an
end-to-end chat against the real Agent SDK (file write with permission prompt,
secrets guard denial, git checkpoint, audit log, restart and resume).
Not verified here: the Docker image build. The sandbox's egress policy blocks
ghcr.io blob storage, Docker Hub and the Alpine package mirror. Build it
locally with `docker build` in `claude-ha/` or let the Supervisor build it.

## Agent SDK

- **V2 session API is removed, not just unstable.** The docs page is titled
  "TypeScript SDK V2 session API (removed)"; 0.3.142 dropped
  `unstable_v2_createSession` and friends. The add-on therefore uses `query()`
  with an `AsyncIterable<SDKUserMessage>` prompt (the documented, preferred
  multi-turn pattern). One `query()` per chat session; a pushable async queue
  feeds it user turns. Each one is a CLI process of a few hundred MB, so it is
  closed after `idle_sleep_minutes` quiet and resumed by session id on the
  next message.
- **The SDK bundles the Claude Code CLI as a native binary** via optional
  platform packages, including `linux-x64-musl` and `linux-arm64-musl`. The
  brief asked to install `@anthropic-ai/claude-code` globally; that would
  duplicate a 200 MB binary and pin a second version. Decision: rely on the
  SDK's bundled binary, install nothing globally. `npm ci` on the target
  platform picks the right optional package (npm uses `process.report` libc
  detection, so Alpine gets the musl build).
- **Node version.** The SDK declares `node >= 18`; the standalone CLI package
  declares `node >= 22`. The image uses Alpine 3.24's Node 24. The server
  itself targets Node 22+.
- **`env` replaces the subprocess environment** instead of merging. The agent
  spreads `process.env`, then applies the credential env from `auth.ts`
  (`buildCredentialEnv`), which both sets and *removes* variables.
- **Authentication is a subscription OAuth token, not an API key.** The user
  asked for "identity federation"; WIF was built (self-issued OIDC) then
  dropped as the wrong fit for a self-hosted add-on with no cloud IdP. Final
  choice: a long-lived OAuth token from `claude setup-token`, exported as
  `CLAUDE_CODE_OAUTH_TOKEN`. The CLI credential chain is cloud provider,
  `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `apiKeyHelper`,
  `CLAUDE_CODE_OAUTH_TOKEN`, profiles, then `/login`; the two token/key
  variables win even when empty, so `auth.ts` unsets them in oauth mode.
  `auth_method: api_key` remains as a legacy fallback (unsets the OAuth and
  bearer tokens instead). A full in-app "Log in with Claude" browser flow is a
  possible later milestone but Anthropic restricts third-party claude.ai login
  without approval. Auth status is exposed at `/api/health` and in the `hello`
  settings; there is no server-side token probe (a real check would spend
  tokens).
- **Local development** uses `scripts/dev.sh` (repo root): it installs deps,
  creates a throwaway `.dev/config` HA config and `.dev/data`, runs the server
  with `tsx watch` on :8099 and the Vite dev server on :5173 (which proxies
  `/api` and `/ws`), and loads a gitignored `.env` for `CLAUDE_CODE_OAUTH_TOKEN`
  or `ANTHROPIC_API_KEY`. `--server-only`, `--ui-only`, `--install`.
- **The UI uses shadcn-vue** (Reka UI + Tailwind v4), added with the
  `shadcn-vue` CLI so components live in `claude-ha/ui/src/components/ui` and are
  editable. Icons are `@lucide/vue`, toasts are `vue-sonner`, theme tokens are in
  `src/index.css` (neutral base, primary hue set to HA's `#03a9f4`), dark mode
  follows the OS scheme via a `.dark` class set in `main.ts`. Path alias `@` ->
  `src` in `vite.config.ts` and `tsconfig.json`. Tailwind runs through
  `@tailwindcss/vite`. `components.json` records the CLI config. The layout is
  mobile-first: the sidebar is a persistent column from the `md` breakpoint and
  an off-canvas drawer with a backdrop below it. Nuxt UI was used briefly then
  removed at the user's request.
- **Model selector.** Each session carries an optional `model` override
  (`StoredSession.model`). The available models are learned from the SDK via
  `query.supportedModels()` on the first init of a session (the init message
  itself does not carry them), cached to `<dataDir>/models.json`, broadcast to
  clients, and included in `settings`. The UI selector calls `set_model`, which
  runs `query.setModel()` on the live session; unset means the add-on's
  configured `model` option (or the SDK default). The SDK returns its own
  `default` row, so the UI does not add a separate sentinel.
- **AskUserQuestion is handled in `canUseTool`, not as a permission.** The tool
  reaches `canUseTool`; the add-on intercepts it, hides the raw tool item
  (`ToolUseItem.hidden`), and emits a `question_request` instead of a permission
  prompt. The UI renders a step-by-step question card (one question at a time,
  Back/Next, multi-select supported) from `currentView.questions`. On submit the
  answers go back over `question_response`; the server resolves the tool via a
  non-interrupting `{behavior:'deny', message}` whose text carries the answer,
  which the model reads and continues from. That deny-message is the only
  host→model channel `canUseTool` offers for this tool. Verified end to end:
  no permission card, two-step flow, and the model acted on the selection.
- **HA tools were invisible to the model — three compounding bugs (fixed).**
  Symptom: Claude reported "the `ha` MCP server failed to connect / tools not
  available" and calls returned "No such tool available: ha_get_states".
  Causes and fixes:
  1. **`z.record` crashed `tools/list`.** Two tool schemas used
     `z.record(z.string(), z.unknown())` (service `data`, template `variables`).
     Under zod v4 the Agent SDK's schema serialization throws
     ("Cannot read properties of undefined (reading 'push')"), so the whole `ha`
     server returned zero tools even though it reported `connected`. Replaced
     with `z.object({}).catchall(z.unknown())`, which serialises to
     `additionalProperties` and keeps arbitrary keys. This was the primary bug.
  2. **Shared MCP instance across sessions.** The server was created once and
     reused for every `query()`; an SDK MCP server binds to a single query, so
     the 2nd+ session logged `ha:failed`. Now built per session via
     `mcpServersFactory()`.
  3. **Tool-search deferral + name mismatch.** With tool search on, MCP tools
     are deferred behind the ToolSearch tool; and the system prompt referenced
     the short names (`ha_get_states`) while the real ids are
     `mcp__ha__ha_get_states`. Set `ENABLE_TOOL_SEARCH=0` on the subprocess so
     every tool loads inline, kept `alwaysLoad: true` on the server, and rewrote
     the prompt to use the `mcp__ha__` ids.
  Verified: the in-process server lists all 11 tools, and Claude calls
  `mcp__ha__*` directly (errors only locally where there is no Supervisor).
- **Permission flow order** is hooks, deny rules, ask rules, permission mode,
  allow rules, then `canUseTool`. Tools auto-approved by the mode never reach
  `canUseTool`, which is why the secrets guard and the config-check guard are
  PreToolUse hooks (they apply in every mode) rather than permission logic.
- **`acceptEdits` and MCP tools.** `acceptEdits` only auto-approves file edits.
  HA write tools (`ha_call_service`, `ha_reload`, `ha_restart_core`) still
  prompt in that mode, which is the conservative reading of "auto-approve
  edits".
- **Read-only HA tools** are annotated `readOnlyHint: true`. The SDK does not
  auto-approve on that annotation by itself, so `canUseTool` allows the
  read-only set when the `auto_approve_readonly_tools` option is on (default
  on). Rationale: Claude Code's built-in Read/Grep never prompt either, and
  asking before every `ha_get_states` made the "list my garage automations"
  flow unusable. Turn the option off to be asked for everything.
- **"Always allow"** records the tool name on the session and returns a
  session-scoped `addRules` permission update. The SDK's own `suggestions`
  are not used because they can widen to path prefixes the user did not see.
- **`settingSources: ['project']`** so a `CLAUDE.md` or `.claude/settings.json`
  in `/config` is honoured (power users can steer the model). User and local
  settings from the container's home are not loaded. `strictMcpConfig: true`
  so a `.mcp.json` in `/config` cannot silently add MCP servers.
- **System prompt**: preset `claude_code` with an appended Home Assistant
  section rather than a fully custom prompt, so file tools keep their tuned
  instructions.
- **Session transcripts live in two places**: the add-on's own compact
  transcript in `/data/sessions/<id>.json` (what the UI renders) and the SDK's
  JSONL under `CLAUDE_CONFIG_DIR=/data/claude` (what `resume` needs). Both
  are on the persistent volume. Deleting a session deletes both.
- **Other auth methods the SDK supports** (documented, not implemented):
  `ANTHROPIC_AUTH_TOKEN` (bearer token for gateways), `CLAUDE_CODE_OAUTH_TOKEN`
  from `claude setup-token`, Bedrock (`CLAUDE_CODE_USE_BEDROCK=1`), Vertex
  (`CLAUDE_CODE_USE_VERTEX=1`), Foundry (`CLAUDE_CODE_USE_FOUNDRY=1`),
  `apiKeyHelper` in settings. The SDK overview states third parties may not
  offer claude.ai login without approval, so no OAuth flow in v1. Users who
  set `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN` via a gateway can
  leave the API key empty; the server only refuses to send when none of the
  three is present.
- **Thinking blocks**: the SDK streams `thinking` content blocks; the UI shows
  them collapsed. Display defaults follow the model.
- **`stream_event` typing**: the SDK types the event as the Anthropic SDK's
  `BetaRawMessageStreamEvent`; the agent narrows it structurally to keep the
  add-on independent of Anthropic SDK type churn.

## Home Assistant add-on packaging

- **Add-ons were renamed "Apps"** in HA 2026.2. Config keys are unchanged.
  The image label is `io.hass.type="app"`.
- **`build.yaml` is deprecated.** The docs say it "is no longer used" and the
  Supervisor warns when it is present. The brief asked for one; docs win, so
  the base image is set in the Dockerfile with `ARG BUILD_FROM=<default>` +
  `FROM ${BUILD_FROM}`. Since Supervisor 2026.04 `BUILD_FROM` is no longer
  injected, hence the default value.
- **Base image**: `ghcr.io/home-assistant/base:3.24` (multi-arch Alpine). The
  Claude Code native binary supports musl since 1.0.73 and needs `libgcc`,
  `libstdc++` and a system `ripgrep` with `USE_BUILTIN_RIPGREP=0`. A past
  musl regression (claude-code #29559) is closed. If a future SDK release
  breaks on musl, switch `BUILD_FROM` to `ghcr.io/home-assistant/base-debian:trixie`
  and replace `apk add` with `apt-get install nodejs npm git ripgrep`.
- **Build stages** use `--platform=$BUILDPLATFORM node:22-alpine` so tsc and
  Vite run natively during aarch64 cross builds. The runtime stage installs
  production deps for the target platform so the correct musl binary lands.
- **`map` syntax**: the string form `config:rw` is deprecated (`config` now
  means the app's own config folder). The object form is used:
  `type: homeassistant_config, read_only: false, path: /config`. Without
  `path` it would mount at `/homeassistant`; `/config` keeps the model's cwd
  matching every HA tutorial. `ssl` is mounted read-only.
- **`init: false`** is mandatory with the s6 v3 base image.
- **`hassio_role: homeassistant`** is the minimum role for `/core/check`,
  `/core/restart` and `/core/logs`. `/addons/self/info` needs no role.
- **Ingress**: WebSockets work through ingress with no extra option;
  `ingress_stream` only affects POST body streaming and is left off. The
  server binds 0.0.0.0:8099 and only accepts requests from the ingress
  gateway 172.30.32.2 (or loopback) unless running outside the Supervisor.
- **`image:` is commented out** in `config.yaml` so a fresh install builds
  locally until the GitHub Actions workflow has published
  `ghcr.io/tormjens/claude-ha`. Uncomment it in the same release that first
  publishes images.
- **Options schema**: `anthropic_api_key` is `password?` (optional) so the
  add-on can start and show a clear message instead of failing validation.
  Optional options are omitted from `options:` because a default value makes
  a schema key required.
- **Persistent HOME**: `HOME=/data/home` and `CLAUDE_CONFIG_DIR=/data/claude`
  so Claude Code state survives add-on updates. `home/.cache` and `home/.npm`
  are excluded from backups.
- **s6 `finish` script** halts the container on a non-zero exit so the
  Supervisor watchdog and the user see failures instead of a silent restart
  loop.

## Home Assistant APIs

- **Config check**: Core `POST /api/config/core/check_config` returns
  structured `errors` / `warnings` and is used first. Supervisor
  `POST /core/check` (runs `hass --script check_config` in the Core container)
  is the fallback when Core is down (502) or the `config` integration is
  missing (404); it returns the whole script output as the error message.
- **Reload**: there is no WebSocket "reload" command; reloads are service
  calls (`<domain>.reload`, `homeassistant.reload_all`,
  `homeassistant.reload_core_config`). `reload_all` runs its own config check
  and refuses if invalid. Our PreToolUse hook checks before any reload so the
  errors reach the model verbatim.
- **Logs**: Core `GET /api/error_log` only exists when file logging is on
  (not on stock HA OS). `ha_get_logs` uses Supervisor `GET /core/logs?lines=N`
  (journald, `text/plain`, minimum 2 lines).
- **Registries** (areas, devices, entities, floors) are WebSocket-only:
  `ws://supervisor/core/websocket`, auth with `{"type":"auth","access_token":
  SUPERVISOR_TOKEN}`, commands `config/*_registry/list`.
- **`GET /api/services`** returns `services` as an object keyed by service
  name, not a list as the REST docs example shows.
- The Supervisor proxy only forwards GET, POST and DELETE to Core.

## Safety

- **Protected files**: `secrets.yaml` plus `.storage/auth`,
  `.storage/auth_provider.homeassistant`, `.storage/onboarding`,
  `.storage/cloud`, `.storage/hassio`. The brief named only `secrets.yaml`;
  the `.storage` auth files hold refresh tokens and password hashes, so they
  are treated the same. Read, Edit, Write, Grep, Glob and Bash inputs are
  checked (Bash by substring match on the command, which is deliberately
  strict).
- **Git checkpoint**: one commit before the first file edit of a session
  (`git add -A && git commit`). Revert is implemented as `git revert
  --no-commit <checkpoint>..HEAD` after snapshotting uncommitted changes, so
  history is preserved and nothing is ever discarded. The `.gitignore` written
  by "enable change tracking" excludes secrets, databases, logs and the auth
  store. Git identity is set per command (`-c user.name=...`) and
  `safe.directory=*` handles the uid mismatch between the add-on and HA.
- **Audit log** at `/data/audit.log`: JSON lines with timestamp, session,
  tool, redacted args (secret-looking keys replaced, strings truncated to 400
  chars) and outcome (`ok`, `error`, `denied`, `blocked`).

## Open questions

- Whether the Supervisor honours `path: /config` on `homeassistant_config` on
  every supported Supervisor version. The docs list `path` as optional; the
  fallback is to drop `path` and set `configDir` to `/homeassistant`.
- Whether HA's ingress passes the `X-Ingress-Path` header on WebSocket
  upgrades. The UI does not depend on it (relative URLs only).
- The Agent SDK's `PostToolUseFailure` hook input shape for the error field
  was not documented; the audit hook stores `String(error)` defensively.

## Claude Browser add-on

- **Separate add-on, not an option.** Chromium adds about 1 GB to the unpacked
  image and needs memory while it runs, so only those who want it carry it.
- **Sign-in without a token.** The frontend needs a logged-in user, and the
  Supervisor's system user cannot create long-lived tokens. The add-on instead
  serves the frontend through a loopback proxy: static files come from Core, and
  `/api` and the WebSocket go through the Supervisor with `SUPERVISOR_TOKEN`
  replacing a placeholder. Checked against Core 2026.2.3 with a stand-in for the
  Supervisor that uses the same kind of system user.
- **Read-only by allowlist.** That user is an administrator, so the proxy only
  passes GET/HEAD and WebSocket commands known to read (`guard.ts`). A new read
  command in a future frontend is refused until added; the add-on log shows
  `blocked command ...`.
- **Finding each other.** Add-ons from one repository share a host name prefix.
  The browser add-on resolves the Claude add-on's name and refuses other callers.
- **Limits.** Pages render as the Supervisor user: views restricted to certain
  users are missing, and a theme or sidebar picked in a user profile is not used.

## Editing UI dashboards

- **Through the API, not the files.** Core keeps `.storage` dashboards in memory
  and would overwrite a hand edit. `lovelace/config/save` only takes a whole
  dashboard, so `dashboards.ts` applies JSON Patch edits to the current version.
- **Revision check.** An edit names the revision it was based on and is refused
  if the dashboard has changed. Core has no such check, so a change made in the
  instant between the re-read and the save can still be lost.
- **Own undo.** The last ten versions are kept under `/data/dashboards`. The git
  checkpoint may hold `.storage`, but restoring it needs a Core restart.
- **YAML dashboards are not even read this way**: Core returns them with every
  `!secret` filled in.
