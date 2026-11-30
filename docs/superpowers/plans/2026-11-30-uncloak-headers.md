# Uncloak Claude Code's headers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A request routed to a non-native upstream carries no Claude Code header identity: no `claude-cli/...` User-Agent and no `claude-code-*` beta flag.

**Architecture:** `ProviderClient::post` computes one flag, `cloaks`, from data it already holds (its `identity` field and `domain::config::is_native_anthropic`). `apply_hints` applies the User-Agent and `anthropic-beta` rules with that flag. A provider that pins its own User-Agent keeps it — Antigravity's backend gates on that fingerprint.

**Tech Stack:** Rust, `reqwest::header::HeaderMap`, `serde_json`.

**Spec:** `docs/superpowers/specs/2026-11-30-uncloak-headers-design.md`

## Global Constraints

- The constant is `opencode/2.1.0`.
- While cloaking, a provider-pinned `User-Agent` wins **unless** it starts with `claude-cli/`; then the constant wins. `oauth.identity` is the only way to keep Claude Code's identity.
- Native Anthropic (`api.anthropic.com`) and `oauth.identity` providers are unchanged.
- `missing_docs = "deny"`: every public item needs a `///` doc comment.
- CI gates before commit: `cargo fmt --all -- --check`, `cargo clippy --all-targets --all-features -- -D warnings`, `cargo test --all-features`.
- The working tree holds unrelated uncommitted WIP (Antigravity support). Stage by hunk; drop any hunk whose body mentions `code_assist` or `CodeAssistClient`.

## Review Focus

- A provider that pins its own UA (Antigravity) with a Claude Code client: the pinned value must reach the upstream untouched, or Google returns 403.
- A client that is not Claude Code (`curl/...`): no User-Agent may be invented, at any provider.
- A beta list that becomes empty after filtering: the header must be removed, not sent as `""`.
- Native Anthropic over OAuth identity: the client's `claude-cli/<version>` must still replace the catalog fallback.
- A cloaked provider that pins `claude-cli/...`: it must be replaced by the constant, not forwarded.

---

### Task 1: Cloak the User-Agent and betas in `apply_hints`

**Files:**
- Modify: `src/domain/config.rs` (`is_native_anthropic` free function, `Provider::is_native_anthropic` delegates)
- Modify: `src/adapters/outbound/upstream.rs` (`UNCLOAK_USER_AGENT`, call site, `apply_hints`, `without_client_betas`, tests)
- Test: `src/adapters/outbound/upstream.rs` (`mod tests`)

**Interfaces:**
- Produces: `pub fn is_native_anthropic(format: ProviderFormat, base_url: &str) -> bool` in `domain::config`.
- Produces: `fn apply_hints(headers: &mut HeaderMap, hints: &ClientHints, format: ProviderFormat, cloaks: bool) -> Result<(), UpstreamError>`.
- Produces: `fn without_client_betas(list: &str) -> Option<String>`.
- Consumes: `ProviderClient` fields `format`, `base_url`, `identity`; `ClientHints`.

- [ ] **Step 1: Write the failing tests**

Insert before `fn model_metadata_parses_context_without_inferring_from_names` in `mod tests`:

