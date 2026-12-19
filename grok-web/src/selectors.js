// Every grok.com selector lives here. Each list is tried in order and callers fall back
// gracefully. Entries marked VERIFIED were confirmed on live grok.com on 19 Dec 2026; the rest
// are still UNVERIFIED: inspect the page with --headed and correct anything that fails.

export const GROK_URL = "https://grok.com/";

export const SEL = {
  // UNVERIFIED against live grok.com
  composer: [
    'textarea[aria-label*="Ask Grok" i]',
    'div.ProseMirror[contenteditable="true"]',
    'form div[contenteditable="true"]',
    'div[contenteditable="true"][role="textbox"]',
    "form textarea",
    "textarea",
  ],
  // UNVERIFIED against live grok.com
  send: [
    'button[type="submit"][aria-label="Submit"]',
    'button[aria-label="Submit"]',
    'button[aria-label="Send message" i]',
    'button[aria-label="Send" i]',
    'form button[type="submit"]',
  ],
  // UNVERIFIED against live grok.com
  stop: ['button[aria-label="Stop model response" i]', 'button[aria-label*="Stop" i]'],
  // One element per assistant reply.
  // VERIFIED live (19 Dec 2026): <div role="article" data-testid="assistant-message">. It also holds
  // a visually hidden <h2 data-no-copy="true">Grok</h2> turn label, so never read its text directly.
  // The other two alternatives are UNVERIFIED fallbacks.
  response: 'div[id^="response-"].items-start, [data-testid="assistant-message"], [data-message-author-role="assistant"]',
  // VERIFIED live (19 Dec 2026): the reply body inside a reply; preferred over responseText.
  responseBody: '[data-response-markdown="true"]',
  // UNVERIFIED against live grok.com: fallbacks for the rendered text inside a reply
  responseText: ".response-content-markdown, .message-bubble, .markdown, .prose",
  // UNVERIFIED against live grok.com: action row that appears once a reply has finished
  responseDone: 'button[aria-label="Regenerate" i], button[aria-label="Copy" i], button[aria-label*="Like" i]',
  // VERIFIED live (19 Dec 2026): <button id="model-select-trigger" aria-label="Model: Fast"
  // aria-haspopup="menu">Fast</button>. The other entries are UNVERIFIED fallbacks.
  modelButton: [
    'button[aria-label="Model select" i]',
    "#model-select-trigger",
    'button[data-testid="model-selector"]',
    'button[aria-haspopup="menu"][aria-label*="model" i]',
  ],
  // VERIFIED live (19 Dec 2026): the items are <div role="menuitemcheckbox" aria-checked="true|false">
  // (Auto / Fast / Expert / Heavy / Build) inside <div role="menu" aria-label="Model"
  // aria-labelledby="model-select-trigger">. The checkbox selectors are scoped to the model menu so
  // other checkbox menus are not picked up. The last three entries are UNVERIFIED fallbacks.
  modelChoice: [
    '[role="menu"][aria-labelledby="model-select-trigger"] [role="menuitemcheckbox"]',
    '[role="menu"][aria-label="Model" i] [role="menuitemcheckbox"]',
    '[role="menu"] [role="menuitemradio"]',
    '[role="menu"] [role="menuitem"]',
    '[role="listbox"] [role="option"]',
  ],
  // UNVERIFIED against live grok.com: a visible sign-in control means signed out
  loginPrompt: [
    'a[href*="/sign-in"]',
    'a[href*="accounts.x.ai"]',
    'button:has-text("Sign in")',
    'a:has-text("Sign in")',
    'button:has-text("Log in")',
  ],
  // UNVERIFIED against live grok.com
  popupDismiss: ['button:has-text("Got it")', 'button:has-text("No thanks")', 'button:has-text("Not now")', 'button:has-text("Maybe later")', 'button:has-text("Dismiss")'],
};
