import type { Node as ProseNode } from '@milkdown/prose/model';
import { Plugin, PluginKey } from '@milkdown/prose/state';
import { closeHistory } from '@milkdown/prose/history';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/prose/view';
import { EditorView as CmView } from '@codemirror/view';
import { documentText, htmlText, countText, type TextPart } from './documentText';
import { RecentCache } from './core/recentCache';
import { notify, on } from '../ipc/bridge';

interface ToolsContext {
  view: () => EditorView | null;
  source: () => CmView | null;
  document: () => string;
}
type SearchPart = TextPart & { source?: boolean };
interface Match { part: SearchPart; from: number; to: number }
let context: ToolsContext | null = null;
let query = '', caseSensitive = false, opened = false, current = 0;
let matches: Match[] = [];
let matchedDoc: ProseNode | null = null;
let matchedSource: string | null = null;
let frame = 0;
let highlightedCode: HTMLElement | null = null;
const textCache = new RecentCache<ProseNode, TextPart[]>(2);
const countCache = new RecentCache<ProseNode, ReturnType<typeof countText>>(2);
let statsWorker: Worker | null = null, statsBusy = false, statsSequence = 0;
let pendingStats: { id: number; text: string; from: number; to: number } | null = null;
let lastStatsDoc: CmView['state']['doc'] | null = null;
let lastStatsFrom = -1, lastStatsTo = -1;
let sourceHeadings: Array<{ level: number; text: string; offset: number }> = [];
let sourceOutlineReady = false;
export function isSourceOutlineReady(): boolean { return sourceOutlineReady; }
export function sourceHeadingIndexAt(offset: number): number {
  let low = 0, high = sourceHeadings.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sourceHeadings[mid].offset <= offset) low = mid + 1; else high = mid;
  }
  return low - 1;
}
export function sourceHeadingOffset(index: number): number | null {
  return sourceHeadings[index]?.offset ?? null;
}
export function sourceHeadingCount(): number { return sourceHeadings.length; }
function postSourceStats(cm: CmView) {
  const { from, to } = cm.state.selection.main;
  if (lastStatsDoc === cm.state.doc && lastStatsFrom === from && lastStatsTo === to) return;
  if (lastStatsDoc !== cm.state.doc) sourceOutlineReady = false;
  lastStatsDoc = cm.state.doc; lastStatsFrom = from; lastStatsTo = to;
  pendingStats = { id: ++statsSequence, text: cm.state.doc.toString(), from, to };
  if (!statsWorker) {
    statsWorker = new Worker(new URL('./core/sourceStatsWorker.ts', import.meta.url), { type: 'module' });
    statsWorker.onmessage = event => {
      statsBusy = false;
      if (event.data.id === statsSequence && context?.source()?.state.doc === lastStatsDoc) {
        notify('editor.stats', event.data.stats);
        sourceHeadings = event.data.headings;
        sourceOutlineReady = true;
        notify('editor.outline', { document: context.document(),
          items: sourceHeadings.map(({ level, text }) => ({ level, text })) });
        window.dispatchEvent(new Event('mica:source-outline-ready'));
      } else if (event.data.id === statsSequence) {
        // 回复到达前已切回渲染模式；下次进入源码时必须重新请求，不能把旧请求当成已完成。
        lastStatsDoc = null;
      }
      pumpSourceStats();
    };
    statsWorker.onerror = () => {
      statsWorker?.terminate(); statsWorker = null; statsBusy = false;
      pendingStats = null; lastStatsDoc = null;
    };
  }
  pumpSourceStats();
}
function pumpSourceStats() {
  if (statsBusy || !pendingStats || !statsWorker) return;
  statsBusy = true;
  statsWorker.postMessage(pendingStats);
  pendingStats = null;
}
const refreshKey = new PluginKey('mica-document-tools');

function partsFor(doc: ProseNode) {
  let parts = textCache.get(doc);
  if (!parts) { parts = documentText(doc); textCache.set(doc, parts); }
  return parts;
}

function searchParts(): SearchPart[] {
  const cm = context?.source();
  if (cm) {
    const text = cm.state.doc.toString();
    return [{ text, pos: 0, ranges: [], source: true }];
  }
  const doc = context?.view()?.state.doc;
  return doc ? partsFor(doc) : [];
}

