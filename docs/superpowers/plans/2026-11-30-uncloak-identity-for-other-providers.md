# Uncloak Claude Code to Non-Anthropic Upstreams — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Drop Claude Code's identity block and client fingerprint fields from every request sent to an upstream that is not the native Anthropic API.

**Architecture:** Two choke points, one per path. Non-Anthropic encoders (OpenAI Chat, Responses, Gemini) all build system text through `domain::ir::system_texts`, so the identity filter lives there. Same-format Anthropic requests to a non-native host go through `normalize_anthropic_request(native = false)`, so the identity and metadata cleanup lives there. Native `api.anthropic.com` is untouched.

**Tech Stack:** Rust, `serde_json`, cargo test.

**Spec:** `docs/superpowers/specs/2026-11-30-uncloak-identity-for-other-providers-design.md`

## Global Constraints

- Native Anthropic requests (`Provider::is_native_anthropic()`, host `anthropic.com`) must stay byte-identical: OAuth gating depends on the identity leading `system`.
- Uncloak is unconditional for non-native upstreams; no config flag.
- Match identity only on the trimmed exact strings:
  - `You are Claude Code, Anthropic's official CLI for Claude.`
  - `You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.`
  - `You are a Claude agent, built on Anthropic's Claude Agent SDK.`
- Do not touch the rest of the system prompt, routing, headers, or cloaking.
- The working tree has unrelated uncommitted changes. Stage only the paths named in each task.
- Before every commit: `cargo fmt --all`, `cargo clippy --all-targets --all-features -- -D warnings`, `cargo test --all-features`.

## Review Focus

- A system made only of billing + identity must not leave an empty system message / `instructions` / `systemInstruction`.
- A string-form `system` equal to the identity must be removed, not turned into an empty string.
- `metadata` with fields besides `user_id` keeps those fields; `metadata` emptied by the removal is deleted.
- Native Anthropic must still carry identity, `metadata.user_id` and `diagnostics`.
- Mixed content: identity plus project instructions keeps the instructions.

---

### Task 1: Filter identity in the IR system-text choke point

**Files:**
- Modify: `src/domain/ir/mod.rs:65-78`
- Modify: `src/domain/ir/openai.rs:237-242`
- Test: `src/domain/ir/tests.rs` (append near `billing_block_is_dropped_for_non_anthropic_formats`, around line 885)

**Interfaces:**
- Produces: `pub fn is_claude_code_identity(text: &str) -> bool` in `crate::domain::ir`.
- `system_texts` keeps its signature and additionally skips identity blocks.

- [ ] **Step 1: Write the failing tests**

Append to `src/domain/ir/tests.rs`:

```rust
#[test]
fn claude_code_identity_is_dropped_for_non_anthropic_formats() {
    let body = json!({"model": "m", "max_tokens": 1, "system": [
        {"type": "text", "text": "x-anthropic-billing-header: cch=1;"},
        {"type": "text", "text": "You are Claude Code, Anthropic's official CLI for Claude."},
        {"type": "text", "text": "Project instructions."},
    ], "messages": [{"role": "user", "content": "hi"}]});
    let o = anthropic_to_openai_request(body.clone()).unwrap();
    assert_eq!(o["messages"][0]["content"], "Project instructions.");
    let r = anthropic_to_responses_request(body.clone()).unwrap();
    assert_eq!(r["instructions"], "Project instructions.");
    let g = req(Format::Anthropic, Format::Gemini, body).unwrap();
    assert_eq!(g["systemInstruction"]["parts"][0]["text"], "Project instructions.");
}

#[test]
fn identity_only_system_leaves_no_system_message() {
    let body = json!({"model": "m", "max_tokens": 1, "system": [
        {"type": "text", "text": "x-anthropic-billing-header: cch=1;"},
        {"type": "text", "text": "You are a Claude agent, built on Anthropic's Claude Agent SDK."},
    ], "messages": [{"role": "user", "content": "hi"}]});
    let o = anthropic_to_openai_request(body.clone()).unwrap();
    assert!(o["messages"].as_array().unwrap().iter().all(|m| m["role"] != "system"));
    let r = anthropic_to_responses_request(body).unwrap();
    assert!(r.get("instructions").is_none());
}
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cargo test --all-features identity`
Expected: FAIL — the identity text is still present, and the OpenAI body has a `system` message.

- [ ] **Step 3: Add the matcher and filter in `src/domain/ir/mod.rs`**

After `BILLING_PREFIX`:

```rust
/// Whether `text` is one of Claude Code's identity system blocks.
///
/// The identity is a client fingerprint. Providers other than Anthropic get
/// no value from it, so [`system_texts`] drops it.
#[must_use]
pub fn is_claude_code_identity(text: &str) -> bool {
    matches!(
        text.trim(),
        "You are Claude Code, Anthropic's official CLI for Claude."
            | "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK."
            | "You are a Claude agent, built on Anthropic's Claude Agent SDK."
    )
}
```

Change the guard in `system_texts`:

```rust
Part::Text(t) if !t.starts_with(BILLING_PREFIX) && !is_claude_code_identity(t) => {
    Some(t.as_str())
}
```

