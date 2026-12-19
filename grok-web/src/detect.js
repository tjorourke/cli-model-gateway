// Pure classification of "can we use grok.com right now?" from page signals.
// No browser needed: grok.js collects the signals, this decides.
// The patterns are UNVERIFIED against live grok.com, so several independent signals are used.

const CF_URL = /(\/cdn-cgi\/challenge-platform|challenge-platform|cf-challenge|cf_chl_|challenges\.cloudflare\.com)/i;
const CF_TITLE = /just a moment|attention required|checking your browser/i;
const CF_TEXT = /verify(ing)? you are human|checking your browser|just a moment\.\.\.|checking if the site connection is secure|needs to review the security of your connection/i;
const CF_IFRAME = /(challenges\.cloudflare\.com|challenge-platform|cf-challenge|turnstile)/i;
const LOGIN_LINE = /^\s*(sign in|log in|login)\s*$/im;
const SIGNUP_LINE = /^\s*(sign up|create account)\s*$/im;
const LOGIN_TEXT = /\b(sign in|log in)\b/i;

export const REASON_CLOUDFLARE = "cloudflare_challenge";
export const REASON_SIGNED_OUT = "signed_out";

const hostIs = (h, d) => h === d || h.endsWith("." + d);

// Sign-in pages we can be redirected to: grok.com sign-in, accounts.x.ai, x.com login, Google, Apple.
export function isSignInUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  const h = u.hostname.toLowerCase();
  const p = u.pathname.toLowerCase();
  if (h === "accounts.x.ai" || h === "auth.x.ai") return true;
  if (hostIs(h, "accounts.google.com") || hostIs(h, "appleid.apple.com")) return true;
  if (hostIs(h, "x.com") || hostIs(h, "twitter.com")) return /^\/(i\/flow\/login|i\/oauth2?|oauth2?|login|account\/login)(\/|$)/.test(p);
  if (hostIs(h, "grok.com") || hostIs(h, "x.ai")) return /^\/(sign-?in|log-?in|sign-?up|auth)(\/|$)/.test(p);
  return false;
}

export function isCloudflareUrl(url) { return CF_URL.test(String(url || "")); }

const relogin = (reason, signal) => ({ status: "relogin_required", reason, signal });

// signals: { url, title, text, iframeSrcs, hasComposer }
//   optional hasLoginPrompt: a visible "Sign in" control was found by selector
//   optional stalled: the prompt could not be submitted or the reply did not arrive, so
//            weaker signals (a Turnstile iframe beside a visible composer) count as blocking.
// returns { status: "ok" | "relogin_required" | "unknown", reason, signal }
export function classifyPage(signals = {}) {
  const url = String(signals.url || "");
  const title = String(signals.title || "");
  const text = String(signals.text || "");
  const iframeSrcs = Array.isArray(signals.iframeSrcs) ? signals.iframeSrcs.map(String) : [];
  const hasComposer = !!signals.hasComposer;
  const blocked = !hasComposer || !!signals.stalled;

  // Strong Cloudflare signals: a full-page interstitial.
  if (isCloudflareUrl(url)) return relogin(REASON_CLOUDFLARE, "url");
  if (CF_TITLE.test(title)) return relogin(REASON_CLOUDFLARE, "title");

  if (isSignInUrl(url)) return relogin(REASON_SIGNED_OUT, "url");

  // Weaker Cloudflare signals only count when they actually block us: an invisible Turnstile
  // iframe on a working page, or a reply that quotes "verify you are human", is not a challenge.
  if (blocked && iframeSrcs.some((s) => CF_IFRAME.test(s))) return relogin(REASON_CLOUDFLARE, "iframe");
  if (blocked && CF_TEXT.test(text)) return relogin(REASON_CLOUDFLARE, "text");

  // Login prompt on grok.com itself. Signed-out grok.com can still show a composer,
  // so a visible sign-in control means signed out even when the composer is there.
  if (signals.hasLoginPrompt) return relogin(REASON_SIGNED_OUT, "login_prompt");
  if (hasComposer && LOGIN_LINE.test(text) && SIGNUP_LINE.test(text)) return relogin(REASON_SIGNED_OUT, "text");
  if (!hasComposer && LOGIN_TEXT.test(text)) return relogin(REASON_SIGNED_OUT, "text");

  if (hasComposer) return { status: "ok", reason: null, signal: "composer" };
  return { status: "unknown", reason: null, signal: null };
}