```rust
    fn claude_code_hints() -> ClientHints {
        ClientHints {
            user_agent: Some("claude-cli/9.9.9 (external, cli)".to_string()),
            anthropic_beta: None,
        }
    }

    #[test]
    fn cloaked_providers_get_the_opencode_user_agent() {
        let mut headers = HeaderMap::new();
        apply_hints(&mut headers, &claude_code_hints(), ProviderFormat::Openai, true).unwrap();
        assert_eq!(
            headers.get(USER_AGENT).and_then(|v| v.to_str().ok()),
            Some("opencode/2.1.0")
        );
    }

    #[test]
    fn a_pinned_user_agent_survives_cloaking() {
        let mut headers = HeaderMap::new();
        headers.insert(
            USER_AGENT,
            HeaderValue::from_static(
                "antigravity/hub/2.35.2 (aidev_client; os_type=darwin; arch=arm64; cl=1029311855)",
            ),
        );
        apply_hints(&mut headers, &claude_code_hints(), ProviderFormat::Gemini, true).unwrap();
        assert_eq!(
            headers.get(USER_AGENT).and_then(|v| v.to_str().ok()),
            Some("antigravity/hub/2.35.2 (aidev_client; os_type=darwin; arch=arm64; cl=1029311855)")
        );
    }

    #[test]
    fn a_pinned_claude_cli_user_agent_does_not_survive_cloaking() {
        let mut headers = HeaderMap::new();
        headers.insert(
            USER_AGENT,
            HeaderValue::from_static("claude-cli/2.1.0 (external, cli)"),
        );
        apply_hints(&mut headers, &claude_code_hints(), ProviderFormat::Anthropic, true).unwrap();
        assert_eq!(
            headers.get(USER_AGENT).and_then(|v| v.to_str().ok()),
            Some("opencode/2.1.0")
        );
    }

    #[test]
    fn an_uncloaked_provider_takes_the_client_user_agent() {
        let mut headers = HeaderMap::new();
        headers.insert(
            USER_AGENT,
            HeaderValue::from_static("claude-cli/2.1.0 (external, cli)"),
        );
        apply_hints(&mut headers, &claude_code_hints(), ProviderFormat::Anthropic, false).unwrap();
        assert_eq!(
            headers.get(USER_AGENT).and_then(|v| v.to_str().ok()),
            Some("claude-cli/9.9.9 (external, cli)")
        );
    }

    #[test]
    fn other_clients_keep_their_own_user_agent_when_cloaking() {
        let hints = ClientHints {
            user_agent: Some("curl/8.5.0".to_string()),
            anthropic_beta: None,
        };
        let mut headers = HeaderMap::new();
        apply_hints(&mut headers, &hints, ProviderFormat::Openai, true).unwrap();
        assert!(headers.get(USER_AGENT).is_none());
    }

    #[test]
    fn cloaking_drops_the_beta_that_names_claude_code() {
        let hints = ClientHints {
            user_agent: None,
            anthropic_beta: Some(
                "claude-code-20250219,interleaved-thinking-2025-05-14".to_string(),
            ),
        };
        let mut headers = HeaderMap::new();
        headers.insert(
            "anthropic-beta",
            HeaderValue::from_static("oauth-2025-04-20,claude-code-20250219"),
        );
        apply_hints(&mut headers, &hints, ProviderFormat::Anthropic, true).unwrap();
        assert_eq!(
            headers.get("anthropic-beta").and_then(|v| v.to_str().ok()),
            Some("oauth-2025-04-20,interleaved-thinking-2025-05-14")
        );
    }

    #[test]
    fn an_uncloaked_provider_keeps_the_client_beta_list() {
        let hints = ClientHints {
            user_agent: None,
            anthropic_beta: Some(
                "claude-code-20250219,interleaved-thinking-2025-05-14".to_string(),
            ),
        };
        let mut headers = HeaderMap::new();
        headers.insert(
            "anthropic-beta",
            HeaderValue::from_static("oauth-2025-04-20,claude-code-20250219"),
        );
        apply_hints(&mut headers, &hints, ProviderFormat::Anthropic, false).unwrap();
        assert_eq!(
            headers.get("anthropic-beta").and_then(|v| v.to_str().ok()),
            Some("oauth-2025-04-20,claude-code-20250219,interleaved-thinking-2025-05-14")
        );
    }

    #[test]
    fn a_beta_list_with_nothing_left_is_removed() {
        let hints = ClientHints {
            user_agent: None,
            anthropic_beta: Some("claude-code-20250219".to_string()),
        };
        let mut headers = HeaderMap::new();
        apply_hints(&mut headers, &hints, ProviderFormat::Anthropic, true).unwrap();
        assert!(headers.get("anthropic-beta").is_none());
    }
```

Then, in `claude_client_user_agent_replaces_catalog_fallback`, set an OAuth identity so the provider is not cloaked, immediately after `p.base_url = base;`:

```rust
        // A plain non-native provider is now cloaked; this test is about the
        // uncloaked path, which an `oauth.identity` provider exercises.
        p.oauth = Some(crate::domain::config::OAuthProvider {
            identity: Some("You are Claude Code, Anthropic's official CLI for Claude.".into()),
            ..crate::domain::config::OAuthProvider::default()
        });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cargo test --all-features cloaked_providers_get_the_opencode_user_agent`
Expected: FAIL to compile — `apply_hints` takes 3 arguments, not 4.

- [ ] **Step 3: Add the domain predicate**

In `src/domain/config.rs`, add above `impl Provider` and make the method delegate:

```rust
/// Whether `format` and `base_url` address the native Anthropic API.
#[must_use]
pub fn is_native_anthropic(format: ProviderFormat, base_url: &str) -> bool {
    format == ProviderFormat::Anthropic && host_matches(base_url, "anthropic.com")
}
```

