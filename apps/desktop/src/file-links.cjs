const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

// Opening a document must not double as launching a program or a URL shortcut.
const documentExtensions = new Set(('.html .htm .json .md .markdown .txt .csv .tsv .pdf .png .jpg .jpeg .gif .webp .svg .avif .bmp .ico .mp3 .wav .m4a .mp4 .mov .webm .docx .xlsx .pptx .doc .xls .ppt .rtf .odt .ods .odp .log .yaml .yml .toml .xml .css .scss .js .jsx .ts .tsx .c .h .cpp .hpp .cs .go .rs .java .kt .swift .sql .ipynb').split(' '));

const sourceExtensions = new Set('.js .jsx .mjs .cjs .ts .tsx .css .scss .c .h .cpp .hpp .cs .go .rs .java .kt .swift .sql .py .rb .sh .zsh .bash .ps1'.split(' '));

function resolveFileLink(input, folders) {
  if (typeof input !== 'string' || !input || input.includes('\0')) throw new Error('Invalid file link.');
  let target = input;
  if (/^file:/i.test(target)) {
    const url = new URL(target);
    if (url.hostname && url.hostname !== 'localhost') throw new Error('Only files on this Mac can be opened.');
    target = fileURLToPath(url);
  } else {
    if (!path.isAbsolute(target) || target.startsWith('//')) throw new Error('Use an absolute local file path.');
    // Markdown paths can contain URL-escaped spaces and #L12 line anchors.
    target = target.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i, '');
    try { target = decodeURIComponent(target); } catch { throw new Error('Invalid file link encoding.'); }
  }
  if (!fs.existsSync(target) && /:\d+(?::\d+)?$/.test(target)) target = target.replace(/:\d+(?::\d+)?$/, '');
  let canonical;
  try { canonical = fs.realpathSync(target); }
  catch { throw new Error('This file no longer exists at the linked path.'); }
  const allowed = folders.some(folder => {
    const relative = path.relative(fs.realpathSync(folder), canonical);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  });
  if (!allowed) throw new Error('This file is outside your enabled Luma folders.');
  if (!fs.statSync(canonical).isFile()) throw new Error('The link must point to a file.');
  const extension = path.extname(canonical).toLowerCase();
  if (!sourceExtensions.has(extension) && (fs.statSync(canonical).mode & 0o111)) throw new Error('Executable files cannot be launched from chat.');
  if (!documentExtensions.has(extension) && !sourceExtensions.has(extension)) throw new Error('This file type cannot be opened from chat. Open it from Finder instead.');
  return canonical;
}

async function openFileLink(input, folders, openPath, openText) {
  const target = resolveFileLink(input, folders);
  const source = sourceExtensions.has(path.extname(target).toLowerCase());
  if (source && !openText) throw new Error('A text editor is required to open source files.');
  const error = await (source ? openText(target) : openPath(target));
  if (error) throw new Error(`Could not open this file: ${error}`);
  return true;
}

function revealFileLink(input, folders, showItemInFolder) {
  const target = resolveFileLink(input, folders);
  showItemInFolder(target);
  return true;
}

module.exports = { resolveFileLink, openFileLink, revealFileLink };