function collectMatches() {
  matches = [];
  matchedDoc = context?.view()?.state.doc ?? null;
  matchedSource = context?.source()?.state.doc.toString() ?? null;
  if (!opened || !query) return;
  // 字面查找直接复用 JS 的 Unicode 正则匹配；不把用户输入当正则，也不依赖中文分词。
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const expression = new RegExp(escaped, caseSensitive ? 'gu' : 'giu');
  for (const part of searchParts()) {
    for (const hit of part.text.matchAll(expression)) matches.push({ part, from: hit.index!, to: hit.index! + hit[0].length });
  }
  current = Math.min(current, Math.max(0, matches.length - 1));
}

function rangesFor(match: Match) {
  if (match.part.source) return [{ from: match.from, to: match.to }];
  const ranges: Array<{ from: number; to: number }> = [];
  for (const value of match.part.ranges.slice(match.from, match.to)) {
    const last = ranges[ranges.length - 1];
    if (last && value.from <= last.to) last.to = Math.max(last.to, value.to);
    else ranges.push({ ...value });
  }
  return ranges;
}


// 使用 CSS 文本高亮，不插入装饰节点或额外轮廓，保持行内代码的边框连续。
function textRange(from: { node: Node; offset: number }, to: { node: Node; offset: number }) {
  const range = new Range();
  range.setStart(from.node, from.offset); range.setEnd(to.node, to.offset);
  return range;
}
function paintTextHighlights() {
  CSS.highlights.delete('mica-search');
  CSS.highlights.delete('mica-search-current');
  const view = context?.view();
  if (!view || !opened || view.state.doc !== matchedDoc) { return; }
  const normal = new Highlight(), active = new Highlight();
  const source = context?.source();
  matches.forEach((hit, index) => {
    if (hit.part.attr) return;
    const dom = source ? null : view.nodeDOM(hit.part.pos);
    const embeddedDom = dom instanceof HTMLElement ? dom.querySelector<HTMLElement>('.cm-editor') : null;
    const cm = source ?? (embeddedDom ? CmView.findFromDOM(embeddedDom) : null);
    // CM 的非当前命中保持现有呈现，当前项和正文共用绿色底色与白字。
    if (cm && index !== current) return;
    for (const value of rangesFor(hit)) {
      const offset = source ? 0 : hit.part.pos + 1;
      const range = cm
        ? textRange(cm.domAtPos(value.from - offset), cm.domAtPos(value.to - offset))
        : textRange(view.domAtPos(value.from, 1), view.domAtPos(value.to, -1));
      (index === current ? active : normal).add(range);
    }
  });
  active.priority = 1;
  CSS.highlights.set('mica-search', normal);
  CSS.highlights.set('mica-search-current', active);
}

function reportSearch() {
  notify('editor.searchStatus', { current: matches.length ? current + 1 : 0, total: matches.length });
}

function paintSearch() {
  const view = context?.view();
  if (view) view.dispatch(view.state.tr.setMeta(refreshKey, true).setMeta('addToHistory', false));
  reportSearch();
}

function revealCurrent() {
  highlightedCode?.classList.remove('mica-search-editing');
  highlightedCode = null;
  const hit = matches[current];
  if (!hit) return;
  const cm = context?.source();
  if (cm) {
    cm.dispatch({ selection: { anchor: hit.from, head: hit.to }, effects: CmView.scrollIntoView(hit.from, { y: 'center' }) });
    highlightedCode = cm.dom;
    highlightedCode.classList.add('mica-search-editing');
    return; // 查找框仍持有原生焦点。
  }
  const view = context?.view();
  if (!view) return;
  let tr = view.state.tr;
  const $pos = tr.doc.resolve(hit.part.pos);
  // 收起的折叠块也参与查找；定位时显式展开祖先，不能只滚到不可见 DOM。
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (node.type.name === 'mica_details' && !node.attrs.open)
      tr.setNodeMarkup($pos.before(depth), undefined, { ...node.attrs, open: true });
  }
  if (tr.docChanged) view.dispatch(tr.setMeta('addToHistory', false));
  const dom = view.nodeDOM(hit.part.pos);
  const cmDom = dom instanceof HTMLElement ? dom.querySelector<HTMLElement>('.cm-editor') : null;
  const code = cmDom ? CmView.findFromDOM(cmDom) : null;
  if (code && !hit.part.attr) {
    const ranges = rangesFor(hit);
    const from = ranges[0].from - hit.part.pos - 1;
    const to = ranges[ranges.length - 1].to - hit.part.pos - 1;
    code.dispatch({ selection: { anchor: from, head: to } });
    highlightedCode = code.dom;
    highlightedCode.classList.add('mica-search-editing');
  }
  if (dom instanceof HTMLElement) dom.scrollIntoView({ block: 'center' });
}

