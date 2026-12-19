// Page interactions with gemini.google.com.
// Selectors follow the Gemini web UI as used by recent open-source drivers (Dec 2026);
// each step tries several selectors and falls back gracefully.
import { htmlToMarkdown, cleanMarkdown } from "./markdown.js";
import { isGoogleSignInUrl, NOT_SIGNED_IN, GEMINI_URL } from "./browser.js";

export const SEL = {
  // Consumer gemini.google.com selectors first, then the Workspace "enterprise" Gemini UI
  // (enterprise.gemini.google.com) that Business accounts are redirected to.
  composer: ['[aria-label="Enter a prompt for Gemini"]', 'rich-textarea div.ql-editor[contenteditable="true"]', 'div.ql-editor[contenteditable="true"]', 'app-composer div.composer-ce-input[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]'],
  // Never use a bare [aria-label*="Send"]: on the enterprise UI it matches the "Send feedback" button.
  send: ['button[aria-label="Send message"]', 'button.send-button', 'app-composer button.composer-send-btn[aria-label="Submit"]', 'app-composer button[ai-element-send][aria-label="Submit"]', 'button[aria-label="Send" i]'],
  stop: ['button[aria-label="Stop response"]', 'button[aria-label*="Stop" i]', 'button.stop', 'button.composer-send-btn--stop'],
  response: "model-response, app-chat-turns-agent",
  responseText: ".markdown, message-content, .model-response-text, ai-element-markdown",
  responseDone: "message-actions, app-chat-turns-response-footer",
  modeButton: ['button[aria-label^="Open mode picker"]', '[data-test-id="bard-mode-menu-button"]', 'button.input-area-switch', 'button[aria-label^="Switch model"]'],
  modeChoice: ['[data-test-id="gem-mode-menu"] [role="menuitemradio"]', '.cdk-overlay-container [role="menuitemradio"]', '.cdk-overlay-container [role="menuitem"]'],
  uploadTools: ['button[aria-label="Upload and tools"]', 'button[aria-label="Add to this task"]', 'button[aria-label*="upload" i]', 'button[aria-label*="Add files" i]'],
  fileInput: 'input[type="file"]',
  signedOut: ['a[href*="accounts.google.com/ServiceLogin"]', 'a:has-text("Sign in")', 'button:has-text("Sign in")'],
};

export class NotSignedInError extends Error { constructor() { super(NOT_SIGNED_IN); this.code = 3; } }
export class TimeoutError extends Error { constructor(m) { super(m); this.code = 4; } }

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

// Google cookie consent (consent.google.com or an overlay) blocks clicks until answered.
// Choose "Reject all" so no optional cookies are accepted on Tom's behalf.
export async function dismissPopups(page) {
  try {
    const onConsent = /(^|\.)consent\.google\./.test(new URL(page.url()).hostname);
    const reject = page.locator('button:has-text("Reject all")').first();
    if ((onConsent || (await page.locator('.cdk-overlay-backdrop-showing').count()) > 0) && (await reject.isVisible())) {
      await reject.click({ timeout: 5000 });
      await page.waitForLoadState("domcontentloaded").catch(() => {});
      await page.waitForTimeout(1500);
      if (!page.url().startsWith("https://gemini.google.com/")) {
        await page.goto("https://gemini.google.com/app", { waitUntil: "domcontentloaded", timeout: 60000 });
      }
    }
  } catch { /* ignore */ }
  for (const s of ['button:has-text("Got it")', 'button:has-text("No thanks")', 'button:has-text("Not now")', 'button:has-text("Dismiss")']) {
    try { const b = page.locator(s).first(); if (await b.isVisible()) await b.click({ timeout: 2000 }); } catch { /* ignore */ }
  }
}

// Returns "signed-in", "signed-out" or "unknown".
export async function signInState(page, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isGoogleSignInUrl(page.url())) return "signed-out";
    if (await firstVisible(page, SEL.composer)) {
      if (await firstVisible(page, SEL.signedOut)) return "signed-out";
      return "signed-in";
    }
    if (await firstVisible(page, SEL.signedOut)) return "signed-out";
    await page.waitForTimeout(500);
  }
  return "unknown";
}

export async function currentMode(page) {
  const b = await firstVisible(page, SEL.modeButton);
  if (!b) return null;
  try {
    const label = (await b.getAttribute("aria-label")) || "";
    const m = /(?:currently|switch model:)\s+(.+)$/i.exec(label);
    const text = (await b.innerText()).trim().split("\n")[0].trim();
    return (text || (m ? m[1].trim() : "")) || null;
  } catch { return null; }
}

