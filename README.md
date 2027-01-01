# local-proxy

A local translation proxy for AI APIs. It speaks the Anthropic Messages API and the OpenAI Chat Completions and Responses APIs, then routes each request to any provider that uses either wire format.

Claude Code talks `/v1/messages`. Codex and opencode talk `/v1/chat/completions` and `/v1/responses`. Each tool is locked to its vendor's format, so you can't just point it at another provider. The proxy sits in the middle: it accepts one format, translates the request, calls the upstream provider, and translates the response back. Streaming stays streaming, event by event.

You keep the tool you like and pick the provider you want, per model, per request, without touching the tool's config.

## Why

Most AI tools hardcode their vendor's API shape. The reference design here is [ocgo](https://github.com/emanuelcasco/ocgo), generalized to many configurable providers, with real error translation and a working `count_tokens`. Instead of a second tool per vendor, one proxy speaks all the wire formats and forwards to any of them.

## Features

- Endpoints: `/v1/messages`, `/v1/messages/count_tokens`, `/v1/chat/completions`, `/v1/responses`, `/v1/models`, `/health`.
- Request and response translation plus streaming SSE, event by event, in all three directions (Anthropic to OpenAI, OpenAI to Anthropic, Responses to Anthropic and OpenAI).
- Embedded provider catalog (`anthropic`, `claude`, `openai`, `chatgpt`, `opencode-go`, `zen`, `groq`, `xai`, `google`, `deepseek`, `openrouter`, `neuralwatt`). Your `config.yaml` only adds to it or overrides entries; it never replaces the whole list.
- Hot reload. Editing the config applies in runtime through a file watcher, and account changes from the CLI (or another proxy) are picked up on the next request, no restart.
- Encrypted credential store separate from the config (`accounts.db`, SQLCipher), modeled after opencode's `/connect`. The database key lives in the OS vault (Windows Credential Manager, Linux Secret Service), never in a file.
- Multiple accounts per provider. An account is a provider plus an alias you choose. Select the active account per provider with `local-proxy account <provider>/<alias>`, switch a live session with `$proxy account <provider>/<alias>`, and override per request with the `X-Local-Proxy-Account: <alias>` header; the first account connected for a provider is selected automatically, and a provider with accounts always has one selected.
- OAuth subscription logins (`local-proxy connect claude --account personal --oauth`, `local-proxy connect chatgpt --account work --oauth`): a provider with an `oauth:` block runs a PKCE login, stores the token bundle as that account, refreshes it automatically near expiry, and the engine stays provider-agnostic.
- ChatGPT Plus/Pro support: requests go to the ChatGPT backend over the Responses API (`format: openai-responses`).
- `$proxy` executor. When the last user message starts with `$proxy `, the proxy runs the rest as a `local-proxy` command and returns the output as the model's reply. Works with no provider connected.
- Model routing with a clear precedence (exact route, `provider/model`, prefix, native list, default).
- Upstream errors reformatted into the client's shape (Anthropic or OpenAI).
- Optional auth (`X-API-Key` or `Authorization: Bearer`) and `passthrough_keys`.
- Usage statistics in a local SQLite database (`stats.db`): endpoint, provider, model, tokens in and out, latency, streaming, status, per request, queryable by time window.

## Requirements

- Rust stable to build from source. SQLCipher builds a vendored OpenSSL, so a working `perl` is required at build time (Strawberry Perl on Windows). On Linux the Secret Service bindings also need `libdbus-1-dev` and `pkg-config`.
- A running, unlocked OS credential vault at runtime: Windows Credential Manager, or the Linux Secret Service (GNOME Keyring, KWallet).
- Bun only for the e2e suite.
- Release binaries are published for x86_64 Linux and Windows only.

## Install

