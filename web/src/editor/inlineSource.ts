// 行内源码元素：Markdown 区分符和内容都保留为 ProseMirror 的真实文本。
//
// MarkText 的核心做法不是把 `code` / $math$ 变成原子节点，而是保留整段源码字符串，tokenizer
// 只提供范围，渲染层再隐藏区分符或绘制预览。本模块在 ProseMirror 中复现同一原则：
//   · mark 标定语义内容和真实边界，边界经受控 raw mdast 节点完成稳定 Markdown 往返；
//   · decoration 负责区分符显隐、代码外观和 KaTeX 预览；
//   · 删除、方向键、选区全部交给原生文本模型，不再维护嵌套 input / NodeSelection。
import type { Mark, Node as ProseNode } from '@milkdown/prose/model';
import { RecentCache } from './core/recentCache';
import { ownsViewportGeometry } from './core/scrollCoordinator';
import { Plugin, PluginKey, TextSelection, EditorState as ProseState } from '@milkdown/prose/state';
import { StepMap } from '@milkdown/prose/transform';
import type { Command, EditorState, Transaction } from '@milkdown/prose/state';
import { Decoration, DecorationSet } from '@milkdown/prose/view';
import type { EditorView } from '@milkdown/prose/view';
import { remarkCtx } from '@milkdown/core';
import { $markSchema, $prose, $remark } from '@milkdown/utils';
import { renderMathInline, renderMathPreview } from './mathView';
import { getEditorOverlay } from './tableToolbar';
import { renderInlineHtmlPreview } from './htmlNode';
import { request } from '../ipc/bridge';
import { colorOpening, colorRanges } from './inlineColors';

export type InlineSourceKind = 'code' | 'math' | 'html' | 'strong' | 'emphasis' | 'strikethrough' | 'link';
type InlineFormatKind = 'strong' | 'emphasis' | 'strikethrough' | 'link';

const CODE_MARK = 'mica_inline_code_source';
const MATH_MARK = 'mica_inline_math_source';
const STRONG_MARK = 'mica_inline_strong_source';
const EMPHASIS_MARK = 'mica_inline_emphasis_source';
const STRIKETHROUGH_MARK = 'mica_inline_strikethrough_source';
const LINK_MARK = 'mica_inline_link_source';
const HTML_MARK = 'mica_inline_html_source';
const FORMAT_MARKER = 'mica_inline_format_marker';
const ESCAPE_MARK = 'mica_inline_escape_source';
const RAW_PUNCTUATION_MARK = 'mica_inline_raw_punctuation';
const FORMAT_MARKER_MDAST = 'micaFormatMarker';
const ESCAPED_TEXT_MDAST = 'micaEscapedText';
const RAW_PUNCTUATION_MDAST = 'micaRawPunctuation';
const INLINE_SOURCE_REFRESH = 'mica-inline-source-refresh';
const INLINE_SOURCE_LOCAL_REFRESH = 'mica-inline-source-local-refresh';
const INLINE_SOURCE_VIEWPORT_REFRESH = 'mica-inline-source-viewport-refresh';
const inlineSourceDecorationKey = new PluginKey<DecorationSet>('mica-inline-source-decoration');
const LARGE_DOCUMENT_SIZE = 100_000;
const largeDocument = (state: EditorState) => state.doc.content.size >= LARGE_DOCUMENT_SIZE;
export const inlineSourceRefreshMeta = (doc: ProseNode) =>
  doc.content.size >= LARGE_DOCUMENT_SIZE ? INLINE_SOURCE_LOCAL_REFRESH : INLINE_SOURCE_REFRESH;
let inlineSourceComposingView: EditorView | null = null;
let inlineSourceCompositionEndTimer = 0;
let inlineSourceCompositionEpoch = 0;
let initialViewportHint: { doc: ProseNode; pos: number } | null = null;

/** 与有界块共用加载目标，首帧就建立阅读位置附近的装饰，而不是先格式化文首。 */
export function prepareInlineViewport(doc: ProseNode, pos: number | null): void {
  initialViewportHint = { doc, pos: Math.max(0, Math.min(pos ?? 0, doc.content.size)) };
}

export function clearInlineViewportHint(): void { initialViewportHint = null; }

function clearInlineSourceCompositionEndTimer(): void {
  if (!inlineSourceCompositionEndTimer) return;
  window.clearTimeout(inlineSourceCompositionEndTimer);
  inlineSourceCompositionEndTimer = 0;
}

function isEscapablePunctuation(value: string): boolean {
  if (value.length !== 1) return false;
  const code = value.charCodeAt(0);
  return (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e);
}

function decodeBackslashEscapes(raw: string): string {
  let decoded = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw.charAt(i) === '\\' && i + 1 < raw.length && isEscapablePunctuation(raw.charAt(i + 1))) {
      decoded += raw.charAt(++i);
    } else {
      decoded += raw.charAt(i);
    }
  }
  return decoded;
}

interface EscapeTreeNode {
  type: string;
  value?: unknown;
  url?: unknown;
  title?: unknown;
  micaLinkOpen?: string;
  micaLinkClose?: string;
  children?: EscapeTreeNode[];
  position?: { start?: { offset?: number }; end?: { offset?: number } };
}

interface LinkSourceParts {
  open: string;
  close: string;
  labelFrom: number;
  labelTo: number;
}

function scanLinkLabelEnd(raw: string): number | null {
  if (!raw.startsWith('[')) return null;
  let depth = 0;
  let codeRun = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charAt(i);
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '`') {
      let width = 1;
      while (raw.charAt(i + width) === '`') width++;
      if (codeRun === 0) codeRun = width;
      else if (codeRun === width) codeRun = 0;
      i += width - 1;
      continue;
    }
    if (codeRun > 0) continue;
    if (ch === '[') depth++;
    else if (ch === ']' && --depth === 0) return i;
  }
  return null;
}

function linkSourceParts(node: EscapeTreeNode, source: string): LinkSourceParts | null {
  const from = node.position?.start?.offset;
  const to = node.position?.end?.offset;
  if (from == null || to == null || from >= to) return null;

  const positioned = (node.children ?? []).flatMap((child) => {
    const childFrom = child.position?.start?.offset;
    const childTo = child.position?.end?.offset;
    return childFrom == null || childTo == null ? [] : [{ from: childFrom, to: childTo }];
  });
  if (positioned.length) {
    const labelFrom = Math.min(...positioned.map((part) => part.from));
    const labelTo = Math.max(...positioned.map((part) => part.to));
    if (labelFrom >= from && labelTo <= to && labelFrom <= labelTo) {
      return {
        open: source.slice(from, labelFrom),
        close: source.slice(labelTo, to),
        labelFrom,
        labelTo,
      };
    }
  }

  const raw = source.slice(from, to);
  if (raw.startsWith('<') && raw.endsWith('>')) {
    return { open: '<', close: '>', labelFrom: from + 1, labelTo: to - 1 };
  }
  const labelEnd = scanLinkLabelEnd(raw);
  if (labelEnd != null) {
    return {
      open: raw.slice(0, 1),
      close: raw.slice(labelEnd),
      labelFrom: from + 1,
      labelTo: from + labelEnd,
    };
  }
  // GFM 裸链接没有 Markdown 边界，整段文本就是可见标签。
  return { open: '', close: '', labelFrom: from, labelTo: to };
}

function captureLinkSource(tree: EscapeTreeNode, source: string): void {
  const visit = (node: EscapeTreeNode) => {
    if (node.type === 'link') {
      const parts = linkSourceParts(node, source);
      if (parts) {
        node.micaLinkOpen = parts.open;
        node.micaLinkClose = parts.close;
      }
    }
    node.children?.forEach(visit);
  };
  visit(tree);
}

