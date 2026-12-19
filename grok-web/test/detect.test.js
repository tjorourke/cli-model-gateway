import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyPage, isSignInUrl } from "../src/detect.js";

const home = { url: "https://grok.com/", title: "Grok", text: "What do you want to know?", iframeSrcs: [], hasComposer: true };
const is = (signals, status, reason = null) => {
  const v = classifyPage(signals);
  assert.equal(v.status, status, JSON.stringify(v));
  assert.equal(v.reason, reason, JSON.stringify(v));
};

test("signed-in home page with a composer is ok", () => {
  is(home, "ok");
  is({ ...home, url: "https://grok.com/c/1234-abcd" }, "ok");
});

test("page still loading (no composer, no signals) is unknown", () => {
  is({ url: "https://grok.com/", title: "", text: "", iframeSrcs: [], hasComposer: false }, "unknown");
  is({}, "unknown");
});

test("sign-in redirects are signed_out", () => {
  for (const url of [
    "https://accounts.x.ai/sign-in?redirect=grok-com",
    "https://grok.com/sign-in",
    "https://grok.com/login?next=%2F",
    "https://x.com/i/flow/login",
    "https://x.com/i/oauth2/authorize?client_id=abc",
    "https://twitter.com/login",
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc",
    "https://appleid.apple.com/auth/authorize",
  ]) {
    assert.equal(isSignInUrl(url), true, url);
    is({ url, title: "Sign in", text: "", iframeSrcs: [], hasComposer: false }, "relogin_required", "signed_out");
  }
});

test("ordinary URLs are not sign-in pages", () => {
  for (const url of ["https://grok.com/", "https://grok.com/c/abc", "https://x.com/grok", "https://example.com/login", "not a url", ""]) {
    assert.equal(isSignInUrl(url), false, url);
  }
});

test("visible login prompt on grok.com is signed_out, even with a composer", () => {
  is({ ...home, hasLoginPrompt: true }, "relogin_required", "signed_out");
  is({ ...home, text: "Grok\nSign in\nSign up\nWhat do you want to know?" }, "relogin_required", "signed_out");
  is({ url: "https://grok.com/", title: "Grok", text: "Welcome back. Log in to continue", iframeSrcs: [], hasComposer: false }, "relogin_required", "signed_out");
});

test("a reply that merely mentions signing in does not trip detection", () => {
  is({ ...home, text: "To sign in to GitHub, open the login page and sign up first if needed." }, "ok");
});

test("Cloudflare interstitial: title, text, URL and Turnstile iframe", () => {
  const blank = { url: "https://grok.com/", title: "", text: "", iframeSrcs: [], hasComposer: false };
  is({ ...blank, title: "Just a moment..." }, "relogin_required", "cloudflare_challenge");
  is({ ...blank, text: "Verify you are human by completing the action below." }, "relogin_required", "cloudflare_challenge");
  is({ ...blank, text: "Checking your browser before accessing grok.com" }, "relogin_required", "cloudflare_challenge");
  is({ ...blank, url: "https://grok.com/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1" }, "relogin_required", "cloudflare_challenge");
  is({ ...blank, url: "https://grok.com/?__cf_chl_rt_tk=abc" }, "relogin_required", "cloudflare_challenge");
  is({ ...blank, iframeSrcs: ["https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/if/ov2/av0/rcv/1/0x4AAA/auto/"] }, "relogin_required", "cloudflare_challenge");
  is({ ...blank, iframeSrcs: ["https://grok.com/x?cf-challenge=1"] }, "relogin_required", "cloudflare_challenge");
});

test("Cloudflare wins over sign-in text on the same page", () => {
  is({ url: "https://grok.com/", title: "Just a moment...", text: "Sign in", iframeSrcs: [], hasComposer: false }, "relogin_required", "cloudflare_challenge");
});

test("an invisible Turnstile iframe beside a working composer is not a challenge", () => {
  const withFrame = { ...home, iframeSrcs: ["https://challenges.cloudflare.com/turnstile/v0/b/1/api.js"] };
  is(withFrame, "ok");
  is({ ...home, text: "Sites show 'Verify you are human' when Cloudflare is unsure." }, "ok");
});

test("the same weak signals count once the prompt is stalled", () => {
  const withFrame = { ...home, iframeSrcs: ["https://challenges.cloudflare.com/turnstile/v0/b/1/api.js"], stalled: true };
  is(withFrame, "relogin_required", "cloudflare_challenge");
  is({ ...home, text: "Verify you are human", stalled: true }, "relogin_required", "cloudflare_challenge");
  is({ ...home, stalled: true }, "ok");
});
