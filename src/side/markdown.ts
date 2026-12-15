/**
 * 微记录预览用 Markdown 渲染（marked + highlight.js）。
 *
 * 安全约束：微记录正文是用户输入，渲染后直接进 innerHTML —— 因此
 *   · `html` 块与行内标签一律转义（不信任任何原始 HTML）；
 *   · `link`/`image` 的 href 只放行 http/https/mailto/# 与本地 data:image；
 *   · `link` 强制 target 由点击委托处理（在 app 里用 openExternal 打开系统浏览器），
 *     给个 data-href 属性，不设真实 href 防止 webview 直接导航。
 */

import { Marked } from "marked";
import hljs from "highlight.js/lib/common";

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SAFE_HREF = /^(https?:|mailto:|#)/i;

const md = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    html({ text }) {
      return escapeHtml(text);
    },
    link({ href, title, tokens }) {
      const inner = this.parser.parseInline(tokens);
      if (!SAFE_HREF.test(href)) return inner;
      const t = title ? ` title="${escapeHtml(title)}"` : "";
      return `<a class="md-link" data-href="${escapeHtml(href)}"${t}>${inner}</a>`;
    },
    image({ href, title, text }) {
      if (href.startsWith("data:image/")) {
        const t = title ? ` title="${escapeHtml(title)}"` : "";
        return `<img class="md-img" src="${escapeHtml(href)}" alt="${escapeHtml(text)}"${t}>`;
      }
      return `<span class="md-img-alt">[图片: ${escapeHtml(text || href)}]</span>`;
    },
    code({ text, lang }) {
      const m = /^\s*([\w+-]+)/.exec(lang ?? "");
      const language = m?.[1]?.toLowerCase();
      let body: string;
      try {
        body = language && hljs.getLanguage(language)
          ? hljs.highlight(text, { language, ignoreIllegals: true }).value
          : hljs.highlightAuto(text).value;
      } catch {
        body = escapeHtml(text);
      }
      const cls = language ? ` class="hljs language-${escapeHtml(language)}"` : ' class="hljs"';
      return `<pre class="md-pre"><code${cls}>${body}</code></pre>`;
    },
    codespan({ text }) {
      return `<code class="md-code">${escapeHtml(text)}</code>`;
    },
  },
});

/** 把 Markdown 正文渲染成安全 HTML 串（纯函数，供预览弹窗与提醒弹窗复用） */
export function renderMarkdown(src: string): string {
  try {
    const out = md.parse(src ?? "");
    return typeof out === "string" ? out : "";
  } catch {
    return `<p>${escapeHtml(src ?? "")}</p>`;
  }
}