function replaceMatches(all: boolean, replacement: string) {
  const view = context?.view();
  const cm = context?.source();
  if (!view || view.composing) return;
  // 用户改文档、切标签或切模式后旧命中不再作为替换授权范围；先刷新让用户看到新结果。
  if (view.state.doc !== matchedDoc || (cm?.state.doc.toString() ?? null) !== matchedSource) {
    collectMatches(); paintSearch(); return;
  }
  const chosen = all ? matches : matches.slice(current, current + 1);
  if (!chosen.length) return;
  const first = chosen[0];
  const firstRange = rangesFor(first)[0];
  const html = first.part.attr
    ? view.state.doc.nodeAt(first.part.pos)?.type.name === 'mica_html_block'
    : first.part.htmlRanges?.some((range) => firstRange.from >= range.from && firstRange.to <= range.to);
  const insertedLength = !cm && html ? replacement.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').length : replacement.length;
  const nextFrom = firstRange.from + insertedLength;
  if (cm) {
    cm.dispatch({ changes: chosen.map((hit) => ({ from: hit.from, to: hit.to, insert: replacement })) });
  } else {
    let tr = view.state.tr;
    const attrs = new Map<number, { key: string; value: string }>();
    // 倒序替换保证坐标稳定。分段删除可见字符，保留粗体、链接及 HTML 的原始边界。
    for (const hit of [...chosen].reverse()) {
      const ranges = rangesFor(hit);
      if (hit.part.attr) {
        const node = tr.doc.nodeAt(hit.part.pos)!;
        const item = attrs.get(hit.part.pos) ?? { key: hit.part.attr, value: String(node.attrs[hit.part.attr] ?? '') };
        for (let i = ranges.length - 1; i >= 0; i--) {
          const range = ranges[i];
          const insert = i === 0 ? replacement : '';
          const escaped = node.type.name === 'mica_html_block' ? insert.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : insert;
          item.value = item.value.slice(0, range.from) + escaped + item.value.slice(range.to);
        }
        attrs.set(hit.part.pos, item);
      } else {
        for (let i = ranges.length - 1; i >= 0; i--) {
          const range = ranges[i];
          let insert = i === 0 ? replacement : '';
          if (hit.part.htmlRanges?.some((html) => range.from >= html.from && range.to <= html.to))
            insert = insert.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          tr.insertText(insert, range.from, range.to);
        }
      }
    }
    for (const [pos, item] of attrs) {
      const mapped = tr.mapping.map(pos);
      const node = tr.doc.nodeAt(mapped)!;
      tr.setNodeMarkup(mapped, undefined, { ...node.attrs, [item.key]: item.value });
    }
    if (tr.docChanged) view.dispatch(closeHistory(tr));
  }
  collectMatches();
  if (!all) {
    const next = matches.findIndex((hit) => hit.part.pos > first.part.pos ||
      (hit.part.pos === first.part.pos && rangesFor(hit)[0].from >= nextFrom));
    current = next < 0 ? 0 : next;
  }
  paintSearch(); revealCurrent();
}

on('editor.search', (params) => {
  const action = String(params.action ?? 'query');
  if (action === 'close') {
    opened = false; matches = [];
    highlightedCode?.classList.remove('mica-search-editing'); highlightedCode = null;
    paintSearch(); return;
  }
  if (action === 'replace' || action === 'replaceAll') { replaceMatches(action === 'replaceAll', String(params.replacement ?? '')); return; }
  opened = true;
  if (action === 'query') {
    query = String(params.query ?? ''); caseSensitive = !!params.caseSensitive; current = 0;
  }
  collectMatches();
  if (matches.length && (action === 'next' || action === 'previous'))
    current = (current + (action === 'next' ? 1 : -1) + matches.length) % matches.length;
  paintSearch(); revealCurrent();
});

