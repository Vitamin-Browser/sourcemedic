/** Linear scans of page HTML, which a request may supply. A pattern such as
 * `<h1\b[^>]*>([\s\S]*?)<\/h1>` rescans the rest of the page from every `<h1` that is not closed, so a
 * small hostile page would hold the (single-threaded) service for minutes. */

/** Tags whose name matches `names` (`button|label`): `{attrs, start, end}`; nothing after the last `>`. */
export function* scanTags(markup, names) {
  const open = new RegExp(`<(?:${names})\\b`, 'gi');
  for (let m; (m = open.exec(markup));) {
    const gt = markup.indexOf('>', open.lastIndex);
    if (gt < 0) return;
    yield { attrs: markup.slice(open.lastIndex, gt), start: m.index, end: gt + 1 };
    open.lastIndex = gt + 1;
  }
}

/** Elements up to the next closing tag of `closeNames`: `{attrs, body, start, end}`, not nested. `accept(attrs)` filters. */
export function* scanElements(markup, names, { closeNames = names, accept = null } = {}) {
  const close = new RegExp(`</(?:${closeNames})\\s*>`, 'gi');
  let found = null; // the first closing tag at or after the last position asked for
  let from = 0;
  for (const tag of scanTags(markup, names)) {
    if (tag.start < from || (accept && !accept(tag.attrs))) continue;
    if (!found || found.index < tag.end) {
      close.lastIndex = tag.end;
      found = close.exec(markup);
      if (!found) return;
    }
    from = close.lastIndex;
    yield { attrs: tag.attrs, body: markup.slice(tag.end, found.index), start: tag.start, end: from };
  }
}

/** `markup` with those elements replaced. */
export function replaceElements(markup, names, replacement = '') {
  let out = '';
  let at = 0;
  for (const el of scanElements(markup, names)) {
    out += markup.slice(at, el.start) + replacement;
    at = el.end;
  }
  return out + markup.slice(at);
}

/** `markup` with every `<...>` replaced by a space. */
export function stripTags(markup) {
  let out = '';
  let at = 0;
  for (let lt = markup.indexOf('<'); lt >= 0; lt = markup.indexOf('<', at)) {
    const gt = markup.indexOf('>', lt + 2);
    if (gt < 0) break;
    out += `${markup.slice(at, lt)} `;
    at = gt + 1;
  }
  return out + markup.slice(at);
}
