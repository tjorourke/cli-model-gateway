// One prompt against an open grok.com page, shared by one-shot runs and the warm daemon.
import { GROK_URL } from "./selectors.js";
import { waitReady, dismissPopups, selectModel, sendPrompt, waitForReply, countResponses, isFreshHome } from "./grok.js";

// opts: { model, timeoutSec, warm }
// Every prompt starts a fresh conversation: the warm tab is reused only when it is already
// on an empty grok.com home page, otherwise it is navigated there.
export async function runPromptOnPage(page, prompt, opts) {
  if (!(opts.warm && (await isFreshHome(page)))) {
    await page.goto(GROK_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
  }
  await waitReady(page, 30000);
  await dismissPopups(page);
  const model = await selectModel(page, opts.model);
  const before = await countResponses(page);
  await sendPrompt(page, prompt);
  const response = await waitForReply(page, before, opts.timeoutSec * 1000);
  return { response, model };
}
