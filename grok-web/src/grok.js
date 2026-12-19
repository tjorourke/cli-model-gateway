// Page interactions with grok.com. Takes a Playwright page; selectors come from selectors.js
// and the auth/Cloudflare decision from the pure classifier in detect.js.
import { SEL, GROK_URL } from "./selectors.js";
import { htmlToMarkdown, cleanMarkdown } from "./markdown.js";
import { classifyPage, isSignInUrl, isCloudflareUrl, REASON_CLOUDFLARE, REASON_SIGNED_OUT } from "./detect.js";
import { ReloginRequiredError, TimeoutError } from "./output.js";

// A Cloudflare interstitial often clears by itself; only give up after this long.
const CLOUDFLARE_GRACE_MS = 15000;
// With a prompt sent and no reply element at all after this long, check for a blocking challenge.
const NO_REPLY_CHECK_MS = 20000;

async function firstVisible(page, selectors, timeoutMs = 0) {
  const deadline = Date.now() + timeoutMs;
  do {
    for (const s of selectors) {
      const loc = page.locator(s).first();
      try { if (await loc.isVisible()) return loc; } catch { /* detached */ }
    }
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(250);
  } while (true);
}

// Gather the signals classifyPage needs. Never throws (a navigating page just yields blanks).
export async function collectSignals(page, extra = {}) {
  const url = page.url();
  const title = await page.title().catch(() => "");
  const text = await page.evaluate(() => (document.body ? document.body.innerText : "").slice(0, 20000)).catch(() => "");
  const domFrames = await page.evaluate(() => Array.from(document.querySelectorAll("iframe")).map((f) => f.src || "")).catch(() => []);
  let frameUrls = [];
  try { frameUrls = page.frames().filter((f) => f !== page.mainFrame()).map((f) => f.url()); } catch { /* closed */ }
  const iframeSrcs = [...new Set([...domFrames, ...frameUrls].filter(Boolean))];
  const hasComposer = !!(await firstVisible(page, SEL.composer).catch(() => null));
  const hasLoginPrompt = !!(await firstVisible(page, SEL.loginPrompt).catch(() => null));
  return { url, title, text, iframeSrcs, hasComposer, hasLoginPrompt, ...extra };
}

export async function pageVerdict(page, extra) {
  return classifyPage(await collectSignals(page, extra));
}

// Wait for a usable grok.com page. Throws ReloginRequiredError on sign-in or a stuck challenge.
export async function waitReady(page, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let cfSince = null;
  while (Date.now() < deadline) {
    const v = await pageVerdict(page);
    if (v.status === "ok") return;
    if (v.status === "relogin_required") {
      if (v.reason !== REASON_CLOUDFLARE) {
        // Let a redirect chain settle, then confirm before reporting signed out.
        await page.waitForTimeout(1500);
        const again = await pageVerdict(page);
        if (again.status === "relogin_required" && again.reason !== REASON_CLOUDFLARE) throw new ReloginRequiredError(again.reason);
        continue;
      }
      if (cfSince === null) cfSince = Date.now();
      if (Date.now() - cfSince >= CLOUDFLARE_GRACE_MS) throw new ReloginRequiredError(REASON_CLOUDFLARE);
    } else {
      cfSince = null;
    }
    await page.waitForTimeout(500);
  }
  const v = await pageVerdict(page, { stalled: true });
  if (v.status === "relogin_required") throw new ReloginRequiredError(v.reason);
  throw new Error("grok.com did not finish loading (prompt box not found). Retry, or use --headed to see the page.");
}

export async function dismissPopups(page) {
  for (const s of SEL.popupDismiss) {
    try { const b = page.locator(s).first(); if (await b.isVisible()) await b.click({ timeout: 2000 }); } catch { /* ignore */ }
  }
}

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

// "grok 4", "Grok-4" and "grok4" all match a picker label such as "Grok 4 Fast"; pure.
export function modelMatches(requested, label) {
  const r = norm(requested);
  return !!r && norm(label).includes(r);
}

export async function currentModel(page) {
  const b = await firstVisible(page, SEL.modelButton);
  if (!b) return null;
  try { return (await b.innerText()).trim().split("\n")[0].trim() || (await b.getAttribute("aria-label")) || null; } catch { return null; }
}

// Best effort: try to pick the requested model. Never throws; reports what happened.
export async function selectModel(page, requested) {
  const before = await currentModel(page);
  if (!requested) return { active: before, changed: false, note: null };
  if (modelMatches(requested, before)) return { active: before, changed: false, note: null };
  const btn = await firstVisible(page, SEL.modelButton);
  if (!btn) return { active: before, changed: false, note: "model picker not found; using the current model" };
  try {
    await btn.click({ timeout: 5000 });
    await page.waitForTimeout(600);
    let choices = null;
    for (const s of SEL.modelChoice) {
      const loc = page.locator(s);
      if (await loc.count()) { choices = loc; break; }
    }
    if (!choices) {
      await page.keyboard.press("Escape");
      return { active: await currentModel(page), changed: false, note: "model menu did not open; using the current model" };
    }
    const n = await choices.count();
    const names = [];
    let target = -1;
    let exact = -1;
    for (let i = 0; i < n; i++) {
      const c = choices.nth(i);
      const name = (await c.innerText()).trim().split("\n")[0].trim();
      names.push(name);
      if ((await c.getAttribute("aria-disabled")) === "true") continue;
      if (exact < 0 && norm(name) === norm(requested)) exact = i;
      if (target < 0 && modelMatches(requested, name)) target = i;
    }
    if (exact >= 0) target = exact;
    if (target < 0) {
      await page.keyboard.press("Escape");
      return { active: await currentModel(page), changed: false, note: "model '" + requested + "' not offered (menu: " + names.join(", ") + "); using the current model" };
    }
    // Already ticked (aria-checked / data-checked): close the menu and leave everything as it is.
    const chosen = choices.nth(target);
    if ((await chosen.getAttribute("aria-checked")) === "true" || (await chosen.getAttribute("data-checked")) !== null) {
      await page.keyboard.press("Escape");
      return { active: (await currentModel(page)) || names[target], changed: false, note: null };
    }
    await chosen.click({ timeout: 5000 });
    await page.waitForTimeout(800);
    const after = await currentModel(page);
    return { active: after || names[target], changed: true, note: !after || modelMatches(requested, after) ? null : "asked for '" + requested + "' but the active model is '" + after + "'" };
  } catch (e) {
    try { await page.keyboard.press("Escape"); } catch { /* ignore */ }
    return { active: await currentModel(page), changed: false, note: "could not change model (" + e.message.split("\n")[0] + "); using the current model" };
  }
}