// Each requested mode lists label patterns in priority order. Consumer labels (Fast,
// Thinking, Pro) come first; the enterprise (Workspace) picker offers Auto, Gemini 4 Neon,
// Gemini 4 Hydrogen and Gemini 4 Carbon, so fast->Hydrogen, thinking->Neon, pro->Carbon.
const MODE_PATTERNS = {
  fast: [/\bfast\b/i, /\bhydrogen\b/i],
  thinking: [/\bthinking\b/i, /\bneon\b/i],
  pro: [/\bpro\b/i, /\bcarbon\b/i],
  auto: [/^auto\b/i],
  neon: [/\bneon\b/i],
  hydrogen: [/\bhydrogen\b/i],
  carbon: [/\bcarbon\b/i],
};

export function modeMatches(requested, label) {
  if (!requested || !label || !MODE_PATTERNS[requested]) return false;
  return MODE_PATTERNS[requested].some((p) => p.test(label));
}

// Try to select the requested mode. Never throws; reports what happened.
export async function selectMode(page, requested) {
  const before = await currentMode(page);
  if (!requested) return { active: before, changed: false, note: null };
  if (modeMatches(requested, before)) return { active: before, changed: false, note: null };
  const btn = await firstVisible(page, SEL.modeButton);
  if (!btn) return { active: before, changed: false, note: "mode picker not found; using the current mode" };
  try {
    await btn.click({ timeout: 5000 });
    await page.waitForTimeout(600);
    let choices = null;
    for (const s of SEL.modeChoice) {
      const loc = page.locator(s);
      if (await loc.count()) { choices = loc; break; }
    }
    if (!choices) {
      await page.keyboard.press("Escape");
      return { active: await currentMode(page), changed: false, note: "mode menu did not open; using the current mode" };
    }
    const n = await choices.count();
    const names = [];
    const entries = [];
    let target = -1;
    for (let i = 0; i < n; i++) {
      const c = choices.nth(i);
      const nameNode = c.locator("gem-menu-item-content span").first();
      let name = (await nameNode.count()) ? (await nameNode.innerText()).trim() : (await c.innerText()).trim().split("\n")[0].trim();
      names.push(name);
      const locked = (await c.locator('mat-icon[fonticon="lock"]').count()) > 0 || (await c.getAttribute("aria-disabled")) === "true";
      if (!locked) entries.push({ i, name });
    }
    // Honour pattern priority: e.g. "fast" prefers a "Fast" entry over "Hydrogen".
    for (const p of MODE_PATTERNS[requested] || []) {
      const hit = entries.find((e) => p.test(e.name));
      if (hit) { target = hit.i; break; }
    }
    if (target < 0) {
      await page.keyboard.press("Escape");
      return { active: await currentMode(page), changed: false, note: "mode '" + requested + "' not offered (menu: " + names.join(", ") + "); using the current mode" };
    }
    await choices.nth(target).click({ timeout: 5000 });
    await page.waitForTimeout(800);
    const after = await currentMode(page);
    return { active: after, changed: true, note: modeMatches(requested, after) ? null : "asked for '" + requested + "' but the active mode is '" + after + "'" };
  } catch (e) {
    try { await page.keyboard.press("Escape"); } catch { /* ignore */ }
    return { active: await currentMode(page), changed: false, note: "could not change mode (" + e.message.split("\n")[0] + "); using the current mode" };
  }
}

export async function attachFiles(page, files) {
  for (const f of files) {
    let input = page.locator(SEL.fileInput).first();
    if (!(await input.count())) {
      const tools = await firstVisible(page, SEL.uploadTools);
      if (tools) { await tools.click({ timeout: 5000 }); await page.waitForTimeout(600); }
      input = page.locator(SEL.fileInput).first();
    }
    if (await input.count()) {
      await input.setInputFiles(f);
    } else {
      const item = page.locator('.cdk-overlay-container :text-matches("Upload files|Upload file", "i")').first();
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 8000 }),
        item.click({ timeout: 5000 }),
      ]);
      await chooser.setFiles(f);
    }
    await page.waitForTimeout(1500);
    try { await page.keyboard.press("Escape"); } catch { /* ignore */ }
  }
  if (files.length) {
    // Wait for the send button to become enabled once uploads finish (best effort).
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const send = await firstVisible(page, SEL.send);
      if (send && (await send.getAttribute("aria-disabled")) !== "true" && (await send.isEnabled())) break;
      await page.waitForTimeout(500);
    }
  }
}