- [ ] **Step 4: Skip an empty system message in `src/domain/ir/openai.rs`**

Replace the first branch of `encode_messages` with:

```rust
let text: Vec<&str> = super::system_texts(&req.system).collect();
if !text.is_empty() {
    out.push(json!({"role": "system", "content": text.join("\n")}));
}
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `cargo test --all-features identity`
Expected: PASS (both new tests run).

- [ ] **Step 6: Run the full gate**

Run: `cargo fmt --all`, then `cargo clippy --all-targets --all-features -- -D warnings`, then `cargo test --all-features`
Expected: all pass.

- [ ] **Step 7: Commit**

```bash
git add docs/superpowers/specs/2026-11-30-uncloak-identity-for-other-providers-design.md src/domain/ir/mod.rs src/domain/ir/openai.rs src/domain/ir/tests.rs
git commit -m "feat: drop Claude Code identity from non-Anthropic upstream requests"
```

---

### Task 2: Uncloak the same-format Anthropic path for non-native hosts

**Files:**
- Modify: `src/domain/translate.rs:306-331` (`normalize_anthropic_request`)
- Test: `src/domain/translate.rs` tests module (append after `normalize_anthropic_request_strips_knobs_but_keeps_cache_control`, around line 514)

**Interfaces:**
- Consumes: `crate::domain::ir::is_claude_code_identity(&str) -> bool` from Task 1.
- Produces: no new public API; `normalize_anthropic_request` keeps its signature.

- [ ] **Step 1: Write the failing tests**

Append to the tests module in `src/domain/translate.rs`:

```rust
#[test]
fn non_native_anthropic_uncloaks_identity_and_fingerprints() {
    let body = json!({
        "model": "m",
        "system": [
            {"type": "text", "text": "You are Claude Code, Anthropic's official CLI for Claude."},
            {"type": "text", "text": "stable"},
        ],
        "metadata": {"user_id": "u", "trace": "t"},
        "diagnostics": {"previous_message_id": "x"},
        "messages": []
    });
    let out = normalize_anthropic_request(&body, false);
    assert_eq!(out["system"], json!([{"type": "text", "text": "stable"}]));
    // only the fingerprint goes; other metadata survives
    assert_eq!(out["metadata"], json!({"trace": "t"}));
    assert!(out.get("diagnostics").is_none());

    // emptied metadata is removed entirely
    let only_id = json!({"metadata": {"user_id": "u"}, "messages": []});
    let out = normalize_anthropic_request(&only_id, false);
    assert!(out.get("metadata").is_none());

    // native keeps the identity and fingerprints
    let native = normalize_anthropic_request(&body, true);
    assert_eq!(native["system"].as_array().unwrap().len(), 2);
    assert_eq!(native["metadata"]["user_id"], "u");
    assert!(native.get("diagnostics").is_some());
}

#[test]
fn non_native_anthropic_removes_string_identity_system() {
    let body = json!({"system": "You are Claude Code, Anthropic's official CLI for Claude."});
    let out = normalize_anthropic_request(&body, false);
    assert!(out.get("system").is_none());
}
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cargo test --all-features non_native_anthropic`
Expected: FAIL — identity and metadata are still present.

- [ ] **Step 3: Implement the uncloak helper in `src/domain/translate.rs`**

Add above `normalize_anthropic_request`:

```rust
/// Remove Claude Code's identity block and the client fingerprint fields.
///
/// A non-native Anthropic host has no use for either; keeping them leaks the
/// client and, for hosts that gate on the identity, changes the prompt.
fn uncloak_claude_code_request(body: &mut Value) {
    match body.get_mut("system") {
        Some(Value::String(text)) if crate::domain::ir::is_claude_code_identity(text) => {
            if let Some(object) = body.as_object_mut() {
                object.remove("system");
            }
        }
        Some(Value::Array(blocks)) => {
            blocks.retain(|block| {
                block.get("type").and_then(Value::as_str) != Some("text")
                    || !block
                        .get("text")
                        .and_then(Value::as_str)
                        .is_some_and(crate::domain::ir::is_claude_code_identity)
            });
            if blocks.is_empty() {
                if let Some(object) = body.as_object_mut() {
                    object.remove("system");
                }
            }
        }
        _ => {}
    }
    if let Some(metadata) = body.get_mut("metadata").and_then(Value::as_object_mut) {
        metadata.remove("user_id");
        if metadata.is_empty() {
            if let Some(object) = body.as_object_mut() {
                object.remove("metadata");
            }
        }
    }
    if let Some(object) = body.as_object_mut() {
        object.remove("diagnostics");
    }
}
```

Call it from `normalize_anthropic_request` inside the `if !native` block, after the `strip.extend([...])`:

```rust
uncloak_claude_code_request(&mut out);
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cargo test --all-features non_native_anthropic`
Expected: PASS (both new tests run).

- [ ] **Step 5: Run the full gate**

Run: `cargo fmt --all`, then `cargo clippy --all-targets --all-features -- -D warnings`, then `cargo test --all-features`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add src/domain/translate.rs
git commit -m "feat: uncloak same-format Anthropic requests to non-native hosts"
```
