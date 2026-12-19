// One prompt against an open Gemini page, shared by one-shot runs and the warm daemon.
import { GEMINI_URL } from "./browser.js";
import { signInState, dismissPopups, selectMode, attachFiles, sendPrompt, waitForReply, countResponses, startFreshChat, currentMode, NotSignedInError } from "./gemini.js";
import { readSessions, recordSession, isSessionUrl, sameSessionUrl } from "./sessions.js";

async function waitComposer(page) {
  const state = await signInState(page, 30000);
  if (state === "signed-out") throw new NotSignedInError();
  if (state === "unknown") throw new Error("Gemini did not finish loading (prompt box not found). Retry, or use --headed to see the page.");
}

async function gotoSession(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  await waitComposer(page);
  // Give the transcript a moment to render earlier turns before counting them.
  await page.waitForTimeout(800);
}

// opts: { model, files, timeoutSec, warm, homeUrl, continueSession, session, state }
// state: optional object; state.submitted is set to true once the prompt is being submitted,
// so the caller knows that a later failure must not lead to the prompt being run again.
// warm: running on the daemon's reusable tab. mode (when not warm): fresh page via goto.
// Session targeting (warm tab):
//   default          -> fresh task
//   continueSession  -> stay on the current session; if on home, open lastSessionUrl; else fresh
//   session: name    -> open the saved URL for name (stay if already there); if unknown, fresh task
export async function runPromptOnPage(page, prompt, opts) {
  let how = null;
  let targetName = null;
  const store = readSessions();
  if (opts.warm) {
    if (opts.session) {
      targetName = opts.session;
      const saved = store.sessions[opts.session];
      if (saved && saved.url) {
        if (sameSessionUrl(page.url(), saved.url)) how = "stay";
        else { await gotoSession(page, saved.url); how = "open-saved"; }
        if (!sameSessionUrl(page.url(), saved.url) && !isSessionUrl(page.url())) {
          throw new Error("Could not open saved session '" + opts.session + "' (" + saved.url + "). It may have been deleted.");
        }
      } else {
        how = "new:" + (await startFreshChat(page, opts.homeUrl));
      }
    } else if (opts.continueSession) {
      if (isSessionUrl(page.url())) how = "stay";
      else if (store.lastSessionUrl) {
        await gotoSession(page, store.lastSessionUrl);
        how = "open-last";
        targetName = store.lastSession || null;
      } else {
        how = "new:" + (await startFreshChat(page, opts.homeUrl));
      }
    } else {
      how = "new:" + (await startFreshChat(page, opts.homeUrl));
    }
  } else if (opts.session || opts.continueSession) {
    // One-shot (--no-daemon / --headed): no warm tab, so open the saved/last session URL directly.
    const saved = opts.session ? store.sessions[opts.session] : null;
    const url = opts.session ? (saved && saved.url) : store.lastSessionUrl;
    if (opts.session) targetName = opts.session;
    else targetName = store.lastSession || null;
    if (url) { await gotoSession(page, url); how = "open-saved"; }
    else { await page.goto(GEMINI_URL, { waitUntil: "domcontentloaded", timeout: 60000 }); how = "new"; }
  } else {
    await page.goto(GEMINI_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
  }
  await waitComposer(page);
  await dismissPopups(page);
  let requested = opts.model;
  const isFresh = !how || how.startsWith("new");
  if (!requested && opts.warm && isFresh) {
    // A warm tab keeps the model chosen by the previous request; a fresh browser starts on its default.
    const cur = (await currentMode(page)) || "";
    if (/\b(neon|hydrogen|carbon)\b/i.test(cur)) requested = "auto";
  }
  const mode = await selectMode(page, requested);
  if (opts.files && opts.files.length) await attachFiles(page, opts.files);
  // Count existing replies BEFORE sending so a continued session waits for the NEW turn only.
  const before = await countResponses(page);
  await sendPrompt(page, prompt, () => { if (opts.state) opts.state.submitted = true; });
  const response = await waitForReply(page, before, opts.timeoutSec * 1000);
  // Gemini moves to /sessions/<id> after the first reply of a new task; wait briefly for that.
  const deadline = Date.now() + 5000;
  while (!isSessionUrl(page.url()) && Date.now() < deadline) await page.waitForTimeout(200);
  const sessionUrl = isSessionUrl(page.url()) ? page.url() : null;
  // A continued unnamed session keeps the name it was last recorded under.
  if (!targetName && opts.continueSession && sessionUrl && sameSessionUrl(sessionUrl, store.lastSessionUrl)) targetName = store.lastSession || null;
  if (!targetName && opts.continueSession && sessionUrl) {
    for (const [n, s] of Object.entries(store.sessions)) if (sameSessionUrl(sessionUrl, s.url)) { targetName = n; break; }
  }
  if (sessionUrl) {
    try { recordSession({ url: sessionUrl, name: targetName, model: mode.active || opts.model || null }); }
    catch { /* sessions file is best effort */ }
  }
  return { response, mode, how, sessionUrl, session: targetName, beforeCount: before };
}