function findSourceText(
  source: string,
  decoded: string,
  searchFrom: number,
  searchTo: number,
): { from: number; to: number } | null {
  if (!decoded || searchFrom >= searchTo) return null;
  for (let from = searchFrom; from < searchTo; from++) {
    let rawAt = from;
    let decodedAt = 0;
    let hasEscape = false;
    while (rawAt < searchTo && decodedAt < decoded.length) {
      if (source.charAt(rawAt) === '\\' && rawAt + 1 < searchTo &&
        isEscapablePunctuation(source.charAt(rawAt + 1))) {
        if (source.charAt(rawAt + 1) !== decoded.charAt(decodedAt)) break;
        hasEscape = true;
        rawAt += 2;
      } else {
        if (source.charAt(rawAt) !== decoded.charAt(decodedAt)) break;
        rawAt++;
      }
      decodedAt++;
    }
    if (decodedAt === decoded.length && (hasEscape || /[*_~<>`]/.test(decoded))) return { from, to: rawAt };
  }
  return null;
}

function preserveInlineSourceText(tree: EscapeTreeNode, source: string): void {
  const visit = (parent: EscapeTreeNode, inheritedFrom = 0, inheritedTo = source.length) => {
    const children = parent.children;
    if (!children) return;
    const parentFrom = parent.position?.start?.offset ?? inheritedFrom;
    const parentTo = parent.position?.end?.offset ?? inheritedTo;
    let cursor = parentFrom;
    const next: EscapeTreeNode[] = [];
    for (const child of children) {
      if (child.type !== 'text' || typeof child.value !== 'string') {
        visit(child, cursor, parentTo);
        next.push(child);
        const childEnd = child.position?.end?.offset;
        if (childEnd != null) cursor = Math.max(cursor, childEnd);
        else if (child.type === 'break') {
          const newline = source.indexOf('\n', cursor);
          if (newline >= 0 && newline < parentTo) cursor = newline + 1;
        }
        continue;
      }
      let from = child.position?.start?.offset;
      let to = child.position?.end?.offset;
      if (from == null || to == null) {
        const located = findSourceText(source, child.value, cursor, parentTo);
        from = located?.from;
        to = located?.to;
      }
      if (from == null || to == null) {
        next.push(child);
        continue;
      }
      cursor = Math.max(cursor, to);
      const raw = source.slice(from, to);
      // 只接管源码与 mdast 文本除反斜杠转义外完全一致的节点；实体、字符引用等交回 remark。
      if (decodeBackslashEscapes(raw) !== child.value) {
        next.push(child);
        continue;
      }
      let plainStart = 0;
      for (let i = 0; i < raw.length; i++) {
        const escaped = raw.charAt(i) === '\\' && i + 1 < raw.length &&
          isEscapablePunctuation(raw.charAt(i + 1));
        const rawPunctuation = raw.charAt(i) === '*' || raw.charAt(i) === '_' || raw.charAt(i) === '~' || raw.charAt(i) === '`' ||
          raw.charAt(i) === '<' || raw.charAt(i) === '>';
        if (!escaped && !rawPunctuation) continue;
        if (i > plainStart) next.push({ type: 'text', value: raw.slice(plainStart, i) });
        if (escaped) {
          next.push({ type: ESCAPED_TEXT_MDAST, value: raw.slice(i, i + 2) });
          i++;
        } else {
          next.push({ type: RAW_PUNCTUATION_MDAST, value: raw.charAt(i) });
        }
        plainStart = i + 1;
      }
      if (plainStart < raw.length) next.push({ type: 'text', value: raw.slice(plainStart) });
    }
    parent.children = next;
  };
  visit(tree);
}

interface FormatMarkerMdastNode {
  type: typeof FORMAT_MARKER_MDAST;
  value?: string;
}

type FormatMarkerHandler = ((node: FormatMarkerMdastNode) => string) & {
  peek?: (node: FormatMarkerMdastNode) => string;
};

// 格式边界既不是普通正文，也不是用户 HTML。给它单独的 mdast 节点可让 stringify 原样写出
// `*` / `_`，同时避免 mdast-util-to-markdown 对“换行后紧邻 html”的特殊空格化处理吞掉硬换行。
const formatMarkerHandler: FormatMarkerHandler = (node) => String(node.value ?? '');
formatMarkerHandler.peek = formatMarkerHandler;

export const inlineSourceRemark = $remark('micaInlineSource', () => {
  return function (this: unknown) {
    const self = this as { data?: () => { toMarkdownExtensions?: unknown[] } };
    const data = self.data?.();
    if (!data) return;
    const extensions = data.toMarkdownExtensions || (data.toMarkdownExtensions = []);
    extensions.push({
      handlers: {
        [FORMAT_MARKER_MDAST]: formatMarkerHandler,
        [RAW_PUNCTUATION_MDAST]: formatMarkerHandler,
      },
    });
    return (tree: unknown, file: { value?: unknown }) => {
      if (typeof file.value === 'string') {
        const source = file.value;
        captureLinkSource(tree as EscapeTreeNode, source);
        preserveInlineSourceText(tree as EscapeTreeNode, source);
      }
    };
  };
});

function codeDelimiterFor(value: string): string {
  let longest = 0;
  for (const run of value.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  return '`'.repeat(Math.max(1, longest + 1));
}

function validCodeRaw(raw: string, delimiter: string): boolean {
  return delimiter.length > 0 && raw.length > delimiter.length * 2 &&
    raw.startsWith(delimiter) && raw.endsWith(delimiter);
}

function validMathRaw(raw: string): boolean {
  return raw.length > 2 && raw.startsWith('$') && raw.endsWith('$');
}

export const inlineCodeSourceMark = $markSchema(CODE_MARK, () => ({
  code: true,
  inclusive: false,
  excludes: CODE_MARK,
  attrs: { delimiter: { default: '`' } },
  parseDOM: [{
    tag: 'span[data-mica-inline-source="code"]',
    getAttrs: (dom) => ({ delimiter: (dom as HTMLElement).dataset.delimiter || '`' }),
  }],
  toDOM: (mark) => [
    'span',
    {
      class: 'mica-inline-source mica-inline-code-source',
      'data-mica-inline-source': 'code',
      'data-delimiter': String(mark.attrs.delimiter || '`'),
      spellcheck: 'false',
    },
    0,
  ],
  parseMarkdown: {
    match: (node) => node.type === 'inlineCode',
    runner: (state, node, markType) => {
      const value = String(node.value ?? '');
      const delimiter = codeDelimiterFor(value);
      state.openMark(markType, { delimiter }).addText(`${delimiter}${value}${delimiter}`).closeMark(markType);
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === CODE_MARK,
    runner: (state, mark, node) => {
      const raw = node.text ?? '';
      const delimiter = String(mark.attrs.delimiter || '`');
      if (!validCodeRaw(raw, delimiter)) return false;
      state.withMark(mark, 'inlineCode', raw.slice(delimiter.length, -delimiter.length));
      return true;
    },
  },
}));

export const inlineMathSourceMark = $markSchema(MATH_MARK, () => ({
  inclusive: false,
  excludes: MATH_MARK,
  parseDOM: [{ tag: 'span[data-mica-inline-source="math"]' }],
  toDOM: () => [
    'span',
    { class: 'mica-inline-source mica-inline-math-source', 'data-mica-inline-source': 'math', spellcheck: 'false' },
    0,
  ],
  parseMarkdown: {
    match: (node) => node.type === 'inlineMath',
    runner: (state, node, markType) => {
      state.openMark(markType).addText(`$${String(node.value ?? '')}$`).closeMark(markType);
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === MATH_MARK,
    runner: (state, mark, node) => {
      const raw = node.text ?? '';
      if (!validMathRaw(raw)) return false;
      state.withMark(mark, 'inlineMath', raw.slice(1, -1));
      return true;
    },
  },
}));

export const inlineHtmlSourceMark = $markSchema(HTML_MARK, () => ({
  inclusive: false,
  excludes: HTML_MARK,
  parseDOM: [{ tag: 'span[data-mica-inline-source="html"]' }],
  toDOM: () => [
    'span',
    { class: 'mica-inline-source mica-inline-html-source', 'data-mica-inline-source': 'html', spellcheck: 'false' },
    0,
  ],
  parseMarkdown: {
    match: (node) => node.type === 'mica_html_inline_source',
    runner: (state, node, markType) => {
      const raw = String(node.value ?? '');
      if (raw) state.openMark(markType).addText(raw).closeMark(markType);
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === HTML_MARK,
    runner: (state, _mark, node) => {
      const raw = node.text ?? '';
      if (!raw) return false;
      state.addNode(FORMAT_MARKER_MDAST, undefined, raw);
      return true;
    },
  },
}));

export const inlineStrongSourceMark = $markSchema(STRONG_MARK, () => ({
  inclusive: false,
  priority: 10,
  attrs: { delimiter: { default: '**' } },
  parseDOM: [{
    tag: 'strong[data-mica-inline-source="strong"]',
    getAttrs: (dom) => ({ delimiter: (dom as HTMLElement).dataset.delimiter || '**' }),
  }],
  toDOM: (mark) => [
    'strong',
    {
      class: 'mica-inline-source mica-inline-strong-source',
      'data-mica-inline-source': 'strong',
      'data-delimiter': String(mark.attrs.delimiter || '**'),
    },
    0,
  ],
  parseMarkdown: {
    match: (node) => node.type === 'strong',
    runner: (state, node, markType) => {
      const marker = String(node.marker || '*').charAt(0) === '_' ? '_' : '*';
      const delimiter = marker.repeat(2);
      const markerType = state.schema.marks[FORMAT_MARKER];
      state.openMark(markerType, { kind: 'strong', side: 'open', delimiter }).addText(delimiter).closeMark(markerType);
      state.openMark(markType, { delimiter }).next(node.children).closeMark(markType);
      state.openMark(markerType, { kind: 'strong', side: 'close', delimiter }).addText(delimiter).closeMark(markerType);
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === STRONG_MARK,
    // 语义 mark 只负责所见即所得样式。真实 Markdown 边界由 FORMAT_MARKER 输出，
    // 避免嵌套和长串形成交叉 mark 区间后被 SerializerState 拆坏。
    runner: () => false,
  },
}));

export const inlineEmphasisSourceMark = $markSchema(EMPHASIS_MARK, () => ({
  inclusive: false,
  priority: 20,
  attrs: { delimiter: { default: '*' } },
  parseDOM: [{
    tag: 'em[data-mica-inline-source="emphasis"]',
    getAttrs: (dom) => ({ delimiter: (dom as HTMLElement).dataset.delimiter || '*' }),
  }],
  toDOM: (mark) => [
    'em',
    {
      class: 'mica-inline-source mica-inline-emphasis-source',
      'data-mica-inline-source': 'emphasis',
      'data-delimiter': String(mark.attrs.delimiter || '*'),
    },
    0,
  ],
  parseMarkdown: {
    match: (node) => node.type === 'emphasis',
    runner: (state, node, markType) => {
      const delimiter = String(node.marker || '*').charAt(0) === '_' ? '_' : '*';
      const markerType = state.schema.marks[FORMAT_MARKER];
      state.openMark(markerType, { kind: 'emphasis', side: 'open', delimiter }).addText(delimiter).closeMark(markerType);
      state.openMark(markType, { delimiter }).next(node.children).closeMark(markType);
      state.openMark(markerType, { kind: 'emphasis', side: 'close', delimiter }).addText(delimiter).closeMark(markerType);
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === EMPHASIS_MARK,
    runner: () => false,
  },
}));

export const inlineStrikethroughSourceMark = $markSchema(STRIKETHROUGH_MARK, () => ({
  inclusive: false,
  priority: 30,
  attrs: { delimiter: { default: '~~' } },
  parseDOM: [{ tag: 'del[data-mica-inline-source="strikethrough"]' }],
  toDOM: () => [
    'del',
    {
      class: 'mica-inline-source mica-inline-strikethrough-source',
      'data-mica-inline-source': 'strikethrough',
      'data-delimiter': '~~',
    },
    0,
  ],
  parseMarkdown: {
    match: (node) => node.type === 'delete',
    runner: (state, node, markType) => {
      const markerType = state.schema.marks[FORMAT_MARKER];
      state.openMark(markerType, { kind: 'strikethrough', side: 'open', delimiter: '~~' }).addText('~~').closeMark(markerType);
      state.openMark(markType, { delimiter: '~~' }).next(node.children).closeMark(markType);
      state.openMark(markerType, { kind: 'strikethrough', side: 'close', delimiter: '~~' }).addText('~~').closeMark(markerType);
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === STRIKETHROUGH_MARK,
    runner: () => false,
  },
}));

function fallbackLinkClose(href: string, title: string | null): string {
  const destination = href.replace(/[\s<>\\]/g, (ch) => encodeURIComponent(ch));
  const wrapped = /[()]/.test(destination) ? `<${destination}>` : destination;
  const titleSource = title == null ? '' : ` "${title.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ')}"`;
  return `](${wrapped}${titleSource})`;
}

export const inlineLinkSourceMark = $markSchema(LINK_MARK, () => ({
  inclusive: false,
  priority: 40,
  attrs: {
    href: { default: '' },
    title: { default: null },
    delimiter: { default: '[' },
    closeDelimiter: { default: ']()' },
  },
  parseDOM: [{
    tag: 'a[href]',
    getAttrs: (dom) => {
      const element = dom as HTMLAnchorElement;
      return {
        href: element.getAttribute('href') || '',
        title: element.getAttribute('title'),
        delimiter: element.dataset.micaLinkOpen || '',
        closeDelimiter: element.dataset.micaLinkClose || '',
      };
    },
  }],
  toDOM: (mark) => {
    const href = String(mark.attrs.href || '');
    const title = typeof mark.attrs.title === 'string' ? mark.attrs.title : null;
    return [
      'a',
      {
        class: 'mica-inline-source mica-inline-link-source',
        'data-mica-inline-source': 'link',
        'data-mica-link-open': String(mark.attrs.delimiter || ''),
        'data-mica-link-close': String(mark.attrs.closeDelimiter || ''),
        href,
        ...(title == null ? {} : { title }),
      },
      0,
    ];
  },
  parseMarkdown: {
    match: (node) => node.type === 'link',
    runner: (state, node, markType) => {
      const href = String(node.url ?? '');
      const title = typeof node.title === 'string' ? node.title : null;
      const delimiter = typeof node.micaLinkOpen === 'string' ? node.micaLinkOpen : '[';
      const closeDelimiter = typeof node.micaLinkClose === 'string'
        ? node.micaLinkClose
        : fallbackLinkClose(href, title);
      const markerType = state.schema.marks[FORMAT_MARKER];
      if (delimiter) {
        state.openMark(markerType, { kind: 'link', side: 'open', delimiter }).addText(delimiter).closeMark(markerType);
      }
      state.openMark(markType, { href, title, delimiter, closeDelimiter }).next(node.children).closeMark(markType);
      if (closeDelimiter) {
        state.openMark(markerType, { kind: 'link', side: 'close', delimiter: closeDelimiter })
          .addText(closeDelimiter)
          .closeMark(markerType);
      }
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === LINK_MARK,
    runner: (state, _mark, node) => {
      // 链接标签同样属于真实源码。若交给通用 text/link serializer，GFM 裸 URL 会被改写成
      // `[https\://...](https://...)`，尖括号也会被补反斜杠；这里与两侧 marker 一样原样输出。
      const raw = node.text ?? '';
      if (!raw) return false;
      state.addNode(FORMAT_MARKER_MDAST, undefined, raw);
      return true;
    },
  },
}));

export const inlineFormatMarkerMark = $markSchema(FORMAT_MARKER, () => ({
  inclusive: false,
  priority: 0,
  excludes: FORMAT_MARKER,
  attrs: {
    kind: { default: 'strong' },
    side: { default: 'open' },
    delimiter: { default: '**' },
  },
  parseDOM: [{
    tag: 'span[data-mica-format-marker]',
    getAttrs: (dom) => {
      const el = dom as HTMLElement;
      return {
        kind: el.dataset.micaFormatMarker || 'strong',
        side: el.dataset.side || 'open',
        delimiter: el.dataset.delimiter || '**',
      };
    },
  }],
  toDOM: (mark) => [
    'span',
    {
      'data-mica-format-marker': String(mark.attrs.kind || 'strong'),
      'data-side': String(mark.attrs.side || 'open'),
      'data-delimiter': String(mark.attrs.delimiter || '**'),
    },
    0,
  ],
  parseMarkdown: { match: () => false, runner: () => {} },
  toMarkdown: {
    match: (mark) => mark.type.name === FORMAT_MARKER,
    runner: (state, _mark, node) => {
      // 这是受 tokenizer 确认的真实边界。专用 mdast 节点由 inlineSourceRemark 原样写出；
      // 普通正文仍是 text node，多余星号会继续按上下文自动转义。
      const raw = node.text ?? '';
      if (raw) state.addNode(FORMAT_MARKER_MDAST, undefined, raw);
      return true;
    },
  },
}));

export const inlineEscapeSourceMark = $markSchema(ESCAPE_MARK, () => ({
  inclusive: false,
  priority: 0,
  excludes: ESCAPE_MARK,
  parseDOM: [{ tag: 'span[data-mica-inline-escape]' }],
  toDOM: () => ['span', { class: 'mica-inline-escape-source', 'data-mica-inline-escape': 'true' }, 0],
  parseMarkdown: {
    match: (node) => node.type === ESCAPED_TEXT_MDAST,
    runner: (state, node, markType) => {
      state.openMark(markType).addText(String(node.value ?? '')).closeMark(markType);
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === ESCAPE_MARK,
    runner: (state, _mark, node) => {
      const raw = node.text ?? '';
      let valid = raw.length >= 2 && raw.length % 2 === 0;
      for (let i = 0; valid && i < raw.length; i += 2) {
        valid = raw.charAt(i) === '\\' && isEscapablePunctuation(raw.charAt(i + 1));
      }
      if (!valid) return false;
      state.addNode(FORMAT_MARKER_MDAST, undefined, raw);
      return true;
    },
  },
}));

export const inlineRawPunctuationMark = $markSchema(RAW_PUNCTUATION_MARK, () => ({
  inclusive: false,
  priority: 0,
  excludes: RAW_PUNCTUATION_MARK,
  parseDOM: [{ tag: 'span[data-mica-raw-punctuation]' }],
  toDOM: () => ['span', { 'data-mica-raw-punctuation': 'true' }, 0],
  parseMarkdown: {
    match: (node) => node.type === RAW_PUNCTUATION_MDAST,
    runner: (state, node, markType) => {
      state.openMark(markType).addText(String(node.value ?? '')).closeMark(markType);
    },
  },
  toMarkdown: {
    match: (mark) => mark.type.name === RAW_PUNCTUATION_MARK,
    runner: (state, _mark, node) => {
      const raw = node.text ?? '';
      if (!raw || !/^[*_~<>`]+$/.test(raw)) return false;
      state.addNode(RAW_PUNCTUATION_MDAST, undefined, raw);
      return true;
    },
  },
}));

interface SourceToken {
  kind: InlineSourceKind;
  from: number;
  to: number;
  delimiter: string;
  closeDelimiter?: string;
  content: string;
  href?: string;
  title?: string | null;
}

interface SourceMarkRange {
  kind: InlineSourceKind;
  from: number;
  to: number;
  mark: Mark;
}

interface FormatMarkerRange {
  kind: InlineFormatKind;
  side: 'open' | 'close';
  from: number;
  to: number;
  delimiter: string;
  mark: Mark;
}

interface EscapeRange {
  from: number;
  to: number;
  mark?: Mark;
}

interface MarkdownAstNode {
  type: string;
  value?: unknown;
  url?: unknown;
  title?: unknown;
  micaLinkOpen?: string;
  micaLinkClose?: string;
  children?: MarkdownAstNode[];
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
}

let parseMarkdownBlock: ((markdown: string) => MarkdownAstNode) | null = null;
export function parseTextMarkdown(markdown: string): MarkdownAstNode | null {
  return parseMarkdownBlock?.(markdown) ?? null;
}
const markdownTokenCache = new Map<string, SourceToken[]>();

interface DelimiterRun {
  marker: '*' | '_';
  from: number;
  to: number;
}

interface FormatCandidate {
  openRun: DelimiterRun;
  closeRun: DelimiterRun;
  openClaim: DelimiterClaim;
  closeClaim: DelimiterClaim;
}

interface DelimiterClaim {
  side: 'open' | 'close';
  actualFrom: number;
  actualTo: number;
  edgeFrom: number;
  edgeTo: number;
}

function isEscapedDelimiter(text: string, at: number): boolean {
  let slashes = 0;
  for (let i = at - 1; i >= 0 && text.charAt(i) === '\\'; i--) slashes++;
  return slashes % 2 === 1;
}

function delimiterRunAt(text: string, at: number): DelimiterRun | null {
  const marker = text.charAt(at);
  if ((marker !== '*' && marker !== '_') || isEscapedDelimiter(text, at)) return null;
  let from = at;
  let to = at + 1;
  while (from > 0 && text.charAt(from - 1) === marker && !isEscapedDelimiter(text, from - 1)) from--;
  while (to < text.length && text.charAt(to) === marker && !isEscapedDelimiter(text, to)) to++;
  return { marker, from, to };
}

function sameRun(a: DelimiterRun, b: DelimiterRun): boolean {
  return a.marker === b.marker && a.from === b.from && a.to === b.to;
}

function formatCandidate(
  node: MarkdownAstNode,
  text: string,
  clusterParent: FormatCandidate | null,
): FormatCandidate | null {
  if (node.type !== 'strong' && node.type !== 'emphasis') return null;
  const from = node.position?.start?.offset;
  const to = node.position?.end?.offset;
  const width = node.type === 'strong' ? 2 : 1;
  if (from == null || to == null || to - from <= width * 2) return null;
  const openRun = delimiterRunAt(text, from);
  const closeRun = delimiterRunAt(text, to - 1);
  if (!openRun || !closeRun || openRun.marker !== closeRun.marker) return null;

  // ***text*** 在 mdast 中是 emphasis > strong。两层共享同一对 delimiter run，
  // 对 Mica 来说它们是一个三字符边界组，只建立一个候选，后面再展开成粗斜体两层。
  if (clusterParent && sameRun(openRun, clusterParent.openRun) && sameRun(closeRun, clusterParent.closeRun)) {
    return clusterParent;
  }

  const candidate = {} as FormatCandidate;
  candidate.openRun = openRun;
  candidate.closeRun = closeRun;
  candidate.openClaim = {
    side: 'open',
    actualFrom: from,
    actualTo: from + width,
    edgeFrom: from,
    edgeTo: from + width,
  };
  candidate.closeClaim = {
    side: 'close',
    actualFrom: to - width,
    actualTo: to,
    edgeFrom: to - width,
    edgeTo: to,
  };
  return candidate;
}

function allocateDelimiterClaims(candidates: FormatCandidate[]): void {
  const byRun = new Map<string, { run: DelimiterRun; claims: DelimiterClaim[] }>();
  for (const candidate of candidates) {
    for (const claim of [candidate.openClaim, candidate.closeClaim]) {
      const run = claim.side === 'open' ? candidate.openRun : candidate.closeRun;
      const key = `${run.marker}:${run.from}:${run.to}`;
      const entry = byRun.get(key) ?? { run, claims: [] };
      entry.claims.push(claim);
      byRun.set(key, entry);
    }
  }

  for (const { run, claims } of byRun.values()) {
    claims.sort((a, b) => a.actualFrom - b.actualFrom || a.actualTo - b.actualTo);
    for (let i = 0; i < claims.length; i++) {
      const claim = claims[i];
      // 同一串既关闭旧格式又打开新格式时，关闭占左侧，打开占右侧。
      // 串首/串尾没有别的 claim，便延伸到物理 run 边缘，实现“最远边界”。
      claim.edgeFrom = i === 0 ? run.from : claims[i - 1].actualTo;
      claim.edgeTo = i === claims.length - 1 ? run.to : claims[i + 1].actualFrom;
    }
  }
}

export function formatTokensFromAst(root: MarkdownAstNode, text: string): SourceToken[] {
  const candidates: FormatCandidate[] = [];
  const visit = (node: MarkdownAstNode, clusterParent: FormatCandidate | null) => {
    if (node.type === 'inlineCode' || node.type === 'inlineMath') return;
    const candidate = formatCandidate(node, text, clusterParent);
    const nextParent = candidate ?? clusterParent;
    if (candidate && candidate !== clusterParent) candidates.push(candidate);
    node.children?.forEach((child) => visit(child, nextParent));
  };
  visit(root, null);
  allocateDelimiterClaims(candidates);

  const tokens: SourceToken[] = [];
  for (const candidate of candidates) {
    const openCapacity = candidate.openClaim.edgeTo - candidate.openClaim.edgeFrom;
    const closeCapacity = candidate.closeClaim.edgeTo - candidate.closeClaim.edgeFrom;
    const width = Math.min(3, openCapacity, closeCapacity);
    if (width <= 0) continue;
    const from = candidate.openClaim.edgeFrom;
    const to = candidate.closeClaim.edgeTo;
    if (to - from <= width * 2) continue;
    const marker = candidate.openRun.marker;

    if (width === 1 || width === 3) {
      tokens.push({
        kind: 'emphasis',
        from,
        to,
        delimiter: marker,
        content: text.slice(from + 1, to - 1),
      });
    }
    if (width >= 2) {
      const strongFrom = width === 3 ? from + 1 : from;
      const strongTo = width === 3 ? to - 1 : to;
      tokens.push({
        kind: 'strong',
        from: strongFrom,
        to: strongTo,
        delimiter: marker.repeat(2),
        content: text.slice(strongFrom + 2, strongTo - 2),
      });
    }
  }
  return tokens;
}

const HTML_VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);
const HTML_BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'body', 'canvas', 'dd', 'details', 'dialog', 'div',
  'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5',
  'h6', 'head', 'header', 'hr', 'html', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
]);

function htmlTagInfo(raw: string): { kind: 'open' | 'close' | 'self'; name: string } | null {
  const value = raw.trim();
  let match = /^<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>$/.exec(value);
  if (match) return { kind: 'close', name: match[1].toLowerCase() };
  match = /^<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*\/>$/.exec(value);
  if (match) return { kind: 'self', name: match[1].toLowerCase() };
  match = /^<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>$/.exec(value);
  if (!match) return null;
  const name = match[1].toLowerCase();
  return { kind: HTML_VOID_TAGS.has(name) ? 'self' : 'open', name };
}

function completeHtmlName(raw: string): string | null {
  const match = /^<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>[\s\S]*<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>$/.exec(raw.trim());
  return match && match[1].toLowerCase() === match[2].toLowerCase() ? match[1].toLowerCase() : null;
}

function inlineAnchorPrefix(raw: string): { name: string; length: number; source: string } | null {
  const match = /^<([a-zA-Z][a-zA-Z0-9-]*)\b([^<>]*)>[^<>]*<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>/.exec(raw);
  if (!match || match[1].toLowerCase() !== match[3].toLowerCase() || !isInlineAnchorOpen(match[0])) return null;
  return { name: match[1].toLowerCase(), length: match[0].length, source: match[0] };
}

function isInlineAnchorOpen(raw: string): boolean {
  return /\b(?:id|name)\s*=/.test(raw) && !/\bhref\s*=/.test(raw) && !/\bstyle\s*=/.test(raw);
}

function htmlTokensFromAst(root: MarkdownAstNode, text: string): SourceToken[] {
  const tokens: SourceToken[] = [];
  const visit = (parent: MarkdownAstNode) => {
    const children = parent.children ?? [];
    const stack: Array<{ name: string; from: number; openEnd: number; index: number }> = [];
    for (let index = 0; index < children.length; index++) {
      const child = children[index];
      if (child.type !== 'html') {
        visit(child);
        continue;
      }
      const from = child.position?.start?.offset;
      const to = child.position?.end?.offset;
      if (from == null || to == null || from >= to) continue;
      const raw = text.slice(from, to);
      const info = htmlTagInfo(raw);
      if (!info) {
        const name = completeHtmlName(raw);
        if (name && name !== 'img' && (!HTML_BLOCK_TAGS.has(name) || isInlineAnchorOpen(raw))) {
          tokens.push({ kind: 'html', from, to, delimiter: '', content: raw });
        } else {
          const anchor = inlineAnchorPrefix(raw);
          if (anchor) {
            tokens.push({ kind: 'html', from, to: from + anchor.length, delimiter: '', content: anchor.source });
          } else {
            stack.length = 0;
          }
        }
        continue;
      }
      if (info.name === 'img') {
        stack.length = 0;
        continue;
      }
      const blockAllowed = info.kind === 'open'
        ? isInlineAnchorOpen(raw)
        : info.kind === 'close' && stack[stack.length - 1]?.name === info.name;
      if (HTML_BLOCK_TAGS.has(info.name) && !blockAllowed) {
        stack.length = 0;
        continue;
      }
      if (info.kind === 'self') {
        if (!stack.length) tokens.push({ kind: 'html', from, to, delimiter: '', content: raw });
        continue;
      }
      if (info.kind === 'open') {
        stack.push({ name: info.name, from, openEnd: to, index });
        continue;
      }
      const top = stack[stack.length - 1];
      if (!top || top.name !== info.name) {
        stack.length = 0;
        continue;
      }
      stack.pop();
      if (!stack.length) {
        const source = text.slice(top.from, to);
        const opening = text.slice(top.from, top.openEnd);
        if (colorOpening(opening)) {
          tokens.push({ kind: 'html', from: top.from, to: top.openEnd, delimiter: '', content: opening });
          tokens.push({ kind: 'html', from, to, delimiter: '', content: raw });
          visit({ type: 'root', children: children.slice(top.index + 1, index) });
        } else tokens.push({ kind: 'html', from: top.from, to, delimiter: '', content: source });
      }
    }
  };
  visit(root);
  return [...new Map(tokens.map(token => [`${token.from}:${token.to}`, token])).values()];
}

function overlapsToken(from: number, to: number, tokens: SourceToken[]): boolean {
  return tokens.some((token) => from < token.to && to > token.from);
}

// 代码、公式和行内 HTML 的内部字符都属于各自语法，不能再交给 Markdown 的通用
// 转义/标点扫描器二次解释。否则 Windows 路径里的反斜杠会被误标成 escape，继而
// 把一个完整 code mark 拆成数段，序列化时还会在开反引号前补出新的反斜杠。
function overlapsOpaqueToken(from: number, to: number, tokens: SourceToken[]): boolean {
  return tokens.some((token) =>
    (token.kind === 'code' || token.kind === 'math' || token.kind === 'html') &&
    from < token.to && to > token.from,
  );
}

function tokensFromMarkdownLine(text: string): SourceToken[] | null {
  const cached = markdownTokenCache.get(text);
  if (cached) return cached.map((token) => ({ ...token }));
  if (!parseMarkdownBlock) return null;
  let root: MarkdownAstNode;
  try {
    root = parseMarkdownBlock(text);
  } catch {
    return null;
  }

  const htmlTokens = htmlTokensFromAst(root, text);
  const colorBoundaries = new Set(colorRanges(htmlTokens).flatMap(color => [color.from, color.closeFrom]));
  const opaqueHtmlTokens = htmlTokens.filter(token => !colorBoundaries.has(token.from));
  // 加色可以位于 **粗体** 内部，也可以包在外层；颜色边界不能阻断周围 Markdown 的语义范围。
  const tokens = formatTokensFromAst(root, text).filter((token) => !overlapsToken(token.from, token.to, opaqueHtmlTokens));
  const visit = (node: MarkdownAstNode) => {
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (start != null && end != null && overlapsToken(start, end, opaqueHtmlTokens)) return;
    if (start != null && end != null && start < end) {
      const raw = text.slice(start, end);
      if (node.type === 'link') {
        const parts = linkSourceParts(node as EscapeTreeNode, text);
        if (parts && parts.labelFrom < parts.labelTo) {
          tokens.push({
            kind: 'link',
            from: start,
            to: end,
            delimiter: parts.open,
            closeDelimiter: parts.close,
            content: text.slice(parts.labelFrom, parts.labelTo),
            href: String(node.url ?? ''),
            title: typeof node.title === 'string' ? node.title : null,
          });
        }
      // U+FFFC 是图片/图册等叶节点的 PM 占位，不允许代码、公式或删除线语义跨过原子节点。
      } else if (!raw.includes('￼')) {
        if (node.type === 'inlineCode') {
          const delimiter = raw.match(/^`+/)?.[0];
          if (delimiter && raw.endsWith(delimiter) && raw.length > delimiter.length * 2) {
            tokens.push({
              kind: 'code',
              from: start,
              to: end,
              delimiter,
              content: raw.slice(delimiter.length, -delimiter.length),
            });
          }
        } else if (node.type === 'inlineMath' && raw.startsWith('$') && raw.endsWith('$')) {
          tokens.push({
            kind: 'math',
            from: start,
            to: end,
            delimiter: '$',
            content: String(node.value ?? raw.slice(1, -1)),
          });
        } else if (node.type === 'delete' && raw.startsWith('~~') && raw.endsWith('~~') && raw.length > 4) {
          tokens.push({
            kind: 'strikethrough',
            from: start,
            to: end,
            delimiter: '~~',
            content: raw.slice(2, -2),
          });
        }
      }
    }
    node.children?.forEach(visit);
  };
  visit(root);
  tokens.push(...htmlTokens);
  markdownTokenCache.set(text, tokens);
  if (markdownTokenCache.size > 512) markdownTokenCache.delete(markdownTokenCache.keys().next().value ?? '');
  return tokens.map((token) => ({ ...token }));
}

function tokensFromMarkdown(text: string, blockStart: number): SourceToken[] | null {
  const tokens: SourceToken[] = [];
  let lineStart = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i < text.length && text.charCodeAt(i) !== 10) continue;
    const line = text.slice(lineStart, i);
    const lineTokens = tokensFromMarkdownLine(line);
    if (!lineTokens) return null;
    tokens.push(...lineTokens.map((token) => ({
      ...token,
      from: token.from + blockStart + lineStart,
      to: token.to + blockStart + lineStart,
    })));
    lineStart = i + 1;
  }
  return tokens;
}

/**
 * PM textblock 已经没有 `#`、列表标记等块级 Markdown 外壳，必须按“纯行内内容”解析。
 * 直接把行首 Tab 交给 remark 会被 CommonMark 当成缩进代码块，后面的反引号便永远识别不到。
 * 前置 `x ` 让解析器稳定进入 paragraph；前缀后的空格与真实行首边界具有相同的行内空白语义，
 * 输入字符仍原样保留，所以所有 token 坐标只需减去固定前缀长度。
 */
function tokensFromInlineText(text: string, blockStart: number): SourceToken[] | null {
  const tokens: SourceToken[] = [];
  const prefix = 'x ';
  let lineStart = 0;
  for (let index = 0; index <= text.length; index++) {
    if (index < text.length && text.charCodeAt(index) !== 10) continue;
    const line = text.slice(lineStart, index);
    const lineTokens = tokensFromMarkdownLine(`${prefix}${line}`);
    if (!lineTokens) return null;
    tokens.push(...lineTokens.flatMap((token) => {
      if (token.from < prefix.length || token.to <= prefix.length) return [];
      return [{
        ...token,
        from: token.from - prefix.length + blockStart + lineStart,
        to: token.to - prefix.length + blockStart + lineStart,
      }];
    }));
    lineStart = index + 1;
  }
  return tokens;
}

const documentTokenCache = new RecentCache<ProseNode, SourceToken[] | null>(2);
const textblockTokenCache = new WeakMap<ProseNode, SourceToken[] | null>();

function tokensInTextblock(node: ProseNode): SourceToken[] | null {
  if (textblockTokenCache.has(node)) return textblockTokenCache.get(node)!;
  const text = node.textBetween(0, node.content.size, '\n',
    leaf => leaf.type.name === 'hardbreak' ? '\n' : '￼');
  const tokens = tokensFromInlineText(text, 0);
  textblockTokenCache.set(node, tokens);
  return tokens;
}

// 光标/色板只查询当前段落，复用不可变节点缓存，不在 selection 热路径枚举全文。
export function colorsInTextblock(node: ProseNode, from = 0, to = from, explicit = false) {
  if (node.content.size <= 16_384) return colorRanges(tokensInTextblock(node) ?? []);
  // 用户明确重着色时，完整识别选中段落的标签；不能把自动色板的窗口上限当成语义边界。
  // 大段落结果不进入缓存；光标和自动色板仍走下面的有界窗口。
  if (explicit) return colorRanges(tokensFromInlineText(node.textBetween(0, node.content.size, '',
    leaf => leaf.type.name === 'hardbreak' ? '\n' : '\uFFFC'), 0) ?? []);
  const low = Math.max(0, from - 8192), high = Math.min(node.content.size, low + 16_384);
  if (to > high) return [];
  const text = node.textBetween(low, high, '', leaf => leaf.type.name === 'hardbreak' ? '\n' : '\uFFFC');
  // 窗口从一条超长视觉行的中间开始时，语法前文未知；不要猜测代码中的 HTML 是颜色标签。
  const firstCompleteLine = low > 0 ? text.indexOf('\n') + 1 : 0;
  if (low > 0 && firstCompleteLine === 0) return [];
  return colorRanges(tokensFromInlineText(text.slice(firstCompleteLine), low + firstCompleteLine) ?? []);
}

export function tokensInDoc(doc: ProseNode): SourceToken[] | null {
  // PM 节点不可变，光标移动和滚动不会改变语法；局部编辑继续复用其他段落的解析结果。
  if (documentTokenCache.has(doc)) return documentTokenCache.get(doc)!;
  const tokens: SourceToken[] = [];
  let failed = false;
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    if (node.type.spec.code || node.type.name === 'math_block') return false;
    // Mica 把单换行显示为视觉新行，所以文本型行内语法也必须逐视觉行配对；否则 CommonMark
    // 会允许强调跨 softbreak 延伸，使本行未配平的星号与相邻行配对。每行内部仍由 remark/CommonMark
    // 决定真实边界，Mica 只在该结果上分配长 delimiter run。
    const blockTokens = tokensInTextblock(node);
    if (!blockTokens) {
      failed = true;
      return false;
    }
    tokens.push(...blockTokens.map(token => ({ ...token, from: token.from + pos + 1, to: token.to + pos + 1 })));
    return false;
  });
  const result = failed ? null : tokens.sort((a, b) => a.from - b.from || a.to - b.to);
  documentTokenCache.set(doc, result);
  return result;
}

function markRangesInDoc(doc: ProseNode): SourceMarkRange[] {
  const ranges: SourceMarkRange[] = [];
  const latest = new Map<InlineSourceKind, SourceMarkRange>();
  doc.descendants((node, pos) => {
    if (!node.isInline) return;
    for (const mark of node.marks) {
      const kind: InlineSourceKind | null = mark.type.name === CODE_MARK
        ? 'code'
        : mark.type.name === MATH_MARK
          ? 'math'
          : mark.type.name === HTML_MARK
            ? 'html'
          : mark.type.name === STRONG_MARK
            ? 'strong'
            : mark.type.name === EMPHASIS_MARK
              ? 'emphasis'
              : mark.type.name === STRIKETHROUGH_MARK
                ? 'strikethrough'
                : mark.type.name === LINK_MARK
                  ? 'link'
                  : null;
      if (!kind) continue;
      const previous = latest.get(kind);
      if (previous && previous.kind === kind && previous.to === pos && previous.mark.eq(mark)) {
        previous.to = pos + node.nodeSize;
      } else {
        const range = { kind, from: pos, to: pos + node.nodeSize, mark };
        ranges.push(range);
        latest.set(kind, range);
      }
    }
  });
  return ranges.sort((a, b) => a.from - b.from || a.to - b.to);
}

function markerRangesInDoc(doc: ProseNode): FormatMarkerRange[] {
  const ranges: FormatMarkerRange[] = [];
  doc.descendants((node, pos) => {
    if (!node.isText) return;
    const mark = node.marks.find((item) => item.type.name === FORMAT_MARKER);
    if (!mark) return;
    const kind: InlineFormatKind = mark.attrs.kind === 'emphasis'
      ? 'emphasis'
      : mark.attrs.kind === 'strikethrough'
        ? 'strikethrough'
        : mark.attrs.kind === 'link'
          ? 'link'
          : 'strong';
    const side = mark.attrs.side === 'close' ? 'close' : 'open';
    const delimiter = String(mark.attrs.delimiter || defaultDelimiter(kind));
    const previous = ranges[ranges.length - 1];
    if (previous && previous.to === pos && previous.mark.eq(mark)) {
      previous.to = pos + node.nodeSize;
    } else {
      ranges.push({ kind, side, from: pos, to: pos + node.nodeSize, delimiter, mark });
    }
  });
  return ranges;
}

function desiredEscapeRangesInNode(node: ProseNode, offset = 0): EscapeRange[] {
  const ranges: EscapeRange[] = [];
  node.descendants((child, pos) => {
    if (!child.isText || !child.text) return;
    for (let i = 0; i + 1 < child.text.length; i++) {
      if (child.text.charAt(i) !== '\\' || !isEscapablePunctuation(child.text.charAt(i + 1))) continue;
      const from = offset + pos + i;
      const previous = ranges[ranges.length - 1];
      if (previous && previous.to === from) previous.to = from + 2;
      else ranges.push({ from, to: from + 2 });
      i++;
    }
  });
  return ranges;
}

function desiredEscapeRangesInDoc(doc: ProseNode): EscapeRange[] {
  return desiredEscapeRangesInNode(doc);
}

function escapeMarkRangesInDoc(doc: ProseNode): EscapeRange[] {
  const ranges: EscapeRange[] = [];
  doc.descendants((node, pos) => {
    if (!node.isText) return;
    const mark = node.marks.find((item) => item.type.name === ESCAPE_MARK);
    if (!mark) return;
    const previous = ranges[ranges.length - 1];
    if (previous && previous.to === pos && previous.mark?.eq(mark)) previous.to = pos + node.nodeSize;
    else ranges.push({ from: pos, to: pos + node.nodeSize, mark });
  });
  return ranges;
}

function rawPunctuationMarkRangesInDoc(doc: ProseNode): EscapeRange[] {
  const ranges: EscapeRange[] = [];
  doc.descendants((node, pos) => {
    if (!node.isText) return;
    const mark = node.marks.find((item) => item.type.name === RAW_PUNCTUATION_MARK);
    if (!mark) return;
    const previous = ranges[ranges.length - 1];
    if (previous && previous.to === pos && previous.mark?.eq(mark)) previous.to = pos + node.nodeSize;
    else ranges.push({ from: pos, to: pos + node.nodeSize, mark });
  });
  return ranges;
}

function tokenKey(kind: InlineSourceKind, from: number, to: number): string {
  return `${kind}:${from}:${to}`;
}

function tokenMarkBounds(token: SourceToken): { from: number; to: number } {
  if (token.kind === 'link') {
    return {
      from: token.from + token.delimiter.length,
      to: token.to - (token.closeDelimiter ?? '').length,
    };
  }
  if (token.kind !== 'strong' && token.kind !== 'emphasis' && token.kind !== 'strikethrough') {
    return { from: token.from, to: token.to };
  }
  const width = token.delimiter.length;
  return { from: token.from + width, to: token.to - width };
}

export interface InlineSourceStyleSpan {
  kind: InlineFormatKind;
  from: number;
  to: number;
}

// 源码模式复用与渲染模式完全相同的逐视觉行解析结果，避免 CodeMirror 默认 Markdown
// 高亮把 `****text****` 只识别成粗体，造成两种模式展示的语义不一致。
export function getInlineSourceStyleSpans(text: string): InlineSourceStyleSpan[] {
  const tokens = tokensFromMarkdown(text, 0);
  if (!tokens) return [];
  return tokens.flatMap((token) => {
    if (token.kind !== 'strong' && token.kind !== 'emphasis' && token.kind !== 'strikethrough') return [];
    const bounds = tokenMarkBounds(token);
    return bounds.from < bounds.to ? [{ kind: token.kind, ...bounds }] : [];
  });
}

function markerKey(
  kind: InlineFormatKind,
  side: 'open' | 'close',
  from: number,
  to: number,
  delimiter: string,
): string {
  return `${kind}:${side}:${from}:${to}:${delimiter}`;
}

type DesiredFormatMarker = Omit<FormatMarkerRange, 'mark'>;

function desiredMarkerRanges(tokens: SourceToken[]): DesiredFormatMarker[] {
  return tokens.flatMap((token) => {
    if (token.kind === 'link') {
      const closeDelimiter = token.closeDelimiter ?? '';
      const markers: DesiredFormatMarker[] = [];
      if (token.delimiter) {
        markers.push({
          kind: 'link',
          side: 'open',
          from: token.from,
          to: token.from + token.delimiter.length,
          delimiter: token.delimiter,
        });
      }
      if (closeDelimiter) {
        markers.push({
          kind: 'link',
          side: 'close',
          from: token.to - closeDelimiter.length,
          to: token.to,
          delimiter: closeDelimiter,
        });
      }
      return markers;
    }
    if (token.kind !== 'strong' && token.kind !== 'emphasis' && token.kind !== 'strikethrough') return [];
    const width = token.delimiter.length;
    return [
      { kind: token.kind, side: 'open' as const, from: token.from, to: token.from + width, delimiter: token.delimiter },
      { kind: token.kind, side: 'close' as const, from: token.to - width, to: token.to, delimiter: token.delimiter },
    ];
  });
}

function defaultDelimiter(kind: InlineSourceKind): string {
  if (kind === 'code') return '`';
  if (kind === 'html') return '';
  if (kind === 'strong') return '**';
  if (kind === 'emphasis') return '*';
  if (kind === 'strikethrough') return '~~';
  if (kind === 'link') return '';
  return '$';
}

function markName(kind: InlineSourceKind): string {
  if (kind === 'code') return CODE_MARK;
  if (kind === 'math') return MATH_MARK;
  if (kind === 'html') return HTML_MARK;
  if (kind === 'strong') return STRONG_MARK;
  if (kind === 'strikethrough') return STRIKETHROUGH_MARK;
  if (kind === 'link') return LINK_MARK;
  return EMPHASIS_MARK;
}

function tokenMarkAttrs(token: SourceToken): Record<string, unknown> | undefined {
  if (token.kind === 'math' || token.kind === 'html') return undefined;
  if (token.kind === 'link') {
    return {
      href: token.href ?? '',
      title: token.title ?? null,
      delimiter: token.delimiter,
      closeDelimiter: token.closeDelimiter ?? '',
    };
  }
  return { delimiter: token.delimiter };
}

function markMatchesToken(mark: Mark, token: SourceToken): boolean {
  if (token.kind === 'math' || token.kind === 'html') return true;
  if (String(mark.attrs.delimiter || defaultDelimiter(token.kind)) !== token.delimiter) return false;
  if (token.kind !== 'link') return true;
  return String(mark.attrs.closeDelimiter || '') === (token.closeDelimiter ?? '') &&
    String(mark.attrs.href || '') === (token.href ?? '') &&
    (typeof mark.attrs.title === 'string' ? mark.attrs.title : null) === (token.title ?? null);
}

// 合并后查询相交区间，避免每个字符/标记都遍历整篇文档的全部标记。
function overlapIndex(ranges: readonly { from: number; to: number }[]) {
  const merged: { from: number; to: number }[] = [];
  for (const range of [...ranges].sort((a, b) => a.from - b.from)) {
    const last = merged.at(-1);
    if (last && range.from <= last.to) last.to = Math.max(last.to, range.to);
    else merged.push({ from: range.from, to: range.to });
  }
  return (from: number, to: number) => {
    if (to <= from) return false;
    let low = 0, high = merged.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (merged[mid].from < to) low = mid + 1;
      else high = mid;
    }
    return low > 0 && merged[low - 1].to > from;
  };
}

function normalizeSourceMarks(state: EditorState) {
  const tokens = tokensInDoc(state.doc);
  // 解析器不可用或某个文本块解析失败时，旧 mark 是唯一可靠信息。
  // 失败必须保持原状，不能把“失败”误判为“文档没有任何格式”。
  if (!tokens) return null;
  const ranges = markRangesInDoc(state.doc);
  const desiredMarks = new Map(tokens.map((token) => {
    const bounds = tokenMarkBounds(token);
    return [tokenKey(token.kind, bounds.from, bounds.to), token] as const;
  }));
  const markerRanges = markerRangesInDoc(state.doc);
  const desiredMarkers = desiredMarkerRanges(tokens);
  const overlapsMarker = overlapIndex(desiredMarkers);
  const overlapsOpaque = overlapIndex(tokens.filter(token => ['code', 'math', 'html'].includes(token.kind)));
  // 链接目标可能包含 `\)` 等转义；整个 `](...)` 已由 link marker 原样托管，不能再叠一层 escape mark。
  const desiredEscapes = desiredEscapeRangesInDoc(state.doc).filter((range) =>
    !overlapsMarker(range.from, range.to) && !overlapsOpaque(range.from, range.to),
  );
  const escapeRanges = escapeMarkRangesInDoc(state.doc);
  const rawPunctuationRanges = rawPunctuationMarkRangesInDoc(state.doc);
  const overlapsEscape = overlapIndex(desiredEscapes);
  const existingMarks = new Map(ranges.map(range => [tokenKey(range.kind, range.from, range.to), range]));
  const existingMarkers = new Set(markerRanges.map(range => markerKey(range.kind, range.side, range.from, range.to, range.delimiter)));
  const desiredMarkerMap = new Map(desiredMarkers.map((marker) => [
    markerKey(marker.kind, marker.side, marker.from, marker.to, marker.delimiter),
    marker,
  ]));
  const desiredRawPunctuation: EscapeRange[] = [];
  state.doc.descendants((node, pos) => {
    if (!node.isText || !node.text || node.marks.some((mark) =>
      mark.type.name === CODE_MARK || mark.type.name === MATH_MARK || mark.type.name === HTML_MARK)) return;
    for (let i = 0; i < node.text.length; i++) {
      if (node.text.charAt(i) !== '*' && node.text.charAt(i) !== '_' && node.text.charAt(i) !== '~' && node.text.charAt(i) !== '`' &&
        node.text.charAt(i) !== '<' && node.text.charAt(i) !== '>') continue;
      const at = pos + i;
      if (overlapsEscape(at, at + 1) || overlapsMarker(at, at + 1) || overlapsOpaque(at, at + 1)) continue;
      const previous = desiredRawPunctuation[desiredRawPunctuation.length - 1];
      if (previous && previous.to === at) previous.to = at + 1;
      else desiredRawPunctuation.push({ from: at, to: at + 1 });
    }
  });
  let tr = state.tr;

  for (const range of ranges) {
    const token = desiredMarks.get(tokenKey(range.kind, range.from, range.to));
    if (!token || !markMatchesToken(range.mark, token)) {
      tr = tr.removeMark(range.from, range.to, range.mark.type);
    }
  }

  for (const token of tokens) {
    const type = state.schema.marks[markName(token.kind)];
    if (!type) continue;
    const bounds = tokenMarkBounds(token);
    const existing = existingMarks.get(tokenKey(token.kind, bounds.from, bounds.to));
    const alreadyMarked = existing && markMatchesToken(existing.mark, token);
    if (alreadyMarked) continue;
    if (bounds.from < bounds.to) {
      tr = tr.addMark(bounds.from, bounds.to, type.create(tokenMarkAttrs(token)));
    }
  }

  for (const range of markerRanges) {
    const key = markerKey(range.kind, range.side, range.from, range.to, range.delimiter);
    if (!desiredMarkerMap.has(key)) tr = tr.removeMark(range.from, range.to, range.mark.type);
  }

  const markerType = state.schema.marks[FORMAT_MARKER];
  if (markerType) {
    for (const marker of desiredMarkers) {
      const key = markerKey(marker.kind, marker.side, marker.from, marker.to, marker.delimiter);
      const exists = existingMarkers.has(key);
      if (!exists) {
        tr = tr.addMark(marker.from, marker.to, markerType.create({
          kind: marker.kind,
          side: marker.side,
          delimiter: marker.delimiter,
        }));
      }
    }
  }

  const escapeType = state.schema.marks[ESCAPE_MARK];
  const rangeKey = (range: { from: number; to: number }) => `${range.from}:${range.to}`;
  const desiredEscapeKeys = new Set(desiredEscapes.map(rangeKey));
  const escapeKeys = new Set(escapeRanges.map(rangeKey));
  const desiredRawKeys = new Set(desiredRawPunctuation.map(rangeKey));
  const rawKeys = new Set(rawPunctuationRanges.map(rangeKey));
  if (escapeType) {
    for (const range of escapeRanges) {
      const exact = desiredEscapeKeys.has(rangeKey(range));
      if (!exact && range.mark) tr = tr.removeMark(range.from, range.to, range.mark.type);
    }
    for (const desired of desiredEscapes) {
      const exists = escapeKeys.has(rangeKey(desired));
      if (!exists) tr = tr.addMark(desired.from, desired.to, escapeType.create());
    }
  }
  const rawPunctuationType = state.schema.marks[RAW_PUNCTUATION_MARK];
  if (rawPunctuationType) {
    for (const range of rawPunctuationRanges) {
      const exact = desiredRawKeys.has(rangeKey(range));
      if (!exact && range.mark) tr = tr.removeMark(range.from, range.to, range.mark.type);
    }
    for (const desired of desiredRawPunctuation) {
      const exists = rawKeys.has(rangeKey(desired));
      if (!exists) tr = tr.addMark(desired.from, desired.to, rawPunctuationType.create());
    }
  }
  return tr.steps.length ? tr.setMeta('addToHistory', false) : null;
}

// 源码局部正文编辑复用同一标记规则，但只分析发生变化的文本块。
export function normalizeSourceTextblock(node: ProseNode): ProseNode {
  const doc = node.type.schema.topNodeType.create(null, node);
  const state = ProseState.create({ doc });
  return (normalizeSourceMarks(state)?.doc ?? doc).firstChild!;
}

function markerDecoration(from: number, to: number, active: boolean, formatting = false, wrappable = false): Decoration {
  return Decoration.inline(from, to, {
    class: `${active ? 'mica-inline-marker-visible' : 'mica-inline-marker-hidden'}${formatting ? ' mica-inline-format-marker' : ''}${wrappable ? ' mica-inline-marker-wrappable' : ''}`,
  });
}

const mathPreviewCleanups = new WeakMap<HTMLElement, () => void>();

function alignMathPreview(
  view: EditorView,
  token: SourceToken,
  anchor: HTMLElement,
  popup: HTMLElement,
): void {
  let frame = 0;
  const align = () => {
    frame = 0;
    if (!anchor.isConnected) return;
    if (!anchor.getClientRects().length || !view.dom.getClientRects().length ||
        (view.dom.closest('.mica-wysiwyg') as HTMLElement | null)?.style.opacity === '0') {
      popup.style.visibility = 'hidden';
      return;
    }
    try {
      const start = view.coordsAtPos(token.from, 1);
      const end = view.coordsAtPos(token.to, -1);
      // 浮层在 body 外，直接使用视口坐标；只缩放卡片外观，不二次缩放定位坐标。
      const zoom = Number.parseFloat(getComputedStyle(document.body).zoom) || 1;
      popup.style.transform = `scale(${zoom})`;
      popup.style.maxWidth = `${Math.max(0, window.innerWidth - 16) / zoom}px`;
      const rect = popup.getBoundingClientRect();
      const left = Math.max(8, Math.min(window.innerWidth - rect.width - 8,
        (start.left + end.left) / 2 - rect.width / 2));
      const below = end.bottom + 6 * zoom;
      const top = below + rect.height <= window.innerHeight - 8 ? below : Math.max(8, start.top - rect.height - 6 * zoom);
      popup.style.left = `${left}px`;
      popup.style.top = `${top}px`;
      popup.style.visibility = end.bottom < 0 || start.top > window.innerHeight ? 'hidden' : '';
    } catch { /* 文档或装饰已替换，destroy 会清理观察器。 */ }
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(align);
  };
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
  requestAnimationFrame(() => {
    if (!anchor.isConnected) return;
    observer?.observe(anchor.closest('p, h1, h2, h3, h4, h5, h6, li') ?? anchor.parentElement ?? anchor);
    schedule();
  });
  window.addEventListener('resize', schedule);
  // capture 同时跟随表格横向滚动和页面滚动。
  window.addEventListener('scroll', schedule, true);
  const appearance = new MutationObserver(schedule);
  appearance.observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] });
  const surface = view.dom.closest('.mica-wysiwyg');
  if (surface) appearance.observe(surface, { attributes: true, attributeFilter: ['style'] });
  void document.fonts?.ready.then(schedule);
  mathPreviewCleanups.set(anchor, () => {
    observer?.disconnect();
    window.removeEventListener('resize', schedule);
    window.removeEventListener('scroll', schedule, true);
    appearance.disconnect();
    if (frame) cancelAnimationFrame(frame);
    popup.remove();
  });
}

function destroyMathWidget(dom: Node): void {
  if (dom instanceof HTMLElement) {
    mathPreviewCleanups.get(dom)?.();
    mathPreviewCleanups.delete(dom);
  }
  destroyLazyInlineMath(dom);
}

interface LazyInlineMath {
  latex: string;
  rendered: boolean;
  releaseTimer: number;
}

const lazyInlineMath = new WeakMap<Element, LazyInlineMath>();
const inlineMathVisibilityObserver = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
  for (const entry of entries) {
    const element = entry.target as HTMLElement;
    const state = lazyInlineMath.get(element);
    if (!state) continue;
    if (entry.isIntersecting) {
      if (state.releaseTimer) window.clearTimeout(state.releaseTimer);
      state.releaseTimer = 0;
      if (!state.rendered) {
        renderMathInline(element, state.latex);
        element.classList.remove('mica-inline-math-pending');
        state.rendered = true;
      }
      continue;
    }
    if (!state.rendered || state.releaseTimer) continue;
    state.releaseTimer = window.setTimeout(() => {
      state.releaseTimer = 0;
      if (!element.isConnected || !state.rendered) return;
      const rect = element.getBoundingClientRect();
      if (rect.width > 0) element.style.width = `${rect.width}px`;
      if (rect.height > 0) element.style.height = `${rect.height}px`;
      element.replaceChildren();
      element.classList.add('mica-inline-math-pending');
      state.rendered = false;
    }, 1800);
  }
}, { rootMargin: '1200px 0px' });

function renderLazyInlineMath(element: HTMLElement, latex: string): void {
  const state: LazyInlineMath = { latex, rendered: false, releaseTimer: 0 };
  lazyInlineMath.set(element, state);
  element.classList.add('mica-inline-math-pending');
  // 首次 IntersectionObserver 回调前用不可见的轻量文本占住近似宽度，避免公式所在行先塌成零宽。
  element.textContent = latex || '公式';
  if (!inlineMathVisibilityObserver) {
    renderMathInline(element, latex);
    element.classList.remove('mica-inline-math-pending');
    state.rendered = true;
    return;
  }
  inlineMathVisibilityObserver.observe(element);
}

function destroyLazyInlineMath(node: Node): void {
  if (!(node instanceof Element)) return;
  const state = lazyInlineMath.get(node);
  if (state?.releaseTimer) window.clearTimeout(state.releaseTimer);
  inlineMathVisibilityObserver?.unobserve(node);
  lazyInlineMath.delete(node);
}

function mathWidget(token: SourceToken, active: boolean): Decoration {
  return Decoration.widget(
    token.to,
    (view) => {
      if (active) {
        const anchor = document.createElement('span');
        anchor.className = 'mica-inline-math-preview-anchor';
        anchor.contentEditable = 'false';
        const popup = document.createElement('span');
        popup.className = 'mica-inline-math-preview';
        popup.style.visibility = 'hidden';
        renderMathPreview(popup, token.content);
        // 表格有横向滚动与圆角裁剪，预览必须挂到已有的编辑器浮层。
        getEditorOverlay().appendChild(popup);
        alignMathPreview(view, token, anchor, popup);
        return anchor;
      }
      const rendered = document.createElement('span');
      rendered.className = 'mica-inline-math-rendered';
      rendered.contentEditable = 'false';
      if (view.state.doc.content.size >= LARGE_DOCUMENT_SIZE) renderLazyInlineMath(rendered, token.content);
      else renderMathInline(rendered, token.content);
      rendered.addEventListener('mousedown', (event) => {
        event.preventDefault();
        const at = Math.min(token.from + token.delimiter.length, view.state.doc.content.size);
        const tr = view.state.tr.setSelection(TextSelection.create(view.state.doc, at));
        tr.setMeta('addToHistory', false);
        view.dispatch(tr);
        view.focus();
      });
      return rendered;
    },
    {
      side: 1,
      key: `mica-${token.kind}-${token.from}-${token.to}-${active ? 'edit' : 'render'}-${token.content}`,
      destroy: destroyMathWidget,
    },
  );
}

function htmlWidget(token: SourceToken): Decoration {
  return Decoration.widget(
    token.to,
    (view) => {
      const rendered = document.createElement('span');
      rendered.className = 'mica-html-inline';
      rendered.contentEditable = 'false';
      renderInlineHtmlPreview(rendered, token.content);
      // 源码文本本身仍是段落的第一个 DOM 子节点，所以单靠 :first-child 认不出锚点位于
      // 行首。直接用 PM 位置记录语义事实，CSS 再据此取消该段的首行缩进。
      if (rendered.classList.contains('mica-anchor-host')) {
        try {
          const $from = view.state.doc.resolve(token.from);
          if ($from.parent.isTextblock && $from.parentOffset === 0) {
            rendered.classList.add('mica-anchor-line-start');
          }
        } catch { /* 文档已更新时 decoration 会在下一帧重建 */ }
      }
      rendered.addEventListener('mousedown', (event) => {
        if ((event.ctrlKey || event.metaKey) && (event.target as HTMLElement)?.closest?.('a')) return;
        event.preventDefault();
        event.stopPropagation();
        const openEnd = token.content.indexOf('>');
        const offset = openEnd >= 0 ? openEnd + 1 : 1;
        const at = Math.max(token.from, Math.min(token.from + offset, token.to));
        const tr = view.state.tr.setSelection(TextSelection.create(view.state.doc, at));
        tr.setMeta('addToHistory', false);
        view.dispatch(tr);
        view.focus();
      });
      return rendered;
    },
    { side: 1, key: `mica-html-${token.from}-${token.to}-${token.content}` },
  );
}

function sourceDecorationList(
  state: EditorState,
  tokens: SourceToken[],
  desiredEscapes: EscapeRange[],
): Decoration[] {
  const decos: Decoration[] = [];
  const selection = state.selection;
  const colors = colorRanges(tokens);
  const colorBoundaries = new Map<number, (typeof colors)[number]>();
  for (const color of colors) {
    colorBoundaries.set(color.from, color); colorBoundaries.set(color.closeFrom, color);
    if (color.openEnd < color.closeFrom) decos.push(Decoration.inline(color.openEnd, color.closeFrom, { class: 'mica-inline-colored-text', style: color.style }));
  }
  const sourceMarkers = desiredMarkerRanges(tokens);
  const overlapsMarker = overlapIndex(sourceMarkers);
  const overlapsOpaque = overlapIndex(tokens.filter(token => ['code', 'math', 'html'].includes(token.kind)));
  const escapeRanges = desiredEscapes.filter((range) =>
    !overlapsMarker(range.from, range.to) && !overlapsOpaque(range.from, range.to),
  );
  // 范围拖选实时展开所选元素的 Markdown 边界，和单光标进入时保持相同反馈。
  const selectionTouches = (token: SourceToken) =>
    selection.from <= token.to && selection.to >= token.from;
  const activeFormatting = tokens.filter((token) =>
    (token.kind === 'strong' || token.kind === 'emphasis') && selectionTouches(token),
  );
  for (const token of tokens) {
    const isFormatting = token.kind === 'strong' || token.kind === 'emphasis' || token.kind === 'strikethrough';
    // 嵌套格式是一组连续源码边界。光标碰到组内任一层时整组展开，避免 ***text*** 在边缘只露一个星号。
    const active = selectionTouches(token) || (isFormatting && activeFormatting.some((other) =>
      token.from < other.to && token.to > other.from,
    ));
    const d = token.delimiter.length;
    const colorBoundary = colorBoundaries.get(token.from);
    if (colorBoundary && token.kind === 'html') {
      const editing = selection.from <= colorBoundary.to && selection.to >= colorBoundary.from;
      decos.push(Decoration.inline(token.from, token.to, {
        class: `${editing ? 'mica-inline-marker-visible' : 'mica-inline-marker-hidden'} mica-inline-format-marker`,
        'data-mica-color-boundary': 'true',
      }));
      continue;
    }
    if (token.kind === 'code') {
      decos.push(markerDecoration(token.from, token.from + d, active));
      decos.push(Decoration.inline(token.from + d, token.to - d, { class: 'mica-inline-code-content' }));
      decos.push(markerDecoration(token.to - d, token.to, active));
    } else if (token.kind === 'math' && active) {
      decos.push(markerDecoration(token.from, token.from + 1, true));
      decos.push(Decoration.inline(token.from + 1, token.to - 1, { class: 'mica-inline-math-content' }));
      decos.push(markerDecoration(token.to - 1, token.to, true));
      // 范围选择只展开真实源码；预览仅服务于单个文本光标的公式编辑。
      if (selection instanceof TextSelection && selection.empty) decos.push(mathWidget(token, true));
    } else if (token.kind === 'math') {
      decos.push(Decoration.inline(token.from, token.to, { class: 'mica-inline-source-hidden' }));
      decos.push(mathWidget(token, false));
    } else if (token.kind === 'html' && /^<br\s*\/?>$/i.test(token.content)) {
      // 换行始终存在；标签叠在换行前的行尾，显示或拖选都不改变该行占用的宽度。
      decos.push(Decoration.inline(token.from, token.to, {
        class: `mica-inline-break-source${active ? ' mica-inline-break-visible' : ''}`,
      }));
      decos.push(htmlWidget(token));
    } else if (token.kind === 'html' && active) {
      decos.push(Decoration.inline(token.from, token.to, { class: 'mica-inline-html-editing-source' }));
    } else if (token.kind === 'html') {
      decos.push(Decoration.inline(token.from, token.to, { class: 'mica-inline-source-hidden' }));
      decos.push(htmlWidget(token));
    } else if (token.kind === 'link') {
      const closeDelimiter = token.closeDelimiter ?? '';
      if (token.delimiter) {
        decos.push(markerDecoration(token.from, token.from + token.delimiter.length, active, true));
      }
      const bounds = tokenMarkBounds(token);
      if (bounds.from < bounds.to) {
        decos.push(Decoration.inline(bounds.from, bounds.to, { class: 'mica-inline-link-content' }));
      }
      if (closeDelimiter) {
        decos.push(markerDecoration(token.to - closeDelimiter.length, token.to, active, true, true));
      }
    } else {
      decos.push(markerDecoration(token.from, token.from + d, active, true));
      const contentClass = token.kind === 'strong'
        ? 'mica-inline-strong-content'
        : token.kind === 'emphasis'
          ? 'mica-inline-emphasis-content'
          : 'mica-inline-strikethrough-content';
      decos.push(Decoration.inline(token.from + d, token.to - d, { class: contentClass }));
      decos.push(markerDecoration(token.to - d, token.to, active, true));
    }
  }
  for (const range of escapeRanges) {
    for (let from = range.from; from < range.to; from += 2) {
      const to = Math.min(from + 2, range.to);
      // 空选区只显露光标所邻接的那个转义字符：位于“反斜杠|星号”或“星号|”时均显示。
      // 连续多个 `\*\*\*` 不再因为 mark 合并而一次展开整组。
      const active = selection.empty
        ? selection.head >= from + 1 && selection.head <= to
        : selection.from < to && selection.to > from;
      decos.push(markerDecoration(from, from + 1, active));
    }
  }
  return decos;
}

function sourceDecorations(state: EditorState): DecorationSet {
  if (largeDocument(state)) {
    const ranges = selectionDecorationRanges(state);
    const local = localSourceDecorationList(state, ranges);
    return local?.length ? DecorationSet.create(state.doc, local) : DecorationSet.empty;
  }
  const tokens = tokensInDoc(state.doc);
  if (!tokens) return DecorationSet.empty;
  const decos = sourceDecorationList(state, tokens, desiredEscapeRangesInDoc(state.doc));
  return decos.length ? DecorationSet.create(state.doc, decos) : DecorationSet.empty;
}

function viewportSourceDecorations(
  state: EditorState,
  from: number,
  to: number,
  previous: DecorationSet,
): DecorationSet {
  inlineSourceViewportWindow = { from, to };
  const ranges = new Map<number, TextblockDecorationRange>();
  for (const range of decorationTextblocks(state.doc, from, to)) ranges.set(range.nodePos, range);
  // 键盘/大纲定位可能先移动选区再触发页面滚动，当前块始终必须有完整交互装饰。
  for (const range of selectionDecorationRanges(state)) {
    ranges.set(range.nodePos, range);
  }
  const ordered = [...ranges.values()].sort((a, b) => a.nodePos - b.nodePos);
  // 滚动时选区和文档没有变化。复用重叠文本块已有的 decoration/widget DOM，
  // 否则每移动一次窗口都会拆掉屏幕内的公式/HTML 预览，重新排版整段文本。
  const retained = new Set<number>();
  let rangeIndex = 0;
  const remove = previous.find().filter((deco) => {
    while (rangeIndex < ordered.length && ordered[rangeIndex].to < deco.from) rangeIndex++;
    const range = ordered[rangeIndex];
    if (!range || deco.from < range.from || deco.to > range.to) return true;
    retained.add(range.nodePos);
    return false;
  });
  let next = remove.length ? previous.remove(remove) : previous;
  const entering = ordered.filter((range) => !retained.has(range.nodePos));
  const add = localSourceDecorationList(state, entering);
  if (add?.length) next = next.add(state.doc, add);
  return next;
}

interface TextblockDecorationRange {
  node: ProseNode;
  nodePos: number;
  from: number;
  to: number;
}

let inlineSourceViewportWindow: { from: number; to: number } | null = null;

function selectionDecorationRanges(state: EditorState): TextblockDecorationRange[] {
  const selection = state.selection;
  if (selection.to - selection.from <= 24_000) {
    return decorationTextblocks(state.doc, selection.from, selection.to);
  }
  // 跨章节拖选时只为正在拖到的端点附近建视觉装饰；整个文档的原生选区仍由 PM 保留。
  const head = selection.head;
  return decorationTextblocks(state.doc, Math.max(0, head - 12_000),
    Math.min(state.doc.content.size, head + 12_000));
}

function decorationTextblocks(doc: ProseNode, from: number, to: number): TextblockDecorationRange[] {
  const found = new Map<number, TextblockDecorationRange>();
  const add = (node: ProseNode, nodePos: number) => {
    if (!node.isTextblock || node.type.spec.code || node.type.name === 'math_block') return;
    found.set(nodePos, { node, nodePos, from: nodePos + 1, to: nodePos + 1 + node.content.size });
  };
  const size = doc.content.size;
  const low = Math.max(0, Math.min(from, to, size));
  const high = Math.max(low, Math.min(Math.max(from, to), size));

  // 空选区可能正好位于两个块之间；同时检查解析位置的祖先与左右一个文档位置。
  for (const point of new Set([low, high])) {
    const $point = doc.resolve(point);
    for (let depth = $point.depth; depth > 0; depth--) {
      const node = $point.node(depth);
      if (!node.isTextblock) continue;
      add(node, $point.before(depth));
      break;
    }
  }
  const scanFrom = low === high ? Math.max(0, low - 1) : low;
  const scanTo = low === high ? Math.min(size, high + 1) : high;
  if (scanFrom < scanTo) {
    doc.nodesBetween(scanFrom, scanTo, (node, pos) => {
      if (!node.isTextblock) return true;
      add(node, pos);
      return false;
    });
  }
  return [...found.values()].sort((a, b) => a.nodePos - b.nodePos);
}

function localSourceDecorationList(
  state: EditorState,
  ranges: readonly TextblockDecorationRange[],
): Decoration[] | null {
  const tokens: SourceToken[] = [];
  const escapes: EscapeRange[] = [];
  for (const range of ranges) {
    const localTokens = tokensInTextblock(range.node);
    if (!localTokens) return null;
    tokens.push(...localTokens.map((token) => ({
      ...token,
      from: token.from + range.from,
      to: token.to + range.from,
    })));
    escapes.push(...desiredEscapeRangesInNode(range.node, range.from));
  }
  tokens.sort((a, b) => a.from - b.from || a.to - b.to);
  return sourceDecorationList(state, tokens, escapes);
}

/** 普通文字的单字符退格不会改变 Markdown 边界；现有装饰随事务映射即可。 */
function plainTextDeletion(
  tr: Transaction,
  oldState: EditorState,
  newState: EditorState,
  decorations: DecorationSet,
): boolean {
  if (!tr.docChanged || tr.steps.length !== 1 || tr.mapping.maps.length !== 1 ||
      !oldState.selection.empty || !newState.selection.empty) return false;
  let change: { from: number; to: number; inserted: number } | null = null;
  let multiple = false;
  tr.mapping.maps[0].forEach((from, to, newFrom, newTo) => {
    if (change) multiple = true;
    else change = { from, to, inserted: newTo - newFrom };
  });
  if (!change || multiple) return false;
  const { from, to, inserted } = change;
  if (inserted !== 0 || to <= from || to - from > 4) return false;
  const $from = oldState.doc.resolve(from);
  const $to = oldState.doc.resolve(to);
  if ($from.parent !== $to.parent || !$from.parent.isTextblock ||
      $from.parent !== oldState.selection.$from.parent ||
      newState.selection.$from.parent.type !== $from.parent.type) return false;
  const removed = oldState.doc.textBetween(from, to, '', '');
  if (removed.length !== to - from || !/^[\p{L}\p{N}]+$/u.test(removed)) return false;
  // 相邻语法边界可能在删掉普通字后配成新的行内结构；已有装饰内的文字还须更新预览。
  const nearby = $from.parent.textBetween(
    Math.max(0, $from.parentOffset - 2),
    Math.min($from.parent.content.size, $to.parentOffset + 2), '', '',
  );
  if (/[`*_~$<>\[\]()!#\\]/.test(nearby) ||
      decorations.find(Math.max(0, from - 1), Math.min(oldState.doc.content.size, to + 1)).length) {
    return false;
  }
  return true;
}

function refreshLongDocumentDecorations(
  decorations: DecorationSet,
  tr: Transaction,
  oldState: EditorState,
  newState: EditorState,
): DecorationSet {
  let next = decorations.map(tr.mapping, tr.doc);
  const ranges = new Map<number, TextblockDecorationRange>();
  const addRanges = (items: TextblockDecorationRange[]) => items.forEach((item) => ranges.set(item.nodePos, item));
  if (!tr.docChanged) {
    // 只更新选区边界新增/退出的区段。视口窗口限制每帧要碰的文本量，
    // 但可见范围内的 Markdown 标记必须随拖选实时展开或收起。
    const addChanged = (a: number, b: number) => {
      const low = Math.min(a, b);
      const high = Math.max(a, b);
      if (low === high) return;
      const from = inlineSourceViewportWindow ? Math.max(low, inlineSourceViewportWindow.from) : low;
      const to = inlineSourceViewportWindow ? Math.min(high, inlineSourceViewportWindow.to) : high;
      if (from < to && to - from <= 24_000) addRanges(decorationTextblocks(newState.doc, from, to));
    };
    addChanged(oldState.selection.from, newState.selection.from);
    addChanged(oldState.selection.to, newState.selection.to);
    addRanges(decorationTextblocks(newState.doc, oldState.selection.head, oldState.selection.head));
    addRanges(decorationTextblocks(newState.doc, newState.selection.head, newState.selection.head));
  } else {
    addRanges(selectionDecorationRanges(newState));
    const oldFrom = tr.mapping.map(oldState.selection.from, -1);
    const oldTo = tr.mapping.map(oldState.selection.to, 1);
    if (oldTo - oldFrom <= 24_000) addRanges(decorationTextblocks(newState.doc, oldFrom, oldTo));
    else {
      const head = tr.mapping.map(oldState.selection.head);
      addRanges(decorationTextblocks(newState.doc, Math.max(0, head - 12_000),
        Math.min(newState.doc.content.size, head + 12_000)));
    }
  }
  const affected = [...ranges.values()].sort((a, b) => a.nodePos - b.nodePos);
  if (!affected.length) return next;

  const remove = affected.flatMap((range) => next.find(
    Math.max(0, range.from - 1),
    Math.min(newState.doc.content.size, range.to + 1),
  ).filter((deco) => deco.from >= range.from && deco.to <= range.to));
  if (remove.length) next = next.remove(remove);
  const add = localSourceDecorationList(newState, affected);
  return add?.length ? next.add(newState.doc, add) : next;
}

function normalizeLongDocumentSelection(state: EditorState): Transaction | null {
  const ranges = selectionDecorationRanges(state);
  const tr = state.tr;
  for (const range of ranges) {
    // 局部解析只产生 AddMarkStep/RemoveMarkStep。把这些 step 平移到正文坐标，
    // 保留原节点和文本位置；整段 replaceWith 会让光标映射到段尾，并破坏退格的撤销历史。
    const localDoc = range.node.type.schema.topNodeType.create(null, range.node);
    const localState = ProseState.create({ doc: localDoc });
    const local = normalizeSourceMarks(localState);
    if (!local) continue;
    const offset = StepMap.offset(range.nodePos);
    for (const step of local.steps) {
      const mapped = step.map(offset);
      if (mapped) tr.step(mapped);
    }
  }
  return tr.steps.length ? tr.setMeta('addToHistory', false) : null;
}

function createInlineSourceView(view: EditorView) {
  const caret = document.createElement('span');
  caret.className = 'mica-inline-code-caret';
  caret.setAttribute('aria-hidden', 'true');
  document.documentElement.appendChild(caret);
  let caretFrame = 0;
  let viewportFrame = 0;
  let viewportTimer = 0;
  let viewportFrom = -1;
  let viewportTo = -1;
  let zoomPreview = false;
  const activeCodeCaret = (): number | null => {
    const selection = view.state.selection;
    if (!(selection instanceof TextSelection) || !selection.empty || !view.hasFocus()) return null;
    const parent = selection.$head.parent;
    if (!parent.isTextblock || parent.type.spec.code || parent.type.name === 'math_block') return null;
    const tokens = tokensInTextblock(parent);
    if (!tokens) return null;
    const token = tokens.find((candidate) => {
      if (candidate.kind !== 'code') return false;
      const delimiterLength = candidate.delimiter.length;
      return selection.$head.parentOffset >= candidate.from + delimiterLength &&
        selection.$head.parentOffset <= candidate.to - delimiterLength;
    });
    return token ? selection.head : null;
  };

  const renderCaret = () => {
    caretFrame = 0;
    const pos = activeCodeCaret();
    view.dom.classList.toggle('mica-inline-code-caret-active', pos != null);
    if (pos == null) {
      caret.style.display = 'none';
      return;
    }
    const coords = view.coordsAtPos(pos);
    const scale = window.devicePixelRatio || 1;
    caret.style.display = 'block';
    caret.style.left = `${Math.round(coords.left * scale) / scale}px`;
    caret.style.top = `${coords.top}px`;
    caret.style.width = `${1 / scale}px`;
    caret.style.height = `${Math.max(1, coords.bottom - coords.top)}px`;
  };

  const scheduleCaret = () => {
    const active = activeCodeCaret() != null;
    view.dom.classList.toggle('mica-inline-code-caret-active', active);
    if (!active) caret.style.display = 'none';
    // 连续滚动只需下一帧读最新几何；重排队会饿死 fixed 行内光标。
    if (caretFrame) return;
    caretFrame = requestAnimationFrame(renderCaret);
  };

  // 长文档只为视口及其字符缓冲区创建行内源码 decoration/widget。旧实现虽然“局部刷新”，
  // 初始 DecorationSet 仍包含全篇成千上万个对象，每次输入 mapping 整棵集合依然是 O(N)。
  // 这里把集合本身限制在窗口附近；滚动在下一帧重建窗口，正文模型仍保持完整。
  const refreshViewport = () => {
    viewportFrame = 0;
    if (zoomPreview) return;
    if (!largeDocument(view.state) || !view.dom.isConnected) return;
    if (!view.dom.getClientRects().length) return; // 源码模式下 WYSIWYG 为 display:none。
    const rect = view.dom.getBoundingClientRect();
    const left = Math.max(rect.left + 2, Math.min(rect.right - 2, window.innerWidth / 2));
    const top = Math.max(1, Math.min(window.innerHeight - 2, rect.top + 1));
    const bottom = Math.max(top, Math.min(window.innerHeight - 2, rect.bottom - 1));
    const topHit = view.posAtCoords({ left, top });
    const bottomHit = view.posAtCoords({ left, top: bottom });
    const anchor = view.state.selection.head;
    const visibleFrom = Math.min(topHit?.pos ?? anchor, bottomHit?.pos ?? anchor);
    const visibleTo = Math.max(topHit?.pos ?? anchor, bottomHit?.pos ?? anchor);
    const from = Math.max(0, visibleFrom - 12_000);
    const to = Math.min(view.state.doc.content.size, visibleTo + 12_000);
    // 小幅滚动仍位于既有 24k 字符缓冲内，不需要反复改 ProseMirror decoration。
    if (from >= viewportFrom + 2_000 && to <= viewportTo - 2_000) return;
    if (Math.abs(from - viewportFrom) < 1_000 && Math.abs(to - viewportTo) < 1_000) return;

    // 这次事务会在已滚过的 24k 字符缓冲区内增删 Markdown 装饰，可能改变换行高度。
    // 在同一个同步布局回合锁住视口中正在阅读的字符；无需停滚后多帧追踪。
    const focusY = Math.max(1, Math.min(window.innerHeight - 2, window.innerHeight * 0.3));
    const focusHit = view.posAtCoords({ left, top: focusY });
    let beforeFocusTop: number | null = null;
    try { if (focusHit) beforeFocusTop = view.coordsAtPos(focusHit.pos).top; } catch { /* 节点刚卸载时跳过 */ }
    const scrollBefore = (document.scrollingElement ?? document.documentElement).scrollTop;
    viewportFrom = from;
    viewportTo = to;

    view.dispatch(view.state.tr
      .setMeta(INLINE_SOURCE_VIEWPORT_REFRESH, { from, to })
      .setMeta('addToHistory', false));
    if (beforeFocusTop != null && focusHit && !view.composing && !ownsViewportGeometry()) {
      try {
        const afterFocusTop = view.coordsAtPos(focusHit.pos).top;
        const delta = afterFocusTop - beforeFocusTop;
        if (Math.abs(delta) >= 0.75) {
          const scroller = document.scrollingElement ?? document.documentElement;
          // 若事务本身或另一插件已有主动定位，避免叠加第二次校正。
          if (Math.abs(scroller.scrollTop - scrollBefore) < 0.75) {

            scroller.scrollTop += delta;
          }
        }
      } catch { /* 装饰替换了该位置的 DOM 时交给下次视口采集 */ }
    }

  };
  const scheduleViewportNow = () => {
    if (!largeDocument(view.state) || viewportFrame) return;
    if (viewportTimer) { window.clearTimeout(viewportTimer); viewportTimer = 0; }
    viewportFrame = requestAnimationFrame(refreshViewport);
  };
  const scheduleViewport = () => {
    if (!largeDocument(view.state)) return;
    if (viewportTimer) window.clearTimeout(viewportTimer);
    // 拖动滚动条期间不派发 PM 事务。等滚动短暂停稳后再一次性把所见即所得装饰搬到新窗口，
    // 避免每跨过约 1000 字符就同步重建 widget，和 Chromium 绘制争抢主线程。
    viewportTimer = window.setTimeout(() => {
      viewportTimer = 0;
      scheduleViewportNow();
    }, 90);
  };
  const onViewportScroll = (event: Event) => {
    const target = event.target;
    if (target !== window && target !== document &&
        target !== document.documentElement && target !== document.body) return;
    scheduleViewport();
  };
  const resetViewport = () => {
    viewportFrom = -1;
    viewportTo = -1;
    scheduleViewportNow();
  };
  const refreshViewportBeforeReveal = () => {
    if (viewportFrame) { cancelAnimationFrame(viewportFrame); viewportFrame = 0; }
    if (viewportTimer) { window.clearTimeout(viewportTimer); viewportTimer = 0; }
    viewportFrom = -1;
    viewportTo = -1;
    refreshViewport();
  };
  const beginZoomPreview = () => {
    zoomPreview = true;
    if (viewportFrame) cancelAnimationFrame(viewportFrame);
    if (viewportTimer) window.clearTimeout(viewportTimer);
    viewportFrame = viewportTimer = 0;
  };
  const endZoomPreview = () => { zoomPreview = false; };

  window.addEventListener('resize', scheduleCaret);
  window.addEventListener('scroll', scheduleCaret, true);
  window.addEventListener('resize', scheduleViewport);
  window.addEventListener('scroll', onViewportScroll, true);
  window.addEventListener('mica:inline-source-viewport', resetViewport);
  window.addEventListener('mica:inline-source-viewport-before-reveal', refreshViewportBeforeReveal);
  window.addEventListener('mica:block-window-zoom-preview', beginZoomPreview);
  window.addEventListener('mica:block-window-zoom-commit', endZoomPreview);
  window.addEventListener('mica:block-boundary-layout', scheduleCaret);
  view.dom.addEventListener('focusin', scheduleCaret);
  view.dom.addEventListener('focusout', scheduleCaret);
  scheduleCaret();
  scheduleViewportNow();

  let normalizeFrame = requestAnimationFrame(() => {
    normalizeFrame = 0;
    const tr = largeDocument(view.state)
      ? normalizeLongDocumentSelection(view.state)
      : normalizeSourceMarks(view.state);
    if (tr) view.dispatch(tr);
  });

  return {
    update: scheduleCaret,
    destroy: () => {
      if (inlineSourceComposingView === view) {
        inlineSourceComposingView = null;
        inlineSourceCompositionEpoch++;
        clearInlineSourceCompositionEndTimer();
      }
      if (normalizeFrame) cancelAnimationFrame(normalizeFrame);
      if (caretFrame) cancelAnimationFrame(caretFrame);
      if (viewportFrame) cancelAnimationFrame(viewportFrame);
      if (viewportTimer) window.clearTimeout(viewportTimer);
      window.removeEventListener('resize', scheduleCaret);
      window.removeEventListener('scroll', scheduleCaret, true);
      window.removeEventListener('resize', scheduleViewport);
      window.removeEventListener('scroll', onViewportScroll, true);
      window.removeEventListener('mica:inline-source-viewport', resetViewport);
      window.removeEventListener('mica:inline-source-viewport-before-reveal', refreshViewportBeforeReveal);
      window.removeEventListener('mica:block-window-zoom-preview', beginZoomPreview);
      window.removeEventListener('mica:block-window-zoom-commit', endZoomPreview);
      window.removeEventListener('mica:block-boundary-layout', scheduleCaret);
      view.dom.removeEventListener('focusin', scheduleCaret);
      view.dom.removeEventListener('focusout', scheduleCaret);
      view.dom.classList.remove('mica-inline-code-caret-active');
      caret.remove();
    },
  };
}

// Chromium 的 IME 候选框依赖组合开始时的 DOM range。若用户在行内代码闭合反引号后输入中文，
// 第一个拼音字母会让选区离开 token；若此时按常规重新计算 decoration，闭合反引号会立刻从可见
// 字符变成 font-size:0，浏览器的组合锚点随 DOM 重排失效，WebView2 便把候选框放到左上角。
// 组合期间保留同一套 decoration 结构，只随事务映射位置；提交结束后再统一解析、规范 mark 和刷新外观。
export function beginInlineSourceComposition(view: EditorView): void {
  inlineSourceCompositionEpoch++;
  clearInlineSourceCompositionEndTimer();
  inlineSourceComposingView = view;
}

export function endInlineSourceComposition(view: EditorView): void {
  if (inlineSourceComposingView !== view) return;
  const epoch = inlineSourceCompositionEpoch;

  // compositionend fires before Chromium and ProseMirror have committed the final IME text.
  // Keep the decoration tree frozen until the DOM observer finishes, then refresh from final state.
  const finish = () => {
    inlineSourceCompositionEndTimer = 0;
    if (inlineSourceComposingView !== view || inlineSourceCompositionEpoch !== epoch) return;
    if (!view.dom.isConnected) {
      inlineSourceComposingView = null;
      return;
    }
    if (view.composing) {
      inlineSourceCompositionEndTimer = window.setTimeout(finish, 16);
      return;
    }

    inlineSourceComposingView = null;
    const isLarge = largeDocument(view.state);
    const tr = (isLarge ? normalizeLongDocumentSelection(view.state) : normalizeSourceMarks(view.state)) ?? view.state.tr;
    tr.setMeta(isLarge ? INLINE_SOURCE_LOCAL_REFRESH : INLINE_SOURCE_REFRESH, true);
    tr.setMeta('addToHistory', false);
    view.dispatch(tr);
  };

  clearInlineSourceCompositionEndTimer();
  inlineSourceCompositionEndTimer = window.setTimeout(finish, 0);
}

export const inlineSourcePlugin = $prose((ctx) => {
  const remark = ctx.get(remarkCtx);
  // 这里只需要 parser 给出的语法树与 position。runSync 会额外执行整条 transform 链，
  // 其中异步或面向完整文档的插件可能抛错，不能让实时标记依赖它。
  parseMarkdownBlock = (markdown) => remark.parse(markdown) as MarkdownAstNode;
  markdownTokenCache.clear();
  inlineSourceCompositionEpoch++;
  clearInlineSourceCompositionEndTimer();
  inlineSourceComposingView = null;
  return new Plugin({
    key: inlineSourceDecorationKey,
    state: {
      init: (_config, state) => {
        inlineSourceViewportWindow = null;
        const hint = initialViewportHint;
        if (hint?.doc === state.doc && largeDocument(state)) {
          return viewportSourceDecorations(state, Math.max(0, hint.pos - 12_000),
            Math.min(state.doc.content.size, hint.pos + 12_000), DecorationSet.empty);
        }
        return sourceDecorations(state);
      },
      apply: (tr, decorations, oldState, newState) => {
        if (tr.getMeta(INLINE_SOURCE_REFRESH)) return sourceDecorations(newState);
        const viewport = tr.getMeta(INLINE_SOURCE_VIEWPORT_REFRESH) as { from: number; to: number } | undefined;
        if (viewport && largeDocument(newState)) {
          return viewportSourceDecorations(newState, viewport.from, viewport.to, decorations);
        }
        if (tr.getMeta(INLINE_SOURCE_LOCAL_REFRESH)) {
          return refreshLongDocumentDecorations(decorations, tr, oldState, newState);
        }
        // 长文档不能逐键重建全篇 token/widget，但也不能冻结选区相关装饰。只替换旧、新光标
        // 所在文本块，点击行内代码、公式、HTML、链接时仍能立即进入真实源码编辑形态。
        if (largeDocument(newState)) {
          if (tr.getMeta('mica.source.plain') || inlineSourceComposingView) {
            return decorations.map(tr.mapping, tr.doc);
          }
          if (!tr.docChanged && tr.selection.eq(oldState.selection)) return decorations;
          if (plainTextDeletion(tr, oldState, newState, decorations)) {
            return decorations.map(tr.mapping, tr.doc);
          }
          return refreshLongDocumentDecorations(decorations, tr, oldState, newState);
        }
        if (!tr.docChanged && tr.selection.eq(oldState.selection)) return decorations;
        // 源码局部输入已在当前段规范化标记：只平移装饰，退出源码的选区事务再刷新显示。
        if (tr.getMeta('mica.source.plain')) return decorations.map(tr.mapping, tr.doc);
        if (inlineSourceComposingView) return decorations.map(tr.mapping, tr.doc);
        return sourceDecorations(newState);
      },
    },
    props: {
      decorations: (state) => inlineSourceDecorationKey.getState(state) ?? DecorationSet.empty,
    },
    view: createInlineSourceView,
    appendTransaction: (transactions, oldState, newState) => {
      if (inlineSourceComposingView || !transactions.some((transaction) =>
        transaction.docChanged && !transaction.getMeta('mica.source.plain'))) return null;
      if (largeDocument(newState) && transactions.length === 1 &&
          plainTextDeletion(transactions[0], oldState, newState,
            inlineSourceDecorationKey.getState(oldState) ?? DecorationSet.empty)) return null;
      return largeDocument(newState)
        ? normalizeLongDocumentSelection(newState)
        : normalizeSourceMarks(newState);
    },
  });
});

function linkDestinationBounds(token: SourceToken): { from: number; to: number } | null {
  const closeDelimiter = token.closeDelimiter ?? '';
  const closeFrom = token.to - closeDelimiter.length;
  if (!closeDelimiter.startsWith('](') || !closeDelimiter.endsWith(')')) return null;

  const contentEnd = closeDelimiter.length - 1;
  let from = 2;
  while (from < contentEnd && /\s/.test(closeDelimiter.charAt(from))) from++;
  if (from >= contentEnd) return { from: closeFrom + from, to: closeFrom + from };

  if (closeDelimiter.charAt(from) === '<') {
    const end = closeDelimiter.indexOf('>', from + 1);
    if (end >= 0 && end <= contentEnd) {
      return { from: closeFrom + from + 1, to: closeFrom + end };
    }
  }

  let to = from;
  while (to < contentEnd) {
    const ch = closeDelimiter.charAt(to);
    if (/\s/.test(ch)) break;
    if (ch === '\\' && to + 1 < contentEnd) to += 2;
    else to++;
  }
  return { from: closeFrom + from, to: closeFrom + to };
}

function escapeLinkLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/[\[\]]/g, '\\$&');
}

export function getContextLink(state: EditorState): { href: string; from: number; to: number } | null {
  const token = tokensInDoc(state.doc)?.find((item) => item.kind === 'link' &&
    state.selection.from >= item.from && state.selection.to <= item.to);
  return token?.href ? { href: token.href, from: token.from, to: token.to } : null;
}

export function removeContextLink(view: EditorView): boolean {
  const token = tokensInDoc(view.state.doc)?.find((item) => item.kind === 'link' &&
    view.state.selection.from >= item.from && view.state.selection.to <= item.to);
  if (!token) return false;
  const bounds = tokenMarkBounds(token);
  let text = view.state.doc.textBetween(bounds.from, bounds.to, '', '');
  // 自动链接移除后应留下普通文本，而不是下一次规范化又识别成相同自动链接。
  if (/^https?:\/\//i.test(text)) text = text.replace(':', '\\:');
  view.dispatch(view.state.tr.insertText(text, token.from, token.to).scrollIntoView());
  view.focus();
  return true;
}

function isLinkLiteralContext(state: EditorState): boolean {
  const { from, to, $from } = state.selection;
  if ($from.parent.type.spec.code) return true;
  return tokensInDoc(state.doc)?.some((token) =>
    ['code', 'math', 'html', 'link'].includes(token.kind) &&
    from >= token.from && to <= token.to,
  ) ?? false;
}

/** 外部 HTML 链接没有 Mica 的真实源码边界，必须在 DOM 解析前补齐，不能只保留 href mark。 */
export function transformPastedLinkHTML(html: string, view: EditorView): string {
  if (!/<a\b/i.test(html) || isLinkLiteralContext(view.state)) return html;
  const template = document.createElement('template');
  template.innerHTML = html;
  let changed = false;
  for (const anchor of template.content.querySelectorAll('a[href]')) {
    // 内部复制已包含源码；图片链接留给图片管道，不能将图片替换成空文本。
    if (anchor.hasAttribute('data-mica-inline-source') || anchor.querySelector('img') ||
        anchor.closest('pre, code')) continue;
    const href = anchor.getAttribute('href') ?? '';
    if (!href || /^(?:javascript|vbscript|data):/i.test(href.trim())) continue;
    const label = (anchor.textContent || href).replace(/[\r\n]+/g, ' ')
      .replace(/[\\`*_[\]<>~$]/g, '\\$&');
    anchor.replaceWith(document.createTextNode(`[${label}${fallbackLinkClose(href, anchor.getAttribute('title'))}`));
    changed = true;
  }
  return changed ? template.innerHTML : html;
}