Three ways to get `local-proxy`. The [Claude Code mod](#claude-code-mod) can also install the prebuilt binary from its panel.

### Prebuilt binary

The installers fetch the latest release from GitHub, verify the SHA256, and install to `~/.local/bin`.

Linux x86_64 (there is no prebuilt binary for macOS or ARM; use Cargo there):

```bash
curl -fsSL https://raw.githubusercontent.com/gsporto226/local-proxy/main/install.sh | bash
```

Windows, PowerShell (any version, 5.1 included):

```powershell
irm https://raw.githubusercontent.com/gsporto226/local-proxy/main/install.ps1 | iex
```

`install.sh` takes an optional release tag as its argument (`bash -s -- v0.31.0` when piped) and respects `LOCAL_PROXY_REPO` for a different owner/repo, `LOCAL_PROXY_INSTALL_DIR` for a target directory, and `LOCAL_PROXY_SKIP_VERIFY=1` to skip the SHA256 check. `install.ps1` takes the same options as parameters: `-Repo`, `-Tag`, `-InstallDir`, `-AddToPath`, and `-SkipVerify`.

### Cargo

```bash
cargo install local-proxy
```

### From source

```bash
cargo build --release
```

The binary lands in `target/release/local-proxy` (`local-proxy.exe` on Windows).

## Quick start

```bash
local-proxy connect opencode-go --account default   # prompts for the API key
local-proxy serve                                   # proxy on 127.0.0.1:8787
```

Point Claude Code at it:

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
export ANTHROPIC_AUTH_TOKEN=sk-proxy     # the server api_key, or "unused" with no auth
claude
```

Claude Code sends `/v1/messages`; the proxy routes to a connected provider and translates. `local-proxy models` lists what you can use, and `local-proxy model <provider>/<model>` selects the active one.

## CLI reference

| Command | Purpose |
| --- | --- |
| `serve` | Run the proxy server, foreground by default. `--host`, `--port`, `--background`, `--check-update`. `--background` returns once the proxy answers (up to 30 seconds), reuses one already running, and exits non-zero with the log path if it does not start. |
| `launch <claude\|design\|cursor>` | Start a dedicated instance on a random free port, run the tool against it, kill the proxy when the tool exits. `--model`, `--yes`, `--dry-run`, `-- args...`. |
| `status [--json]` | Show whether the background proxy is running. `--json` prints `{ state, address, version }`: `state` is `running` or `stopped`, `version` is this binary's. |
| `stop` | Stop the background proxy. |
| `models` | List models from connected providers, as `provider/model`. |
| `model [<m>]` | Show or set the active model. `model clear` unsets it. |
| `connect <provider> --account <alias> [key]` | Store an API key as a named account for an existing provider. Prompts hidden if the key is omitted. `--oauth` runs the provider's OAuth login instead. |
| `disconnect <provider> --account <alias>` | Remove one stored account; other accounts of the provider are preserved. |
| `account [<provider>/<alias>]` | List stored accounts (the active one is marked) or select the active account for a provider. There is no `clear`: a provider with accounts always has one selected. |
| `providers` | List effective providers (catalog plus config) with their account aliases and auth kind (`api`, `oauth`, or `-`). |
| `stats [--since day\|week\|month\|all] [--json]` | Show usage statistics from recorded requests. |
| `cache-check --model <provider/model> --dry-run` | Preview a generated prompt-cache comparison. Add `--confirm-live` instead of `--dry-run` to send requests. |
| `setup claude [--uninstall]` | Install (or remove) the Claude Code mod via `claude plugin`. |
| `update` | Check for and apply a newer release. |

See [Check prompt cache reuse](docs/prompt-cache.md) for live comparisons,
token reuse metrics, diagnostics, and the optional Anthropic cache policy.

## Configuration

The provider catalog is compiled into the binary from `src/catalog.yaml`. Your config is an overlay. A provider with the same name replaces the catalog entry. A new name adds a provider. Routes and defaults defined in your config win over the catalog's. Keys come from the account store or inline `api_key`; there is no environment variable fallback.

The main config lives in the user config directory: `%APPDATA%\local-proxy\config.yaml` on Windows, `~/.config/local-proxy/config.yaml` on Unix. The runtime files (pid, log, `accounts.db`, `stats.db`) live in the same directory. If the global file does not exist, the CLI creates it from a minimal embedded default and prints where it was created.

Config resolution, in order:

1. Explicit `--config <path>` flag.
2. `LOCAL_PROXY_CONFIG` environment variable.
3. `config.yaml` or `config.json` in the working directory, only if it exists.
4. The global default file.

The global config directory can be redirected with `LOCAL_PROXY_CONFIG_DIR`, which isolates test data without touching the real directory.

Example: add a custom provider and a route.

```yaml
providers:
  - name: zen
    base_url: https://opencode.ai/zen
    format: openai
    models: [deepseek-v4-flash-free, claude-sonnet-4-5]
routes:
  - model: deepseek-free
    provider: zen
    upstream_model: deepseek-v4-flash-free
defaults:
  provider: anthropic          # final fallback, model name passes unchanged
```

A copy of this example ships as `config.example.yaml` in the repo.

### Per-provider headers

Any provider can send static headers on every request through `headers:`. A header with the same name overrides the default auth or format header. OpenRouter needs the routing headers `HTTP-Referer` and `X-Title`; the embedded catalog already sends them:

```yaml
providers:
  - name: openrouter
    base_url: https://openrouter.ai/api/v1
    format: openai
    headers:
      HTTP-Referer: https://github.com/gsporto226/local-proxy
      X-Title: local-proxy
    models: [openrouter/auto]
```

### Auto model per provider

A provider can name an `auto_model`: the model the proxy sends upstream when a request asks for `auto`, as `provider/auto` or as the bare keyword.

```yaml
providers:
  - name: opencode-go
    base_url: https://opencode.ai/zen/go
    format: openai
    auto_model: deepseek-v4-flash
```

- `opencode-go/auto` routes to `opencode-go` and sends `deepseek-v4-flash` upstream.
- Bare `auto` uses the default provider's auto model (`defaults.provider`) when it is connected, else the first connected provider that defines one, else the first provider that defines one.
- A provider without `auto_model` rejects `<provider>/auto` with `proxy: provider '<name>' has no auto_model configured`. Bare `auto` with no provider configured fails the same way. An exact route named `auto` always wins.
- `local-proxy models` lists `provider/auto` for connected providers that define it, and `local-proxy model provider/auto` (or `$proxy model provider/auto`) selects and persists it.

### Accounts: connect and disconnect

Credentials live in the encrypted account store (`accounts.db`), never in the config. An account is a provider plus an alias you choose; `connect` only accepts providers that already exist, in the catalog or added by your config.

```bash
local-proxy connect opencode-go --account personal     # prompts hidden
local-proxy connect opencode-go --account work sk-xxx  # or pass it directly
local-proxy providers                                  # providers with their account aliases
local-proxy disconnect opencode-go --account work      # remove one account
```

The first account connected for a provider becomes its selected account. With several, switch the selection — persisted in the account store and picked up by a running proxy on its next request:

```bash
local-proxy account                        # list stored accounts, active marked
local-proxy account opencode-go/work       # use `work` for opencode-go
```

Any single request can override the selection with the `X-Local-Proxy-Account` header:

```bash
curl -H "X-Local-Proxy-Account: personal" http://127.0.0.1:8787/v1/messages ...
```

Each session (any client that sends a session id, like Claude Code) snapshots the provider's selected account on its first request and keeps it, even when the selection changes later; the snapshot lives in the account store, so it survives proxy restarts and is shared by every proxy instance. `$proxy account <provider>/<alias>` switches the current session and moves the selection in the same step, so new sessions start there while other running sessions keep theirs. If a session's account is disconnected, its next request snapshots the current selection again. Snapshots unused for 30 days are dropped at startup. `$proxy account` lists:

```
$proxy account chatgpt/work
```

Resolution order: the `X-Local-Proxy-Account` header wins for that request (it never changes the session's snapshot); then the session's snapshot; then, for requests without a session id, the live selection. An unknown alias in the header is a clear 400 error — the proxy never silently picks another account.

An alias identifies one stored credential; connecting an alias that already exists is rejected, so a reconnect cannot silently replace a working credential. Disconnect it first, or use another alias.

The store is a fully encrypted SQLite database (SQLCipher). The database key is random and lives in the OS vault (under `local-proxy/accounts-db`/`default` for the real store, so moving the config directory keeps it): Windows Credential Manager, or the Linux Secret Service (GNOME Keyring, KWallet). Headless Linux needs a running, unlocked Secret Service — there is no plaintext fallback. On first use, a legacy `auth.json` is migrated as the `default` account of each provider, and the file is kept next to the database as `auth.json.migrated`.

### OAuth subscription logins

A provider with an `oauth:` block accepts `connect --oauth`. The catalog ships one for Claude subscriptions (Pro, Max, Team, Enterprise), separate from the API-key `anthropic` provider so both can be connected at once:

```bash
local-proxy connect claude --account personal --oauth
```

The command prints the authorize URL (it does not open a browser), you approve access on claude.ai, and paste the `code#state` shown on the callback page — the same flow Claude Code's own `/login` uses. The tokens land in the account store as `{"type":"oauth","access":...,"refresh":...,"expires":...}`, the proxy sends `Authorization: Bearer` (never `x-api-key`) with the provider's `oauth.headers` (Anthropic beta flags), and refreshes the access token automatically one minute before expiry, persisting the new bundle for that account. The Claude entry also injects the required `You are Claude Code, Anthropic's official CLI for Claude.` block as the first `system` entry on every request; Anthropic rejects OAuth-authenticated non-Haiku requests without it.

Nothing about Anthropic lives in the Rust code: a future OAuth provider with the same `paste` interaction is a config block alone. The login engine only needs the descriptor:

```yaml
providers:
  - name: claude
    base_url: https://api.anthropic.com
    format: anthropic
    oauth:
      flow: paste                          # interactive login style
      authorize_url: https://claude.ai/oauth/authorize
      token_url: https://console.anthropic.com/v1/oauth/token
      client_id: 9d1c250a-e61b-44d9-88ed-5944d1962f5e
      scopes: [org:create_api_key, user:profile, user:inference]
      redirect_uri: https://console.anthropic.com/oauth/code/callback
      authorize_params: { code: "true" }   # extra authorize query params
      token_params: {}                     # extra token fields (e.g. client_secret)
      headers:                             # sent only on OAuth requests
        anthropic-beta: oauth-2025-04-20,claude-code-20250219
        x-app: cli
      identity: "You are Claude Code, Anthropic's official CLI for Claude."
```

To run a second subscription account, define another provider with the same `oauth` block under a different name (a same-named provider in your config replaces the catalog entry entirely). A provider with a new interaction style (device code, say) needs one new `flow` variant plus its function in `src/adapters/outbound/oauth.rs`; everything downstream already treats OAuth uniformly. Two flows exist today: `paste` (above) and `callback`, which opens the browser and catches the redirect on a local listener bound to `redirect_uri` (used by `chatgpt`). The recipe also takes `token_encoding: form` for token endpoints that want a form body instead of JSON, and `account_id_claim` / `account_id_header` to lift an account id out of the `id_token` and send it on every request.

### ChatGPT Plus/Pro

The `chatgpt` provider uses a ChatGPT Plus/Pro subscription instead of an API key. It speaks the Responses API against the Codex backend, so any of the three client formats reach it: Claude Code (`/v1/messages`), Codex (`/v1/responses`), and opencode (`/v1/chat/completions`) are all translated.

Log in once. `connect --oauth` opens the browser, runs an OAuth PKCE flow with a callback on `localhost:1455`, and stores the tokens:

```bash
local-proxy connect chatgpt --account default --oauth
local-proxy model chatgpt/gpt-6-sol-medium   # select it as the active model
local-proxy providers                        # chatgpt shows default (oauth)
```

The access token is short-lived. It is refreshed automatically when a request finds it expired (or within 60 seconds of expiry), and the refreshed tokens are written back to the account store. The `chatgpt-account-id` header the backend requires is read from the login's `id_token` and stored with the tokens.

To log out, remove the stored account:

```bash
local-proxy disconnect chatgpt --account default
```

### Models and reasoning effort

The model ids are the ones the **Codex** backend accepts, which are not the ones the chat web UI shows. `chatgpt.com/backend-api/models` (the web UI catalog) returns slugs like `gpt-6.1-sol-wm`; the Codex backend rejects those. The authoritative list for an account comes from

```
GET https://chatgpt.com/backend-api/codex/models?client_version=<codex version>
```

which needs the `chatgpt-account-id` header (without it the endpoint answers `200` with an empty list). The embedded catalog carries the current slugs:

```
gpt-6-sol  gpt-6-astra  gpt-6-luna  gpt-5.6-sol  gpt-5.6-terra  gpt-5.6-luna
```

Reasoning depth is a **request field**, not part of the model name, so one model id serves every effort level. A client that sends its own effort (Anthropic `thinking.effort`, OpenAI `reasoning_effort`, or a Responses `reasoning` object) keeps it: the proxy translates it into the `reasoning` object the Responses API wants. Because Claude Code sends no effort, the catalog also ships `-low` and `-medium` aliases that pin one as a default:

```bash
local-proxy models                          # includes chatgpt/gpt-6-sol-low, chatgpt/gpt-6-sol-medium
```

```yaml
routes:
  - model: chatgpt/gpt-6-sol-high
    provider: chatgpt
    upstream_model: gpt-6-sol
    reasoning_effort: high        # none | minimal | low | medium | high | xhigh | max
```

The route pin is a default, not an override: a client that asks for its own effort wins, the same way a client-sent model wins over `active_model`.

Adjust the list when the provider's catalog changes; `examples/list_models.rs` prints the live one for the signed-in account:

```bash
LOCAL_PROXY_CONFIG_DIR=~/.config/local-proxy cargo run --example list_models
```

One backend quirk the proxy handles for you: it only answers in streaming mode (`stream: false` is rejected with `"Stream must be set to true"`). The proxy always streams upstream and reassembles the result, so non-streaming clients still get a single JSON response.

The OAuth endpoints and client id come from the public Codex CLI and live in the catalog's `oauth:` block, so a change upstream is a config override, not a release. Set `LOCAL_PROXY_OAUTH_NO_BROWSER=1` to skip opening the browser (the URL is still printed).

### Responses-API providers

`format: openai-responses` is the third wire format: the upstream speaks the OpenAI Responses API, and the proxy translates the other two directions into it. `chatgpt` is one instance; any Responses-compatible host works with a static key too (the OAuth path is only taken when the auth entry is an OAuth one).

```yaml
providers:
  - name: my-responses-host
    base_url: https://example.com/v1
    format: openai-responses
    models: [some-model]

routes:
  - model: some-model
    provider: my-responses-host
```

### Active model

**The model the client sends in the request wins.** Each request resolves the client's model through the router — exact route, `provider/model` syntax, longest prefix, then the provider's native model list. A client model that matches none of these is rejected with `proxy: unknown model <model>`; the proxy does not silently route it elsewhere.

When the client sends **no model** (or an empty one), the proxy falls back to its own override: the explicitly selected active model, else the first model from a connected provider, else an error. This override can be pinned for a specific instance with `serve --model <model>` (or `launch ... --model <model>`), which sets it in memory without persisting it. A provider counts as connected when it has at least one usable account in the credential store.

Selection and query happen through the CLI or through `$proxy`, with the same validation logic:

```bash
local-proxy model                                # selected model, else first available, else "none"
local-proxy model opencode-go/deepseek-v4-flash  # validates against connected providers, sets active
local-proxy model clear                          # back to first available
local-proxy models                               # models from connected providers
```

Inside a request, `$proxy model` reports this instance's active model in memory, and `$proxy model <m>` selects and persists it.

The selection is stored in `defaults.active_model` in the config. Last write wins on the next start. Each proxy instance keeps its own active model in memory and does not propagate it to other instances through hot reload. Running `local-proxy model X` from the CLI only writes the config and does not change a proxy that is already running.

### Hot reload

Any edit to `config.yaml`, by CLI or by hand, applies in runtime through a file watcher with a 300ms debounce. Account changes in `accounts.db` (connect, disconnect from the CLI or another proxy) are detected on the next request through the database's revision counter instead. No restart. One exception: `defaults.active_model` is not reread from the file. Each instance keeps the active model it set in memory.

## HTTP endpoints

| Endpoint | Purpose |
| --- | --- |
| `POST /v1/messages` | Anthropic Messages API. |
| `POST /v1/messages/count_tokens` | Anthropic token counting, routed like a normal message. |
| `POST /v1/chat/completions` | OpenAI Chat Completions. |
| `POST /v1/responses` | OpenAI Responses API. |
| `GET /v1/models` | List available models. |
| `GET /health` | Liveness check. |

## Using with Claude Code

Three ways, from least to most setup per session:

- a plain `claude` with the [mod](#claude-code-mod) and its routing on;
- [`local-proxy launch claude`](#launch-one-dedicated-instance), with an instance of its own;
- your own environment variables:

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
export ANTHROPIC_AUTH_TOKEN=sk-proxy
claude
```

Claude Code talks `/v1/messages`; the proxy routes to the configured provider and translates, for example `deepseek-free` to `deepseek-v4-flash-free` through opencode-zen.

The proxy discovers context windows from each provider's model metadata. When
that metadata is absent, it looks up the exact provider/model pair in
[models.dev](https://models.dev), with an in-memory cache and a five-second
timeout. HTTP model servers use their own metadata without public catalog
requests. Explicit `context_windows` values in a provider's configuration
override discovery.

The local-proxy mod reads the selected model's discovered limit at startup,
after `/model`, and before each prompt. It sets the session's
`CLAUDE_CODE_MAX_CONTEXT_TOKENS` so Claude Code uses that window for native
compaction, including windows such as 128K and 400K. Model names need no
context suffix. An unknown limit or unavailable proxy restores the session's
original value. Your auto-compact settings stay in effect. No model-specific
context list is embedded in the proxy.

This requires the mod. Without it, Claude Code uses its own context defaults.
For IDs that Claude Code recognizes as native Claude models, its own model
catalog determines the window; see
[custom model context windows](https://code.claude.com/docs/en/model-config#which-ids-claude_code_max_context_tokens-applies-to).

### Launch: one dedicated instance

`local-proxy launch claude [--model X] [--yes] [-- args...]` (and `launch design`) starts a dedicated proxy instance on a random free port, points the tool at it, and kills the proxy when the tool exits, including on error or non-zero exit. It never reuses or touches a background proxy that is already running, and never overwrites the shared pid file. Statistics still go to the same `stats.db` (WAL plus busy timeout, safe with multiple instances):

```bash
local-proxy launch claude --model kimi-k2.6 --yes
```

### Claude Code mod

The `claude-mod/` folder is a Claude Code plugin (mod), and this repository is its marketplace. It adds:

- Routing: a plain `claude` uses the proxy's models, with no `launch` and no environment variables. See [Route a plain `claude`](#route-a-plain-claude).

- `/proxy <args>`: runs the `local-proxy` CLI inside the session (for example `/proxy account`). In a session opened by `launch` it runs in the session's folder, so it edits the config `launch` read; in any other, in your home folder, like the shared proxy.
- `/proxy` with no arguments: opens a panel with status, per-account upstream quotas, accounts, models, stats and logs, fed by the `/admin` API.
- `/proxy model <provider/model>` and `/proxy effort <level>` select the current
  Claude Code conversation's model and effort through its native commands.
  `clear` uses Claude Code's default model or automatic effort. With no value,
  these commands report the session selection. Native commands retain their
  normal Claude Code persistence behavior.
- The Config tab separates **Session model / effort** from **Proxy default
  model / effort**. To change proxy defaults by command, use
  `/proxy default model <provider/model>` or `/proxy default effort <level>`;
  `clear` removes that default. These defaults fill missing request values for
  new proxy sessions; existing sessions retain their snapshot.
- The published model comes from the Claude Code session. Effort carries an
  `effortSource` of `selection` after a native command or `request` after a main
  conversation request. It is unknown before either is available and after a
  model change. Subagent requests do not replace the main conversation's effort.
- Status line data, published for a status line mod with `$.statusline.publish({ id: "local-proxy", values })` (`model`, `effort`, `account`, `contextPercent`, `rate5h`, `rateWeek`; see `claude-mod/types/index.d.ts`). The mod draws no row itself: it publishes the values under `id: "local-proxy"` and a status line mod renders them.

Install it from a terminal session of Claude Code:

```
/plugin install local-proxy --marketplace gsporto226/local-proxy
```

or from the shell, which runs `claude plugin marketplace add` and `claude plugin install` for you:

```bash
local-proxy setup claude            # install
local-proxy setup claude --uninstall
```

If `local-proxy` is already registered from a local directory, migrate it to GitHub once before running setup:

```bash
claude plugin marketplace remove local-proxy
claude plugin marketplace add gsporto226/local-proxy
claude plugin install local-proxy@local-proxy
```

Removing a marketplace uninstalls its plugins and deletes their saved options and data. Save any plugin configuration or data you need before migrating.

#### Route a plain `claude`

Needs Claude Code 2.1.321 or newer and local-proxy 0.32.0 or newer.

1. Open `claude`, run `/proxy`, and go to the Status tab.
2. If it says **not installed**, press **Install proxy**. The panel shows the version, the source and the target (`~/.local/bin`), and downloads nothing until you confirm. It installs the release the mod was made for, checks its SHA256, and never replaces a binary you already have. Without a published binary (macOS, ARM), use [Cargo](#cargo).
3. Connect an account in a terminal: `local-proxy connect <provider> --account <alias>`.
4. Press **Routing: off** to turn it on, or run `/proxy routing on`. It is off by default, and your choice holds for every session.

With routing on:

- The mod starts the proxy if it is down. All sessions share that one, and it keeps running after they close. Stop it with `local-proxy stop`; the next routed session starts it again.
- Models of the proxy's catalog go to the proxy, those of subagents included. Claude models go there only if the proxy has a Claude account or a route for them. Otherwise they go straight to Anthropic, with your own login.
- A request the proxy should get but cannot is refused with the cause. It never falls back to Anthropic. One lost halfway, because the proxy stopped, is not sent again either: the proxy may already have acted on it.
- Pick a model with `/proxy model <provider/model>`. To see the catalog in `/model`, press **Proxy models in /model** in the Status tab. It adds rows to your Claude Code `settings.json` after you confirm, and **Update list** refreshes them. Use those rows for Code Mode: it only accepts ids shaped like theirs. In exchange, Claude Code takes them for a Claude model and applies that model's context window; a model picked with `/proxy model` gets its own.

The Status tab names the proxy's state: not installed, installing, stopped, starting, running, incompatible or error, with the cause. Incompatible means that the proxy or the mod is too old for the other; the panel says which one to update and how.

To turn it off, press **Routing: on** or run `/proxy routing off`. Before you disable or uninstall the mod, press **Proxy models in /model** again to remove its rows: without the mod they stay in `settings.json` and point to models Anthropic does not have.

Limits:

- Where an organization manages Claude Code (managed settings, Team or Enterprise login), Claude Code keeps its requests from personal mods and routing has no effect. The panel says so after the first answer of the session.
- `server.host` must be a loopback address or a wildcard (`127.0.0.1`, `::1`, `0.0.0.0`, `::`). Bound to one LAN address, the proxy does not serve the mod, and the panel says so.
- A session already pointed elsewhere, by `launch`, `ANTHROPIC_BASE_URL` or another provider, is left alone.
- `claude -p` and the SDK are routed too, but never install anything.
- On a minimal Linux, the prebuilt binary also needs `libdbus-1.so.3` (`libdbus-1-3` on Debian and Ubuntu).

## Using with Cursor

Cursor reads a custom base URL from `ANTHROPIC_BASE_URL` (like Claude Code), which sends it straight to the proxy's `/v1/messages` endpoint; the proxy routes and translates from there. The same dedicated-launch flow works with a Cursor target, which also sets the OpenAI-compatible overrides:

```bash
local-proxy launch cursor               # runs the `cursor` binary against the proxy
local-proxy launch cursor --dry-run     # print the env without running it
```

`launch cursor` sets `ANTHROPIC_BASE_URL` (and `OPENAI_API_BASE`, `OPENAI_API_KEY` as a convenience) and prints the target `Override OpenAI Base URL` for Cursor's Settings. Since Cursor has no `--model` flag of its own, the model Cursor requests routes directly through the proxy (client model wins). To force a fallback for requests that send no model, pass `launch cursor --model <provider>/<model>` — it seeds the proxy instance's override (`serve --model`) without persisting it. If you prefer to configure Cursor through its UI instead of environment variables, set **Settings → Models → Override OpenAI Base URL** to the printed `http://127.0.0.1:<port>/v1` URL.

## The `$proxy` executor

On any endpoint, if the last user message starts with the token `$proxy `, the proxy does not forward to a provider. It runs the rest as a `local-proxy` command and returns the output as the model's reply, in all three wire formats. Works with no provider connected.

```bash
$proxy status                        # proxy status
$proxy models                        # models from connected providers
$proxy stats --since week            # usage statistics
$proxy model deepseek-v4-flash       # select this instance's active model, persisted
$proxy account chatgpt/work          # switch this session's account (and the selection for new sessions)
$proxy connect opencode-go --account default <key>  # store the key, no interactive prompt
```

The token, the binary, and the timeout are configurable in the `exec` block:

```yaml
exec:
  enabled: true        # on by default
  token: "$proxy"      # prefix that triggers execution
  command: local-proxy # binary executed
  timeout_secs: 30     # kill after the timeout
```

Security: it only runs `exec.command` (default `local-proxy`) with args parsed without a shell. No arbitrary execution. It requires the proxy key like any endpoint.

## Statistics

The proxy records every proxied request in the local `stats.db` in the global config directory. Best effort: a write failure is logged and never breaks the proxy. Tokens come from the upstream `usage`: in the response body for non-streaming requests, and for streaming by accumulating `usage` from the SSE frames (OpenAI chunks, Anthropic `message_start` and `message_delta`, Responses `response.completed`). Requests are recorded when the stream finishes.

Providers with energy-based pricing (NeuralWatt) return energy and cost metadata: top-level `energy` and `cost` fields in non-streaming responses, and SSE comments (`: energy {...}` / `: cost {...}`) in streaming. The report shows totals for energy (kWh) and cost (USD) per window and per provider when present. For OpenAI-compatible providers that report a cost in `usage.cost` (OpenRouter, Groq), the proxy persists it. It never estimates cost from a price table.

```bash
local-proxy stats               # today's summary, per provider, and recent requests
local-proxy stats --since week  # day | week | month | all
local-proxy stats --json        # same report as JSON, keys summary/providers/recent
```

## Update

`update` refreshes the `local-proxy` GitHub marketplace and Claude Code plugin, then downloads the latest release binary from GitHub, verifies the SHA256, and applies it in place. Plugin and binary update failures are independent. On Linux the swap is atomic (POSIX rename, safe while the binary is running). On Windows the running executable is renamed to a backup and the new one takes its place, with cleanup of the backup on exit and at the next start. Cargo installs delegate to cargo. `--check` only checks the binary version and does not update the plugin. The plugin must be installed from the GitHub marketplace; see the migration steps above if it currently comes from a local directory.

```bash
local-proxy update --check        # report the latest version only
local-proxy update                # download, verify, apply
local-proxy update --force        # update even on the latest version
local-proxy update --repo owner/repo  # alternate repository, or $LOCAL_PROXY_REPO
local-proxy update --no-verify    # skip SHA256 verification
```

`serve` accepts `--check-update` to warn in the log when a newer release exists. Disable it with `$env:LOCAL_PROXY_DISABLE_AUTOUPDATE=1`.

## Development

```bash
cargo build
cargo fmt --all -- --check
cargo clippy --all-targets --all-features -- -D warnings
cargo test --all-features
```

The e2e suite runs with Bun against a deterministic mock upstream:

```bash
cd e2e
cargo build --manifest-path ../Cargo.toml
bun install
bun test mock.test.ts
```

A live suite runs against opencode-zen with a real key:

```bash
cd e2e
$env:OPENCODE_ZEN_KEY="sk-..."; bun test live-zen.test.ts
```

The free upstream may rate-limit (`FreeUsageLimitError`); in that case the live tests report an environmental skip, which is not a proxy failure. The suite also includes tests that launch the real `claude` CLI against the proxy over `ANTHROPIC_BASE_URL`.

The CI workflow in `.github/workflows/ci.yml` runs fmt, clippy with `-D warnings`, and the unit tests on Ubuntu and Windows, plus the mock e2e suite, and a scheduled `cargo-audit` job. Run the same commands locally before pushing.

## Project structure

The code is laid out as a hexagon (ports and adapters). Dependencies point
inward only, and `tests/architecture.rs` enforces it.

```
src/
├── main.rs           CLI parsing; builds the ports and calls the CLI adapter
├── bootstrap.rs      composition root: picks one adapter per port
├── domain/           the model and rules, no I/O
│   ├── config.rs     Config, Provider, Route, Defaults and parsing
│   ├── catalog.rs    embedded catalog and catalog-to-config merge
│   ├── router.rs     resolve_model to (provider, upstream_model, reasoning_effort)
│   ├── ir/           format-neutral IR: one decoder + encoder per format
│   ├── translate.rs  token usage, cost, and Anthropic passthrough hygiene
│   ├── request.rs    preparing a client request for its upstream
│   ├── sse.rs        byte streams and the SSE frame parser
│   ├── exec.rs       $proxy token detection, arg parsing, synthesized replies
│   ├── account.rs    stored credentials (API key or OAuth tokens)
│   ├── oauth.rs      PKCE, authorize URL, pasted-code parsing
│   ├── stats.rs      usage rows and aggregates
│   └── error.rs      ApiError and per-format error shapes
├── ports/            traits the application needs: config, credentials, usage,
│                     events, upstream, commands, logs, oauth
├── application/      use cases, written against ports and domain only
│   ├── proxy.rs      serve a chat request: route, pick the account, translate
│   ├── streams.rs    streaming translation and same-format passthrough
│   ├── runtime.rs    hot-reloadable state, session pins, reload
│   ├── commands.rs   $proxy model/effort/account/logs
│   ├── settings.rs   active model/effort/account, connected providers
│   ├── usage.rs      best-effort usage recording
│   ├── stats_report.rs, account_usage.rs, compare.rs
└── adapters/
    ├── inbound/      cli.rs, http/ (endpoints + /admin), watcher.rs (hot-reload)
    └── outbound/     upstream.rs (HTTP), credential_store.rs (SQLCipher + vault),
                      usage_store.rs (SQLite), config_file.rs, oauth.rs, events.rs,
                      process.rs, log_file.rs, paths.rs
e2e/                  Bun test suite (mock and live)
```

## Troubleshooting

- `FreeUsageLimitError` from live tests. The free opencode-zen model is rate-limited. The tests report an environmental skip; the proxy is not at fault.
- `Invalid API key` or 401s. The credential lives in the encrypted account store, not in the config. Run `local-proxy providers` to see the stored accounts, then `local-proxy connect <provider> --account <alias>`.
- `OS credential vault unavailable` on Linux. The Secret Service is not running or is locked. Start and unlock GNOME Keyring (`gnome-keyring-daemon --unlock`) or KWallet; there is no plaintext fallback.
- Port already in use. The default port is 8787. Pass `--port` to `serve`, or use `launch`, which picks a free random port.
- Where is the config? `%APPDATA%\local-proxy\config.yaml` on Windows, `~/.config/local-proxy/config.yaml` on Unix. Override with `--config`, `LOCAL_PROXY_CONFIG`, or `LOCAL_PROXY_CONFIG_DIR`.
- `status` says "not reachable" right after `--background`. The background process may still be starting. Check again in a second.
- A `local-proxy.old` file on Windows. That is the previous executable, renamed while the new one took its place. It is cleaned up on exit and at the next start.

## Limitations

The known gaps, tracked in `docs/PENDING.md`, are not in scope for the current version:

- `model` rewrites the config through serde, so manual comments and formatting in `config.yaml` are lost on that write.
- Concurrent OAuth refreshes for the same account from several proxy instances: before refreshing, a proxy rereads the stored tokens and adopts them if another process already rotated the refresh token; the write is a compare-and-swap, so the first refresh wins and the others adopt it.
- The launcher keeps a single pid file, so multiple background proxies overwrite each other.
- No retry or round-robin across keys, no rate limiting, no embeddings, no cache, no container image.

## Contributing

Open an issue or a pull request. Before pushing, run the exact commands CI runs: `cargo fmt --all -- --check`, `cargo clippy --all-targets --all-features -- -D warnings`, and `cargo test --all-features`, plus the mock e2e suite. The project enforces `missing_docs = "deny"` for public items. Full details in `AGENTS.md`.

## License

MIT.
