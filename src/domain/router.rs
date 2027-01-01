use std::collections::HashMap;
use std::sync::Arc;

use crate::domain::config::{Config, Provider};

/// `model` without the context hint Claude Code strips before sending. Accepted
/// for CLI selections and clients that preserve the suffix.
fn without_hint(model: &str) -> &str {
    model.strip_suffix("[1m]").unwrap_or(model)
}

/// Errors produced while building or querying a [`Router`].
#[derive(Debug, thiserror::Error)]
pub enum RouterError {
    /// A route referenced a provider that doesn't exist.
    #[error("provider not found: {provider}")]
    ProviderNotFound {
        /// Name of the missing provider.
        provider: String,
    },
    /// No route matched the requested model.
    #[error("model not found: {model}")]
    ModelNotFound {
        /// Requested model that couldn't be resolved.
        model: String,
    },
    /// `<provider>/auto` was requested but that provider has no `auto_model`.
    #[error("provider has no auto_model configured: {provider}")]
    AutoModelNotConfigured {
        /// Provider whose auto model was requested.
        provider: String,
    },
    /// Bare `auto` was requested but no provider defines an `auto_model`.
    #[error("no provider has an auto_model configured")]
    NoAutoModel,
}

/// A successfully resolved route to an upstream provider.
#[derive(Debug)]
pub struct ResolvedRoute {
    /// The provider to forward the request to.
    pub provider: Arc<Provider>,
    /// Model name to send to the upstream provider.
    pub upstream_model: String,
    /// Reasoning effort to request when the upstream supports it (e.g. the
    /// `ChatGPT` Codex backend, where `low`/`medium`/`high` is a request field
    /// rather than part of the model name).
    pub reasoning_effort: Option<String>,
}

/// Resolves requested model names to upstream providers using configured
/// routes, prefixes, and defaults.
#[derive(Debug)]
pub struct Router {
    config: Arc<Config>,
    exact: HashMap<String, usize>,
    providers: HashMap<String, usize>,
    prefixes: Vec<usize>,
    default_provider: Option<usize>,
}

impl Router {
    /// Build a [`Router`] from a shared configuration.
    ///
    /// # Errors
    ///
    /// Returns [`RouterError::ProviderNotFound`] if any route references an
    /// unknown provider.
    pub fn new(config: Arc<Config>) -> Result<Self, RouterError> {
        let mut providers = HashMap::new();
        for (i, provider) in config.providers.iter().enumerate() {
            providers.insert(provider.name.clone(), i);
        }

        let mut exact = HashMap::new();
        let mut prefixes = Vec::new();
        for (i, route) in config.routes.iter().enumerate() {
            if !providers.contains_key(&route.provider) {
                return Err(RouterError::ProviderNotFound {
                    provider: route.provider.clone(),
                });
            }
            if route.prefix {
                prefixes.push(i);
            } else {
                exact.insert(route.model.clone(), i);
            }
        }

        let default_provider = match config.defaults.provider.as_str() {
            "" => None,
            name => providers.get(name).copied(),
        };

        Ok(Self {
            config,
            exact,
            providers,
            prefixes,
            default_provider,
        })
    }

    /// Resolve `model` to the provider and upstream model that should serve it.
    ///
    /// `is_connected` reports whether a provider currently has a resolvable key;
    /// it is used to prefer connected providers when several serve the same
    /// model. An explicit route, `provider/model` syntax, or prefix always wins;
    /// among the native-model-list matches a connected provider is preferred, and
    /// an unconnected match is returned only so the caller can surface a clear
    /// error instead of forwarding without a key.
    ///
    /// When `strict` is true the default-provider fallback is skipped, so an
    /// unmatched model returns [`RouterError::ModelNotFound`]. Strict mode is
    /// used for client-provided model names: a client must send a model the
    /// proxy knows how to route, and sending an unknown one is an error rather
    /// than a silent default.
    ///
    /// # Errors
    ///
    /// Returns [`RouterError::ModelNotFound`] if no route, provider, or default
    /// matches `model`.
    pub fn resolve_model(
        &self,
        model: &str,
        is_connected: &dyn Fn(&str) -> bool,
    ) -> Result<ResolvedRoute, RouterError> {
        self.resolve_model_impl(model, is_connected, false)
    }

