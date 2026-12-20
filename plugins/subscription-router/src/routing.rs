//! Tier selection for `"model": "auto"` requests.

use serde_json::Value;

use crate::config::{Settings, Tier};

/// Which rule picked the tier.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TierSource {
    TaskKind,
    Caller,
    Heuristic,
}

impl TierSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            TierSource::TaskKind => "task-kind",
            TierSource::Caller => "caller",
            TierSource::Heuristic => "heuristic",
        }
    }
}

/// Nesting is bounded by the JSON parser; this only keeps the walk shallow.
const MAX_DEPTH: usize = 16;
const FENCE: &str = "```";

/// Size and shape of the prompt text in a request body.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PromptStats {
    pub chars: usize,
    /// Count of ``` markers; a fenced block is two of them.
    pub fence_markers: usize,
    pub has_tools: bool,
}

/// True when a request body supplies at least one tool and does not disable
/// tool use via `tool_choice: "none"` / `{"type": "none"}`.
pub(crate) fn has_tools(body: &Value) -> bool {
    let tools_present = body
        .get("tools")
        .and_then(Value::as_array)
        .is_some_and(|tools| !tools.is_empty());
    if !tools_present {
        return false;
    }
    match body.get("tool_choice") {
        Some(Value::String(choice)) => !choice.trim().eq_ignore_ascii_case("none"),
        Some(Value::Object(map)) => !map
            .get("type")
            .and_then(Value::as_str)
            .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("none")),
        _ => true,
    }
}

/// Measures `messages`/`system` (chat completions, Anthropic messages) and
/// `input`/`instructions` (responses).
pub(crate) fn prompt_stats(body: &Value) -> PromptStats {
    let mut stats = PromptStats::default();
    for key in ["messages", "input", "instructions", "system"] {
        if let Some(value) = body.get(key) {
            collect_text(value, 0, &mut stats);
        }
    }
    stats.has_tools = has_tools(body);
    stats
}

fn collect_text(value: &Value, depth: usize, stats: &mut PromptStats) {
    if depth > MAX_DEPTH {
        return;
    }
    match value {
        Value::String(text) => {
            stats.chars = stats.chars.saturating_add(text.chars().count());
            stats.fence_markers = stats
                .fence_markers
                .saturating_add(text.matches(FENCE).count());
        }
        Value::Array(items) => {
            for item in items {
                collect_text(item, depth + 1, stats);
            }
        }
        Value::Object(map) => {
            for key in ["content", "text", "output"] {
                if let Some(inner) = map.get(key) {
                    collect_text(inner, depth + 1, stats);
                }
            }
        }
        _ => {}
    }
}

/// Length/complexity fallback. Never picks `super-high`, and is `medium` when
/// the body has no prompt text to judge.
pub(crate) fn heuristic_tier(stats: PromptStats, settings: &Settings) -> Tier {
    let code_blocks = stats.fence_markers / 2;
    if stats.chars == 0 && !stats.has_tools {
        return Tier::Medium;
    }
    if stats.chars > settings.long_prompt_chars
        || code_blocks >= settings.code_fence_threshold
        || stats.has_tools
    {
        Tier::High
    } else if stats.chars < settings.short_prompt_chars && stats.fence_markers == 0 {
        Tier::Low
    } else {
        Tier::Medium
    }
}

fn lookup(map: &std::collections::HashMap<String, Tier>, header: Option<&str>) -> Option<Tier> {
    let key = header?.trim().to_ascii_lowercase();
    map.get(&key).copied()
}

/// Picks the tier: `X-Task-Kind`, then `X-Caller`, then the prompt heuristics.
/// An unrecognized header value falls through to the next rule. `stats` is
/// only called when the heuristics are needed.
pub(crate) fn select_tier(
    settings: &Settings,
    task_kind: Option<&str>,
    caller: Option<&str>,
    stats: impl FnOnce() -> PromptStats,
) -> (Tier, TierSource) {
    if let Some(tier) = lookup(&settings.task_kind_tiers, task_kind) {
        return (tier, TierSource::TaskKind);
    }
    if let Some(tier) = lookup(&settings.caller_tiers, caller) {
        return (tier, TierSource::Caller);
    }
    (heuristic_tier(stats(), settings), TierSource::Heuristic)
}
