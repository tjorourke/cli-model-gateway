use std::collections::VecDeque;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use agentgateway_sdk::testing::{TestEnvironment, TestRequest, TestResponse};
use agentgateway_sdk::{DirectBody, Header, HttpPluginFactory, HttpRequestAction, ResponsePhase};
use http::{HeaderName, HeaderValue, Method, StatusCode};
use serde_json::{Value, json};

use super::alerts::{AuthFailure, rfc3339};
use super::transport::{Inbound, Outbound};
use super::*;

const WEBHOOK: &str = "http://alerts.example/hook";
const STATUS_URL: &str = "http://bridge.example:18780/claude/profiles/status";

// --- harness ---------------------------------------------------------------

fn block_on<T>(future: impl Future<Output = T>) -> T {
    let mut cx = Context::from_waker(Waker::noop());
    let mut future = Box::pin(future);
    loop {
        match future.as_mut().poll(&mut cx) {
            Poll::Ready(output) => return output,
            Poll::Pending => std::thread::yield_now(),
        }
    }
}

#[derive(Clone)]
enum Reply {
    Ok(u16, Vec<u8>),
    Fail(&'static str),
}

struct Sent {
    method: Method,
    uri: String,
    headers: http::HeaderMap,
    body: Vec<u8>,
}

/// Stands in for the host's HTTP callouts, which the SDK mock host lacks.
struct MockTransport {
    sent: Mutex<Vec<Sent>>,
    replies: Mutex<VecDeque<Reply>>,
    fallback: Reply,
    hold: AtomicBool,
}

impl MockTransport {
    fn new(fallback: Reply) -> Arc<Self> {
        Arc::new(Self {
            sent: Mutex::new(Vec::new()),
            replies: Mutex::new(VecDeque::new()),
            fallback,
            hold: AtomicBool::new(false),
        })
    }

    fn ok(body: Value) -> Arc<Self> {
        Self::new(Reply::Ok(200, body.to_string().into_bytes()))
    }

    fn queue(&self, reply: Reply) {
        self.replies.lock().unwrap().push_back(reply);
    }

    fn calls(&self) -> usize {
        self.sent.lock().unwrap().len()
    }

