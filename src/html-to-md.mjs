/**
 * Pure-JS, zero-dependency, form-value-aware HTML-to-Markdown extractor.
 * Addresses modelcontextprotocol/servers#5922 by preserving live/prefilled
 * <input value>, <textarea>, and <option selected> states alongside clean Markdown,
 * plus link/metadata extraction for llms.txt crawling.
 */

const MAX_HTML_INPUT_BYTES = 2 * 1024 * 1024;

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '-',
  mdash: '--',
  hellip: '...',
  copy: '(c)',
  reg: '(R)',
  trade: '(TM)',
};

const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const SKIP_CONTENT_ELEMENTS = new Set([
  'script', 'style', 'noscript', 'template', 'svg',
]);

/**
 * Decode basic named and numeric HTML entities.
 * @param {string} text
 * @returns {string}
 */
export function decodeHtmlEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity) => {
    if (entity[0] === '#') {
      const code =
        entity[1].toLowerCase() === 'x'
          ? parseInt(entity.slice(2), 16)
          : parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    const lower = entity.toLowerCase();
    return Object.hasOwn(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : full;
  });
}

/**
 * Parse HTML attribute string into lowercase key->value map.
 * @param {string} attrText
 * @returns {Record<string, string>}
 */
function parseAttributes(attrText) {
  const attrs = {};
  const regex = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = regex.exec(attrText)) !== null) {
    const name = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[name] = decodeHtmlEntities(val);
  }
  return attrs;
}

/**
 * Resolve relative URL against optional baseUrl, rejecting unsafe schemes.
 * @param {string} rawUrl
 * @param {string | undefined} baseUrl
 * @returns {string}
 */
export function resolveUrl(rawUrl, baseUrl) {
  if (!rawUrl) return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('#')) return '';
  if (/^(javascript|data|vbscript|mailto|tel):/i.test(trimmed)) return '';
  if (!baseUrl) return trimmed;
  try {
    const parsed = new URL(trimmed, baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

/**
 * Tokenize HTML into tags and text nodes in O(n).
 * @param {string} html
 */
function tokenizeHtml(html) {
  const tokens = [];
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      if (i < len) tokens.push({ type: 'text', text: html.slice(i) });
      break;
    }
    if (lt > i) {
      tokens.push({ type: 'text', text: html.slice(i, lt) });
    }

    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4);
      i = endComment === -1 ? len : endComment + 3;
      continue;
    }

    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const gt = html.indexOf('>', lt + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    let gt = lt + 1;
    let quote = null;
    while (gt < len) {
      const ch = html[gt];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      gt += 1;
    }
    if (gt >= len) {
      tokens.push({ type: 'text', text: html.slice(lt) });
      break;
    }

    const rawTag = html.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!rawTag) continue;

    if (rawTag.startsWith('/')) {
      const tagName = rawTag.slice(1).trim().split(/\s+/)[0].toLowerCase();
      if (tagName) tokens.push({ type: 'close', tag: tagName });
      continue;
    }

    const selfClosing = rawTag.endsWith('/');
    const cleaned = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceIdx = cleaned.search(/\s/);
    const tag = (spaceIdx === -1 ? cleaned : cleaned.slice(0, spaceIdx)).toLowerCase();
    const attrStr = spaceIdx === -1 ? '' : cleaned.slice(spaceIdx + 1);
    const attrs = attrStr ? parseAttributes(attrStr) : {};

    tokens.push({
      type: 'open',
      tag,
      attrs,
      selfClosing: selfClosing || VOID_ELEMENTS.has(tag),
    });

    if (SKIP_CONTENT_ELEMENTS.has(tag) && !selfClosing) {
      const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
      const rest = html.slice(i);
      const closeMatch = closeRe.exec(rest);
      if (closeMatch) {
        tokens.push({ type: 'close', tag });
        i += closeMatch.index + closeMatch[0].length;
      } else {
        break;
      }
    }
  }

  return tokens;
}

/**
 * Derive a concise plain-text fallback description from Markdown body.
 * @param {string} markdown
 * @returns {string | null}
 */
