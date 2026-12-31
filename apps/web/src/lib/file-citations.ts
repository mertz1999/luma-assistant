export const fileCitationScheme = "luma-file-citation:";

export type FileCitation = { path: string; name: string; purpose?: string };
type MarkdownNode = { type: string; value?: string; url?: string; children?: MarkdownNode[] };

export function fileCitation(path: string, purpose?: string): FileCitation | null {
  if (!path || /[\u0000-\u001f\u007f]/.test(path)) return null;
  // These are file references, never web URLs or protocol-relative links.
  if (!/^\/(?!\/)/.test(path) && !/^[a-z]:[\\/]/i.test(path)) return null;
  const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
  return name ? { path, name, purpose } : null;
}

export function citationFromUrl(url: string | undefined): FileCitation | null {
  if (!url?.startsWith(fileCitationScheme)) return null;
  try { return fileCitation(decodeURIComponent(url.slice(fileCitationScheme.length))); }
  catch { return null; }
}

export function splitFileCitations(text: string): Array<string | FileCitation> {
  const pattern = /:codex-file-citation\{((?:[^{}"']|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')*)\}/g;
  const parts: Array<string | FileCitation> = [];
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    const attributes: Record<string, string> = {};
    const attributePattern = /([a-z][\w-]*)\s*=\s*(["'])((?:\\.|(?!\2)[^\\])*)\2/gi;
    let end = 0, valid = true;
    for (const attribute of match[1].matchAll(attributePattern)) {
      if (match[1].slice(end, attribute.index).trim() || attribute[1] in attributes) { valid = false; break; }
      attributes[attribute[1]] = attribute[3].replace(/\\([\\"'])/g, "$1");
      end = attribute.index! + attribute[0].length;
    }
    if (match[1].slice(end).trim()) valid = false;
    const citation = valid ? fileCitation(attributes.path, attributes.purpose) : null;
    if (!citation) continue;
    if (match.index! > start) parts.push(text.slice(start, match.index));
    parts.push(citation);
    start = match.index! + match[0].length;
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}

/** Parse ordinary prose only; code examples and existing links stay literal. */
export function remarkFileCitations() {
  return (tree: MarkdownNode): void => {
    const visit = (node: MarkdownNode): void => {
      if (!node.children || ["code", "inlineCode", "link", "linkReference", "html"].includes(node.type)) return;
      node.children = node.children.flatMap(child => {
        if (child.type !== "text") { visit(child); return [child]; }
        return splitFileCitations(child.value || "").map(part => typeof part === "string"
          ? { type: "text", value: part }
          : { type: "link", url: fileCitationScheme + encodeURIComponent(part.path), children: [{ type: "text", value: part.name }] });
      });
    };
    visit(tree);
  };
}