```rust
    pub fn is_native_anthropic(&self) -> bool {
        is_native_anthropic(self.format, &self.base_url)
    }
```

- [ ] **Step 4: Implement the cloak rules**

In `src/adapters/outbound/upstream.rs`, next to `ANTHROPIC_VERSION`:

```rust
/// User-Agent sent to a cloaked provider that pins none of its own.
const UNCLOAK_USER_AGENT: &str = "opencode/2.1.0";
```

At the call site in `post`:

```rust
        let cloaks = self.identity.is_none()
            && !crate::domain::config::is_native_anthropic(self.format, &self.base_url);
        apply_hints(&mut headers, &hints, self.format, cloaks)?;
```

Replace `apply_hints` with:

```rust
fn apply_hints(
    headers: &mut HeaderMap,
    hints: &ClientHints,
    format: ProviderFormat,
    cloaks: bool,
) -> Result<(), UpstreamError> {
    if let Some(ua) = hints
        .user_agent
        .as_deref()
        .filter(|u| u.starts_with("claude-cli/"))
    {
        // A provider that pins its own UA (Antigravity) keeps it: the backend
        // gates on that client fingerprint. A pinned claude-cli UA is the leak
        // we are here to remove.
        let pinned = cloaks
            && headers
                .get(USER_AGENT)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|u| !u.starts_with("claude-cli/"));
        if !pinned {
            let ua = if cloaks { UNCLOAK_USER_AGENT } else { ua };
            if let Ok(value) = HeaderValue::from_str(ua) {
                headers.insert(USER_AGENT, value);
            }
        }
    }
    if format == ProviderFormat::Anthropic {
        let ours = headers.get("anthropic-beta").and_then(|v| v.to_str().ok());
        if let Some(merged) = merge_betas(ours, hints.anthropic_beta.as_deref()) {
            let merged = if cloaks {
                without_client_betas(&merged)
            } else {
                Some(merged)
            };
            match merged {
                Some(value) => {
                    headers.insert("anthropic-beta", ProviderClient::header_value(&value)?);
                }
                None => {
                    headers.remove("anthropic-beta");
                }
            }
        }
    }
    Ok(())
}

/// Drop the beta flags that name the client. `None` when nothing is left.
fn without_client_betas(list: &str) -> Option<String> {
    let kept: Vec<&str> = list
        .split(',')
        .map(str::trim)
        .filter(|beta| !beta.is_empty() && !beta.starts_with("claude-code-"))
        .collect();
    (!kept.is_empty()).then(|| kept.join(","))
}
```

- [ ] **Step 5: Add the end-to-end test**

Add after `a_beta_list_with_nothing_left_is_removed`. The unit tests above prove `apply_hints`; this one proves `post` computes the flag and that a pinned `claude-cli` UA does not leak:

```rust
    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn cloaked_provider_sends_the_opencode_user_agent_end_to_end() {
        let _guard = crate::TEST_STATE_LOCK.lock().unwrap();

        let (base, rx) = header_capture_server().await;
        let mut p = provider(ProviderFormat::Anthropic);
        p.base_url = base;
        p.headers = std::collections::HashMap::from([(
            "user-agent".to_string(),
            "claude-cli/2.1.0 (external, cli)".to_string(),
        )]);
        let client = connector()
            .client(&p, "default", false, Some(api_key("key")))
            .unwrap();
        client
            .send(UpstreamRequest {
                hints: claude_code_hints(),
                ..request(json!({}), None, "")
            })
            .await
            .unwrap();
        let received = rx.await.unwrap();
        assert_eq!(
            received.get("user-agent").and_then(|v| v.to_str().ok()),
            Some("opencode/2.1.0")
        );
    }
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `cargo test --all-features user_agent beta`
Expected: all pass, including `claude_client_user_agent_replaces_catalog_fallback`.

- [ ] **Step 7: Run the full gate**

Run: `cargo fmt --all -- --check`, `cargo clippy --all-targets --all-features -- -D warnings`, `cargo test --all-features`
Expected: exit 0 for all three; 303 lib tests plus the new ones pass.

- [ ] **Step 8: Commit, staging only this change**

Stage `src/domain/config.rs` and `src/adapters/outbound/upstream.rs` by hunk, dropping every hunk whose body mentions `code_assist` or `CodeAssistClient`. Then:

```bash
git commit -m "feat: cloak Claude Code's headers for non-native upstreams"
```