    /// Resolve a client-provided model strictly: no default-provider fallback.
    ///
    /// # Errors
    ///
    /// Returns [`RouterError::ModelNotFound`] if no route, provider, or native
    /// model matches `model`.
    pub fn resolve_client_model(
        &self,
        model: &str,
        is_connected: &dyn Fn(&str) -> bool,
    ) -> Result<ResolvedRoute, RouterError> {
        self.resolve_model_impl(model, is_connected, true)
    }

    fn resolve_model_impl(
        &self,
        model: &str,
        is_connected: &dyn Fn(&str) -> bool,
        strict: bool,
    ) -> Result<ResolvedRoute, RouterError> {
        let model = without_hint(model);
        if let Some(&route_idx) = self.exact.get(model) {
            return Ok(self.resolve_route(route_idx, model));
        }

        if model == "auto" {
            return self.resolve_auto(is_connected);
        }

        if let Some((provider_name, upstream)) = model.split_once('/') {
            if let Some(&provider_idx) = self.providers.get(provider_name) {
                if upstream == "auto" {
                    return self.resolve_provider_auto(provider_idx);
                }
                return Ok(ResolvedRoute {
                    provider: Arc::new(self.config.providers[provider_idx].clone()),
                    upstream_model: upstream.to_string(),
                    reasoning_effort: None,
                });
            }
        }

        if let Some(route_idx) = self.prefix_route(model) {
            return Ok(self.resolve_route(route_idx, model));
        }

        let mut unconnected: Option<Arc<Provider>> = None;
        for provider in &self.config.providers {
            if provider.models.iter().any(|m| m == model) {
                let p = Arc::new(provider.clone());
                if is_connected(&provider.name) {
                    return Ok(ResolvedRoute {
                        provider: p,
                        upstream_model: model.to_string(),
                        reasoning_effort: None,
                    });
                }
                if unconnected.is_none() {
                    unconnected = Some(p);
                }
            }
        }
        if let Some(provider) = unconnected {
            return Ok(ResolvedRoute {
                provider,
                upstream_model: model.to_string(),
                reasoning_effort: None,
            });
        }

        if !strict {
            if let Some(provider_idx) = self.default_provider {
                return Ok(ResolvedRoute {
                    provider: Arc::new(self.config.providers[provider_idx].clone()),
                    upstream_model: model.to_string(),
                    reasoning_effort: None,
                });
            }
        }

        Err(RouterError::ModelNotFound {
            model: model.to_string(),
        })
    }

    /// Whether the config routes `model`, by its exact name or by a prefix.
    #[must_use]
    pub fn has_route(&self, model: &str) -> bool {
        let model = without_hint(model);
        self.exact.contains_key(model) || self.prefix_route(model).is_some()
    }

    /// The prefix route for `model`: the longest match, the first of equals.
    fn prefix_route(&self, model: &str) -> Option<usize> {
        let mut best: Option<(usize, usize)> = None;
        for &route_idx in &self.prefixes {
            let route = &self.config.routes[route_idx];
            let len = route.model.len();
            if model.starts_with(&route.model) && best.is_none_or(|(best_len, _)| len > best_len) {
                best = Some((len, route_idx));
            }
        }
        best.map(|(_, route_idx)| route_idx)
    }

