/**
 * Safe, zero-dependency GitHub Flavored Markdown renderer for README.md & SKILL.md previews.
 */

export function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderInline(text) {
  let out = escapeHtml(text);
  // Inline code
  out = out.replace(/`([^`]+)`/g, '<code class="md-inline-code">$1</code>');
  // Bold & italic
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  // Links [label](https://...)
  out = out.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" class="md-ext-link" data-ext-url="$2">$1 ↗</a>'
  );
  return out;
}

export function renderMarkdown(raw = "") {
  if (!raw || !raw.trim()) {
    return '<p class="muted">暂无说明文档内容。</p>';
  }

  // Strip YAML frontmatter block if present, showing it as a clean metadata callout
  let body = raw.replace(/\r\n/g, "\n");
  let frontmatterHtml = "";
  if (body.startsWith("---\n")) {
    const endIdx = body.indexOf("\n---", 4);
    if (endIdx !== -1) {
      const fm = body.slice(4, endIdx).trim();
      body = body.slice(endIdx + 4).replace(/^\n+/, "");
      frontmatterHtml = `<div class="md-frontmatter"><div class="md-fm-title">YAML 元数据 (Frontmatter)</div><pre>${escapeHtml(
        fm
      )}</pre></div>`;
    }
  }

  // Strip raw HTML tags from untrusted READMEs before parsing markdown
  const lines = body.split("\n");
  const blocks = [];
  let inCode = false;
  let codeLang = "";
  let codeLines = [];
  let listItems = [];

  const flushList = () => {
    if (listItems.length > 0) {
      blocks.push(`<ul class="md-list">${listItems.join("")}</ul>`);
      listItems = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.trim().startsWith("```")) {
      flushList();
      if (!inCode) {
        inCode = true;
        codeLang = line.trim().slice(3).trim();
        codeLines = [];
      } else {
        blocks.push(
          `<div class="md-code-wrap">${
            codeLang ? `<div class="md-code-lang">${escapeHtml(codeLang)}</div>` : ""
          }<pre class="md-code"><code>${escapeHtml(codeLines.join("\n"))}</code></pre></div>`
        );
        inCode = false;
        codeLang = "";
        codeLines = [];
      }
      continue;
    }

    if (inCode) {
      codeLines.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      flushList();
      continue;
    }

    // Horizontal rule
    if (/^[-*_]{3,}$/.test(trimmed)) {
      flushList();
      blocks.push('<hr class="md-hr" />');
      continue;
    }

    // Headings
    const hMatch = /^(#{1,4})\s+(.*)$/.exec(trimmed);
    if (hMatch) {
      flushList();
      const level = hMatch[1].length;
      blocks.push(`<h${level} class="md-h${level}">${renderInline(hMatch[2])}</h${level}>`);
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      flushList();
      blocks.push(
        `<blockquote class="md-quote">${renderInline(trimmed.replace(/^>\s?/, ""))}</blockquote>`
      );
      continue;
    }

    // Unordered or ordered list item
    const liMatch = /^(?:[-*+]|\d+\.)\s+(.*)$/.exec(trimmed);
    if (liMatch) {
      listItems.push(`<li>${renderInline(liMatch[1])}</li>`);
      continue;
    }

    flushList();
    blocks.push(`<p class="md-p">${renderInline(trimmed)}</p>`);
  }

  flushList();
  if (inCode && codeLines.length > 0) {
    blocks.push(`<pre class="md-code"><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
  }

  return frontmatterHtml + blocks.join("\n");
}
