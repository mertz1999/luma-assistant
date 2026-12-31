import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { citationFromUrl, fileCitation, remarkFileCitations, splitFileCitations } from "../src/lib/file-citations.js";
import { FileCitation } from "../src/components/FileCitation.js";

const path = "/Users/applestation/Project/proposal/Hamed-Fazlollahi-Thesis.pdf";
const directive = `:codex-file-citation{path="${path}" purpose="source"}`;

function render(text: string): string {
  return renderToStaticMarkup(createElement(ReactMarkdown, {
    remarkPlugins: [remarkGfm, remarkFileCitations],
    urlTransform: (url, key) => key === "href" && citationFromUrl(url) ? url : defaultUrlTransform(url),
    components: {
      a: ({ href, children }) => {
        const citation = citationFromUrl(href);
        return citation ? createElement(FileCitation, { citation }) : createElement("a", { href }, children);
      },
    },
  }, text));
}

test("the exact reported directive renders a file card without exposing its path", () => {
  const html = render(directive);
  assert.match(html, /Hamed-Fazlollahi-Thesis\.pdf/);
  assert.match(html, /Show path/);
  assert.match(html, /Copy path/);
  assert.doesNotMatch(html, /codex-file-citation|\/Users\/|luma-file-citation:/);
  assert.doesNotMatch(html, /Show in Finder/, "a browser cannot reveal files on a different computer");
});

test("handles wrapped attributes, spaces, Unicode, reordered attributes and multiple cards", () => {
  const text = 'See :codex-file-citation{purpose="source"\npath="/home/reports/نتیجه final.pdf"} and '+directive+'.';
  const parts = splitFileCitations(text);
  assert.equal(parts.filter(part => typeof part !== "string").length, 2);
  const html = render(text);
  assert.match(html, /نتیجه final\.pdf/);
  assert.equal((html.match(/File citation:/g) || []).length, 2);
  assert.doesNotMatch(html, /codex-file-citation|\/home\/reports|\/Users\//);
});

test("keeps code examples, incomplete directives, and existing Markdown links literal", () => {
  for (const text of ['`'+directive+'`','```text\n'+directive+'\n```','[example '+directive+'](https://example.com)']) {
    assert.doesNotMatch(render(text), /File citation:|Show path/);
  }
  const partial = ':codex-file-citation{path="/home/report.pdf"';
  assert.deepEqual(splitFileCitations(partial), [partial]);
});

test("does not convert URLs, relative paths, duplicate attributes or unsafe targets into file actions", () => {
  for (const value of ['javascript:alert(1)','https://example.com/file.pdf','//remote/file.pdf','relative.pdf','/home/\u0000file.pdf']) assert.equal(fileCitation(value), null);
  assert.equal(citationFromUrl('luma-file-citation:%E0%A4%A'), null);
  assert.equal(citationFromUrl('luma-file-citation:javascript%3Aalert(1)'), null);
  for (const text of [':codex-file-citation{path="/one.pdf" path="/two.pdf"}', ':codex-file-citation{path="/one.pdf" broken}']) assert.deepEqual(splitFileCitations(text), [text]);
  assert.equal(fileCitation('C:\\Users\\Reza\\report.pdf')?.name, 'report.pdf');
});