    fn json_body(&self, index: usize) -> Value {
        serde_json::from_slice(&self.sent.lock().unwrap()[index].body).unwrap()
    }
}

#[async_trait]
impl Transport for MockTransport {
    async fn send(&self, _origin: Origin<'_>, call: Outbound, _max: usize) -> Result<Inbound> {
        self.sent.lock().unwrap().push(Sent {
            method: call.method,
            uri: call.uri.to_string(),
            headers: call.headers,
            body: call.body,
        });
        std::future::poll_fn(|cx| {
            if self.hold.load(Ordering::SeqCst) {
                cx.waker().wake_by_ref();
                Poll::Pending
            } else {
                Poll::Ready(())
            }
        })
        .await;
        let reply = self.replies.lock().unwrap().pop_front();
        match reply.unwrap_or_else(|| self.fallback.clone()) {
            Reply::Ok(status, body) => Ok(Inbound { status, body }),
            Reply::Fail(message) => Err(Error::msg(message)),
        }
    }
}

fn settings(config: Value) -> Settings {
    let config: Config = serde_json::from_value(config).unwrap();
    Settings::from_config(config, |_| None).unwrap()
}

fn plugin_with(config: Value, transport: Arc<MockTransport>) -> SubscriptionRouter {
    SubscriptionRouter::with_transport(settings(config), transport)
}

fn plugin(config: Value) -> SubscriptionRouter {
    plugin_with(
        config,
        MockTransport::new(Reply::Fail("no transport expected")),
    )
}

fn h(name: &'static str, value: &str) -> (HeaderName, HeaderValue) {
    (
        HeaderName::from_static(name),
        HeaderValue::from_str(value).unwrap(),
    )
}

fn post(path: &str, body: impl Into<Vec<u8>>, headers: &[(&'static str, &str)]) -> TestRequest {
    let body: Vec<u8> = body.into();
    let mut request = TestRequest::new(Method::POST, path);
    for (name, value) in headers {
        let (name, value) = h(name, value);
        request = request.header(name, value);
    }
    request.body(body)
}

fn chat(body: &str, headers: &[(&'static str, &str)]) -> TestRequest {
    post("/v1/chat/completions", body, headers)
}

fn chat_model(model: &str) -> TestRequest {
    chat(
        &json!({"model": model, "messages": [{"role": "user", "content": "hello"}]}).to_string(),
        &[],
    )
}

fn expect_continue(action: HttpRequestAction<ResponseState>) -> ResponseState {
    match action {
        HttpRequestAction::Continue {
            response: ResponsePhase::Run(state),
        } => state,
        HttpRequestAction::Continue { .. } => panic!("expected response-phase state"),
        HttpRequestAction::DirectResponse { status, .. } => {
            panic!("expected the request to continue, got a direct {status}")
        }
    }
}

fn expect_direct(action: HttpRequestAction<ResponseState>) -> (u16, Vec<Header>, Vec<u8>) {
    match action {
        HttpRequestAction::DirectResponse {
            status,
            headers,
            body: DirectBody::Bytes(body),
        } => (status, headers, body.to_vec()),
        HttpRequestAction::DirectResponse { .. } => panic!("expected a buffered direct response"),
        HttpRequestAction::Continue { .. } => panic!("expected a direct response"),
    }
}

fn direct_header<'a>(headers: &'a [Header], name: &HeaderName) -> Option<&'a str> {
    headers
        .iter()
        .find(|header| header.name == name)
        .map(|header| header.value.to_str().unwrap())
}

fn run(
    plugin: &SubscriptionRouter,
    env: &mut TestEnvironment,
    request: TestRequest,
) -> ResponseState {
    expect_continue(block_on(env.run_request(plugin, request)).unwrap())
}

fn model_of(env: &TestEnvironment) -> String {
    let body: Value = serde_json::from_slice(&env.request_body()).unwrap();
    body["model"].as_str().unwrap().to_owned()
}

/// Sends `model` through the request phase, then `response` through the
/// response phase, and returns the environment for inspection.
fn exchange(plugin: &SubscriptionRouter, model: &str, response: TestResponse) -> TestEnvironment {
    let mut env = TestEnvironment::new();
    let state = run(plugin, &mut env, chat_model(model));
    block_on(env.run_response(plugin, state, response)).unwrap();
    env
}

fn error_response(status: u16, body: &str) -> TestResponse {
    TestResponse::new(StatusCode::from_u16(status).unwrap())
        .header(CONTENT_TYPE, HeaderValue::from_static("application/json"))
        .body(body.as_bytes().to_vec())
}

static TEMP_COUNTER: AtomicUsize = AtomicUsize::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "subscription-router-test-{}-{}",
            std::process::id(),
            TEMP_COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn file(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn path_str(path: &Path) -> &str {
    path.to_str().unwrap()
}

fn profiles(primary_pct: f64, secondary_pct: f64) -> Value {
    json!({"profiles": [
        {"name": "primary", "gated": true, "open": true, "fiveHourPct": primary_pct, "sevenDayPct": 10.0},
        {"name": "secondary", "gated": true, "open": true, "fiveHourPct": 5.0, "sevenDayPct": secondary_pct},
    ]})
}

fn quota_config() -> Value {
    json!({
        "quotaStatusUrl": STATUS_URL,
        "modelProfiles": {"super-high": ["primary", "secondary"]},
    })
}

// --- config ------------------------------------------------------------------

#[test]
fn empty_and_null_config_work() {
    assert!(SubscriptionRouter::new(json!({})).is_ok());
    assert!(SubscriptionRouter::new(Value::Null).is_ok());
    let defaults = settings(json!({}));
    assert_eq!(defaults.max_body_bytes, 16 * 1024 * 1024);
    assert_eq!(defaults.quota_ttl, Duration::from_secs(30));
    assert_eq!(
        defaults.route_paths,
        ["/v1/chat/completions", "/v1/responses", "/v1/messages"]
    );
    assert!(defaults.alert_webhook.is_none());
    for keyword in [
        "session expired",
        "re-login",
        "not logged in",
        "unauthorized",
        "invalid_grant",
        "token expired",
        "token has expired",
        "expired token",
        "token_expired",
        "session has expired",
        "cli_not_signed_in",
        "authentication required",
        "login required",
        "re-authenticate",
        "credentials",
    ] {
        assert!(
            defaults.auth_keywords.iter().any(|k| k == keyword),
            "{keyword}"
        );
    }
}

#[test]
fn invalid_config_is_rejected() {
    for config in [
        json!({"unknownField": 1}),
        json!({"maxBodyBytes": 0}),
        json!({"quotaTtlSeconds": 0}),
        json!({"maxUsagePct": 0}),
        json!({"maxUsagePct": 101}),
        json!({"quotaStatusUrl": "/relative"}),
        json!({"alertWebhookUrl": "ftp://alerts.example/"}),
        json!({"routePaths": []}),
        json!({"callerTiers": {"bot": "enormous"}}),
        json!({"tierModels": {"high": " "}}),
    ] {
        assert!(SubscriptionRouter::new(config.clone()).is_err(), "{config}");
    }
}

#[test]
fn webhook_comes_from_config_then_from_the_environment() {
    let from_env = |config: Value, env: &dyn Fn(&str) -> Option<String>| {
        let config: Config = serde_json::from_value(config).unwrap();
        Settings::from_config(config, env).map(|settings| settings.alert_webhook)
    };
    let env = |name: &str| {
        (name == "SUBSCRIPTION_ROUTER_ALERT_WEBHOOK").then(|| "http://env.example/a".to_owned())
    };
    let custom = |name: &str| (name == "MY_HOOK").then(|| "https://custom.example/b".to_owned());

    let default_env = from_env(json!({}), &env).unwrap().unwrap();
    assert_eq!(default_env.to_string(), "http://env.example/a");
    let explicit = from_env(json!({"alertWebhookUrl": WEBHOOK}), &env)
        .unwrap()
        .unwrap();
    assert_eq!(explicit.to_string(), WEBHOOK);
    let named = from_env(json!({"alertWebhookUrlEnv": "MY_HOOK"}), &custom)
        .unwrap()
        .unwrap();
    assert_eq!(named.to_string(), "https://custom.example/b");
    assert!(
        from_env(json!({"alertWebhookUrlEnv": "MY_HOOK"}), &env)
            .unwrap()
            .is_none()
    );
    assert!(
        from_env(json!({}), &|_| Some("   ".to_owned()))
            .unwrap()
            .is_none()
    );
    assert!(from_env(json!({}), &|_| Some("not a url".to_owned())).is_err());
}

#[test]
fn plugin_is_exported_as_subscription_router() {
    let descriptor = unsafe { &*agentgateway_plugin_entrypoint() };
    assert_eq!(unsafe { descriptor.name.as_str() }, "subscription-router");
    assert_eq!(unsafe { descriptor.version.as_str() }, "0.1.0");
}

// --- feature A: auto tier routing ----------------------------------------------

#[test]
fn task_kind_header_picks_the_tier() {
    let plugin = plugin(json!({}));
    let table: &[(&[&str], &str)] = &[
        (
            &["plan", "architecture", "debug", "review", "design"],
            "super-high",
        ),
        (&["code", "implement", "build", "refactor"], "high"),
        (
            &[
                "edit",
                "summarise",
                "summarize",
                "draft",
                "explain",
                "write",
            ],
            "medium",
        ),
        (
            &["quick", "triage", "classify", "lookup", "status", "chat"],
            "low",
        ),
    ];
    for (kinds, tier) in table {
        for kind in *kinds {
            let mut env = TestEnvironment::new();
            let request = chat(
                r#"{"model":"auto","messages":[]}"#,
                &[("x-task-kind", kind)],
            );
            let state = run(&plugin, &mut env, request);
            assert_eq!(model_of(&env), *tier, "task kind {kind}");
            assert_eq!(state.tier.map(Tier::as_str), Some(*tier));
            assert_eq!(state.model.as_deref(), Some(*tier));
            assert_eq!(env.request_headers()[&TIER_HEADER], *tier);
            assert_eq!(env.metadata()["tier"], json!(tier));
            assert_eq!(env.metadata()["tierSource"], json!("task-kind"));
        }
    }
}

#[test]
fn task_kind_is_case_insensitive_and_trimmed() {
    let plugin = plugin(json!({}));
    let mut env = TestEnvironment::new();
    let request = chat(r#"{"model":"auto"}"#, &[("x-task-kind", "  DeBuG ")]);
    run(&plugin, &mut env, request);
    assert_eq!(model_of(&env), "super-high");
}

#[test]
fn caller_map_is_used_when_task_kind_does_not_resolve() {
    let plugin = plugin(json!({"callerTiers": {"Nightly-Bot": "low", "ide": "high"}}));
    let body = r#"{"model":"auto","messages":[]}"#;

    let mut env = TestEnvironment::new();
    run(
        &plugin,
        &mut env,
        chat(body, &[("x-caller", "nightly-bot")]),
    );
    assert_eq!(model_of(&env), "low");
    assert_eq!(env.metadata()["tierSource"], json!("caller"));

    // An unknown task kind falls through to the caller.
    let mut env = TestEnvironment::new();
    let headers = [("x-task-kind", "juggling"), ("x-caller", "IDE")];
    run(&plugin, &mut env, chat(body, &headers));
    assert_eq!(model_of(&env), "high");

    // A known task kind wins over the caller.
    let mut env = TestEnvironment::new();
    let headers = [("x-task-kind", "plan"), ("x-caller", "nightly-bot")];
    run(&plugin, &mut env, chat(body, &headers));
    assert_eq!(model_of(&env), "super-high");
}

#[test]
fn extra_task_kinds_and_tier_models_are_configurable() {
    let plugin = plugin(json!({
        "taskKindTiers": {"Research": "super-high", "chat": "medium"},
        "tierModels": {"super-high": "flagship", "medium": "everyday"},
    }));
    let body = r#"{"model":"auto"}"#;
    for (kind, model, tier) in [
        ("research", "flagship", "super-high"),
        ("chat", "everyday", "medium"),
        ("code", "high", "high"),
    ] {
        let mut env = TestEnvironment::new();
        let state = run(&plugin, &mut env, chat(body, &[("x-task-kind", kind)]));
        assert_eq!(model_of(&env), model);
        assert_eq!(env.request_headers()[&TIER_HEADER], tier);
        assert_eq!(state.model.as_deref(), Some(model));
    }
}

fn heuristic_model(body: Value) -> String {
    let plugin = plugin(json!({}));
    let mut env = TestEnvironment::new();
    run(&plugin, &mut env, chat(&body.to_string(), &[]));
    assert_eq!(env.metadata()["tierSource"], json!("heuristic"));
    model_of(&env)
}

#[test]
fn prompt_heuristics_pick_the_tier() {
    let user = |content: &str| json!({"model": "auto", "messages": [{"role": "user", "content": content}]});

    assert_eq!(heuristic_model(user("what time is it?")), "low");
    assert_eq!(heuristic_model(user(&"word ".repeat(200))), "medium");
    assert_eq!(heuristic_model(user(&"word ".repeat(3000))), "high");
    // One fenced block is not "complex"; two are.
    assert_eq!(heuristic_model(user("fix ```a```")), "medium");
    assert_eq!(heuristic_model(user("fix ```a``` and ```b```")), "high");
    // Tool use goes to high.
    assert_eq!(
        heuristic_model(json!({
            "model": "auto",
            "messages": [{"role": "user", "content": "hi"}],
            "tools": [{"type": "function", "function": {"name": "f"}}],
        })),
        "high"
    );
    // Content parts are measured too.
    assert_eq!(
        heuristic_model(json!({
            "model": "auto",
            "messages": [{"role": "user", "content": [{"type": "text", "text": "word ".repeat(3000)}]}],
        })),
        "high"
    );
    // Nothing to measure: the default tier.
    assert_eq!(heuristic_model(json!({"model": "auto"})), "medium");
    assert_eq!(
        heuristic_model(json!({"model": "auto", "messages": []})),
        "medium"
    );
}

#[test]
fn responses_api_is_routed_by_input_and_instructions() {
    let plugin = plugin(json!({}));
    for (body, expected) in [
        (json!({"model": "auto", "input": "ping"}), "low"),
        (
            json!({"model": "auto", "input": "word ".repeat(3000)}),
            "high",
        ),
        (
            json!({"model": "auto", "instructions": "word ".repeat(100), "input": [
                {"role": "user", "content": [{"type": "input_text", "text": "summarise this"}]}
            ]}),
            "medium",
        ),
    ] {
        let mut env = TestEnvironment::new();
        run(
            &plugin,
            &mut env,
            post("/v1/responses", body.to_string(), &[]),
        );
        assert_eq!(model_of(&env), expected);
    }
}

#[test]
fn rewrite_changes_only_the_model_bytes_and_fixes_content_length() {
    let plugin = plugin(json!({}));
    let original = "{ \"stream\" : true,\n\t\"model\" :  \"auto\" , \"messages\":[{\"role\":\"user\",\"content\":\"caf\\u00e9 \\\"model\\\": \\\"auto\\\" \u{1F600}\"}] ,\"n\":1.0 }\n";
    let expected = original.replacen("\"model\" :  \"auto\"", "\"model\" :  \"super-high\"", 1);
    let length = original.len().to_string();
    let headers = [
        ("x-task-kind", "review"),
        ("content-length", length.as_str()),
    ];

    let mut env = TestEnvironment::new();
    let state = run(&plugin, &mut env, chat(original, &headers));
    assert_eq!(env.request_body(), expected.as_bytes());
    assert_eq!(
        env.request_headers()[CONTENT_LENGTH],
        expected.len().to_string().as_str()
    );

    // The response names the tier.
    block_on(env.run_response(&plugin, state, TestResponse::new(StatusCode::OK))).unwrap();
    assert_eq!(env.response_headers()[&TIER_HEADER], "super-high");
}

#[test]
fn content_length_is_not_added_when_the_request_had_none() {
    let plugin = plugin(json!({}));
    let mut env = TestEnvironment::new();
    run(
        &plugin,
        &mut env,
        chat(r#"{"model":"auto"}"#, &[("x-task-kind", "code")]),
    );
    assert_eq!(env.request_body(), r#"{"model":"high"}"#.as_bytes());
    assert!(!env.request_headers().contains_key(CONTENT_LENGTH));
}

#[test]
fn auto_is_matched_case_insensitively_and_under_a_path_prefix() {
    let plugin = plugin(json!({}));
    let mut env = TestEnvironment::new();
    let request = post(
        "/team-a/v1/chat/completions/?x=1",
        r#"{"model":"AUTO"}"#,
        &[("x-task-kind", "quick")],
    );
    run(&plugin, &mut env, request);
    assert_eq!(model_of(&env), "low");
}

#[test]
fn non_auto_requests_pass_through_with_exact_bytes() {
    let plugin = plugin(json!({}));
    let bodies: &[&[u8]] = &[
        b"{ \"model\" :\t\"high\",\r\n \"messages\": [ ] ,\"x\":\"\\u0041\" }\n\n",
        b"{\"model\":\"gpt-anything\",\"metadata\":{\"model\":\"auto\"}}",
        b"{\"messages\":[{\"role\":\"user\",\"content\":\"\\\"model\\\":\\\"auto\\\"\"}]}",
        b"{\"model\":42}",
        b"{\"model\":null,\"input\":\"auto\"}",
        b"[{\"model\":\"auto\"}]",
        b"model=auto&not=json",
        b"{\"model\":\"auto\"",
        b"\xff\xfe\x00 binary \x80",
        b"",
    ];
    for body in bodies {
        let length = body.len().to_string();
        let headers = [("x-task-kind", "plan"), ("content-length", length.as_str())];
        let mut env = TestEnvironment::new();
        let state = run(
            &plugin,
            &mut env,
            post("/v1/chat/completions", *body, &headers),
        );
        assert_eq!(
            env.request_body(),
            *body,
            "{}",
            String::from_utf8_lossy(body)
        );
        assert_eq!(env.request_headers()[CONTENT_LENGTH], length.as_str());
        assert!(!env.request_headers().contains_key(&TIER_HEADER));
        assert!(state.tier.is_none());

        block_on(env.run_response(&plugin, state, TestResponse::new(StatusCode::OK))).unwrap();
        assert!(!env.response_headers().contains_key(&TIER_HEADER));
    }
}

#[test]
fn only_post_to_the_route_paths_is_inspected() {
    let initial = plugin(json!({}));
    let body = r#"{"model":"auto"}"#;
    for request in [
        post("/v1/embeddings", body, &[]),
        post("/v1/chat/completions/extra", body, &[]),
        TestRequest::new(Method::GET, "/v1/chat/completions").body(body.as_bytes().to_vec()),
        TestRequest::new(Method::PUT, "/v1/responses").body(body.as_bytes().to_vec()),
    ] {
        let mut env = TestEnvironment::new();
        let state = run(&initial, &mut env, request);
        assert_eq!(env.request_body(), body.as_bytes());
        assert!(state.tier.is_none() && state.model.is_none());
        assert!(env.metadata().is_empty());
    }

    let plugin = plugin(json!({"routePaths": ["/v1/messages/"]}));
    let mut env = TestEnvironment::new();
    run(
        &plugin,
        &mut env,
        post("/v1/messages", body, &[("x-task-kind", "chat")]),
    );
    assert_eq!(model_of(&env), "low");
}

#[test]
fn oversized_bodies_pass_through_untouched() {
    let plugin = plugin(json!({"maxBodyBytes": 64}));
    let big = format!(r#"{{"model":"auto","input":"{}"}}"#, "x".repeat(500));

    // Declared too large: not read at all.
    let length = big.len().to_string();
    let mut env = TestEnvironment::new();
    let headers = [("x-task-kind", "plan"), ("content-length", length.as_str())];
    let state = run(&plugin, &mut env, chat(&big, &headers));
    assert_eq!(env.request_body(), big.as_bytes());
    assert!(state.tier.is_none());

    // No declared length: read past the limit, then replayed in full.
    let mut env = TestEnvironment::new();
    let state = run(&plugin, &mut env, chat(&big, &[("x-task-kind", "plan")]));
    assert_eq!(env.request_body(), big.as_bytes());
    assert!(state.tier.is_none() && state.model.is_none());
    assert!(!env.request_headers().contains_key(&TIER_HEADER));

    // A body of exactly the limit is still routed.
    let exact = format!(r#"{{"model":"auto","input":"{}"}}"#, "y".repeat(64 - 27));
    assert_eq!(exact.len(), 64);
    let mut env = TestEnvironment::new();
    run(&plugin, &mut env, chat(&exact, &[("x-task-kind", "plan")]));
    assert_eq!(model_of(&env), "super-high");
}

#[test]
fn default_limit_is_sixteen_mebibytes() {
    let plugin = plugin(json!({}));
    let padding = "p".repeat(16 * 1024 * 1024);
    let big = format!(r#"{{"model":"auto","input":"{padding}"}}"#);
    let mut env = TestEnvironment::new();
    let state = run(&plugin, &mut env, chat(&big, &[("x-task-kind", "plan")]));
    assert!(env.request_body() == big.as_bytes());
    assert!(state.tier.is_none());
}

#[test]
fn tool_choice_without_tools_does_not_route_to_tool_tiers() {
    assert!(!crate::routing::has_tools(&json!({"tools": [], "tool_choice": "auto"})));
    assert!(!crate::routing::has_tools(&json!({"tool_choice": "auto"})));
    assert!(!crate::routing::has_tools(&json!({"tools": [{"name": "x"}], "tool_choice": "none"})));
    assert!(!crate::routing::has_tools(&json!({"tools": [{"name": "x"}], "tool_choice": {"type": "none"}})));
    assert!(crate::routing::has_tools(&json!({"tools": [{"name": "x"}], "tool_choice": "auto"})));
}

// --- feature B: quota gating ---------------------------------------------------

fn assert_gated(action: HttpRequestAction<ResponseState>, reason: &str) -> Value {
    let (status, headers, body) = expect_direct(action);
    assert_eq!(status, 503);
    assert_eq!(direct_header(&headers, &GATED_HEADER), Some(reason));
    assert_eq!(
        direct_header(&headers, &CONTENT_TYPE),
        Some("application/json")
    );
    assert_eq!(direct_header(&headers, &RETRY_AFTER), Some("60"));
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["error"]["type"], "insufficient_quota");
    assert_eq!(body["error"]["code"], "subscription_quota_exceeded");
    assert!(body["error"]["param"].is_null());
    assert!(body["error"]["message"].as_str().unwrap().contains("quota"));
    body
}

#[test]
fn exhausted_profiles_gate_the_model_and_the_poll_is_cached() {
    let transport = MockTransport::ok(profiles(96.0, 99.5));
    let plugin = plugin_with(quota_config(), transport.clone());

    let mut env = TestEnvironment::new();
    let action = block_on(env.run_request(&plugin, chat_model("super-high"))).unwrap();
    let body = assert_gated(action, "profiles-exhausted");
    assert!(
        body["error"]["message"]
            .as_str()
            .unwrap()
            .contains("super-high")
    );
    assert_eq!(env.metadata()["gated"], json!(true));
    assert_eq!(env.metadata()["gateReason"], json!("profiles-exhausted"));

    {
        let sent = transport.sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].method, Method::GET);
        assert_eq!(sent[0].uri, STATUS_URL);
        assert!(sent[0].body.is_empty());
    }

    // Within the TTL the cached snapshot is reused.
    for _ in 0..5 {
        let action = block_on(env.run_request(&plugin, chat_model("super-high"))).unwrap();
        assert_gated(action, "profiles-exhausted");
    }
    assert_eq!(transport.calls(), 1);

    // Models without a profile mapping are not gated.
    run(&plugin, &mut env, chat_model("medium"));
    assert_eq!(transport.calls(), 1);
}

#[test]
fn auto_routed_requests_are_gated_by_their_tier() {
    let transport = MockTransport::ok(profiles(100.0, 100.0));
    let plugin = plugin_with(quota_config(), transport);
    let mut env = TestEnvironment::new();

    let request = chat(r#"{"model":"auto"}"#, &[("x-task-kind", "plan")]);
    let action = block_on(env.run_request(&plugin, request)).unwrap();
    if let HttpRequestAction::DirectResponse { headers, .. } = &action {
        assert_eq!(direct_header(headers, &TIER_HEADER), Some("super-high"));
    }
    assert_gated(action, "profiles-exhausted");

    let request = chat(r#"{"model":"auto"}"#, &[("x-task-kind", "quick")]);
    run(&plugin, &mut env, request);
    assert_eq!(model_of(&env), "low");
}

#[test]
fn a_tier_mapping_covers_a_custom_tier_model() {
    let transport = MockTransport::ok(profiles(100.0, 100.0));
    let mut config = quota_config();
    config["tierModels"] = json!({"super-high": "flagship"});
    let plugin = plugin_with(config, transport);
    let mut env = TestEnvironment::new();
    let action = block_on(env.run_request(&plugin, chat_model("flagship"))).unwrap();
    assert_gated(action, "profiles-exhausted");
}

#[test]
fn one_usable_profile_keeps_the_model_open() {
    for status in [
        profiles(96.0, 10.0),
        profiles(10.0, 96.0),
        // A closed profile and one the endpoint does not report.
        json!({"profiles": [{"name": "primary", "open": false}]}),
        json!({"profiles": []}),
        // Ungated profiles report no percentages.
        json!({"profiles": [{"name": "primary", "open": true}, {"name": "secondary", "open": true}]}),
    ] {
        let plugin = plugin_with(quota_config(), MockTransport::ok(status.clone()));
        let mut env = TestEnvironment::new();
        run(&plugin, &mut env, chat_model("super-high"));
        assert_eq!(model_of(&env), "super-high", "{status}");
    }

    // Closed profiles gate even without usage numbers.
    let closed = json!({"profiles": [
        {"name": "primary", "open": false, "reason": "claude_usage_cap"},
        {"name": "secondary", "open": false},
    ]});
    let plugin = plugin_with(quota_config(), MockTransport::ok(closed));
    let mut env = TestEnvironment::new();
    let action = block_on(env.run_request(&plugin, chat_model("super-high"))).unwrap();
    assert_gated(action, "profiles-exhausted");
}

#[test]
fn max_usage_pct_is_configurable() {
    let mut config = quota_config();
    config["maxUsagePct"] = json!(80);
    let plugin = plugin_with(config, MockTransport::ok(profiles(85.0, 80.0)));
    let mut env = TestEnvironment::new();
    let action = block_on(env.run_request(&plugin, chat_model("super-high"))).unwrap();
    assert_gated(action, "profiles-exhausted");
}

#[test]
fn unreachable_or_broken_telemetry_fails_open() {
    for reply in [
        Reply::Fail("connection refused"),
        Reply::Ok(
            503,
            br#"{"error":{"code":"claude_profiles_invalid"}}"#.to_vec(),
        ),
        Reply::Ok(200, b"<html>not json</html>".to_vec()),
        Reply::Ok(200, br#"{"profiles":"nope"}"#.to_vec()),
        Reply::Ok(200, br#"{"profiles":[{"open":false}]}"#.to_vec()),
    ] {
        let transport = MockTransport::new(reply);
        let plugin = plugin_with(quota_config(), transport.clone());
        let mut env = TestEnvironment::new();
        let state = run(&plugin, &mut env, chat_model("super-high"));
        assert_eq!(state.model.as_deref(), Some("super-high"));
        assert_eq!(model_of(&env), "super-high");
        assert!(
            env.logs()
                .iter()
                .any(|record| record.level == LogLevel::Warn
                    && record.message.contains("allowing traffic"))
        );
        // The failure is cached for the TTL too, so a dead endpoint is not hammered.
        run(&plugin, &mut env, chat_model("super-high"));
        assert_eq!(transport.calls(), 1);
    }
}

#[test]
fn a_failed_poll_drops_an_earlier_gating_snapshot() {
    let transport = MockTransport::new(Reply::Fail("down"));
    transport.queue(Reply::Ok(
        200,
        profiles(100.0, 100.0).to_string().into_bytes(),
    ));
    let mut settings = settings(quota_config());
    settings.quota_ttl = Duration::from_millis(20);
    let plugin = SubscriptionRouter::with_transport(settings, transport.clone());
    let mut env = TestEnvironment::new();

    let action = block_on(env.run_request(&plugin, chat_model("super-high"))).unwrap();
    assert_gated(action, "profiles-exhausted");

    // Concurrent requests must not gate against expired data during a slow poll.
    std::thread::sleep(Duration::from_millis(40));
    transport.hold.store(true, Ordering::SeqCst);
    let mut polling = TestEnvironment::new();
    let mut pending = Box::pin(polling.run_request(&plugin, chat_model("super-high")));
    assert!(
        pending
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending()
    );
    run(&plugin, &mut env, chat_model("super-high"));
    transport.hold.store(false, Ordering::SeqCst);
    expect_continue(block_on(pending).unwrap());
    run(&plugin, &mut env, chat_model("super-high"));
    assert_eq!(transport.calls(), 2);
}

#[test]
fn the_cache_is_refreshed_after_the_ttl() {
    let transport = MockTransport::ok(profiles(100.0, 100.0));
    transport.queue(Reply::Ok(200, profiles(1.0, 1.0).to_string().into_bytes()));
    let mut settings = settings(quota_config());
    settings.quota_ttl = Duration::from_millis(20);
    let plugin = SubscriptionRouter::with_transport(settings, transport.clone());
    let mut env = TestEnvironment::new();

    run(&plugin, &mut env, chat_model("super-high"));
    assert_eq!(transport.calls(), 1);
    std::thread::sleep(Duration::from_millis(40));
    let action = block_on(env.run_request(&plugin, chat_model("super-high"))).unwrap();
    assert_gated(action, "profiles-exhausted");
    assert_eq!(transport.calls(), 2);
}

#[test]
fn the_real_host_transport_fails_open_when_the_host_has_no_callouts() {
    // Built through the factory, so this is the production transport. The SDK
    // mock host exposes no HTTP callout, which is an unreachable endpoint.
    let plugin = SubscriptionRouter::new(quota_config()).unwrap();
    let mut env = TestEnvironment::new();
    let state = run(&plugin, &mut env, chat_model("super-high"));
    assert_eq!(state.model.as_deref(), Some("super-high"));
    assert!(
        env.logs()
            .iter()
            .any(|record| record.message.contains("quota status poll failed"))
    );
}

#[test]
fn concurrent_requests_share_one_poll() {
    let transport = MockTransport::ok(profiles(100.0, 100.0));
    transport.hold.store(true, Ordering::SeqCst);
    let plugin = plugin_with(quota_config(), transport.clone());
    let mut first_env = TestEnvironment::new();
    let mut second_env = TestEnvironment::new();
    let mut cx = Context::from_waker(Waker::noop());

    // The first request starts the poll and waits on it.
    let mut first = Box::pin(first_env.run_request(&plugin, chat_model("super-high")));
    assert!(first.as_mut().poll(&mut cx).is_pending());
    assert_eq!(transport.calls(), 1);

    // A second request does not start another poll or wait: with no snapshot
    // yet it is allowed through.
    run(&plugin, &mut second_env, chat_model("super-high"));
    assert_eq!(transport.calls(), 1);

    transport.hold.store(false, Ordering::SeqCst);
    assert_gated(block_on(first).unwrap(), "profiles-exhausted");
    let action = block_on(second_env.run_request(&plugin, chat_model("super-high"))).unwrap();
    assert_gated(action, "profiles-exhausted");
    assert_eq!(transport.calls(), 1);
}

#[test]
fn a_cancelled_poll_releases_the_single_flight_slot() {
    let transport = MockTransport::ok(profiles(100.0, 100.0));
    transport.hold.store(true, Ordering::SeqCst);
    let plugin = plugin_with(quota_config(), transport.clone());
    let mut env = TestEnvironment::new();
    {
        let mut cancelled = Box::pin(env.run_request(&plugin, chat_model("super-high")));
        let mut cx = Context::from_waker(Waker::noop());
        assert!(cancelled.as_mut().poll(&mut cx).is_pending());
    }
    transport.hold.store(false, Ordering::SeqCst);
    let action = block_on(env.run_request(&plugin, chat_model("super-high"))).unwrap();
    assert_gated(action, "profiles-exhausted");
    assert_eq!(transport.calls(), 2);
}

#[test]
fn no_poll_without_a_url_or_without_profile_mappings() {
    for config in [
        json!({"modelProfiles": {"super-high": ["primary"]}}),
        json!({"quotaStatusUrl": STATUS_URL}),
    ] {
        let transport = MockTransport::ok(profiles(100.0, 100.0));
        let plugin = plugin_with(config, transport.clone());
        let mut env = TestEnvironment::new();
        run(&plugin, &mut env, chat_model("super-high"));
        assert_eq!(transport.calls(), 0);
    }
}

#[test]
fn quota_file_caps_models_and_is_reloaded_when_it_changes() {
    let dir = TempDir::new();
    let file = dir.file("quota.json");
    let plugin = plugin(json!({"quotaFile": path_str(&file)}));
    let mut env = TestEnvironment::new();

    // Missing file: no caps.
    run(&plugin, &mut env, chat_model("high"));

    std::fs::write(
        &file,
        r#"{"cappedModels": {"high": "weekly budget spent", "low": false}}"#,
    )
    .unwrap();
    let action = block_on(env.run_request(&plugin, chat_model("high"))).unwrap();
    let body = assert_gated(action, "manual-cap");
    assert!(
        body["error"]["message"]
            .as_str()
            .unwrap()
            .contains("weekly budget spent")
    );
    assert_eq!(env.metadata()["gated"], json!(true));
    run(&plugin, &mut env, chat_model("low"));
    run(&plugin, &mut env, chat_model("medium"));

    // An auto request routed to the capped tier is gated as well.
    let request = chat(r#"{"model":"auto"}"#, &[("x-task-kind", "code")]);
    assert_gated(
        block_on(env.run_request(&plugin, request)).unwrap(),
        "manual-cap",
    );

    // The file changes (different size): the new contents apply at once.
    std::fs::write(&file, r#"{"cappedModels": {"medium": true}}"#).unwrap();
    run(&plugin, &mut env, chat_model("high"));
    let action = block_on(env.run_request(&plugin, chat_model("medium"))).unwrap();
    assert_gated(action, "manual-cap");

    // A half-written file keeps the last good caps.
    std::fs::write(&file, r#"{"cappedModels": {"med"#).unwrap();
    let action = block_on(env.run_request(&plugin, chat_model("medium"))).unwrap();
    assert_gated(action, "manual-cap");

    // Removing the file removes the caps.
    std::fs::remove_file(&file).unwrap();
    run(&plugin, &mut env, chat_model("medium"));
}

#[test]
fn quota_file_caps_a_tier_model_by_tier_name() {
    let dir = TempDir::new();
    let file = dir.file("quota.json");
    std::fs::write(&file, r#"{"cappedModels": {"super-high": "paused"}}"#).unwrap();
    let plugin = plugin(json!({
        "quotaFile": path_str(&file),
        "tierModels": {"super-high": "flagship"},
    }));
    let mut env = TestEnvironment::new();
    let action = block_on(env.run_request(&plugin, chat_model("flagship"))).unwrap();
    assert_gated(action, "manual-cap");
}

#[test]
fn quota_file_overrides_max_usage_pct() {
    let dir = TempDir::new();
    let file = dir.file("quota.json");
    let mut config = quota_config();
    config["quotaFile"] = json!(path_str(&file));
    let plugin = plugin_with(config, MockTransport::ok(profiles(80.0, 80.0)));
    let mut env = TestEnvironment::new();

    // 80% is under the default 95% cap.
    run(&plugin, &mut env, chat_model("super-high"));

    std::fs::write(&file, r#"{"maxUsagePct": 75}"#).unwrap();
    let action = block_on(env.run_request(&plugin, chat_model("super-high"))).unwrap();
    assert_gated(action, "profiles-exhausted");

    // An out-of-range value is ignored.
    std::fs::write(&file, r#"{"maxUsagePct": 0, "cappedModels": {}}"#).unwrap();
    run(&plugin, &mut env, chat_model("super-high"));
}

#[test]
fn our_own_gated_503_never_raises_an_auth_alert() {
    let dir = TempDir::new();
    let file = dir.file("quota.json");
    std::fs::write(
        &file,
        r#"{"cappedModels": {"high": "expired credentials, re-login"}}"#,
    )
    .unwrap();
    let transport = MockTransport::new(Reply::Ok(200, Vec::new()));
    let plugin = plugin_with(
        json!({"quotaFile": path_str(&file), "alertWebhookUrl": WEBHOOK}),
        transport.clone(),
    );

    let mut env = TestEnvironment::new();
    let action = block_on(env.run_request(&plugin, chat_model("high"))).unwrap();
    let (status, headers, body) = expect_direct(action);
    assert_eq!(status, 503);

    // Replay that exact 503 through the response phase: even though its text
    // contains auth keywords, the marker header suppresses the alert.
    let mut response = TestResponse::new(StatusCode::SERVICE_UNAVAILABLE).body(body.clone());
    for header in &headers {
        response = response.header(header.name.clone(), header.value.clone());
    }
    let state = ResponseState {
        tier: None,
        model: Some("high".to_owned()),
    };
    block_on(env.run_response(&plugin, state, response)).unwrap();
    assert_eq!(env.response_body(), body);
    assert!(plugin.alerts.snapshot().is_empty());
    assert_eq!(transport.calls(), 0);

    // The gated mark in request state suppresses it as well.
    let mut env = TestEnvironment::new();
    env.insert_property([PLUGIN_NAME, "gated"], true).unwrap();
    let state = run(&plugin, &mut env, chat_model("medium"));
    let response = error_response(503, r#"{"error":{"message":"invalid credentials"}}"#);
    block_on(env.run_response(&plugin, state, response)).unwrap();
    assert!(plugin.alerts.snapshot().is_empty());
    assert_eq!(transport.calls(), 0);

    // Without either mark the same response is an auth failure.
    let response = error_response(503, r#"{"error":{"message":"invalid credentials"}}"#);
    exchange(&plugin, "medium", response);
    assert_eq!(plugin.alerts.snapshot().len(), 1);
    assert_eq!(transport.calls(), 1);
}

// --- feature C: auth-expiry alerts -----------------------------------------------

fn alert_plugin(transport: Arc<MockTransport>) -> SubscriptionRouter {
    plugin_with(json!({"alertWebhookUrl": WEBHOOK}), transport)
}

fn webhook_ok() -> Arc<MockTransport> {
    MockTransport::new(Reply::Ok(204, Vec::new()))
}

#[test]
fn webhook_bearer_token_is_trimmed_and_redacted_on_failure() {
    // Simulate a transport error that echoes the credential.
    const MARKER: &str = "test-only-marker";
    let config = serde_json::from_value(json!({"alertWebhookUrl": WEBHOOK})).unwrap();
    let settings = Settings::from_config(config, |name| {
        (name == "SUBSCRIPTION_ROUTER_ALERT_WEBHOOK_TOKEN").then(|| format!("  {MARKER}\n"))
    })
    .unwrap();
    assert!(!format!("{settings:?}").contains(MARKER));
    let transport = MockTransport::new(Reply::Fail(MARKER));
    let plugin = SubscriptionRouter::with_transport(settings, transport.clone());
    let env = exchange(&plugin, "high", error_response(401, "denied"));
    let sent = transport.sent.lock().unwrap();
    assert_eq!(sent[0].method, Method::POST);
    let headers = &sent[0].headers;
    assert_eq!(headers[CONTENT_TYPE], "application/json");
    assert!(headers[http::header::AUTHORIZATION] == format!("Bearer {MARKER}"));
    assert!(!format!("{headers:?}").contains(MARKER));
    assert!(
        env.logs()
            .iter()
            .any(|log| log.message.contains("alert webhook failed"))
    );
    assert!(env.logs().iter().all(|log| !log.message.contains(MARKER)));
}

#[test]
fn webhook_omits_authorization_for_missing_or_blank_tokens() {
    for value in [None, Some(""), Some(" \t\n ")] {
        let config = serde_json::from_value(json!({"alertWebhookUrl": WEBHOOK})).unwrap();
        let settings = Settings::from_config(config, |_| value.map(str::to_owned)).unwrap();
        let transport = webhook_ok();
        let plugin = SubscriptionRouter::with_transport(settings, transport.clone());
        exchange(&plugin, "high", error_response(401, "denied"));
        let sent = transport.sent.lock().unwrap();
        assert!(!sent[0].headers.contains_key(http::header::AUTHORIZATION));
    }
}

#[test]
fn invalid_webhook_token_from_custom_env_is_redacted() {
    let config = serde_json::from_value(
        json!({"alertWebhookUrl": WEBHOOK, "alertWebhookTokenEnv": "MY_TOKEN"}),
    )
    .unwrap();
    let error = Settings::from_config(config, |name| {
        (name == "MY_TOKEN").then(|| "test-only-marker\ninvalid".to_owned())
    })
    .unwrap_err();
    assert!(!format!("{error:?} {error}").contains("test-only-marker"));
}

#[test]
fn a_401_raises_one_alert_and_keeps_the_body() {
    let transport = webhook_ok();
    let plugin = alert_plugin(transport.clone());
    let body = "{\n  \"error\": {\"message\": \"OAuth token   has\\nbeen revoked\", \"type\": \"auth\"}\n}\n";

    let env = exchange(&plugin, "claude-opus", error_response(401, body));
    assert_eq!(env.response_body(), body.as_bytes());
    assert_eq!(env.response_status(), Some(StatusCode::UNAUTHORIZED));

    {
        let sent = transport.sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].method, Method::POST);
        assert_eq!(sent[0].uri, WEBHOOK);
        assert_eq!(sent[0].headers[CONTENT_TYPE], "application/json");
    }
    let payload = transport.json_body(0);
    assert_eq!(payload["event"], "auth_expiry");
    assert_eq!(payload["backend"], "unknown");
    assert_eq!(payload["model"], "claude-opus");
    assert_eq!(payload["status"], 401);
    assert_eq!(payload["detail"], "OAuth token has been revoked");
    let timestamp = payload["timestamp"].as_str().unwrap();
    assert_eq!(timestamp.len(), 20);
    assert!(timestamp.starts_with("20") && timestamp.ends_with('Z'));
    assert_eq!(payload.as_object().unwrap().len(), 6);

    let states = plugin.alerts.snapshot();
    let state = &states["unknown/claude-opus"];
    assert!(state.delivered);
    assert_eq!((state.status, state.count), (401, 1));
    assert!(
        env.logs()
            .iter()
            .any(|record| record.level == LogLevel::Warn
                && record.message.contains("auth expiry detected"))
    );
}

#[test]
fn a_403_without_a_body_is_still_an_alert() {
    let transport = webhook_ok();
    let plugin = alert_plugin(transport.clone());
    let env = exchange(
        &plugin,
        "codex-astra",
        TestResponse::new(StatusCode::FORBIDDEN),
    );
    assert!(env.response_body().is_empty());
    let payload = transport.json_body(0);
    assert_eq!(payload["status"], 403);
    assert_eq!(payload["detail"], "HTTP 403");
}

#[test]
fn a_502_or_503_alerts_only_with_an_auth_keyword() {
    let keywords = [
        "session expired",
        "re-login",
        "not logged in",
        "unauthorized",
        "invalid_grant",
        "token expired",
        "token has expired",
        "expired token",
        "token_expired",
        "session has expired",
        "cli_not_signed_in",
        "authentication required",
        "login required",
        "re-authenticate",
        "credentials",
        // cli-openai-bridge wording.
        "not signed in",
        "needs a new login",
        "relogin_required",
    ];
    for status in [502, 503] {
        for keyword in keywords {
            let transport = webhook_ok();
            let plugin = alert_plugin(transport.clone());
            let body = format!(
                r#"{{"error":{{"message":"Upstream said: {}!","code":"x"}}}}"#,
                keyword.to_uppercase()
            );
            let env = exchange(&plugin, "m", error_response(status, &body));
            assert_eq!(env.response_body(), body.as_bytes());
            assert_eq!(transport.calls(), 1, "{status} {keyword}");
            let payload = transport.json_body(0);
            assert_eq!(payload["status"], status);
            let detail = payload["detail"].as_str().unwrap();
            assert!(
                detail.starts_with(&format!("matched \"{keyword}\": Upstream said")),
                "{detail}"
            );
        }

        // Ordinary outages are not auth failures.
        for body in [
            r#"{"error":{"message":"claude CLI timed out and was stopped","code":"cli_timeout"}}"#,
            r#"{"error":{"message":"The bridge queue is full, try again later","code":"bridge_busy"}}"#,
            "upstream connect error or disconnect/reset before headers",
            "",
        ] {
            let transport = webhook_ok();
            let plugin = alert_plugin(transport.clone());
            let env = exchange(&plugin, "m", error_response(status, body));
            assert_eq!(env.response_body(), body.as_bytes());
            assert_eq!(transport.calls(), 0, "{status} {body}");
            assert!(plugin.alerts.snapshot().is_empty());
        }
    }
}

#[test]
fn other_statuses_and_successes_are_ignored() {
    let transport = webhook_ok();
    let plugin = alert_plugin(transport.clone());
    let body = r#"{"error":{"message":"session expired, re-login"}}"#;
    for status in [200, 201, 204, 400, 404, 429, 500, 504] {
        let env = exchange(&plugin, "m", error_response(status, body));
        assert_eq!(env.response_body(), body.as_bytes());
    }
    assert_eq!(transport.calls(), 0);
    assert!(plugin.alerts.snapshot().is_empty());
}

#[test]
fn event_streams_are_not_read() {
    let transport = webhook_ok();
    let plugin = alert_plugin(transport.clone());
    let sse = "data: {\"error\":\"session expired\"}\n\n";
    let stream = |status: u16| {
        TestResponse::new(StatusCode::from_u16(status).unwrap())
            .header(
                CONTENT_TYPE,
                HeaderValue::from_static("text/event-stream; charset=utf-8"),
            )
            .body(sse.as_bytes().to_vec())
    };
    for status in [200, 502, 503] {
        let env = exchange(&plugin, "m", stream(status));
        assert_eq!(env.response_body(), sse.as_bytes());
    }
    assert_eq!(transport.calls(), 0);

    // A 401 needs no body to be an auth failure.
    exchange(&plugin, "m", stream(401));
    assert_eq!(transport.json_body(0)["detail"], "HTTP 401");
}

#[test]
fn large_error_bodies_are_restored_in_full() {
    let transport = webhook_ok();
    let plugin = plugin_with(
        json!({"alertWebhookUrl": WEBHOOK, "maxInspectBytes": 64}),
        transport.clone(),
    );
    let body = format!("not logged in {}", "z".repeat(10_000));
    let env = exchange(&plugin, "m", error_response(503, &body));
    assert!(env.response_body() == body.as_bytes());
    assert_eq!(transport.calls(), 1);
    let detail = transport.json_body(0)["detail"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(detail.chars().count() < 300, "{}", detail.len());
}

#[test]
fn alerts_are_deduplicated_per_backend_and_model() {
    let transport = webhook_ok();
    let plugin = alert_plugin(transport.clone());
    let body = r#"{"error":{"message":"gemini-web is not signed in","code":"cli_not_signed_in"}}"#;

    for _ in 0..4 {
        exchange(&plugin, "high", error_response(503, body));
    }
    exchange(&plugin, "high", error_response(401, ""));
    assert_eq!(transport.calls(), 1);
    assert_eq!(plugin.alerts.snapshot()["unknown/high"].count, 5);

    // Another model, and another backend for the same model, alert separately.
    exchange(&plugin, "low", error_response(503, body));
    assert_eq!(transport.calls(), 2);

    let mut env = TestEnvironment::new();
    env.insert_property(["llm", "provider"], "anthropic")
        .unwrap();
    let state = run(&plugin, &mut env, chat_model("high"));
    block_on(env.run_response(&plugin, state, error_response(503, body))).unwrap();
    assert_eq!(transport.calls(), 3);
    assert_eq!(transport.json_body(2)["backend"], "anthropic");
    let mut keys: Vec<String> = plugin.alerts.snapshot().into_keys().collect();
    keys.sort();
    assert_eq!(keys, ["anthropic/high", "unknown/high", "unknown/low"]);
}

#[test]
fn the_backend_property_is_configurable() {
    let transport = webhook_ok();
    let plugin = plugin_with(
        json!({"alertWebhookUrl": WEBHOOK, "backendProperty": ["backend", "name"]}),
        transport.clone(),
    );
    let mut env = TestEnvironment::new();
    env.insert_property(["backend", "name"], "claude-primary-opus")
        .unwrap();
    env.insert_property(["llm", "provider"], "custom").unwrap();
    let state = run(&plugin, &mut env, chat_model("high"));
    block_on(env.run_response(&plugin, state, error_response(401, ""))).unwrap();
    assert_eq!(transport.json_body(0)["backend"], "claude-primary-opus");
}

#[test]
fn a_200_clears_the_alert_and_logs_the_recovery() {
    let transport = webhook_ok();
    let plugin = alert_plugin(transport.clone());
    let body = r#"{"error":"token expired"}"#;

    exchange(&plugin, "high", error_response(502, body));
    exchange(&plugin, "low", error_response(502, body));
    exchange(&plugin, "high", error_response(502, body));
    assert_eq!(transport.calls(), 2);

    // Success for another model changes nothing.
    exchange(&plugin, "medium", TestResponse::new(StatusCode::OK));
    assert_eq!(plugin.alerts.snapshot().len(), 2);

    let ok_body = r#"{"choices":[{"message":{"content":"session expired? no."}}]}"#;
    let env = exchange(
        &plugin,
        "high",
        TestResponse::new(StatusCode::OK).body(ok_body.as_bytes().to_vec()),
    );
    assert_eq!(env.response_body(), ok_body.as_bytes());
    assert!(env.logs().iter().any(|record| {
        record.level == LogLevel::Info
            && record
                .message
                .contains("auth recovered for backend=unknown model=high after 2 failed request(s)")
    }));
    let states = plugin.alerts.snapshot();
    assert!(states.contains_key("unknown/low") && !states.contains_key("unknown/high"));

    // The next failure alerts again.
    exchange(&plugin, "high", error_response(502, body));
    assert_eq!(transport.calls(), 3);
}

#[test]
fn without_a_webhook_the_alert_is_logged_once() {
    let transport = MockTransport::new(Reply::Fail("no webhook configured"));
    let plugin = plugin_with(json!({}), transport.clone());
    let env = exchange(&plugin, "high", error_response(401, "nope"));
    let warnings = |env: &TestEnvironment| {
        env.logs()
            .iter()
            .filter(|record| record.message.contains("auth expiry detected"))
            .count()
    };
    assert_eq!(warnings(&env), 1);
    assert!(plugin.alerts.snapshot()["unknown/high"].delivered);
    let env = exchange(&plugin, "high", error_response(401, "nope"));
    assert_eq!(warnings(&env), 0);
    assert_eq!(transport.calls(), 0);
}

#[test]
fn a_failed_webhook_never_fails_the_response_and_is_retried_later() {
    for reply in [
        Reply::Fail("connection refused"),
        Reply::Ok(500, Vec::new()),
    ] {
        let transport = MockTransport::new(reply);
        let plugin = alert_plugin(transport.clone());
        let env = exchange(&plugin, "high", error_response(401, "denied"));
        assert_eq!(env.response_body(), "denied".as_bytes());
        assert!(
            env.logs()
                .iter()
                .any(|record| record.message.contains("will retry"))
        );
        let state = plugin.alerts.snapshot()["unknown/high"].clone();
        assert!(!state.delivered);

        // Not retried on the very next failure...
        exchange(&plugin, "high", error_response(401, "denied"));
        assert_eq!(transport.calls(), 1);

        // ...but once the retry interval has passed.
        let failure = AuthFailure {
            backend: "unknown".to_owned(),
            model: "high".to_owned(),
            status: 401,
            detail: "denied".to_owned(),
        };
        let key = failure.key();
        assert!(
            plugin
                .alerts
                .claim(&key, &failure, state.last_alert_at + 59)
                .is_none()
        );
        assert!(
            plugin
                .alerts
                .claim(&key, &failure, state.last_alert_at + 60)
                .is_some()
        );
    }
}

#[test]
fn a_delivered_alert_repeats_only_after_the_cooldown() {
    let failure = AuthFailure {
        backend: "b".to_owned(),
        model: "m".to_owned(),
        status: 503,
        detail: "session expired".to_owned(),
    };
    let key = failure.key();

    let transport = webhook_ok();
    let plugin = plugin_with(
        json!({"alertWebhookUrl": WEBHOOK, "alertCooldownSeconds": 600}),
        transport.clone(),
    );
    let response = TestResponse::default();
    let mut env = TestEnvironment::new();
    let state = run(&plugin, &mut env, chat_model("m"));
    // Drive `raise` with fixed clocks through a response context.
    struct Raise(Arc<SubscriptionRouter>, AuthFailure, u64);
    #[async_trait]
    impl HttpPlugin for Raise {
        type ResponseState = ();
        async fn on_request(&self, _request: RequestContext) -> Result<HttpRequestAction<()>> {
            Ok(HttpRequestAction::default())
        }
        async fn on_response(
            &self,
            _state: (),
            response: ResponseContext,
        ) -> Result<ResponseAction> {
            let plugin = &self.0;
            plugin
                .alerts
                .raise(
                    plugin.transport.as_ref(),
                    Origin::Response(&response),
                    self.1.clone(),
                    self.2,
                )
                .await;
            Ok(ResponseAction::Continue)
        }
    }
    drop(state);
    let plugin = Arc::new(plugin);
    for (now, expected_calls) in [(1_000, 1), (1_599, 1), (1_600, 2), (1_700, 2), (2_200, 3)] {
        block_on(env.run_response(
            &Raise(plugin.clone(), failure.clone(), now),
            (),
            response.clone(),
        ))
        .unwrap();
        assert_eq!(transport.calls(), expected_calls, "at {now}");
    }
    assert_eq!(transport.json_body(1)["timestamp"], "1970-01-01T00:26:40Z");

    // A cooldown of 0 alerts once until recovery.
    let plugin = plugin_with(json!({"alertCooldownSeconds": 0}), webhook_ok());
    let plugin = Arc::new(plugin);
    let raise = |now| Raise(plugin.clone(), failure.clone(), now);
    block_on(env.run_response(&raise(1_000), (), response.clone())).unwrap();
    assert!(plugin.alerts.recover(&key).unwrap().delivered);
    block_on(env.run_response(&raise(1_001), (), response)).unwrap();
    assert!(plugin.alerts.claim(&key, &failure, u64::MAX).is_none());
}

#[test]
fn alert_state_file_is_written_atomically_and_survives_a_restart() {
    let dir = TempDir::new();
    // The parent directory is created on first write.
    let file = dir.file("state/alerts.json");
    let config = json!({"alertWebhookUrl": WEBHOOK, "alertStateFile": path_str(&file)});
    let body = r#"{"error":{"message":"grok-web needs a new login (run: grok-web login)","code":"grok_relogin_required"}}"#;

    let transport = webhook_ok();
    let plugin = plugin_with(config.clone(), transport.clone());
    assert!(!file.exists());
    exchange(&plugin, "grok", error_response(503, body));
    assert_eq!(transport.calls(), 1);

    let read = || -> Value { serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap() };
    let stored = read();
    assert_eq!(stored["version"], 1);
    let entry = &stored["alerts"]["unknown/grok"];
    assert_eq!(entry["backend"], "unknown");
    assert_eq!(entry["model"], "grok");
    assert_eq!(entry["status"], 503);
    assert_eq!(entry["delivered"], true);
    assert!(
        entry["detail"]
            .as_str()
            .unwrap()
            .contains("needs a new login")
    );
    assert!(entry["firstSeen"].as_u64().unwrap() > 1_700_000_000);

    // Only the final file exists: the temporary file was renamed into place.
    let names = |dir: &Path| -> Vec<String> {
        std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect()
    };
    assert_eq!(names(file.parent().unwrap()), ["alerts.json"]);

    // A new plugin instance (a gateway restart) does not alert again.
    let transport = webhook_ok();
    let restarted = plugin_with(config.clone(), transport.clone());
    assert_eq!(restarted.alerts.snapshot(), plugin.alerts.snapshot());
    exchange(&restarted, "grok", error_response(503, body));
    assert_eq!(transport.calls(), 0);

    // Recovery is persisted too.
    exchange(&restarted, "grok", TestResponse::new(StatusCode::OK));
    assert_eq!(read()["alerts"], json!({}));
    assert_eq!(names(file.parent().unwrap()), ["alerts.json"]);
    let transport = webhook_ok();
    let again = plugin_with(config, transport.clone());
    exchange(&again, "grok", error_response(503, body));
    assert_eq!(transport.calls(), 1);
}

#[test]
fn a_corrupt_or_unwritable_state_file_does_not_break_requests() {
    let dir = TempDir::new();
    let file = dir.file("alerts.json");
    std::fs::write(&file, "{ not json").unwrap();
    let transport = webhook_ok();
    let config = json!({"alertWebhookUrl": WEBHOOK, "alertStateFile": path_str(&file)});
    let plugin = plugin_with(config, transport.clone());
    assert!(plugin.alerts.snapshot().is_empty());
    exchange(&plugin, "m", error_response(401, ""));
    assert_eq!(transport.calls(), 1);
    let stored: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert!(stored["alerts"]["unknown/m"].is_object());

    // The state path is a directory: persisting fails, alerting still works.
    let transport = webhook_ok();
    let config = json!({"alertWebhookUrl": WEBHOOK, "alertStateFile": path_str(&dir.0)});
    let plugin = plugin_with(config, transport.clone());
    let env = exchange(&plugin, "m", error_response(401, "x"));
    assert_eq!(env.response_body(), "x".as_bytes());
    assert_eq!(transport.calls(), 1);
    assert!(
        env.logs()
            .iter()
            .any(|record| record.message.contains("could not write alert state file"))
    );
}

#[test]
fn custom_auth_keywords_replace_the_defaults() {
    let transport = webhook_ok();
    let plugin = plugin_with(
        json!({"alertWebhookUrl": WEBHOOK, "authKeywords": ["  Badge Revoked ", ""]}),
        transport.clone(),
    );
    exchange(&plugin, "m", error_response(503, "session expired"));
    assert_eq!(transport.calls(), 0);
    exchange(&plugin, "m", error_response(503, "BADGE REVOKED"));
    assert_eq!(transport.calls(), 1);
}

#[test]
fn requests_that_were_not_inspected_still_get_alerts() {
    let transport = webhook_ok();
    let plugin = alert_plugin(transport.clone());
    let mut env = TestEnvironment::new();
    let state = run(&plugin, &mut env, TestRequest::get("/v1/models"));
    block_on(env.run_response(&plugin, state, error_response(401, ""))).unwrap();
    assert_eq!(transport.json_body(0)["model"], "unknown");
}

#[test]
fn rfc3339_formats_known_instants() {
    assert_eq!(rfc3339(0), "1970-01-01T00:00:00Z");
    assert_eq!(rfc3339(951_782_399), "2000-02-28T23:59:59Z");
    assert_eq!(rfc3339(951_782_400), "2000-02-29T00:00:00Z");
    assert_eq!(rfc3339(1_709_251_199), "2024-02-29T23:59:59Z");
    assert_eq!(rfc3339(1_797_638_400), "2026-12-19T00:00:00Z");
    assert_eq!(rfc3339(4_102_444_800), "2100-01-01T00:00:00Z");
}

#[test]
fn keyword_beyond_inspection_limit_does_not_trigger_an_alert() {
    let transport = webhook_ok();
    let plugin = plugin_with(
        json!({"alertWebhookUrl": WEBHOOK, "maxInspectBytes": 8}),
        transport.clone(),
    );
    let body = "12345678session expired";
    let env = exchange(&plugin, "high", error_response(502, body));
    assert_eq!(env.response_body(), body.as_bytes());
    assert_eq!(transport.calls(), 0);
}

#[test]
fn a_late_webhook_cannot_acknowledge_a_new_failure() {
    let plugin = plugin(json!({}));
    let failure = AuthFailure {
        backend: "a/b".into(),
        model: "c".into(),
        status: 401,
        detail: String::new(),
    };
    let key = failure.key();
    assert_ne!(
        key,
        AuthFailure {
            backend: "a".into(),
            model: "b/c".into(),
            ..failure.clone()
        }
        .key()
    );
    let old = plugin.alerts.claim(&key, &failure, 10).unwrap();
    plugin.alerts.recover(&key).unwrap();
    let new = plugin.alerts.claim(&key, &failure, 10).unwrap();
    plugin.alerts.mark_delivered(&key, &old);
    assert!(!plugin.alerts.snapshot()[&key].delivered);
    plugin.alerts.mark_delivered(&key, &new);
    assert!(plugin.alerts.snapshot()[&key].delivered);
}

#[test]
fn manual_caps_and_unmapped_models_skip_remote_polls() {
    let dir = TempDir::new();
    let file = dir.file("quota.json");
    std::fs::write(&file, r#"{"cappedModels":{"super-high":true}}"#).unwrap();
    let mut config = quota_config();
    config["quotaFile"] = json!(path_str(&file));
    let transport = MockTransport::new(Reply::Fail("unreachable"));
    let plugin = plugin_with(config, transport.clone());
    let mut env = TestEnvironment::new();
    run(&plugin, &mut env, chat_model("low"));
    assert_gated(
        block_on(env.run_request(&plugin, chat_model("super-high"))).unwrap(),
        "manual-cap",
    );
    assert_eq!(transport.calls(), 0);
}

#[test]
fn replay_keeps_the_split_frame_and_unread_trailers() {
    let mut trailers = http::HeaderMap::new();
    trailers.append("x-end", HeaderValue::from_static("first"));
    trailers.append("x-end", HeaderValue::from_static("second"));
    let rest = ReplayBody::complete(Bytes::from_static(b"last"), Some(trailers.clone()));
    let mut input =
        ReplayBody::partial(Bytes::from_static(b"ab"), Bytes::from_static(b"cdef"), rest);
    let buffered = block_on(read_up_to(&mut input, 3)).unwrap();
    assert_eq!(buffered.data, b"abc");
    let mut replay = ReplayBody::partial(buffered.data.into(), buffered.overflow, input);
    let output = block_on(read_up_to(&mut replay, 10)).unwrap();
    assert!(output.complete);
    assert_eq!(output.data, b"abcdeflast");
    assert_eq!(output.trailers, Some(trailers));
}



fn messages_request(path: &str, body: Value, headers: &[(&str, &str)]) -> TestRequest {
    let mut req = TestRequest::new(Method::POST, path)
        .header(CONTENT_TYPE, HeaderValue::from_static("application/json"))
        .body(body.to_string().into_bytes());
    for (name, value) in headers {
        req = req.header(
            HeaderName::from_bytes(name.as_bytes()).unwrap(),
            HeaderValue::from_str(value).unwrap(),
        );
    }
    req
}

fn tool_routing_config() -> Value {
    json!({
        "toolTierModels": {
            "super-high": "tools-super-high",
            "high": "tools-high",
            "medium": "tools-medium",
            "low": "tools-low"
        },
        "oauthToolTierModels": {
            "super-high": "oauth-tools-super-high",
            "high": "oauth-tools-high",
            "medium": "oauth-tools-medium",
            "low": "oauth-tools-low"
        }
    })
}

#[test]
fn messages_path_routes_auto_with_query_string() {
    let plugin = plugin_with(json!({}), MockTransport::new(Reply::Fail("unused")));
    let mut env = TestEnvironment::new();
    let req = messages_request(
        "/v1/messages?beta=true",
        json!({
            "model": "auto",
            "max_tokens": 64,
            "messages": [{"role": "user", "content": "plan the architecture"}]
        }),
        &[("x-task-kind", "plan")],
    );
    let state = run(&plugin, &mut env, req);
    assert_eq!(model_of(&env), "super-high");
    block_on(env.run_response(&plugin, state, TestResponse::new(StatusCode::OK))).unwrap();
    assert_eq!(
        env.response_headers().get(&TIER_HEADER).and_then(|v| v.to_str().ok()),
        Some("super-high")
    );
}

#[test]
fn claude_model_aliases_map_to_tiers_and_strip_context_suffix() {
    let plugin = plugin_with(json!({}), MockTransport::new(Reply::Fail("unused")));
    let cases = [
        ("claude-haiku-4-5", "low"),
        ("haiku", "low"),
        ("claude-sonnet-5-5", "medium"),
        ("sonnet[1m]", "medium"),
        ("claude-opus-5-5", "high"),
        ("opus", "high"),
        ("claude-fable-5-2", "super-high"),
        ("fable[1m]", "super-high"),
    ];
    for (incoming, expected) in cases {
        let mut env = TestEnvironment::new();
        let req = messages_request(
            "/v1/messages",
            json!({
                "model": incoming,
                "max_tokens": 64,
                "messages": [{"role": "user", "content": "hi"}]
            }),
            &[],
        );
        let state = run(&plugin, &mut env, req);
        assert_eq!(model_of(&env), expected, "alias {incoming}");
        block_on(env.run_response(&plugin, state, TestResponse::new(StatusCode::OK))).unwrap();
        assert_eq!(
            env.response_headers().get(&TIER_HEADER).and_then(|v| v.to_str().ok()),
            Some(expected),
            "tier header for {incoming}"
        );
    }
}

#[test]
fn tool_requests_split_between_oauth_tools_and_api_tools() {
    let plugin = plugin_with(tool_routing_config(), MockTransport::new(Reply::Fail("unused")));
    let tools = json!([{"name": "get_weather", "input_schema": {"type": "object"}}]);

    let mut env = TestEnvironment::new();
    let req = messages_request(
        "/v1/messages?beta=true",
        json!({"model": "claude-sonnet-5-5", "max_tokens": 64, "messages": [], "tools": tools}),
        &[("authorization", "Bearer sk-ant-oat01-example")],
    );
    let state = run(&plugin, &mut env, req);
    assert_eq!(model_of(&env), "oauth-tools-medium");
    block_on(env.run_response(&plugin, state, TestResponse::new(StatusCode::OK))).unwrap();
    assert_eq!(
        env.response_headers().get(&TIER_HEADER).and_then(|v| v.to_str().ok()),
        Some("medium")
    );

    let mut env = TestEnvironment::new();
    let req = messages_request(
        "/v1/messages",
        json!({"model": "fable[1m]", "max_tokens": 64, "messages": [], "tools": tools}),
        &[("x-api-key", "sk-ant-api03-example")],
    );
    run(&plugin, &mut env, req);
    assert_eq!(model_of(&env), "oauth-tools-super-high");

    let mut env = TestEnvironment::new();
    let req = messages_request(
        "/v1/messages",
        json!({"model": "medium", "max_tokens": 64, "messages": [], "tools": tools}),
        &[("authorization", "Bearer mock-key")],
    );
    run(&plugin, &mut env, req);
    assert_eq!(model_of(&env), "tools-medium");

    let mut env = TestEnvironment::new();
    let req = messages_request(
        "/v1/messages",
        json!({"model": "claude-sonnet-5-5", "max_tokens": 64, "messages": [], "tools": []}),
        &[("authorization", "Bearer sk-ant-oat01-example")],
    );
    run(&plugin, &mut env, req);
    assert_eq!(model_of(&env), "medium");

    let mut env = TestEnvironment::new();
    let req = messages_request(
        "/v1/messages",
        json!({"model": "claude-haiku-4-5", "max_tokens": 64, "messages": [], "tool_choice": {"type": "none"}}),
        &[],
    );
    run(&plugin, &mut env, req);
    assert_eq!(model_of(&env), "low");
}

#[test]
fn tool_routed_requests_are_not_gated_by_cli_profile_exhaustion() {
    let mut cfg = quota_config();
    cfg["toolTierModels"] = json!({"medium": "tools-medium"});
    let payload = serde_json::to_vec(&profiles(99.0, 99.0)).unwrap();
    let transport = MockTransport::new(Reply::Ok(200, payload));
    let plugin = plugin_with(cfg, transport);
    let mut env = TestEnvironment::new();
    let req = messages_request(
        "/v1/messages",
        json!({
            "model": "claude-sonnet-5-5",
            "max_tokens": 64,
            "messages": [],
            "tools": [{"name": "get_weather", "input_schema": {"type": "object"}}]
        }),
        &[],
    );
    run(&plugin, &mut env, req);
    assert_eq!(model_of(&env), "tools-medium");
}

// --- native oauth injection ---------------------------------------------------

const PRIMARY_TOKEN: &str = "sk-ant-oat01-primary-test-value";
const SECONDARY_TOKEN: &str = "sk-ant-oat01-secondary-test-value";
const PRIMARY_AUTH: HeaderName = HeaderName::from_static("x-agw-claude-primary-auth");
const SECONDARY_AUTH: HeaderName = HeaderName::from_static("x-agw-claude-secondary-auth");

fn hour_from_now() -> f64 {
    oauth::now_ms() + 3_600_000.0
}

fn token(value: &str) -> Value {
    json!({"accessToken": value, "expiresAt": hour_from_now(), "gated": false})
}

fn both_tokens() -> Value {
    json!({"primary": token(PRIMARY_TOKEN), "secondary": token(SECONDARY_TOKEN)})
}

struct TokenFile {
    _dir: TempDir,
    path: PathBuf,
}

impl TokenFile {
    fn new(profiles: Value) -> Self {
        let dir = TempDir::new();
        let path = dir.file("claude-oauth-tokens.json");
        let file = Self { _dir: dir, path };
        file.write(profiles);
        file
    }

    fn write(&self, profiles: Value) {
        let document = json!({"updatedAt": oauth::now_ms(), "profiles": profiles});
        std::fs::write(&self.path, document.to_string()).unwrap();
    }
}

fn oauth_config(tokens: &TokenFile) -> Value {
    let mut config = tool_routing_config();
    config["oauthTokensFile"] = json!(path_str(&tokens.path));
    config["oauthProfiles"] = json!({
        "primary": "x-agw-claude-primary-auth",
        "secondary": "x-agw-claude-secondary-auth",
    });
    config["oauthPinModels"] = json!({
        "pin-claude-primary": "primary",
        "pin-claude-secondary": "secondary",
    });
    config["oauthSecondaryTierModels"] = json!({
        "super-high": "oauth-tools-secondary-super-high",
        "high": "oauth-tools-secondary-high",
        "medium": "oauth-tools-secondary-medium",
        "low": "oauth-tools-secondary-low",
    });
    config
}

fn claude_request(model: &str, headers: &[(&str, &str)]) -> TestRequest {
    let body = json!({
        "model": model,
        "max_tokens": 64,
        "messages": [{"role": "user", "content": "hello"}],
        "tools": [{"name": "read", "input_schema": {"type": "object"}}],
    });
    let length = body.to_string().len().to_string();
    let mut headers = headers.to_vec();
    headers.push(("content-length", &length));
    messages_request("/v1/messages?beta=true", body, &headers)
}

const CLIENT_AUTH: (&str, &str) = ("authorization", "Bearer sk-ant-oat01-client-own-value");

fn send(plugin: &SubscriptionRouter, request: TestRequest) -> (TestEnvironment, ResponseState) {
    let mut env = TestEnvironment::new();
    let state = run(plugin, &mut env, request);
    (env, state)
}

fn header_of(env: &TestEnvironment, name: &str) -> Option<String> {
    env.request_headers()
        .get(name)
        .map(|value| value.to_str().unwrap().to_owned())
}

fn assert_no_token_logged(env: &TestEnvironment) {
    for entry in env.logs() {
        for secret in [
            PRIMARY_TOKEN,
            SECONDARY_TOKEN,
            "sk-ant-oat01-client-own-value",
        ] {
            assert!(
                !entry.message.contains(secret),
                "token leaked into a log: {}",
                entry.message
            );
        }
    }
}

fn assert_unavailable(action: HttpRequestAction<ResponseState>) -> Value {
    let (status, headers, body) = expect_direct(action);
    assert_eq!(status, 503);
    assert_eq!(
        direct_header(&headers, &GATED_HEADER),
        Some("oauth-profile-unavailable")
    );
    assert_eq!(direct_header(&headers, &RETRY_AFTER), Some("60"));
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["type"], "error");
    assert_eq!(body["error"]["type"], "api_error");
    assert_eq!(body["error"]["code"], "claude_profile_unavailable");
    let text = body.to_string();
    assert!(!text.contains(PRIMARY_TOKEN) && !text.contains(SECONDARY_TOKEN));
    body
}

#[test]
fn oauth_is_off_by_default_and_the_tier_order_defaults_to_primary_then_secondary() {
    assert!(settings(json!({})).oauth.is_none());
    let tokens = TokenFile::new(both_tokens());
    let oauth = settings(oauth_config(&tokens)).oauth.unwrap();
    assert_eq!(oauth.tier_order, ["primary", "secondary"]);
    assert_eq!(oauth.profile_headers["primary"], PRIMARY_AUTH);
    assert_eq!(oauth.profile_headers["secondary"], SECONDARY_AUTH);
    assert_eq!(oauth.pin_models["pin-claude-secondary"], "secondary");
}

#[test]
fn invalid_oauth_config_is_rejected() {
    let tokens = TokenFile::new(both_tokens());
    let reject = |patch: &dyn Fn(&mut Value)| {
        let mut config = oauth_config(&tokens);
        patch(&mut config);
        assert!(SubscriptionRouter::new(config).is_err());
    };
    reject(&|c| c["oauthTokensFile"] = Value::Null);
    reject(&|c| c["oauthProfiles"] = json!({}));
    reject(&|c| c["oauthProfiles"]["primary"] = json!("authorization"));
    reject(&|c| c["oauthProfiles"]["primary"] = json!("x-agw-claude-primary"));
    reject(&|c| c["oauthProfiles"]["primary"] = json!("x-agw-claude-auth"));
    reject(&|c| c["oauthProfiles"]["primary"] = json!("x-agw-claude-bad header-auth"));
    reject(&|c| c["oauthTierOrder"] = json!([]));
    reject(&|c| c["oauthTierOrder"] = json!(["primary", "primary"]));
    reject(&|c| c["oauthTierOrder"] = json!(["primary", "tertiary"]));
    reject(&|c| c["oauthPinModels"]["pin-claude-tertiary"] = json!("tertiary"));
    reject(&|c| c["oauthSecondaryTierModels"]["high"] = json!(" "));
    // Unknown fields are still rejected.
    reject(&|c| c["oauthTokenFile"] = json!("typo"));
    // Header names are normalised to lowercase.
    let mut config = oauth_config(&tokens);
    config["oauthProfiles"]["primary"] = json!("X-AGW-Claude-Primary-Auth");
    assert_eq!(
        settings(config).oauth.unwrap().profile_headers["primary"],
        PRIMARY_AUTH
    );
}

#[test]
fn spoofed_internal_headers_are_always_stripped() {
    // Without oauth configured, and on a request that is not inspected.
    let plugin = plugin(json!({}));
    let request = TestRequest::get("/v1/models")
        .header(PRIMARY_AUTH, HeaderValue::from_static("Bearer spoofed"))
        .header(
            HeaderName::from_static("x-agw-claude-other-auth"),
            HeaderValue::from_static("Bearer spoofed"),
        )
        .header(
            HeaderName::from_static("x-agw-claude-note"),
            HeaderValue::from_static("kept"),
        );
    let (env, _) = send(&plugin, request);
    assert_eq!(header_of(&env, "x-agw-claude-primary-auth"), None);
    assert_eq!(header_of(&env, "x-agw-claude-other-auth"), None);
    assert_eq!(
        header_of(&env, "x-agw-claude-note").as_deref(),
        Some("kept")
    );

    // With oauth configured, on a non-OAuth model.
    let tokens = TokenFile::new(both_tokens());
    let plugin = plugin_with(
        oauth_config(&tokens),
        MockTransport::new(Reply::Fail("unused")),
    );
    let (env, _) = send(
        &plugin,
        claude_request(
            "vertex-opus",
            &[
                ("x-agw-claude-secondary-auth", "Bearer spoofed"),
                CLIENT_AUTH,
            ],
        ),
    );
    assert_eq!(header_of(&env, "x-agw-claude-secondary-auth"), None);
    assert_eq!(model_of(&env), "vertex-opus");
    // Non-OAuth models keep the client's credentials and headers.
    assert_eq!(
        header_of(&env, "authorization").as_deref(),
        Some(CLIENT_AUTH.1)
    );
    assert_eq!(header_of(&env, "anthropic-beta"), None);
}

#[test]
fn an_eligible_primary_keeps_the_tier_model_and_gets_every_eligible_token() {
    let tokens = TokenFile::new(both_tokens());
    let plugin = plugin_with(
        oauth_config(&tokens),
        MockTransport::new(Reply::Fail("unused")),
    );
    let (env, state) = send(
        &plugin,
        claude_request(
            "oauth-tools-medium",
            &[
                CLIENT_AUTH,
                ("x-api-key", "sk-ant-api03-client-key"),
                ("anthropic-beta", "claude-code-20250219, oauth-2025-04-20"),
                ("x-agw-claude-primary-auth", "Bearer spoofed"),
            ],
        ),
    );
    assert_eq!(model_of(&env), "oauth-tools-medium");
    assert_eq!(state.model.as_deref(), Some("oauth-tools-medium"));
    assert_eq!(
        header_of(&env, "x-agw-claude-primary-auth"),
        Some(format!("Bearer {PRIMARY_TOKEN}"))
    );
    assert_eq!(
        header_of(&env, "x-agw-claude-secondary-auth"),
        Some(format!("Bearer {SECONDARY_TOKEN}"))
    );
    assert_eq!(header_of(&env, "authorization"), None);
    assert_eq!(header_of(&env, "x-api-key"), None);
    assert_eq!(
        header_of(&env, "anthropic-beta").as_deref(),
        Some("claude-code-20250219,oauth-2025-04-20")
    );
    assert_eq!(
        header_of(&env, "anthropic-version").as_deref(),
        Some("2023-06-01")
    );
    assert_eq!(
        env.metadata()["oauthProfiles"],
        json!(["primary", "secondary"])
    );
    assert_no_token_logged(&env);
}

#[test]
fn the_beta_flag_is_added_and_an_explicit_anthropic_version_is_kept() {
    let tokens = TokenFile::new(both_tokens());
    let plugin = plugin_with(
        oauth_config(&tokens),
        MockTransport::new(Reply::Fail("unused")),
    );
    let (env, _) = send(
        &plugin,
        claude_request("oauth-tools-high", &[("anthropic-version", "2024-01-01")]),
    );
    assert_eq!(
        header_of(&env, "anthropic-beta").as_deref(),
        Some("oauth-2025-04-20")
    );
    assert_eq!(
        header_of(&env, "anthropic-version").as_deref(),
        Some("2024-01-01")
    );
    assert_eq!(oauth::merge_beta(None), "oauth-2025-04-20");
    assert_eq!(oauth::merge_beta(Some(" a ,, b ")), "a,b,oauth-2025-04-20");
}

#[test]
fn an_expired_primary_moves_the_tier_to_the_secondary_chain() {
    let tokens = TokenFile::new(json!({
        "primary": {"accessToken": PRIMARY_TOKEN, "expiresAt": oauth::now_ms() - 1000.0},
        "secondary": token(SECONDARY_TOKEN),
    }));
    let plugin = plugin_with(
        oauth_config(&tokens),
        MockTransport::new(Reply::Fail("unused")),
    );
    let request = claude_request("oauth-tools-medium", &[CLIENT_AUTH]);
    let (env, state) = send(&plugin, request);
    assert_eq!(model_of(&env), "oauth-tools-secondary-medium");
    assert_eq!(state.model.as_deref(), Some("oauth-tools-secondary-medium"));
    assert_eq!(header_of(&env, "x-agw-claude-primary-auth"), None);
    assert_eq!(
        header_of(&env, "x-agw-claude-secondary-auth"),
        Some(format!("Bearer {SECONDARY_TOKEN}"))
    );
    assert_eq!(header_of(&env, "authorization"), None);
    let length = header_of(&env, "content-length").unwrap();
    assert_eq!(length, env.request_body().len().to_string());
    assert!(
        env.logs()
            .iter()
            .any(|entry| entry.message.contains("skipped=[primary:expired]"))
    );
    assert_no_token_logged(&env);
}

#[test]
fn a_token_inside_the_expiry_skew_counts_as_expired() {
    let tokens = TokenFile::new(json!({
        "primary": {"accessToken": PRIMARY_TOKEN, "expiresAt": oauth::now_ms() + 5_000.0},
        "secondary": token(SECONDARY_TOKEN),
    }));
    let plugin = plugin_with(
        oauth_config(&tokens),
        MockTransport::new(Reply::Fail("unused")),
    );
    let (env, _) = send(&plugin, claude_request("oauth-tools-low", &[]));
    assert_eq!(model_of(&env), "oauth-tools-secondary-low");
}

#[test]
fn only_claude_oauth_access_tokens_are_injected() {
    for primary in [
        json!({"accessToken": "sk-ant-api03-a-key", "expiresAt": hour_from_now()}),
        json!({"accessToken": "", "expiresAt": hour_from_now()}),
        json!({"accessToken": null, "expiresAt": null}),
        json!({"accessToken": 42}),
        json!({"accessToken": "sk-ant-oat01-bad\nvalue", "expiresAt": hour_from_now()}),
    ] {
        let tokens =
            TokenFile::new(json!({"primary": primary, "secondary": token(SECONDARY_TOKEN)}));
        let plugin = plugin_with(
            oauth_config(&tokens),
            MockTransport::new(Reply::Fail("unused")),
        );
        let (env, _) = send(&plugin, claude_request("oauth-tools-high", &[]));
        assert_eq!(model_of(&env), "oauth-tools-secondary-high", "{primary}");
        assert_eq!(header_of(&env, "x-agw-claude-primary-auth"), None);
    }
    // A token without an expiry is accepted.
    let tokens = TokenFile::new(json!({"primary": {"accessToken": PRIMARY_TOKEN}}));
    let plugin = plugin_with(
        oauth_config(&tokens),
        MockTransport::new(Reply::Fail("unused")),
    );
    let (env, _) = send(&plugin, claude_request("oauth-tools-high", &[]));
    assert_eq!(model_of(&env), "oauth-tools-high");
    assert_eq!(
        header_of(&env, "x-agw-claude-primary-auth"),
        Some(format!("Bearer {PRIMARY_TOKEN}"))
    );
    assert_eq!(header_of(&env, "x-agw-claude-secondary-auth"), None);
}

#[test]
fn with_no_eligible_profile_the_tier_falls_back_to_the_tool_tier_without_oauth() {
    let tokens = TokenFile::new(json!({}));
    let plugin = plugin_with(
        oauth_config(&tokens),
        MockTransport::new(Reply::Fail("unused")),
    );
    let (env, state) = send(
        &plugin,
        claude_request("oauth-tools-super-high", &[CLIENT_AUTH]),
    );
    assert_eq!(model_of(&env), "tools-super-high");
    assert_eq!(state.model.as_deref(), Some("tools-super-high"));
    assert_eq!(header_of(&env, "x-agw-claude-primary-auth"), None);
    assert_eq!(header_of(&env, "x-agw-claude-secondary-auth"), None);
    assert_eq!(header_of(&env, "authorization"), None);
    assert_eq!(header_of(&env, "anthropic-beta"), None);
    assert_eq!(env.metadata()["oauthFallback"], json!(true));

    // An explicit secondary-chain model falls back the same way.
    let (env, _) = send(&plugin, claude_request("oauth-tools-secondary-high", &[]));
    assert_eq!(model_of(&env), "tools-high");
}

#[test]
fn a_secondary_chain_model_never_uses_the_primary() {
    let tokens = TokenFile::new(both_tokens());
    let plugin = plugin_with(
        oauth_config(&tokens),
        MockTransport::new(Reply::Fail("unused")),
    );
    let (env, _) = send(&plugin, claude_request("oauth-tools-secondary-high", &[]));
    assert_eq!(model_of(&env), "oauth-tools-secondary-high");
    assert_eq!(header_of(&env, "x-agw-claude-primary-auth"), None);
    assert_eq!(
        header_of(&env, "x-agw-claude-secondary-auth"),
        Some(format!("Bearer {SECONDARY_TOKEN}"))
    );
}

#[test]
fn with_no_eligible_profile_and_no_tool_tier_the_request_is_refused() {
    let tokens = TokenFile::new(json!({}));
    let mut config = oauth_config(&tokens);
    config["toolTierModels"] = json!({});
    let plugin = plugin_with(config, MockTransport::new(Reply::Fail("unused")));
    let action = block_on(
        TestEnvironment::new().run_request(&plugin, claude_request("oauth-tools-medium", &[])),
    )
    .unwrap();
    assert_unavailable(action);
}

#[test]
fn pins_use_exactly_their_profile() {
    let tokens = TokenFile::new(both_tokens());
    let plugin = plugin_with(
        oauth_config(&tokens),
        MockTransport::new(Reply::Fail("unused")),
    );
    let (env, state) = send(
        &plugin,
        claude_request("pin-claude-secondary", &[CLIENT_AUTH]),
    );
    assert_eq!(model_of(&env), "pin-claude-secondary");
    assert_eq!(state.model.as_deref(), Some("pin-claude-secondary"));
    assert_eq!(header_of(&env, "x-agw-claude-primary-auth"), None);
    assert_eq!(
        header_of(&env, "x-agw-claude-secondary-auth"),
        Some(format!("Bearer {SECONDARY_TOKEN}"))
    );
    assert_eq!(header_of(&env, "authorization"), None);
    assert_eq!(
        header_of(&env, "anthropic-beta").as_deref(),
        Some("oauth-2025-04-20")
    );
}

#[test]
fn an_ineligible_pin_gets_an_anthropic_503_and_no_alert() {
    let tokens = TokenFile::new(json!({
        "primary": {"accessToken": PRIMARY_TOKEN, "expiresAt": oauth::now_ms() - 1.0},
        "secondary": token(SECONDARY_TOKEN),
    }));
    let transport = MockTransport::new(Reply::Ok(200, Vec::new()));
    let mut config = oauth_config(&tokens);
    config["alertWebhookUrl"] = json!(WEBHOOK);
    let plugin = plugin_with(config, transport.clone());
    let mut env = TestEnvironment::new();
    let action =
        block_on(env.run_request(&plugin, claude_request("pin-claude-primary", &[]))).unwrap();
    let body = assert_unavailable(action);
    assert!(
        body["error"]["message"]
            .as_str()
            .unwrap()
            .contains("'primary'")
    );
    assert_eq!(
        env.metadata()["gateReason"],
        json!("oauth-profile-unavailable")
    );
    assert_no_token_logged(&env);

    let response = error_response(503, "{}").header(
        GATED_HEADER,
        HeaderValue::from_static("oauth-profile-unavailable"),
    );
    block_on(env.run_response(&plugin, ResponseState::default(), response)).unwrap();
    assert_eq!(transport.calls(), 0);
}

fn status_rows(rows: Value) -> Arc<MockTransport> {
    MockTransport::ok(json!({"profiles": rows}))
}

fn status_config(tokens: &TokenFile) -> Value {
    let mut config = oauth_config(tokens);
    config["quotaStatusUrl"] = json!(STATUS_URL);
    config
}

#[test]
fn a_gated_profile_needs_an_open_status_row() {
    let tokens = TokenFile::new(both_tokens());
    // Gated and closed: skip to secondary.
    let transport = status_rows(json!([
        {"name": "primary", "gated": true, "open": false},
        {"name": "secondary", "gated": false, "open": true},
    ]));
    let plugin = plugin_with(status_config(&tokens), transport.clone());
    let (env, _) = send(&plugin, claude_request("oauth-tools-medium", &[]));
    assert_eq!(model_of(&env), "oauth-tools-secondary-medium");
    assert_eq!(transport.calls(), 1);
    assert!(
        env.logs()
            .iter()
            .any(|entry| entry.message.contains("skipped=[primary:gated]"))
    );

    // Gated with `open` missing: skipped too.
    let plugin = plugin_with(
        status_config(&tokens),
        status_rows(json!([{"name": "primary", "gated": true}])),
    );
    let (env, _) = send(&plugin, claude_request("oauth-tools-medium", &[]));
    assert_eq!(model_of(&env), "oauth-tools-secondary-medium");

    // Gated and open: used.
    let plugin = plugin_with(
        status_config(&tokens),
        status_rows(json!([{"name": "primary", "gated": true, "open": true}])),
    );
    let (env, _) = send(&plugin, claude_request("oauth-tools-medium", &[]));
    assert_eq!(model_of(&env), "oauth-tools-medium");
    assert!(header_of(&env, "x-agw-claude-primary-auth").is_some());

    // An uncapped profile the endpoint reports closed is skipped.
    let plugin = plugin_with(
        status_config(&tokens),
        status_rows(json!([{"name": "primary", "gated": false, "open": false}])),
    );
    let (env, _) = send(&plugin, claude_request("oauth-tools-medium", &[]));
    assert_eq!(model_of(&env), "oauth-tools-secondary-medium");

    // A gated pin that is closed is refused.
    let plugin = plugin_with(
        status_config(&tokens),
        status_rows(json!([{"name": "primary", "gated": true, "open": false}])),
    );
    let action = block_on(
        TestEnvironment::new().run_request(&plugin, claude_request("pin-claude-primary", &[])),
    )
    .unwrap();
    assert_unavailable(action);
}

#[test]
fn a_profile_capped_in_the_token_file_fails_safe_without_status() {
    let tokens = TokenFile::new(json!({
        "primary": {"accessToken": PRIMARY_TOKEN, "expiresAt": hour_from_now(), "gated": true},
        "secondary": token(SECONDARY_TOKEN),
    }));
    // No status URL at all.
    let plugin = plugin_with(
        oauth_config(&tokens),
        MockTransport::new(Reply::Fail("unused")),
    );
    let (env, _) = send(&plugin, claude_request("oauth-tools-high", &[]));
    assert_eq!(model_of(&env), "oauth-tools-secondary-high");

    // The poll fails.
    let plugin = plugin_with(
        status_config(&tokens),
        MockTransport::new(Reply::Fail("down")),
    );
    let (env, _) = send(&plugin, claude_request("oauth-tools-high", &[]));
    assert_eq!(model_of(&env), "oauth-tools-secondary-high");
    let action = block_on(
        TestEnvironment::new().run_request(&plugin, claude_request("pin-claude-primary", &[])),
    )
    .unwrap();
    assert_unavailable(action);

    // The status row disagrees (reports it uncapped): not trusted.
    let plugin = plugin_with(
        status_config(&tokens),
        status_rows(json!([{"name": "primary", "gated": false, "open": true}])),
    );
    let (env, _) = send(&plugin, claude_request("oauth-tools-high", &[]));
    assert_eq!(model_of(&env), "oauth-tools-secondary-high");

    // The status row proves it open.
    let plugin = plugin_with(
        status_config(&tokens),
        status_rows(json!([{"name": "primary", "gated": true, "open": true}])),
    );
    let (env, _) = send(&plugin, claude_request("oauth-tools-high", &[]));
    assert_eq!(model_of(&env), "oauth-tools-high");
}

#[test]
fn an_uncapped_profile_is_used_when_the_poll_fails() {
    let tokens = TokenFile::new(both_tokens());
    let plugin = plugin_with(
        status_config(&tokens),
        MockTransport::new(Reply::Fail("down")),
    );
    let (env, _) = send(&plugin, claude_request("pin-claude-primary", &[]));
    assert_eq!(model_of(&env), "pin-claude-primary");
    assert!(header_of(&env, "x-agw-claude-primary-auth").is_some());
}

#[test]
fn the_status_poll_is_shared_and_cached_without_model_profiles() {
    let tokens = TokenFile::new(both_tokens());
    let transport = status_rows(json!([]));
    let plugin = plugin_with(status_config(&tokens), transport.clone());
    for _ in 0..3 {
        send(&plugin, claude_request("oauth-tools-low", &[]));
    }
    assert_eq!(transport.calls(), 1);
    // Non-OAuth models do not poll.
    let transport = status_rows(json!([]));
    let plugin = plugin_with(status_config(&tokens), transport.clone());
    send(&plugin, claude_request("vertex-opus", &[]));
    assert_eq!(transport.calls(), 0);
}

#[test]
fn routed_claude_requests_with_client_auth_get_injected() {
    let tokens = TokenFile::new(both_tokens());
    let plugin = plugin_with(
        oauth_config(&tokens),
        MockTransport::new(Reply::Fail("unused")),
    );
    let (env, state) = send(
        &plugin,
        claude_request("claude-sonnet-5-5[1m]", &[CLIENT_AUTH]),
    );
    assert_eq!(model_of(&env), "oauth-tools-medium");
    assert_eq!(state.tier, Some(Tier::Medium));
    assert_eq!(
        header_of(&env, "x-agw-claude-primary-auth"),
        Some(format!("Bearer {PRIMARY_TOKEN}"))
    );
    assert_eq!(header_of(&env, "authorization"), None);

    // With the primary out, the rewritten tier model moves on again.
    tokens.write(json!({"secondary": token(SECONDARY_TOKEN)}));
    let (env, state) = send(&plugin, claude_request("claude-opus-5-5", &[CLIENT_AUTH]));
    assert_eq!(model_of(&env), "oauth-tools-secondary-high");
    assert_eq!(state.model.as_deref(), Some("oauth-tools-secondary-high"));
    assert_eq!(env.request_headers().get(TIER_HEADER).unwrap(), "high");
}

#[test]
fn the_token_file_is_reloaded_and_a_bad_write_keeps_the_last_tokens() {
    let tokens = TokenFile::new(json!({"primary": token(PRIMARY_TOKEN)}));
    let plugin = plugin_with(
        oauth_config(&tokens),
        MockTransport::new(Reply::Fail("unused")),
    );
    let (env, _) = send(&plugin, claude_request("oauth-tools-high", &[]));
    assert_eq!(model_of(&env), "oauth-tools-high");

    // A half-written file is ignored and does not leak content into logs.
    std::fs::write(
        &tokens.path,
        format!("{{\"profiles\": {{\"primary\": \"{PRIMARY_TOKEN}"),
    )
    .unwrap();
    let (env, _) = send(&plugin, claude_request("oauth-tools-high", &[]));
    assert_eq!(model_of(&env), "oauth-tools-high");
    assert!(
        env.logs()
            .iter()
            .any(|entry| entry.message.contains("keeping previous tokens"))
    );
    assert_no_token_logged(&env);

    // A new file replaces the tokens.
    tokens.write(json!({"secondary": token(SECONDARY_TOKEN)}));
    let (env, _) = send(&plugin, claude_request("oauth-tools-high", &[]));
    assert_eq!(model_of(&env), "oauth-tools-secondary-high");

    // A missing file means no tokens.
    std::fs::remove_file(&tokens.path).unwrap();
    let (env, _) = send(&plugin, claude_request("oauth-tools-high", &[]));
    assert_eq!(model_of(&env), "tools-high");
}

#[test]
fn token_entries_never_print_their_token() {
    let parsed = oauth::parse_tokens(
        json!({"profiles": {"primary": token(PRIMARY_TOKEN)}})
            .to_string()
            .as_bytes(),
    )
    .unwrap();
    let debug = format!("{parsed:?}");
    assert!(!debug.contains(PRIMARY_TOKEN));
    assert!(debug.contains("<redacted>"));
    let error =
        oauth::parse_tokens(format!("{{\"profiles\": \"{PRIMARY_TOKEN}").as_bytes()).unwrap_err();
    assert!(!error.contains(PRIMARY_TOKEN));
}
