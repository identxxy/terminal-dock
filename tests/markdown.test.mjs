import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { linkTarget, renderInline, renderMarkdown } = require("../public/modules/markdown.js");

test("blocks: headings, paragraphs, fences, rules, quotes", () => {
  assert.equal(renderMarkdown("## 结论\n第一行\n第二行\n\n下一段"), "<h3>结论</h3><p>第一行<br>第二行</p><p>下一段</p>");
  assert.equal(renderMarkdown("```js\nif (a < b) {\n  **x**\n}\n```"), '<pre class="md-code" data-lang="js"><code>if (a &lt; b) {\n  **x**\n}</code></pre>');
  assert.equal(renderMarkdown("```\nopen"), '<pre class="md-code"><code>open</code></pre>');
  assert.equal(renderMarkdown("---\n> a\n> - b"), "<hr><blockquote><p>a</p><ul><li>b</li></ul></blockquote>");
});

test("lists nest, continue and number", () => {
  assert.equal(renderMarkdown("- a\n  - b\n  - c\n- d"), "<ul><li>a<ul><li>b</li><li>c</li></ul></li><li>d</li></ul>");
  assert.equal(renderMarkdown("1. a\n   more\n2. b"), "<ol><li>a<br>more</li><li>b</li></ol>");
  assert.equal(renderMarkdown("3. a\n\n4. b"), '<ol start="3"><li><p>a</p></li><li><p>b</p></li></ol>');
  assert.equal(renderMarkdown("1. a\n   ```\n   x\n   ```\n2. b"), '<ol><li>a<pre class="md-code"><code>x</code></pre></li><li>b</li></ol>');
  assert.equal(renderMarkdown("- [x] done\n\ntext"), '<ul><li><span class="md-task">☑</span> done</li></ul><p>text</p>');
});

test("tables keep pipes inside code and align", () => {
  assert.equal(
    renderMarkdown("| a | b |\n|---|--:|\n| `x|y` | 1 |\n| z |"),
    '<div class="md-table"><table><thead><tr><th>a</th><th style="text-align:right">b</th></tr></thead><tbody>'
      + '<tr><td><code>x|y</code></td><td style="text-align:right">1</td></tr><tr><td>z</td><td style="text-align:right"></td></tr></tbody></table></div>'
  );
});

test("inline marks leave code, paths and snake_case alone", () => {
  assert.equal(renderInline("**重点**：`a**b**` 和 *斜体*"), "<strong>重点</strong>：<code>a**b**</code> 和 <em>斜体</em>");
  assert.equal(renderInline("my_var_name 2 * 3 * 4 __init__.py"), "my_var_name 2 * 3 * 4 __init__.py");
});

test("links go to web and file targets only", () => {
  assert.match(renderInline("[a.py](/w/a.py:12)"), /href="file:\/\/\/w\/a\.py" data-preview-url="file:\/\/\/w\/a\.py">a\.py<\/a>$/);
  assert.match(renderInline("看 https://x.example/a_b_c。"), /href="https:\/\/x\.example\/a_b_c"[^>]*>https:\/\/x\.example\/a_b_c<\/a>。$/);
  assert.equal(linkTarget("javascript:alert(1)"), "");
  assert.equal(linkTarget("//evil.example/x"), "");
  assert.equal(linkTarget("server/app.js:3"), "");
});

test("nothing in the text becomes markup", () => {
  const hostile = [
    "<img src=x onerror=alert(1)>", "[x](javascript:alert(1))", '[x](https://a.example/"onmouseover="alert(1))', "`<script>`",
    "```\"><script>\n<script>alert(1)</script>\n```", "| <b> | x |\n|---|---|\n| <i onclick=1> | y |", "# <svg onload=1>", "\u00000\u0000 `<b>`",
    '![<img src=x onerror=1>](https://a.example/x.png)', "https://a.example/<script>", "[<script>](/a/b)", "**<b onclick=1>**"
  ];
  for (const text of hostile) {
    const html = renderMarkdown(text);
    const tags = [...html.matchAll(/<\/?([a-z][a-z0-9]*)([^>]*)>/gi)];
    for (const [tag, name, attributes] of tags) {
      assert.match(name, /^(p|br|a|span|code|pre|h[1-6]|div|table|thead|tbody|tr|th|td|strong)$/, `${text} -> ${tag}`);
      assert.doesNotMatch(attributes.replace(/"[^"]*"/g, '""'), /\bon\w+\s*=/i, `${text} -> ${tag}`);
    }
    assert.doesNotMatch(html, /href="(?!https?:|file:)/, text);
  }
});