function deriveDescription(markdown) {
  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('```') || line.startsWith('|') || line === '---') {
      continue;
    }
    const plain = line
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_`>#]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (plain.length >= 12) {
      return plain.length > 180 ? `${plain.slice(0, 177).trimEnd()}...` : plain;
    }
  }
  return null;
}

/**
 * Convert HTML to clean, form-value-aware Markdown with links and metadata.
 * @param {string} html
 * @param {{ baseUrl?: string, includeHidden?: boolean, includeFormsMetadata?: boolean }} [options]
 */
export function htmlToMarkdown(html, options = {}) {
  if (typeof html !== 'string') {
    return {
      ok: false,
      status: 400,
      error: 'Input must be an HTML string.',
    };
  }

  if (html.length > MAX_HTML_INPUT_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `HTML exceeds maximum allowed size of ${MAX_HTML_INPUT_BYTES} characters.`,
    };
  }

  const tokens = tokenizeHtml(html);
  const baseUrl = options.baseUrl;
  const includeHidden = options.includeHidden === true;

  // Pre-collect <label for="id"> text so form controls can cite their label cleanly.
  const labelsByFor = new Map();
  for (let idx = 0; idx < tokens.length; idx++) {
    const t = tokens[idx];
    if (t.type === 'open' && t.tag === 'label' && t.attrs?.for) {
      let labelText = '';
      for (let j = idx + 1; j < tokens.length; j++) {
        if (tokens[j].type === 'close' && tokens[j].tag === 'label') break;
        if (tokens[j].type === 'text') labelText += tokens[j].text;
      }
      const cleanLabel = decodeHtmlEntities(labelText).replace(/\s+/g, ' ').trim();
      if (cleanLabel) labelsByFor.set(t.attrs.for, cleanLabel);
    }
  }

  const chunks = [];
  const formFields = [];
  const links = [];
  const seenLinks = new Set();

  let skipDepth = 0;
  let inHead = false;
  let inTitle = false;
  let title = '';
  let metaDescription = '';
  let inPre = false;
  let inCode = false;
  let inBlockquote = false;
  const listStack = [];

  let activeLink = null;
  let activeTextarea = null;
  let activeSelect = null;
  let activeOption = null;
  let inTable = false;
  let currentRow = null;
  let currentCell = null;
  let tableRows = [];
  let currentRowIsHeader = false;

  const emit = (str) => {
    if (!str) return;
    if (activeLink) {
      activeLink.text.push(str);
    } else if (currentCell !== null) {
      currentCell.push(str);
    } else {
      chunks.push(str);
    }
  };

  const ensureNewlines = (count) => {
    if (currentCell !== null || activeLink) return;
    const joined = chunks.slice(-4).join('');
    const trailing = joined.match(/\n*$/)?.[0].length ?? 0;
    if (trailing < count) {
      chunks.push('\n'.repeat(count - trailing));
    }
  };

  const resolveFieldLabel = (attrs) =>
    (attrs.id && labelsByFor.get(attrs.id)) ||
    attrs['aria-label'] ||
    attrs.name ||
    attrs.id ||
    attrs.placeholder ||
    '';

  for (const tok of tokens) {
    if (tok.type === 'open') {
      const { tag, attrs = {}, selfClosing } = tok;

      if (SKIP_CONTENT_ELEMENTS.has(tag)) {
        if (!selfClosing) skipDepth += 1;
        continue;
      }
      if (skipDepth > 0) continue;

      if (tag === 'title') {
        inTitle = true;
        continue;
      }
      if (tag === 'head') {
        if (!selfClosing) inHead = true;
        continue;
      }
      if (tag === 'meta') {
        const metaName = (attrs.name || attrs.property || '').toLowerCase();
        if (!metaDescription && (metaName === 'description' || metaName === 'og:description') && attrs.content) {
          metaDescription = attrs.content.replace(/\s+/g, ' ').trim();
        }
        continue;
      }
      if (inHead) continue;

      if (activeTextarea) continue;
      if (activeSelect && tag === 'option') {
        activeOption = {
          value: attrs.value,
          selected: Object.hasOwn(attrs, 'selected'),
          text: [],
        };
        continue;
      }
      if (activeSelect) continue;

      if (/^h[1-6]$/.test(tag)) {
        ensureNewlines(2);
        emit('#'.repeat(Number(tag[1])) + ' ');
      } else if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article' || tag === 'main') {
        ensureNewlines(2);
      } else if (tag === 'br') {
        emit(currentCell !== null ? ' ' : '  \n');
      } else if (tag === 'hr') {
        ensureNewlines(2);
        emit('---\n\n');
      } else if (tag === 'strong' || tag === 'b') {
        emit('**');
      } else if (tag === 'em' || tag === 'i') {
        emit('*');
      } else if (tag === 'pre') {
        ensureNewlines(2);
        inPre = true;
        emit('```\n');
      } else if (tag === 'code') {
        if (!inPre) {
          inCode = true;
          emit('`');
        }
      } else if (tag === 'blockquote') {
        ensureNewlines(2);
        inBlockquote = true;
        emit('> ');
      } else if (tag === 'ul' || tag === 'ol') {
        ensureNewlines(listStack.length === 0 ? 2 : 1);
        listStack.push({ type: tag, index: 0 });
      } else if (tag === 'li') {
        ensureNewlines(1);
        const top = listStack[listStack.length - 1];
        const indent = '  '.repeat(Math.max(0, listStack.length - 1));
        if (top && top.type === 'ol') {
          top.index += 1;
          emit(`${indent}${top.index}. `);
        } else {
          emit(`${indent}- `);
        }
      } else if (tag === 'a') {
        activeLink = {
          href: resolveUrl(attrs.href || '', baseUrl),
          text: [],
        };
      } else if (tag === 'img') {
        const src = resolveUrl(attrs.src || '', baseUrl);
        const alt = (attrs.alt || '').replace(/[\[\]]/g, '');
        if (src) emit(`![${alt}](${src})`);
      } else if (tag === 'table') {
        ensureNewlines(2);
        inTable = true;
        tableRows = [];
      } else if (tag === 'tr' && inTable) {
        currentRow = [];
        currentRowIsHeader = false;
      } else if ((tag === 'th' || tag === 'td') && currentRow !== null) {
        if (tag === 'th') currentRowIsHeader = true;
        currentCell = [];
      } else if (tag === 'input') {
        const inputType = (attrs.type || 'text').toLowerCase();
        if (inputType === 'hidden' && !includeHidden) continue;
        if (inputType === 'submit' || inputType === 'button' || inputType === 'reset') continue;

        const label = resolveFieldLabel(attrs);
        const isCheck = inputType === 'checkbox' || inputType === 'radio';
        const checked = Object.hasOwn(attrs, 'checked');
        let value = Object.hasOwn(attrs, 'value') ? attrs.value : '';
        if (inputType === 'password' && value) value = '[REDACTED]';

        formFields.push({
          tag: 'input',
          type: inputType,
          name: attrs.name || null,
          label: label || null,
          value: isCheck ? (checked ? value || 'on' : null) : value,
          checked: isCheck ? checked : undefined,
        });

        const tagPrefix = label ? `${label}` : `input:${inputType}`;
        if (isCheck) {
          const box = checked ? '[x]' : '[ ]';
          emit(` ${box} ${tagPrefix}${value ? ` (${value})` : ''} `);
        } else {
          const displayVal =
            value !== ''
              ? `\`${value}\``
              : attrs.placeholder
              ? `*(placeholder: ${attrs.placeholder})*`
              : '*(empty)*';
          emit(` [input ${tagPrefix}: ${displayVal}] `);
        }
      } else if (tag === 'textarea') {
        activeTextarea = { attrs, text: [] };
      } else if (tag === 'select') {
        activeSelect = { attrs, options: [] };
      }
      continue;
    }

    if (tok.type === 'close') {
      const { tag } = tok;
      if (SKIP_CONTENT_ELEMENTS.has(tag)) {
        if (skipDepth > 0) skipDepth -= 1;
        continue;
      }
      if (skipDepth > 0) continue;

      if (tag === 'title') {
        inTitle = false;
        continue;
      }
      if (tag === 'head') {
        inHead = false;
        continue;
      }
      if (inHead) continue;

      if (activeTextarea && tag === 'textarea') {
        const value = decodeHtmlEntities(activeTextarea.text.join('')).trim();
        const label = resolveFieldLabel(activeTextarea.attrs);
        formFields.push({
          tag: 'textarea',
          name: activeTextarea.attrs.name || null,
          label: label || null,
          value,
        });
        const prefix = label || 'textarea';
        emit(` [textarea ${prefix}: ${value ? `\`${value.replace(/`/g, "'")}\`` : '*(empty)*'}] `);
        activeTextarea = null;
        continue;
      }
      if (activeTextarea) continue;

      if (activeSelect && tag === 'option' && activeOption) {
        const optionLabel = decodeHtmlEntities(activeOption.text.join('')).replace(/\s+/g, ' ').trim();
        activeSelect.options.push({
          value: activeOption.value ?? optionLabel,
          label: optionLabel || activeOption.value || '',
          selected: activeOption.selected,
        });
        activeOption = null;
        continue;
      }
      if (activeSelect && tag === 'select') {
        const selected = activeSelect.options.filter((o) => o.selected);
        const effective = selected.length > 0 ? selected : activeSelect.options.slice(0, 1);
        const label = resolveFieldLabel(activeSelect.attrs);
        const selectedSummary = effective
          .map((o) => (o.label && o.value && o.label !== o.value ? `${o.label} (${o.value})` : o.label || o.value))
          .join(', ');

        formFields.push({
          tag: 'select',
          name: activeSelect.attrs.name || null,
          label: label || null,
          selectedValues: effective.map((o) => o.value),
          selectedLabels: effective.map((o) => o.label),
          explicitSelection: selected.length > 0,
        });

        const prefix = label || 'select';
        emit(` [select ${prefix}: ${selectedSummary ? `\`${selectedSummary}\`` : '*(none)*'}] `);
        activeSelect = null;
        continue;
      }
      if (activeSelect) continue;

      if (/^h[1-6]$/.test(tag) || tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article' || tag === 'main') {
        ensureNewlines(2);
      } else if (tag === 'strong' || tag === 'b') {
        emit('**');
      } else if (tag === 'em' || tag === 'i') {
        emit('*');
      } else if (tag === 'pre') {
        if (!chunks[chunks.length - 1]?.endsWith('\n')) emit('\n');
        emit('```\n\n');
        inPre = false;
      } else if (tag === 'code') {
        if (!inPre && inCode) {
          emit('`');
          inCode = false;
        }
      } else if (tag === 'blockquote') {
        inBlockquote = false;
        ensureNewlines(2);
      } else if (tag === 'ul' || tag === 'ol') {
        listStack.pop();
        ensureNewlines(listStack.length === 0 ? 2 : 1);
      } else if (tag === 'li') {
        ensureNewlines(1);
      } else if (tag === 'a' && activeLink) {
        const text = activeLink.text.join('').replace(/\s+/g, ' ').trim();
        const href = activeLink.href;
        activeLink = null;
        if (href && !seenLinks.has(href)) {
          seenLinks.add(href);
          links.push({ href, text: text || href });
        }
        if (text && href) emit(`[${text}](${href})`);
        else if (text) emit(text);
        else if (href) emit(href);
      } else if ((tag === 'th' || tag === 'td') && currentRow !== null && currentCell !== null) {
        const cellText = currentCell.join('').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
        currentRow.push(cellText);
        currentCell = null;
      } else if (tag === 'tr' && inTable && currentRow !== null) {
        if (currentRow.length > 0) {
          tableRows.push({ cells: currentRow, isHeader: currentRowIsHeader });
        }
        currentRow = null;
      } else if (tag === 'table' && inTable) {
        if (tableRows.length > 0) {
          const colCount = Math.max(...tableRows.map((r) => r.cells.length));
          const pad = (cells) => {
            const copy = [...cells];
            while (copy.length < colCount) copy.push('');
            return `| ${copy.join(' | ')} |`;
          };
          const header = tableRows[0];
          emit(pad(header.cells) + '\n');
          emit(`| ${Array(colCount).fill('---').join(' | ')} |\n`);
          for (let r = 1; r < tableRows.length; r++) {
            emit(pad(tableRows[r].cells) + '\n');
          }
          emit('\n');
        }
        inTable = false;
        tableRows = [];
      }
      continue;
    }

    if (skipDepth > 0) continue;
    const rawText = tok.text || '';
    if (inTitle) {
      title += decodeHtmlEntities(rawText);
      continue;
    }
    if (inHead) continue;
    if (activeTextarea) {
      activeTextarea.text.push(rawText);
      continue;
    }
    if (activeOption) {
      activeOption.text.push(rawText);
      continue;
    }
    if (activeSelect) continue;

    const decoded = decodeHtmlEntities(rawText);
    if (inPre) {
      emit(decoded);
    } else {
      const collapsed = decoded.replace(/[ \t\r\n]+/g, ' ');
      if (collapsed === ' ') {
        const prev = activeLink
          ? activeLink.text[activeLink.text.length - 1]
          : currentCell !== null
          ? currentCell[currentCell.length - 1]
          : chunks[chunks.length - 1];
        if (!prev || /[\s\n(*`>]$/.test(prev)) continue;
      }
      if (inBlockquote && chunks[chunks.length - 1]?.endsWith('\n')) {
        emit('> ');
      }
      emit(collapsed);
    }
  }

  const markdown = chunks
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const cleanTitle = title.replace(/\s+/g, ' ').trim() || null;
  const description = metaDescription || deriveDescription(markdown);

  const result = {
    ok: true,
    status: 200,
    title: cleanTitle,
    description,
    markdown,
    links,
    stats: {
      inputBytes: html.length,
      markdownBytes: markdown.length,
      formFieldsCount: formFields.length,
      linksCount: links.length,
    },
  };

  if (options.includeFormsMetadata !== false) {
    result.formFields = formFields;
  }

  return result;
}
