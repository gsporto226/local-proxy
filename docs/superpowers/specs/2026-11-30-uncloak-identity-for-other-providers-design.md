# Uncloak Claude Code requests to non-Anthropic upstreams

Date: 2026-11-30
Status: proposed

## Intent

Claude Code is the client. The proxy routes it to any configured provider. When the
upstream is not the native Anthropic API, the request must not carry Claude Code's
identity or Claude Code-only fingerprint fields. This is the mirror of CLIProxyAPI's
cloaking: hide the client from the provider instead of hiding the provider from
Anthropic.

## Current behavior

- Non-Anthropic encoders (OpenAI Chat, OpenAI Responses, Gemini) build the system
  text through `domain::ir::system_texts`, which already drops the per-request
  billing block (`x-anthropic-billing-header:`) but keeps the identity block.
- IR translation already drops `metadata` (including `user_id`) and `diagnostics`;
  `ir/tests.rs` asserts `metadata` never reaches a non-Anthropic body.
- Same-format Anthropic to a non-native host goes through
  `normalize_anthropic_request(native = false)`, which strips `thinking`,
  `context_management` and `output_config` but keeps the identity block and
  `metadata`.
- Native Anthropic (`is_native_anthropic`: host is `anthropic.com`) is untouched.
  OAuth gating depends on the identity leading the system blocks, so it must stay.

## Goals

- Drop the three Claude Code identity variants from requests sent to any upstream
  that is not native Anthropic:
  - `You are Claude Code, Anthropic's official CLI for Claude.`
  - `You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.`
  - `You are a Claude agent, built on Anthropic's Claude Agent SDK.`
- For a non-native Anthropic same-format request, also drop `metadata.user_id`
  (and an empty `metadata`) and the top-level `diagnostics` field.
- Never emit an empty system message when every system block was dropped.
- Leave native Anthropic requests byte-identical.

## Non-goals

- No config toggle or per-provider policy. `shortcut: uncloak is unconditional for
  non-native upstreams; add a provider flag if a third-party host ever needs the
  Claude Code identity.`
- Do not rewrite the rest of Claude Code's system prompt (project instructions and
  harness text stay).
- Do not change cloaking, header forwarding, or routing.

## Approaches considered

1. **Filter at the IR encoder choke point plus the same-format normalizer (chosen).**
   Every non-Anthropic encoder already funnels system blocks through
   `system_texts`, so one matcher there covers OpenAI, Responses and Gemini.
   The same-format Anthropic path needs the equivalent in
   `normalize_anthropic_request`, where `native == false` already means
   "not Anthropic".
2. Filter at the Anthropic decoder (`decode_request`). Rejected: the decoder does
   not know the upstream, so it would also strip for native Anthropic.
3. Scrub the already-translated JSON in `prepare_upstream_body`. Rejected: it must
   understand three wire shapes (system message, `instructions`, `systemInstruction`)
   for no benefit over (1).

## Changes

- `src/domain/ir/mod.rs`: add `is_claude_code_identity(text)` (trimmed exact match,
  the three variants) and skip those blocks in `system_texts`.
- `src/domain/ir/openai.rs`: skip the `system` message when the joined text is empty.
- `src/domain/translate.rs`: in `normalize_anthropic_request`, when `native == false`,
  remove identity blocks from `system` (string or array), remove `metadata.user_id`
  and an empty `metadata`, and remove `diagnostics`.
- Unit tests for both paths, including the native case.

## Test plan

- Anthropic -> Responses/OpenAI/Gemini: identity dropped, billing dropped, rest kept.
- A system made only of billing + identity yields no system message / no
  `instructions`.
- Native Anthropic same-format: identity and metadata kept.
- Non-native Anthropic same-format: identity, `metadata.user_id` (empty metadata
  removed) and `diagnostics` dropped; thinking/output_config still stripped as today.
- `cargo fmt`, `cargo clippy --all-targets --all-features -D warnings`,
  `cargo test --all-features`.

## Risks

- A client that genuinely wants that exact sentence in the provider prompt loses it.
  Low: the string is Claude Code's own identity, and it is stable, so removing it
  does not churn prefix caches.
- Third-party Anthropic hosts no longer see the identity, which is the point.
