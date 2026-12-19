import { test } from "node:test";
import assert from "node:assert/strict";
import { htmlToMarkdown, cleanMarkdown } from "../src/markdown.js";
import { SEL } from "../src/selectors.js";

// htmlToMarkdown normally runs in the browser, but it only uses a small part of the DOM API,
// so these tests feed it a minimal fake DOM (no browser, no extra dependency).
function txt(value) {
  return { nodeType: 3, nodeValue: value, textContent: value };
}

function el(tag, attrs = {}, ...kids) {
  const childNodes = kids.map((k) => (typeof k === "string" ? txt(k) : k));
  const classes = String(attrs.class || "").split(/\s+/).filter(Boolean);
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    childNodes,
    className: attrs.class || "",
    classList: { contains: (c) => classes.includes(c) },
    get children() { return childNodes.filter((c) => c.nodeType === 1); },
    get textContent() { return childNodes.map((c) => c.textContent).join(""); },
    getAttribute: (n) => (n in attrs ? attrs[n] : null),
    hasAttribute: (n) => n in attrs,
    closest: () => null,
    // Only plain tag selectors ("code", "tr", "th,td") are supported; anything else finds nothing.
    querySelectorAll(sel) {
      const tags = sel.split(",").map((s) => s.trim().toUpperCase());
      const out = [];
      const visit = (n) => { for (const c of n.children) { if (tags.includes(c.tagName)) out.push(c); visit(c); } };
      visit(node);
      return out;
    },
    querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
  };
  return node;
}

const md = (root) => cleanMarkdown(htmlToMarkdown(root));

// Shape of a live grok.com assistant turn (19 Dec 2026).
function assistantTurn(...body) {
  return el("div", { role: "article", "data-testid": "assistant-message", "aria-labelledby": "turn-heading-1" },
    el("h2", { id: "turn-heading-1", "data-no-copy": "true", class: "grok-10l6tqk grok-uxw1ft" }, "Grok"),
    el("div", { "data-response-markdown": "true" }, el("div", { "data-streamdown-chat-markdown": "" }, ...body)));
}