export async function countResponses(page) {
  return page.locator(SEL.response).count();
}

async function readLatestResponse(page) {
  const nodes = page.locator(SEL.response);
  const n = await nodes.count();
  if (!n) return null;
  const node = nodes.nth(n - 1);
  // Prefer the confirmed reply body; the whole reply element also holds the hidden "Grok" turn heading.
  let target = node;
  for (const s of [SEL.responseBody, SEL.responseText]) {
    const body = node.locator(s).first();
    if (await body.count()) { target = body; break; }
  }
  const md = await target.evaluate(htmlToMarkdown);
  const done = (await node.locator(SEL.responseDone).count()) > 0;
  return { markdown: cleanMarkdown(md), done };
}

// True when the page is the grok.com home with an empty conversation (safe to reuse as-is).
export async function isFreshHome(page) {
  try {
    const u = new URL(page.url());
    if (u.origin + u.pathname !== GROK_URL) return false;
    return (await countResponses(page)) === 0 && !!(await firstVisible(page, SEL.composer));
  } catch { return false; }
}

export async function sendPrompt(page, prompt) {
  const composer = await firstVisible(page, SEL.composer, 15000);
  if (!composer) {
    const v = await pageVerdict(page, { stalled: true });
    if (v.status === "relogin_required") throw new ReloginRequiredError(v.reason);
    throw new Error("Could not find the Grok prompt box. The page layout may have changed; retry with --headed to look.");
  }
  await composer.click();
  // insertText keeps newlines without sending the prompt early.
  await page.keyboard.insertText(prompt);
  await page.waitForTimeout(400);
  const send = await firstVisible(page, SEL.send, 5000);
  let clicked = false;
  if (send) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && ((await send.getAttribute("aria-disabled")) === "true" || !(await send.isEnabled()))) await page.waitForTimeout(250);
    try { await send.click({ timeout: 10000 }); clicked = true; } catch { clicked = false; }
  }
  if (!clicked) await page.keyboard.press("Enter");
}

// Wait until a new response exists, the stop button is gone and the text is stable.
// Throws ReloginRequiredError if a sign-in page or Cloudflare challenge gets in the way.
export async function waitForReply(page, beforeCount, timeoutMs) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  let last = null;
  let stableSince = null;
  let sawStop = false;
  let lastFullCheck = Date.now();
  let stalledChecked = false;
  while (Date.now() < deadline) {
    const url = page.url();
    if (isSignInUrl(url)) throw new ReloginRequiredError(REASON_SIGNED_OUT);
    if (isCloudflareUrl(url)) throw new ReloginRequiredError(REASON_CLOUDFLARE);
    const stopVisible = !!(await firstVisible(page, SEL.stop));
    if (stopVisible) sawStop = true;
    const count = await countResponses(page);
    if (count > beforeCount) {
      const latest = await readLatestResponse(page);
      const text = latest ? latest.markdown : "";
      if (text && text === last) {
        if (stableSince === null) stableSince = Date.now();
      } else {
        stableSince = text ? Date.now() : null;
        last = text;
      }
      const stableMs = stableSince === null ? 0 : Date.now() - stableSince;
      const finished = !stopVisible && text && ((latest.done && stableMs >= 1000) || stableMs >= (sawStop ? 2000 : 4000));
      if (finished) return text;
    } else if (!stalledChecked && !sawStop && Date.now() - started >= NO_REPLY_CHECK_MS) {
      // Nothing came back at all: a Turnstile overlay or login wall may be blocking the submit.
      stalledChecked = true;
      const v = await pageVerdict(page, { stalled: true });
      if (v.status === "relogin_required") throw new ReloginRequiredError(v.reason);
    }
    if (!last && Date.now() - lastFullCheck >= 3000) {
      lastFullCheck = Date.now();
      const v = await pageVerdict(page);
      if (v.status === "relogin_required") {
        // Confirm once so a transient frame does not fail the prompt.
        await page.waitForTimeout(1500);
        const again = await pageVerdict(page);
        if (again.status === "relogin_required") throw new ReloginRequiredError(again.reason);
      }
    }
    await page.waitForTimeout(500);
  }
  if (!last) {
    const v = await pageVerdict(page, { stalled: true });
    if (v.status === "relogin_required") throw new ReloginRequiredError(v.reason);
  }
  throw new TimeoutError("Timed out waiting for the Grok reply" + (last ? " (partial reply received)" : ""));
}
