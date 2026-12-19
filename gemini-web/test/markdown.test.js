import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { htmlToMarkdown, cleanMarkdown, pickNewReply } from "../src/markdown.js";
import { modeMatches } from "../src/gemini.js";

let browser, page;
before(async () => {
  try { browser = await chromium.launch({ channel: "chrome", headless: true }); }
  catch { browser = await chromium.launch({ headless: true }); }
  page = await browser.newPage();
});
after(async () => { await browser?.close(); });

async function md(html) {
  await page.setContent('<model-response><message-content><div class="markdown" id="r">' + html + "</div></message-content></model-response>");
  return cleanMarkdown(await page.locator("#r").evaluate(htmlToMarkdown));
}

test("paragraphs, bold, italic, inline code, links", async () => {
  const out = await md('<p>Hello <b>bold</b> and <i>italic</i> and <code>x = 1</code>.</p><p>See <a href="https://example.com">example</a>.</p>');
  assert.equal(out, "Hello **bold** and *italic* and `x = 1`.\n\nSee [example](https://example.com).");
});

test("headings and lists, including nested", async () => {
  const out = await md('<h2>Title</h2><ul><li>one</li><li>two<ul><li>nested</li></ul></li></ul><ol><li>first</li><li>second</li></ol>');
  assert.equal(out, "## Title\n\n- one\n- two\n    - nested\n\n1. first\n2. second");
});

test("code block keeps language and content", async () => {
  const out = await md('<code-block><div class="code-block-decoration"><span>Python</span><button>Copy</button></div><pre><code class="language-python">def f():\n    return 1\n</code></pre></code-block>');
  assert.equal(out, "```python\ndef f():\n    return 1\n```");
});

test("tables", async () => {
  const out = await md('<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>');
  assert.equal(out, "| A | B |\n| --- | --- |\n| 1 | 2 |");
});

test("screen-reader only and buttons are dropped; 'Gemini said' prefix removed", async () => {
  const out = await md('<span class="cdk-visually-hidden">Gemini said</span><p>Answer</p><button>Copy</button>');
  assert.equal(out, "Answer");
  assert.equal(cleanMarkdown("Gemini said\nHi"), "Hi");
});

test("pickNewReply", () => {
  assert.equal(pickNewReply(0, []), null);
  assert.equal(pickNewReply(1, ["a"]), null);
  assert.equal(pickNewReply(1, ["a", "b"]), "b");
});

test("modeMatches", () => {
  assert.equal(modeMatches("pro", "Pro"), true);
  assert.equal(modeMatches("fast", "Fast"), true);
  assert.equal(modeMatches("thinking", "Thinking"), true);
  assert.equal(modeMatches("pro", "Fast"), false);
  assert.equal(modeMatches(null, "Pro"), false);
});