test("model choice selectors include menuitemcheckbox scoped to the model menu", () => {
  const boxes = SEL.modelChoice.filter((s) => s.includes('[role="menuitemcheckbox"]'));
  assert.ok(boxes.length >= 1);
  assert.ok(SEL.modelChoice.includes('[role="menu"][aria-labelledby="model-select-trigger"] [role="menuitemcheckbox"]'));
  // Never an unscoped checkbox selector: other checkbox menus must not be picked up.
  for (const s of boxes) assert.match(s, /^\[role="menu"\]\[aria-label(ledby)?="[^"]+"( i)?\] \[role="menuitemcheckbox"\]$/);
  // The earlier fallbacks are kept.
  for (const s of ['[role="menu"] [role="menuitemradio"]', '[role="menu"] [role="menuitem"]', '[role="listbox"] [role="option"]']) {
    assert.ok(SEL.modelChoice.includes(s), s);
  }
  assert.ok(SEL.modelButton.includes("#model-select-trigger"));
});

test("reply selectors cover the live assistant message and its markdown body", () => {
  assert.ok(SEL.response.includes('[data-testid="assistant-message"]'));
  assert.equal(SEL.responseBody, '[data-response-markdown="true"]');
});

test("the data-no-copy 'Grok' turn heading is dropped from a whole assistant turn", () => {
  assert.equal(md(assistantTurn(el("p", {}, "GROK_WEB_OK"))), "GROK_WEB_OK");
});

test("the 'You' turn heading is dropped too", () => {
  const turn = el("div", { "data-testid": "user-message" }, el("h2", { "data-no-copy": "true" }, "You"), el("p", {}, "hello"));
  assert.equal(md(turn), "hello");
});

test("sr-only elements are dropped", () => {
  const root = el("div", {}, el("h2", { class: "sr-only" }, "Grok"), el("span", { class: "sr-only" }, "hidden hint"), el("p", {}, "visible"));
  assert.equal(md(root), "visible");
});

test("real headings in the reply are kept", () => {
  const root = assistantTurn(el("h2", {}, "Summary"), el("p", {}, "Text with ", el("strong", {}, "bold"), " and ", el("code", {}, "x = 1"), "."));
  assert.equal(md(root), "## Summary\n\nText with **bold** and `x = 1`.");
});

test("code blocks, lists and tables still convert", () => {
  const root = assistantTurn(
    el("pre", {}, el("code", { class: "language-js" }, "const a = 1;\nconsole.log(a);\n")),
    el("ul", {}, el("li", {}, "one"), el("li", {}, "two", el("ol", {}, el("li", {}, "nested")))),
    el("ol", { start: "3" }, el("li", {}, "three"), el("li", {}, "four")),
    el("table", {},
      el("thead", {}, el("tr", {}, el("th", {}, "Name"), el("th", {}, "Value"))),
      el("tbody", {}, el("tr", {}, el("td", {}, "a|b"), el("td", {}, "1")))),
  );
  assert.equal(md(root), [
    "```js",
    "const a = 1;",
    "console.log(a);",
    "```",
    "",
    "- one",
    "- two",
    "    1. nested",
    "",
    "3. three",
    "4. four",
    "",
    "| Name | Value |",
    "| --- | --- |",
    "| a\\|b | 1 |",
  ].join("\n"));
});

// grok.com code block: a header row with the language name and a copy button, then <pre><code>
// without a language- class.
function codeBlock(label, code, ...controls) {
  return el("div", { class: "relative not-prose" },
    el("div", { class: "flex items-center justify-between" }, el("span", { class: "font-mono text-xs" }, label), ...controls),
    el("div", { class: "overflow-x-auto" }, el("pre", {}, el("code", {}, code))));
}

test("a code block header label becomes the lowercase fence language and is not printed", () => {
  const root = assistantTurn(
    el("p", {}, "Here it is:"),
    codeBlock("Python", "print('hi')\n", el("button", {}, "Copy")),
    el("p", {}, "Done."));
  assert.equal(md(root), ["Here it is:", "", "```python", "print('hi')", "```", "", "Done."].join("\n"));
});

test("a reply that is only a code block, and one with a non-button copy control", () => {
  assert.equal(md(assistantTurn(codeBlock("Python", "x = 1"))), "```python\nx = 1\n```");
  assert.equal(md(assistantTurn(codeBlock("C++", "int x;", el("div", { role: "button" }, el("span", {}, "Copy"))))), "```c++\nint x;\n```");
});

test("each of several code blocks gets its own language", () => {
  const root = assistantTurn(codeBlock("Python", "a = 1"), el("p", {}, "and"), codeBlock("Bash", "ls -la"));
  assert.equal(md(root), ["```python", "a = 1", "```", "", "and", "", "```bash", "ls -la", "```"].join("\n"));
});

test("a language- class wins, and the header label is still dropped", () => {
  const root = assistantTurn(el("div", {}, el("div", {}, el("span", {}, "JavaScript")), el("pre", {}, el("code", { class: "language-js" }, "let a;"))));
  assert.equal(md(root), "```js\nlet a;\n```");
});

test("ordinary text before a code block is never taken for a language label", () => {
  // A one-word paragraph, loose text in the wrapper, and a multi-word header all stay as they are.
  assert.equal(md(assistantTurn(el("p", {}, "Python"), el("pre", {}, el("code", {}, "x = 1")))), "Python\n\n```\nx = 1\n```");
  assert.equal(md(assistantTurn(el("div", {}, "Example", el("pre", {}, el("code", {}, "x = 1"))))), "Example\n\n```\nx = 1\n```");
  assert.equal(md(assistantTurn(codeBlock("Plain text", "x = 1"))), "Plain text\n\n```\nx = 1\n```");
  assert.equal(md(assistantTurn(el("div", {}, el("span", {}, "Output"), el("span", {}, "Python"), el("pre", {}, el("code", {}, "x"))))), "OutputPython\n\n```\nx\n```");
});

test("cleanMarkdown trims, collapses blank lines and normalises nbsp", () => {
  assert.equal(cleanMarkdown("\n\n## Grok \n\n\n\nA  \nB\t\n\n"), "## Grok\n\nA\nB");
  assert.equal(cleanMarkdown(null), "");
});