    /// Catalog of models a client may request: exact route models plus each
    /// provider's native model list, qualified by provider so identical model
    /// names remain distinct in client model pickers.
    #[must_use]
    pub fn list_models(&self) -> Vec<String> {
        let mut models: Vec<String> = Vec::new();
        let auto_router = &self.config.auto_router.model;
        if !auto_router.is_empty() {
            models.push(auto_router.clone());
        }
        for route in &self.config.routes {
            if !route.prefix && !models.contains(&route.model) {
                models.push(route.model.clone());
            }
        }
        for provider in &self.config.providers {
            for model in &provider.models {
                let id = crate::domain::config::qualified_id(&provider.name, model);
                if !models.contains(&id) {
                    models.push(id);
                }
            }
            if provider.auto_model.is_some() {
                let id = crate::domain::config::qualified_id(&provider.name, "auto");
                if !models.contains(&id) {
                    models.push(id);
                }
            }
        }
        models
    }

    /// Resolve the bare `auto` keyword to a provider's `auto_model`: the
    /// default provider when it defines one and is connected, else the first
    /// connected provider that defines one, else the first provider that
    /// defines one at all (so the caller can surface the no-key error).
    fn resolve_auto(
        &self,
        is_connected: &dyn Fn(&str) -> bool,
    ) -> Result<ResolvedRoute, RouterError> {
        let mut fallback: Option<usize> = None;
        if let Some(idx) = self.default_provider {
            if self.config.providers[idx].auto_model.is_some() {
                if is_connected(&self.config.providers[idx].name) {
                    return self.resolve_provider_auto(idx);
                }
                fallback = Some(idx);
            }
        }
        for (idx, provider) in self.config.providers.iter().enumerate() {
            if provider.auto_model.is_none() || fallback == Some(idx) {
                continue;
            }
            if is_connected(&provider.name) {
                return self.resolve_provider_auto(idx);
            }
            if fallback.is_none() {
                fallback = Some(idx);
            }
        }
        fallback.map_or(Err(RouterError::NoAutoModel), |idx| {
            self.resolve_provider_auto(idx)
        })
    }

    /// Resolve `<provider>/auto` to that provider's configured `auto_model`.
    fn resolve_provider_auto(&self, provider_idx: usize) -> Result<ResolvedRoute, RouterError> {
        let provider = &self.config.providers[provider_idx];
        provider.auto_model.as_ref().map_or_else(
            || {
                Err(RouterError::AutoModelNotConfigured {
                    provider: provider.name.clone(),
                })
            },
            |auto| {
                Ok(ResolvedRoute {
                    provider: Arc::new(provider.clone()),
                    upstream_model: auto.clone(),
                    reasoning_effort: None,
                })
            },
        )
    }

