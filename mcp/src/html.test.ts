import { describe, expect, it } from "vitest";
import { parse } from "./html.js";
import { htmlToMarkdown } from "./fetch-page.js";

describe("html layer", () => {
  it("exposes elements, text and attributes", () => {
    const root = parse(`<html><body><div class="a b" id="x"><p>文本 &amp; 实体</p></div></body></html>`);
    const div = root.querySelector(".a");
    expect(div?.tagName).toBe("div");
    expect(div?.getAttribute("id")).toBe("x");
    expect(div?.getAttribute("missing")).toBeUndefined();
    expect(div?.text).toBe("文本 & 实体");
    expect(root.querySelector("#x")).toBeNull();
  });

  it("matches a tag, a class and a selector list, over descendants only", () => {
    const root = parse(`<html><body><table><tr><th>A</th><td>B</td></tr></table></body></html>`);
    const table = root.querySelector("table")!;
    expect(table.querySelectorAll("tr")).toHaveLength(1);
    expect(table.querySelectorAll("th,td").map((cell) => cell.text)).toEqual(["A", "B"]);
    expect(table.querySelector("table")).toBeNull();
    expect(root.querySelectorAll("th, td")).toHaveLength(2);
  });

  it("keeps script, style and noscript bodies as raw text", () => {
    const root = parse(`<html><body><noscript><b>raw</b></noscript><script>if (a < b) {}</script></body></html>`);
    expect(root.querySelector("noscript")?.text).toBe("<b>raw</b>");
    expect(root.querySelector("script")?.text).toBe("if (a < b) {}");
  });

  it("reports text nodes and comments with distinct node types", () => {
    const root = parse(`<html><body><p>文本<!-- 注释 --></p></body></html>`);
    const p = root.querySelector("p")!;
    expect(p.childNodes.map((node) => node.nodeType)).toEqual([3, 8]);
  });
});

describe("htmlToMarkdown rendering", () => {
  const url = "https://developer.d-robotics.cc/rdk_x_doc/page";

  it("renders a table with its header separator", () => {
    const { markdown } = htmlToMarkdown(
      `<html><body><article class="theme-doc-markdown">
        <table><tr><th>引脚</th><th>功能</th></tr><tr><td>3</td><td>SDA</td></tr></table>
      </article></body></html>`,
      url,
    );
    expect(markdown).toContain("| 引脚 | 功能 |");
    expect(markdown).toContain("| --- | --- |");
    expect(markdown).toContain("| 3 | SDA |");
  });

  it("resolves links and images against the page URL and drops unsafe schemes", () => {
    const { markdown } = htmlToMarkdown(
      `<html><body><article class="theme-doc-markdown">
        <p><a href="/rdk_x_doc/other">相对链接</a></p>
        <p><a href="javascript:alert(1)">危险链接</a></p>
        <p><img src="/img/pin.png" alt="引脚图"></p>
        <p><img src="data:image/png;base64,AAAA" alt="内嵌图"></p>
      </article></body></html>`,
      url,
    );
    expect(markdown).toContain("[相对链接](https://developer.d-robotics.cc/rdk_x_doc/other)");
    expect(markdown).toContain("危险链接");
    expect(markdown).not.toContain("javascript:");
    expect(markdown).toContain("![引脚图](https://developer.d-robotics.cc/img/pin.png)");
    expect(markdown).not.toContain("data:image");
  });

  it("renders inline code, code blocks and line breaks", () => {
    const { markdown } = htmlToMarkdown(
      `<html><body><article class="theme-doc-markdown">
        <p>执行 <code>sudo ip link</code> 后<br>查看结果</p>
        <pre><code>line1
line2</code></pre>
      </article></body></html>`,
      url,
    );
    expect(markdown).toContain("`sudo ip link`");
    expect(markdown).toContain("```\nline1\nline2\n```");
    expect(markdown).toContain("后\n查看结果");
  });

  it("labels tab panels and product-scoped blocks", () => {
    const { markdown } = htmlToMarkdown(
      `<html><body><article class="theme-doc-markdown">
        <div role="tabpanel" label="X5"><p>面板内容</p></div>
        <div data-doc-scope='{"products":["X3","X5"]}'><p>范围内容</p></div>
      </article></body></html>`,
      url,
    );
    expect(markdown).toContain("**X5**");
    expect(markdown).toContain("面板内容");
    expect(markdown).toContain("**X3 / X5**");
    expect(markdown).toContain("范围内容");
  });

  it("renders lists, headings and drops chrome", () => {
    const { markdown } = htmlToMarkdown(
      `<html><body><nav>导航</nav><article class="theme-doc-markdown">
        <h2>二级标题</h2>
        <ul><li>第一项</li><li>第二项</li></ul>
        <button>按钮</button>
        <svg><text>矢量</text></svg>
      </article></body></html>`,
      url,
    );
    expect(markdown).toContain("## 二级标题");
    expect(markdown).toContain("- 第一项");
    expect(markdown).toContain("- 第二项");
    expect(markdown).not.toContain("导航");
    expect(markdown).not.toContain("按钮");
    expect(markdown).not.toContain("矢量");
  });

  it("falls back through article, main and body", () => {
    expect(htmlToMarkdown(`<html><body><main><p>主内容</p></main></body></html>`, url).markdown).toContain("主内容");
    expect(htmlToMarkdown(`<html><body><p>正文</p></body></html>`, url).markdown).toContain("正文");
    expect(htmlToMarkdown(`<html><head><title>页面标题</title></head><body><main><p>主内容</p></main></body></html>`, url).title).toBe("页面标题");
  });
});