/** 仅将纯文本剪贴板中的完整 HTTP(S) 地址转成显式链接；代码/公式/已有链接内仍按字面粘贴。 */
export function pasteStandaloneLink(view: EditorView, event: ClipboardEvent): boolean {
  const data = event.clipboardData;
  if (!data || data.getData('vscode-editor-data') ||
      isLinkLiteralContext(view.state)) return false;
  let url = data.getData('text/plain').replace(/\0+$/, '').trim();
  let label: string | undefined;
  const html = data.getData('text/html');
  if (html) {
    const template = document.createElement('template');
    template.innerHTML = html;
    const anchors = template.content.querySelectorAll('a[href]');
    const anchor = anchors.length === 1 ? anchors[0] : null;
    // 只接管单一文字链接，不吞掉多段/图片等结构，也不改写内部复制的源码链接。
    if (!anchor || anchor.hasAttribute('data-mica-inline-source') || template.content.querySelector('img,table,pre') ||
        template.content.textContent?.trim() !== anchor.textContent?.trim()) return false;
    url = anchor.getAttribute('href') ?? '';
    const visible = anchor.textContent?.trim();
    if (visible && visible !== url) label = visible;
  }
  if (!/^https?:\/\/[^\s<>]+$/i.test(url)) return false;
  try { new URL(url); } catch { return false; }
  event.preventDefault();
  const { from, to } = view.state.selection;
  const raw = makeExplicitLink(label ?? url, url);
  let tr = view.state.tr.insertText(raw, from, to);
  if (!label) tr = tr.setMeta(linkTitleKey, { add: { id: ++linkTitleId, from, to: from + raw.length, raw, url } });
  view.dispatch(tr.scrollIntoView());
  return true;
}