export function refreshDocumentTools() {
  // 统计允许短暂延后；输入期间不在每个绘制帧投影整篇文档。
  if (frame) window.clearTimeout(frame);
  frame = window.setTimeout(() => {
    frame = 0;
    paintTextHighlights();
    const view = context?.view();
    if (!view || !view.dom.isConnected || view.composing) return;
    const cm = context?.source();
    if (cm) {
      // 源码阶段统计真实 Markdown（含语法字符）；不为统计强制生成富文本投影。
      if (!cm.composing) postSourceStats(cm);
      if (opened && cm.state.doc.toString() !== matchedSource) { collectMatches(); paintSearch(); }
      return;
    }
    lastStatsDoc = null;
    const parts = partsFor(view.state.doc);
    let total = countCache.get(view.state.doc);
    if (!total) {
      total = countText(parts.map((part) => part.text).join('\n'));
      countCache.set(view.state.doc, total);
    }
    let selectedText = '';
    let hasSelection = !view.state.selection.empty;
    const input = document.activeElement;
    const embeddedDom = input instanceof HTMLElement ? input.closest<HTMLElement>('.cm-editor') : null;
    const embedded = embeddedDom && view.dom.contains(embeddedDom) ? CmView.findFromDOM(embeddedDom) : null;
    if (embedded) {
      const selection = embedded.state.selection.main;
      hasSelection = !selection.empty;
      if (embedded.dom.closest('.mica-html-block')) {
        const part = htmlText(embedded.state.doc.toString());
        selectedText = part.ranges.map((range, i) => range.from >= selection.from && range.to <= selection.to ? part.text[i] : '').join('');
      } else selectedText = embedded.state.sliceDoc(selection.from, selection.to);
    } else if (input instanceof HTMLTextAreaElement && view.dom.contains(input)) {
      hasSelection = input.selectionStart !== input.selectionEnd;
      selectedText = input.value.slice(input.selectionStart, input.selectionEnd);
    } else if (hasSelection) {
      const ranges = view.state.selection.ranges;
      selectedText = parts.map((part) => {
        if (part.attr) return ranges.some((range) => range.$from.pos <= part.pos && range.$to.pos >= part.pos + 1) ? part.text : '';
        return part.ranges.map((mapped, i) => ranges.some((range) => mapped.from >= range.$from.pos && mapped.to <= range.$to.pos) ? part.text[i] : '').join('');
      }).join('\n');
    }
    const selected = countText(selectedText);
    notify('editor.stats', { ...total, hasSelection, selectedWords: selected.words, selectedChars: selected.chars, selectedCharsWithSpaces: selected.charsWithSpaces, selectedHan: selected.han });
    if (opened && view.state.doc !== matchedDoc) {
      collectMatches(); paintSearch();
    }
  }, context?.source()
    ? 220
    : (context?.view()?.state.doc.content.size ?? 0) >= 100_000
      ? 900
      : 60);
}

export function setupDocumentTools(value: ToolsContext) {
  statsSequence++; pendingStats = null; lastStatsDoc = null;
  sourceHeadings = [];
  sourceOutlineReady = false;
  context = value;
  matchedDoc = null; matchedSource = null; current = 0;
  refreshDocumentTools();
}

export function createDocumentToolsPlugin() {
  return new Plugin({
    key: refreshKey,
    props: { decorations(state) {
      if (!opened || context?.source() || state.doc !== matchedDoc) return null;
      const decorations: Decoration[] = [];
      matches.forEach((hit, index) => {
        const attrs = { class: index === current ? 'mica-search-current' : 'mica-search-match' };
        if (hit.part.attr) {
          const node = state.doc.nodeAt(hit.part.pos);
          if (node) decorations.push(Decoration.node(hit.part.pos, hit.part.pos + node.nodeSize, attrs));
        }
      });
      return DecorationSet.create(state.doc, decorations);
    } },
    view(view) {
      document.addEventListener('selectionchange', refreshDocumentTools, true);
      view.dom.addEventListener('select', refreshDocumentTools, true);
      return { update: refreshDocumentTools, destroy() {
        CSS.highlights.delete('mica-search'); CSS.highlights.delete('mica-search-current');
        document.removeEventListener('selectionchange', refreshDocumentTools, true);
        view.dom.removeEventListener('select', refreshDocumentTools, true);
      } };
    },
  });
}
