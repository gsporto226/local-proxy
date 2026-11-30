# Uncloak Claude Code's headers for non-native upstreams

## Intent

Claude Code is the client. A request routed to any upstream that is not the
native Anthropic API must not identify Claude Code. The body is already
uncloaked (`32d7fd6`). Two client headers still leak the client:

- `User-Agent: claude-cli/<version> (external, cli)`, forwarded verbatim to
  every provider format.
- The `claude-code-*` entries in `anthropic-beta`, merged into the provider's
  own list for Anthropic-format providers.

## Goals

- A cloaked upstream receives `opencode/2.1.0` instead of the client's
  `claude-cli/...` User-Agent, **unless the provider pins its own**.
- A `User-Agent` pinned in a provider's catalog entry wins over the client's for
  a cloaked provider. Antigravity's `antigravity/hub/<version> (aidev_client;
  ...)` must reach Google untouched: it is a client fingerprint the backend
  gates on, and CLIProxyAPI pins it for every request rather than forwarding
  the caller's (`antigravity_executor_request.go`, `misc/antigravity_version.go`).
- `anthropic-beta` sent to a cloaked upstream carries no `claude-code-*` entry;
  every other beta value survives.
- Native Anthropic and `oauth.identity` providers see exactly what they see
  today.
- A client that is not Claude Code (`curl/...`, a real `opencode/...`) is left
  alone: we rewrite one identity, we do not invent one for everyone.

This also fixes a bug that predates the work: `apply_hints` runs after the
catalog headers, so a Claude Code client currently overwrites Antigravity's
pinned UA with `claude-cli/<version>`.

## Non-goals

- No config key. The string is one constant.
- Nothing else to cloak: the proxy rebuilds upstream headers from scratch, so
  `User-Agent` and `anthropic-beta` are the only client headers that survive.
- A pinned UA on a provider that is **not** cloaked still loses to the client's
  UA, as today: that is what keeps the `claude` provider on the live
  `claude-cli/<version>` instead of its stale catalog fallback.
- The version in the constant is not tracked against OpenCode releases. Nothing
  parses it; bump the literal if that changes.

## Approach

`apply_hints` in `src/adapters/outbound/upstream.rs` is the one place client
headers reach an upstream. It gains one argument: whether this provider is
cloaked. `ProviderClient::client` already receives the `Provider`, so it
computes and stores the flag:

```rust
cloaks = !provider.is_native_anthropic() && !provider.keeps_claude_identity()
```

- **User-Agent**: when the client UA starts with `claude-cli/` and the provider
  is cloaked:
  - if the provider pinned a `User-Agent` in its catalog entry, leave it
    untouched;
  - otherwise send `UNCLOAK_USER_AGENT` (`opencode/2.1.0`).

  A provider that is not cloaked keeps today's behaviour: the client's UA
  replaces the pinned one.
- **anthropic-beta**: when cloaked, drop entries starting with `claude-code-`
  before merging with the provider's list; if nothing survives, drop the client
  list entirely so the provider's own values stand.

Alternatives considered and dropped:

- Filter in the inbound adapter: it cannot know which provider the request will
  reach, and one session talks to both native and non-native providers.
- A config key for the UA: a knob nobody should need to touch.

## Testing

- Unit tests on `apply_hints` (private, same module) for the four combinations:
  cloaked/native × `claude-cli`/other UA, plus beta filtering with and without
  `claude-code-*`.
- A cloaked provider that pins a UA keeps it: a Gemini-format provider with
  `User-Agent: antigravity/hub/...` and a `claude-cli` client sends the pinned
  value. This is the regression guard for the Antigravity 403.
- The existing `claude_client_user_agent_replaces_catalog_fallback` integration
  test moves to an `oauth.identity` provider, because a plain non-native
  Anthropic provider is now cloaked. It keeps proving that a non-cloaked
  provider still gets the client's UA over its catalog fallback.
- One integration test through `header_capture_server` for the cloaked path.