async function responseCount(page) {
  return page.locator(SEL.response).count();
}

async function readResponses(page) {
  const nodes = page.locator(SEL.response);
  const n = await nodes.count();
  const out = [];
  for (let i = 0; i < n; i++) {
    const node = nodes.nth(i);
    const body = node.locator(SEL.responseText).first();
    const target = (await body.count()) ? body : node;
    const md = await target.evaluate(htmlToMarkdown);
    const done = (await node.locator(SEL.responseDone).count()) > 0;
    out.push({ markdown: cleanMarkdown(md), done });
  }
  return out;
}

// Empty the prompt box and confirm it is empty, so text left over from an earlier
// (failed or abandoned) prompt is never sent along with the next one.
export async function clearComposer(page, composer) {
  const text = async () => ((await composer.innerText()) || "").trim();
  for (let attempt = 0; attempt < 2; attempt++) {
    await composer.click();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.press("Backspace");
    await page.waitForTimeout(150);
    if ((await text()) === "") return;
  }
  throw new Error("Could not clear the Gemini prompt box; refusing to send on top of leftover text.");
}

// onSubmit, when given, is called just before the prompt is actually submitted (send
// click or Enter). Anything thrown before that point happened with nothing sent.
export async function sendPrompt(page, prompt, onSubmit) {
  const composer = await firstVisible(page, SEL.composer, 15000);
  if (!composer) throw new Error("Could not find the Gemini prompt box. The page layout may have changed; retry with --headed to look.");
  await clearComposer(page, composer);
  // insertText keeps newlines without sending the prompt early.
  await page.keyboard.insertText(prompt);
  await page.waitForTimeout(400);
  const send = await firstVisible(page, SEL.send, 5000);
  let clicked = false;
  if (send) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && ((await send.getAttribute("aria-disabled")) === "true" || !(await send.isEnabled()))) await page.waitForTimeout(250);
  }
  if (onSubmit) onSubmit();
  if (send) {
    try { await send.click({ timeout: 10000 }); clicked = true; } catch { clicked = false; }
  }
  if (!clicked) await page.keyboard.press("Enter");
}

// Wait until a new response exists, the stop button is gone and the text is stable.
export async function waitForReply(page, beforeCount, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let stableSince = null;
  let sawStop = false;
  while (Date.now() < deadline) {
    if (isGoogleSignInUrl(page.url())) throw new NotSignedInError();
    const stopVisible = !!(await firstVisible(page, SEL.stop));
    if (stopVisible) sawStop = true;
    const count = await responseCount(page);
    if (count > beforeCount) {
      const replies = await readResponses(page);
      const latest = replies[replies.length - 1];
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
    }
    await page.waitForTimeout(500);
  }
  throw new TimeoutError("Timed out waiting for the Gemini reply" + (last ? " (partial reply received)" : ""));
}

export async function countResponses(page) { return responseCount(page); }

// Enterprise Gemini keeps earlier tasks in the sidebar; start each daemon prompt from a
// clean "New task" page so no earlier prompt or reply is in context.
export async function startFreshChat(page, homeUrl) {
  const turns = async () => (await page.locator(SEL.response).count()) + (await page.locator("user-query, app-chat-turns-user").count());
  const onSession = () => /\/sessions\//.test(page.url()) || /\/app\/[0-9a-f]{8,}/.test(page.url());
  if (!onSession() && (await turns()) === 0 && (await firstVisible(page, SEL.composer))) return "already-fresh";
  const neu = page.locator('a[aria-label="New task"], a[aria-label="New chat"], button[aria-label="New chat"]').first();
  let how = "new-click";
  try {
    if (await neu.isVisible()) await neu.click({ timeout: 5000 });
    else throw new Error("no New button");
    await page.waitForURL((u) => !/\/sessions\//.test(u.toString()), { timeout: 10000 }).catch(() => {});
  } catch {
    how = "goto";
  }
  if (how === "goto" || onSession() || (await turns()) > 0) {
    how = "goto";
    await page.goto(homeUrl || GEMINI_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
  }
  const composer = await firstVisible(page, SEL.composer, 30000);
  if (!composer) throw new Error("Gemini did not show a fresh prompt box after starting a new chat.");
  if ((await turns()) > 0) {
    await page.goto(homeUrl || GEMINI_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    await firstVisible(page, SEL.composer, 30000);
    if ((await turns()) > 0) throw new Error("Could not start a fresh Gemini chat; refusing to reuse an earlier conversation.");
    how = "goto";
  }
  return how;
}