function makeExplicitLink(label: string, url: string): string {
  return `[${label.replace(/[\\`*_[\]<>~$]/g, '\\$&')}${fallbackLinkClose(url, null)}`;
}

interface PendingLinkTitle { id: number; from: number; to: number; raw: string; url: string }
const linkTitleKey = new PluginKey<PendingLinkTitle[]>('mica-link-title');
let linkTitleId = 0;

// 异步标题只更新仍存在、未被用户修改的链接；事务映射允许用户继续在别处输入。
export const linkTitlePlugin = $prose(() => new Plugin<PendingLinkTitle[]>({
  key: linkTitleKey,
  state: {
    init: () => [],
    apply: (tr, previous) => {
      const meta = tr.getMeta(linkTitleKey) as { add?: PendingLinkTitle; remove?: number } | undefined;
      const next = previous.filter((job) => job.id !== meta?.remove).flatMap((job) => {
        const from = tr.mapping.mapResult(job.from, 1);
        const to = tr.mapping.mapResult(job.to, -1);
        return from.deletedAcross || to.deletedAcross || from.pos >= to.pos ? [] : [{ ...job, from: from.pos, to: to.pos }];
      });
      if (meta?.add) next.push(meta.add);
      return next;
    },
  },
  view: (view) => {
    const requested = new Set<number>();
    let destroyed = false;
    const update = () => {
      for (const job of linkTitleKey.getState(view.state) ?? []) {
        if (requested.has(job.id)) continue;
        requested.add(job.id);
        void request<{ title: string | null }>('link.title', { url: job.url }).catch(() => ({ title: null })).then(({ title }) => {
          if (destroyed) return;
          const current = linkTitleKey.getState(view.state)?.find((item) => item.id === job.id);
          if (!current) return;
          const { selection, doc } = view.state;
          let tr = view.state.tr.setMeta(linkTitleKey, { remove: job.id });
          const editingLink = selection.from < current.to && selection.to > current.from;
          if (title && !editingLink && doc.textBetween(current.from, current.to, '', '') === current.raw) {
            tr = tr.insertText(makeExplicitLink(title, current.url), current.from, current.to).setMeta('addToHistory', false);
          }
          view.dispatch(tr);
        });
      }
    };
    return { update, destroy: () => { destroyed = true; } };
  },
}));

export function insertLinkSource(): Command {
  return (state, dispatch) => {
    const { from, to, empty } = state.selection;
    const tokens = tokensInDoc(state.doc);
    const current = tokens?.find((token) => token.kind === 'link' && from >= token.from && to <= token.to);
    if (current) {
      if (!dispatch) return true;
      // 裸网址/尖括号自动链接没有可编辑的说明区；显式调用“链接”时转成 [](网址)，光标留在说明中。
      if (current.delimiter === '' || current.delimiter === '<') {
        const url = current.href ?? current.content;
        const raw = makeExplicitLink(url, url);
        const tr = state.tr.insertText(raw, current.from, current.to)
          .setMeta(linkTitleKey, { add: { id: ++linkTitleId, from: current.from, to: current.from + raw.length, raw, url } });
        dispatch(tr.setSelection(TextSelection.create(tr.doc, current.from + raw.length)).scrollIntoView());
        return true;
      }
      const destination = linkDestinationBounds(current) ?? tokenMarkBounds(current);
      const nextFrom = Math.max(0, Math.min(destination.from, state.doc.content.size));
      const nextTo = Math.max(nextFrom, Math.min(destination.to, state.doc.content.size));
      dispatch(state.tr.setSelection(TextSelection.create(state.doc, nextFrom, nextTo)).scrollIntoView());
      return true;
    }

    if (!state.selection.$from.sameParent(state.selection.$to)) return false;
    const selected = empty ? '' : state.doc.textBetween(from, to, '', '');
    // hardbreak、图片等行内叶节点无法成为 Markdown link label 的真实文本，保留原选区而不破坏结构。
    if (!empty && selected.length !== to - from) return false;
    if (tokens?.some((token) => token.kind === 'link' && from < token.to && to > token.from)) return false;

    const label = escapeLinkLabel(selected);
    const raw = `[${label}]()`;
    if (!dispatch) return true;
    let tr = state.tr.insertText(raw, from, to);
    const caret = empty ? from + 1 : from + label.length + 3;
    tr = tr.setSelection(TextSelection.create(tr.doc, caret));
    dispatch(tr.scrollIntoView());
    return true;
  };
}

export function insertInlineSource(kind: InlineSourceKind): Command {
  return (state, dispatch) => {
    const { from, to, empty } = state.selection;
    const isFormatting = kind === 'strong' || kind === 'emphasis' || kind === 'strikethrough';
    if (isFormatting) {
      const token = tokensInDoc(state.doc)?.find((item) =>
        item.kind === kind && from >= item.from && to <= item.to,
      );
      if (token) {
        if (!dispatch) return true;
        const d = token.delimiter.length;
        const mapPosition = (pos: number) => {
          if (pos <= token.from) return token.from;
          if (pos <= token.from + d) return token.from;
          if (pos <= token.to - d) return pos - d;
          return token.to - d * 2;
        };
        let tr = state.tr.delete(token.to - d, token.to).delete(token.from, token.from + d);
        const nextFrom = Math.max(0, Math.min(mapPosition(from), tr.doc.content.size));
        const nextTo = Math.max(nextFrom, Math.min(mapPosition(to), tr.doc.content.size));
        tr = tr.setSelection(TextSelection.create(tr.doc, nextFrom, nextTo));
        dispatch(tr.scrollIntoView());
        return true;
      }
    }

    const delimiter = defaultDelimiter(kind);
    if (isFormatting && !empty && !state.selection.$from.sameParent(state.selection.$to)) {
      const ranges: Array<{ from: number; to: number }> = [];
      state.doc.nodesBetween(from, to, (node, pos) => {
        if (!node.isTextblock) return true;
        const blockFrom = pos + 1;
        const rangeFrom = Math.max(from, blockFrom);
        const rangeTo = Math.min(to, blockFrom + node.content.size);
        if (rangeFrom < rangeTo) ranges.push({ from: rangeFrom, to: rangeTo });
        return false;
      });
      if (ranges.length) {
        if (!dispatch) return true;
        let tr = state.tr;
        for (let i = ranges.length - 1; i >= 0; i--) {
          const range = ranges[i];
          tr = tr.insertText(delimiter, range.to).insertText(delimiter, range.from);
        }
        const nextFrom = tr.mapping.map(ranges[0].from, 1);
        const nextTo = tr.mapping.map(ranges[ranges.length - 1].to, -1);
        tr = tr.setSelection(TextSelection.create(tr.doc, nextFrom, nextTo));
        dispatch(tr.scrollIntoView());
        return true;
      }
    }

    const selected = empty ? '' : state.doc.textBetween(from, to, '', '');
    const actualDelimiter = kind === 'code' ? codeDelimiterFor(selected) : delimiter;
    const raw = `${actualDelimiter}${selected}${actualDelimiter}`;
    if (!dispatch) return true;

    let tr = state.tr.insertText(raw, from, to);
    if (empty) {
      tr = tr.setSelection(TextSelection.create(tr.doc, from + actualDelimiter.length));
    } else {
      if (!isFormatting) {
        const type = state.schema.marks[markName(kind)];
        if (type) tr = tr.addMark(from, from + raw.length, type.create(kind === 'math' ? undefined : { delimiter: actualDelimiter }));
      }
      // 保留原选区，便于 Ctrl+B 后直接 Ctrl+I；语义 mark 由同一规范化器从真实定界符推导。
      tr = tr.setSelection(TextSelection.create(
        tr.doc,
        from + actualDelimiter.length,
        from + actualDelimiter.length + selected.length,
      ));
    }
    dispatch(tr.scrollIntoView());
    return true;
  };
}