    fn resolve_route(&self, route_idx: usize, model: &str) -> ResolvedRoute {
        let route = &self.config.routes[route_idx];
        let provider_idx = self.providers[&route.provider];
        ResolvedRoute {
            provider: Arc::new(self.config.providers[provider_idx].clone()),
            upstream_model: route
                .upstream_model
                .clone()
                .unwrap_or_else(|| model.to_string()),
            reasoning_effort: route.reasoning_effort.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::config::{Defaults, ProviderFormat, Route, Server};

    fn config() -> Config {
        Config {
            server: Server::default(),
            providers: vec![
                Provider {
                    name: "anthropic".to_string(),
                    base_url: "https://api.anthropic.com".to_string(),
                    format: ProviderFormat::Anthropic,
                    models: vec!["claude-native-1".to_string()],
                    context_windows: std::collections::HashMap::new(),
                    auto_model: None,
                    headers: std::collections::HashMap::new(),
                    session_header: None,
                    oauth: None,
                    prompt_cache: crate::domain::config::PromptCachePolicy::Preserve,
                    code_assist: crate::domain::config::CodeAssistClient::Gemini,
                },
                Provider {
                    name: "openai".to_string(),
                    base_url: "https://api.openai.com/v1".to_string(),
                    format: ProviderFormat::Openai,
                    models: vec!["gpt-native-1".to_string()],
                    context_windows: std::collections::HashMap::new(),
                    auto_model: None,
                    headers: std::collections::HashMap::new(),
                    session_header: None,
                    oauth: None,
                    prompt_cache: crate::domain::config::PromptCachePolicy::Preserve,
                    code_assist: crate::domain::config::CodeAssistClient::Gemini,
                },
            ],
            routes: vec![
                Route {
                    model: "gpt-4o".to_string(),
                    provider: "openai".to_string(),
                    prefix: false,
                    upstream_model: None,
                    reasoning_effort: None,
                },
                Route {
                    model: "claude".to_string(),
                    provider: "anthropic".to_string(),
                    prefix: true,
                    upstream_model: Some("claude-opus-4-1".to_string()),
                    reasoning_effort: None,
                },
                Route {
                    model: "claude-sonnet".to_string(),
                    provider: "openai".to_string(),
                    prefix: true,
                    upstream_model: Some("kimi-k2.6".to_string()),
                    reasoning_effort: None,
                },
            ],
            defaults: Defaults {
                provider: "anthropic".to_string(),
                active_model: None,
                active_effort: None,
                active_accounts: HashMap::new(),
            },
            exec: crate::domain::config::Exec::default(),
            auto_router: crate::domain::autorouter::AutoRouter::default(),
        }
    }

    fn no_default_config() -> Config {
        let mut c = config();
        c.defaults.provider.clear();
        c
    }

    fn router_for(config: Config) -> Router {
        Router::new(Arc::new(config)).unwrap()
    }

    #[test]
    fn exact_route_match_wins() {
        let router = router_for(config());
        let resolved = router.resolve_model("gpt-4o", &|_| true).unwrap();
        assert_eq!(resolved.provider.name, "openai");
        assert_eq!(resolved.upstream_model, "gpt-4o");
    }

    #[test]
    fn exact_route_with_upstream_model() {
        let mut c = config();
        c.routes[0].upstream_model = Some("gpt-4o-mini".to_string());
        let router = router_for(c);
        let resolved = router.resolve_model("gpt-4o", &|_| true).unwrap();
        assert_eq!(resolved.upstream_model, "gpt-4o-mini");
    }

    #[test]
    fn provider_slash_model_syntax() {
        let router = router_for(config());
        let resolved = router
            .resolve_model("openai/gpt-anything", &|_| true)
            .unwrap();
        assert_eq!(resolved.provider.name, "openai");
        assert_eq!(resolved.upstream_model, "gpt-anything");
    }

    #[test]
    fn provider_slash_model_unknown_provider_ignored() {
        let router = router_for(config());
        let resolved = router.resolve_model("nope/foo", &|_| true).unwrap();
        assert_eq!(resolved.provider.name, "anthropic");
        assert_eq!(resolved.upstream_model, "nope/foo");
    }

    #[test]
    fn prefix_longest_match_wins() {
        let router = router_for(config());
        let resolved = router
            .resolve_model("claude-sonnet-4-5", &|_| true)
            .unwrap();
        assert_eq!(resolved.provider.name, "openai");
        assert_eq!(resolved.upstream_model, "kimi-k2.6");

        let resolved = router.resolve_model("claude-opus-3", &|_| true).unwrap();
        assert_eq!(resolved.provider.name, "anthropic");
        assert_eq!(resolved.upstream_model, "claude-opus-4-1");
    }

    #[test]
    fn has_route_sees_exact_and_prefix_routes_only() {
        let router = router_for(config());
        for model in ["gpt-4o", "gpt-4o[1m]", "claude-opus-3"] {
            assert!(router.has_route(model), "{model}");
        }
        for model in ["gpt-native-1", "openai/gpt-4o", "gpt-4o-mini"] {
            assert!(!router.has_route(model), "{model}");
        }
    }

    #[test]
    fn native_models_list_match() {
        let router = router_for(config());
        let resolved = router.resolve_model("gpt-native-1", &|_| true).unwrap();
        assert_eq!(resolved.provider.name, "openai");
        assert_eq!(resolved.upstream_model, "gpt-native-1");
    }

    #[test]
    fn native_list_prefers_connected_provider() {
        let mut c = config();
        // both anthropic and openai list the same native model
        c.providers[0].models = vec!["shared".to_string()];
        c.providers[1].models = vec!["shared".to_string()];
        let router = router_for(c);

        // openai is connected -> it wins even though anthropic is listed first
        let resolved = router
            .resolve_model("shared", &|name| name == "openai")
            .unwrap();
        assert_eq!(resolved.provider.name, "openai");

        // no connected provider -> falls back to the first (unconnected) match
        let resolved = router.resolve_model("shared", &|_| false).unwrap();
        assert_eq!(resolved.provider.name, "anthropic");
    }

    #[test]
    fn provider_auto_resolves_to_auto_model() {
        let mut c = config();
        c.providers[1].auto_model = Some("gpt-auto-1".to_string());
        let router = router_for(c);
        let resolved = router.resolve_model("openai/auto", &|_| true).unwrap();
        assert_eq!(resolved.provider.name, "openai");
        assert_eq!(resolved.upstream_model, "gpt-auto-1");
        // Client-strict resolution accepts it too.
        let resolved = router
            .resolve_client_model("openai/auto", &|_| true)
            .unwrap();
        assert_eq!(resolved.upstream_model, "gpt-auto-1");
    }

    #[test]
    fn provider_auto_without_auto_model_fails() {
        let router = router_for(config());
        let err = router.resolve_model("openai/auto", &|_| true).unwrap_err();
        assert!(matches!(err, RouterError::AutoModelNotConfigured { .. }));
    }

    #[test]
    fn bare_auto_uses_default_provider_auto_model() {
        let mut c = config();
        c.providers[0].auto_model = Some("claude-auto".to_string());
        let router = router_for(c);
        let resolved = router.resolve_model("auto", &|_| true).unwrap();
        assert_eq!(resolved.provider.name, "anthropic");
        assert_eq!(resolved.upstream_model, "claude-auto");
        // A client-sent `auto` goes through the same (strict) resolution.
        let resolved = router.resolve_client_model("auto", &|_| true).unwrap();
        assert_eq!(resolved.upstream_model, "claude-auto");
    }

    #[test]
    fn bare_auto_prefers_connected_provider_over_unconnected_default() {
        let mut c = config();
        c.providers[0].auto_model = Some("claude-auto".to_string());
        c.providers[1].auto_model = Some("gpt-auto-1".to_string());
        let router = router_for(c);
        let resolved = router
            .resolve_model("auto", &|name| name == "openai")
            .unwrap();
        assert_eq!(resolved.provider.name, "openai");
        assert_eq!(resolved.upstream_model, "gpt-auto-1");
    }

    #[test]
    fn bare_auto_falls_back_to_unconnected_provider() {
        let mut c = config();
        c.providers[1].auto_model = Some("gpt-auto-1".to_string());
        let router = router_for(c);
        let resolved = router.resolve_model("auto", &|_| false).unwrap();
        assert_eq!(resolved.provider.name, "openai");
    }

    #[test]
    fn bare_auto_without_any_auto_model_fails() {
        let router = router_for(config());
        let err = router.resolve_model("auto", &|_| true).unwrap_err();
        assert!(matches!(err, RouterError::NoAutoModel));
        let err = router.resolve_client_model("auto", &|_| true).unwrap_err();
        assert!(matches!(err, RouterError::NoAutoModel));
    }

    #[test]
    fn exact_route_named_auto_wins() {
        let mut c = config();
        c.providers[0].auto_model = Some("claude-auto".to_string());
        c.routes.push(Route {
            model: "auto".to_string(),
            provider: "openai".to_string(),
            prefix: false,
            upstream_model: Some("gpt-4o".to_string()),
            reasoning_effort: None,
        });
        let router = router_for(c);
        let resolved = router.resolve_model("auto", &|_| true).unwrap();
        assert_eq!(resolved.provider.name, "openai");
        assert_eq!(resolved.upstream_model, "gpt-4o");
    }

    #[test]
    fn list_models_includes_auto_alias() {
        let mut c = config();
        c.providers[1].auto_model = Some("gpt-auto-1".to_string());
        let router = router_for(c);
        let models = router.list_models();
        assert!(models.contains(&"openai/auto".to_string()));
        assert!(!models.contains(&"anthropic/auto".to_string()));
    }

    #[test]
    fn default_provider_fallback() {
        let router = router_for(config());
        let resolved = router
            .resolve_model("totally-unknown-model", &|_| true)
            .unwrap();
        assert_eq!(resolved.provider.name, "anthropic");
        assert_eq!(resolved.upstream_model, "totally-unknown-model");
    }

    #[test]
    fn client_strict_resolution_skips_default_fallback() {
        let router = router_for(config());
        // The default provider (anthropic) is set, but strict client resolution
        // must not fall back to it for an unknown model.
        let err = router
            .resolve_client_model("totally-unknown-model", &|_| true)
            .unwrap_err();
        assert!(matches!(err, RouterError::ModelNotFound { .. }));

        // A known native model still resolves in strict mode.
        let resolved = router
            .resolve_client_model("gpt-native-1", &|_| true)
            .unwrap();
        assert_eq!(resolved.provider.name, "openai");
        assert_eq!(resolved.upstream_model, "gpt-native-1");
    }

    #[test]
    fn model_not_found_without_default() {
        let router = router_for(no_default_config());
        let err = router
            .resolve_model("totally-unknown-model", &|_| true)
            .unwrap_err();
        assert!(matches!(err, RouterError::ModelNotFound { .. }));
    }

    #[test]
    fn rejects_route_with_unknown_provider() {
        let mut c = config();
        c.routes.push(Route {
            model: "ghost".to_string(),
            provider: "does-not-exist".to_string(),
            prefix: false,
            upstream_model: None,
            reasoning_effort: None,
        });
        let err = Router::new(Arc::new(c)).unwrap_err();
        assert!(matches!(err, RouterError::ProviderNotFound { .. }));
    }

    #[test]
    fn context_hint_preserves_provider_route_and_upstream_model() {
        let router = router_for(config());
        for (hinted, plain) in [
            ("openai/gpt-native-1[1m]", "openai/gpt-native-1"),
            ("gpt-4o[1m]", "gpt-4o"),
        ] {
            let route = router.resolve_client_model(hinted, &|_| true).unwrap();
            let expected = router.resolve_client_model(plain, &|_| true).unwrap();
            assert_eq!(route.provider.name, expected.provider.name);
            assert_eq!(route.upstream_model, expected.upstream_model);
            assert_eq!(route.reasoning_effort, expected.reasoning_effort);
        }
    }

    #[test]
    fn model_picker_keeps_shared_models_distinct_and_routable() {
        let mut cfg = config();
        for provider in &mut cfg.providers {
            provider.models = vec!["shared-model".to_string()];
        }
        let router = router_for(cfg);
        let models = router.list_models();
        for provider in ["anthropic", "openai"] {
            let id = format!("{provider}/shared-model");
            assert!(models.contains(&id));
            let resolved = router.resolve_client_model(&id, &|_| true).unwrap();
            assert_eq!(resolved.provider.name, provider);
            assert_eq!(resolved.upstream_model, "shared-model");
        }
        assert!(!models.contains(&"shared-model".to_string()));
    }

    #[test]
    fn list_models_catalog() {
        let router = router_for(config());
        let models = router.list_models();
        assert!(models.contains(&"gpt-4o".to_string()));
        assert!(models.contains(&"anthropic/claude-native-1".to_string()));
        assert!(models.contains(&"openai/gpt-native-1".to_string()));
        assert!(!models.contains(&"claude".to_string()));
    }
}
