// A plan's Markdown as elements (never as HTML text, so nothing in a plan can run). Covers what plans
// use: headings, paragraphs, nested and task lists, code, tables, quotes, rules, bold, italic, code
// spans, links. `onHeading(line)` adds something after a heading: the units that carry that section.
import { html } from '/htm.js';

const INLINE = /(`+)(.+?)\1|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|(?<![\w*])\*([^*\s](?:[^*]*[^*\s])?)\*(?![\w*])|(?<![\w_])_([^_\s](?:[^_]*[^_\s])?)_(?![\w_])|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?])/;

export function inline(text) {
  const out = [];
  let rest = String(text);
  for (let m; rest && (m = rest.match(INLINE)); rest = rest.slice(m.index + m[0].length)) {
    if (m.index) out.push(rest.slice(0, m.index));
    if (m[2] != null) out.push(html`<code>${m[2].trim() || m[2]}</code>`);
    else if (m[3] ?? m[4]) out.push(html`<strong>${inline(m[3] ?? m[4])}</strong>`);
    else if (m[5] != null) out.push(html`<s>${inline(m[5])}</s>`);
    else if (m[6] != null) out.push(/^https?:/.test(m[7]) ? html`<a href=${m[7]} target="_blank" rel="noreferrer">${inline(m[6])}</a>` : html`<span title=${m[7]}>${inline(m[6])}</span>`);
    else if (m[8] ?? m[9]) out.push(html`<em>${inline(m[8] ?? m[9])}</em>`);
    else out.push(html`<a href=${m[10]} target="_blank" rel="noreferrer">${m[10]}</a>`);
  }
  if (rest) out.push(rest);
  return out;
}

const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const cells = (l) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replaceAll('\\|', '|'));
const width = (s) => s.replaceAll('\t', '    ').length;

function list(lines, i, indent) {
  const ordered = /\d/.test(lines[i].match(ITEM)[2]);
  const start = parseInt(lines[i].match(ITEM)[2], 10);
  const items = [];
  while (i < lines.length) {
    const m = lines[i].match(ITEM);
    if (m && width(m[1]) <= indent + 1 && width(m[1]) >= indent) {
      if (/\d/.test(m[2]) !== ordered) break;
      const task = m[3].match(/^\[([ xX])\]\s+(.*)$/);
      items.push({ task: task ? task[1] !== ' ' : null, text: [task ? task[2] : m[3]], kids: [] });
      i++;
    } else if (m && width(m[1]) > indent + 1) {
      const [el, next] = list(lines, i, width(m[1]));
      items.at(-1).kids.push(el);
      i = next;
    } else if (m) break; // an item further out: the list around this one goes on
    else if (!lines[i].trim()) {
      const skip = lines.slice(i).findIndex((l) => l.trim());
      const next = skip < 0 ? '' : lines[i + skip];
      const item = next.match(ITEM);
      if (item ? width(item[1]) < indent : width(next.match(/^\s*/)[0]) <= indent) break;
      i += skip;
    } else if (/^\s*(```|~~~)/.test(lines[i]) && /^\s+/.test(lines[i])) {
      const [el, next] = fence(lines, i);
      items.at(-1).kids.push(el);
      i = next;
    } else if (/^\s+\S/.test(lines[i])) items.at(-1).text.push(lines[i++].trim());
    else break;
  }
  const li = items.map((x) => html`<li class=${x.task == null ? '' : 'task'}>${x.task == null ? null : html`<i class=${x.task ? 'box on' : 'box'} role="img" aria-label=${x.task ? 'done' : 'open'}></i>`}<span>${inline(x.text.join(' '))}</span>${x.kids}</li>`);
  return [ordered ? html`<ol start=${start}>${li}</ol>` : html`<ul>${li}</ul>`, i];
}

function fence(lines, i) {
  const [, pad, mark] = lines[i].match(/^(\s*)(```+|~~~+)/);
  const body = [];
  for (i++; i < lines.length && !lines[i].trim().startsWith(mark); i++) body.push(lines[i].startsWith(pad) ? lines[i].slice(pad.length) : lines[i].trimStart());
  return [html`<pre><code>${body.join('\n')}</code></pre>`, i + 1];
}

export function markdown(text, { onHeading = () => null } = {}) {
  const lines = String(text).replaceAll('\r', '').split('\n');
  const out = [];
  let i = 0;
  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1);
    if (end > 0 && end < 40) i = end + 1; // front matter
  }
  while (i < lines.length) {
    const l = lines[i];
    const h = l.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (!l.trim()) i++;
    else if (/^\s*(```|~~~)/.test(l)) {
      const [el, next] = fence(lines, i);
      out.push(el);
      i = next;
    } else if (h) {
      out.push(html`<div class="head" data-line=${i}><${`h${Math.min(6, h[1].length)}`}>${inline(h[2])}<//>${onHeading(i)}</div>`);
      i++;
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) {
      out.push(html`<hr />`);
      i++;
    } else if (ITEM.test(l)) {
      const [el, next] = list(lines, i, width(l.match(ITEM)[1]));
      out.push(el);
      i = Math.max(next, i + 1);
    } else if (l.includes('|') && /^\s*\|?\s*:?-{2,}.*$/.test(lines[i + 1] || '') && lines[i + 1].includes('-') && cells(lines[i + 1]).every((c) => /^:?-+:?$/.test(c))) {
      const head = cells(l);
      const rows = [];
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i++) rows.push(cells(lines[i]));
      out.push(html`<div class="table"><table><thead><tr>${head.map((c) => html`<th>${inline(c)}</th>`)}</tr></thead><tbody>${rows.map((r) => html`<tr>${head.map((_, n) => html`<td>${inline(r[n] || '')}</td>`)}</tr>`)}</tbody></table></div>`);
    } else if (/^\s*>/.test(l)) {
      const q = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) q.push(lines[i].replace(/^\s*>\s?/, ''));
      out.push(html`<blockquote>${markdown(q.join('\n'))}</blockquote>`);
    } else {
      const p = [l.trim()];
      for (i++; i < lines.length && lines[i].trim() && !/^(#{1,6}\s|\s*(```|~~~|>))/.test(lines[i]) && !ITEM.test(lines[i]); i++) p.push(lines[i].trim());
      out.push(html`<p>${inline(p.join(' '))}</p>`);
    }
  }
  return out;
}
