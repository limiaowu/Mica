import { TextSelection } from '@milkdown/prose/state';
import type { EditorView } from '@milkdown/prose/view';
import { EditorSelection } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import type { EditorView as SourceView } from '@codemirror/view';
import { colorsInTextblock } from './inlineSource';
import { coloredOpening, colorRanges, type ColorRange } from './inlineColors';

export type ColorKind = 'foreground' | 'background';
export type InlineColorContext = { foreground: ColorRange | null; background: ColorRange | null };
type ColorEdit = { from: number; to: number; insert: string };
const validColor = (value: string) => value === '' || /^#[\da-f]{6}$/i.test(value) || /^rgba\(\d{1,3},\d{1,3},\d{1,3},(?:0(?:\.\d+)?|1(?:\.0+)?)\)$/.test(value);

function matchingRange(ranges: ColorRange[], from: number, to: number, kind: ColorKind, slice: (from: number, to: number) => string): ColorRange | null {
  const candidates = ranges.filter(range => from >= range.openEnd && to <= range.closeFrom ||
    // 显式改色时，光标落在颜色标签源码内也修改该标签，不能在属性中插入另一个 span。
    from === to && from > range.from && from < range.to ||
    from <= range.from && to >= range.to && !slice(from, range.from).trim() && !slice(range.to, to).trim());
  // 完整标签选区优先最外层；正文内光标/局部选区优先最近的一层。
  candidates.sort((a, b) => {
    const aCovered = from <= a.from && to >= a.to, bCovered = from <= b.from && to >= b.to;
    if (aCovered !== bCovered) return aCovered ? -1 : 1;
    return (aCovered ? -1 : 1) * ((a.to - a.from) - (b.to - b.from));
  });
  return candidates.find(range => range.tag === (kind === 'background' ? 'mark' : 'span')) ?? candidates[0] ?? null;
}

function proseRanges(view: EditorView): ColorRange[] {
  const selection = view.state.selection;
  if (!(selection instanceof TextSelection) || selection.$from.parent.type.spec.code || !selection.$from.sameParent(selection.$to)) return [];
  const base = selection.$from.start();
  return colorsInTextblock(selection.$from.parent, selection.from - base, selection.to - base)
    .map(range => ({ ...range, from: range.from + base, openEnd: range.openEnd + base, closeFrom: range.closeFrom + base, to: range.to + base }));
}

export function proseColorRange(view: EditorView, kind: ColorKind): ColorRange | null {
  const { selection, doc } = view.state;
  return matchingRange(proseRanges(view), selection.from, selection.to, kind, (from, to) => doc.textBetween(from, to));
}

function colorContext(ranges: ColorRange[], from: number, to: number): InlineColorContext {
  const containing = ranges.filter(range => from >= range.openEnd && to <= range.closeFrom)
    .sort((a, b) => (a.to - a.from) - (b.to - b.from));
  return {
    foreground: containing.find(range => !!range.color && range.color !== 'inherit' && !range.color.startsWith('var(--mica-fg')) ?? null,
    background: containing.find(range => range.tag === 'mark' || !!range.background && range.background !== 'transparent') ?? null,
  };
}

export function proseColorContext(view: EditorView): InlineColorContext {
  return colorContext(proseRanges(view), view.state.selection.from, view.state.selection.to);
}

function sourceRanges(view: SourceView, from: number, to: number, automatic: boolean): ColorRange[] {
  let text: string, base: number;
  if (automatic) {
    // 自动色板属于光标热路径，不能用 lineAt().text 复制一整条超长行。
    const low = Math.max(0, from - 8192), high = Math.min(view.state.doc.length, low + 16_384);
    if (to > high) return [];
    const window = view.state.sliceDoc(low, high), offset = from - low;
    const start = window.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
    if (low > 0 && start === 0) return [];
    const newline = window.indexOf('\n', offset), end = newline < 0 ? window.length : newline;
    if (to - low > end) return [];
    text = window.slice(start, end); base = low + start;
  } else {
    const line = view.state.doc.lineAt(from);
    if (to > line.to) return [];
    text = line.text; base = line.from;
  }
  let syntax: ReturnType<typeof syntaxTree>['topNode'] | null = syntaxTree(view.state).resolveInner(from, 1);
  while (syntax) { if (/Code/.test(syntax.name)) return []; syntax = syntax.parent; }
  const tokens = Array.from(text.matchAll(/<\/?(?:mark|span)\b[^<>]*>/gi), match => ({
    kind: 'html', content: match[0], from: base + match.index!, to: base + match.index! + match[0].length,
  })).filter(token => {
    let node: ReturnType<typeof syntaxTree>['topNode'] | null = syntaxTree(view.state).resolveInner(token.from + 1, 1);
    while (node) { if (/Code/.test(node.name)) return false; node = node.parent; }
    let escapes = 0;
    for (let index = token.from - base - 1; index >= 0 && text[index] === '\\'; index--) escapes++;
    return escapes % 2 === 0;
  });
  return colorRanges(tokens);
}

export function sourceColorRange(view: SourceView, kind: ColorKind): ColorRange | null {
  const selection = view.state.selection.main;
  return matchingRange(sourceRanges(view, selection.from, selection.to, true), selection.from, selection.to, kind, (from, to) => view.state.sliceDoc(from, to));
}

export function sourceColorContext(view: SourceView): InlineColorContext {
  const selection = view.state.selection.main;
  return colorContext(sourceRanges(view, selection.from, selection.to, true), selection.from, selection.to);
}

function replacementTags(range: ColorRange, kind: ColorKind, value: string): [string, string] {
  if (!value && kind === 'background' && range.tag === 'mark')
    return range.color ? [`<span style="color: ${range.color};">`, '</span>'] : ['', ''];
  if (!value && range.tag === 'span' && (kind === 'foreground' ? !range.background : !range.color)) return ['', ''];
  return [coloredOpening(range, kind, value), `</${range.tag}>`];
}

function newTags(kind: ColorKind, value: string): [string, string] {
  return kind === 'background'
    ? [`<mark${value ? ` style="background-color: ${value};"` : ''}>`, '</mark>']
    : [`<span style="color: ${value || 'inherit'};">`, '</span>'];
}

// PM/CM 共用同一标签边界编辑计划，不替换正文，避免丢失 Markdown 语义和选区。
function colorEdits(ranges: ColorRange[], from: number, to: number, kind: ColorKind, value: string,
  slice: (from: number, to: number) => string): { edits: ColorEdit[]; caret?: number } {
  const edits: ColorEdit[] = [];
  const existing = matchingRange(ranges, from, to, kind, slice);
  const whole = existing && from <= existing.openEnd && to >= existing.closeFrom;
  const rewrite = (range: ColorRange, color: string) => {
    const [open, close] = replacementTags(range, kind, color);
    edits.push({ from: range.from, to: range.openEnd, insert: open }, { from: range.closeFrom, to: range.to, insert: close });
  };
  const removeInner = (low: number, high: number, owner?: ColorRange) => {
    for (const range of ranges) {
      if (range === owner || range.from < low || range.to > high) continue;
      if (kind === 'foreground' ? !!range.color : !!range.background || range.tag === 'mark') rewrite(range, '');
    }
  };
  // 高亮色板沿用修改当前 mark 的语义；字色仅在完整选中或空光标时修改整层。
  if (existing && (kind === 'background' || from === to || whole)) {
    rewrite(existing, value);
    // 整段重新着色也清除内部同属性的旧覆盖，保留另一种颜色和 Markdown 内容。
    if (whole) removeInner(existing.openEnd, existing.closeFrom, existing);
    return { edits };
  }
  if (from === to && !value) return { edits };
  removeInner(from, to);
  if (!value && !existing) return { edits };
  const tags: [string, string] = !value && existing
    ? kind === 'foreground' ? newTags(kind, 'var(--mica-fg, CanvasText)') : ['<span style="background-color: transparent;">', '</span>']
    : newTags(kind, value);
  const insertAt = (pos: number, text: string, before: boolean) => {
    // 合并与被移除标签同位置的插入，保证 CM 的 changes 没有重叠。
    const adjacent = edits.find(edit => before ? edit.from === pos : edit.to === pos);
    if (adjacent) adjacent.insert = before ? text + adjacent.insert : adjacent.insert + text;
    else edits.push({ from: pos, to: pos, insert: text });
  };
  insertAt(from, tags[0], true);
  insertAt(to, tags[1], false);
  return { edits, caret: from === to ? from + tags[0].length : undefined };
}

export function applyProseColor(view: EditorView, kind: ColorKind, value: string): void {
  if (!validColor(value)) return;
  const { doc, selection } = view.state;
  const edits: ColorEdit[] = [];
  let caret: number | undefined;
  if (selection.empty) {
    if (!(selection instanceof TextSelection) || selection.$from.parent.type.spec.code) return;
    const result = colorEdits(proseRanges(view), selection.from, selection.to, kind, value, (from, to) => doc.textBetween(from, to));
    edits.push(...result.edits); caret = result.caret;
  } else doc.nodesBetween(selection.from, selection.to, (node, pos) => {
    if (!node.isTextblock || node.type.spec.code) return !node.isTextblock;
    const base = pos + 1, from = Math.max(selection.from, base), to = Math.min(selection.to, base + node.content.size);
    const ranges = colorsInTextblock(node, from - base, to - base, true)
      .map(range => ({ ...range, from: range.from + base, openEnd: range.openEnd + base, closeFrom: range.closeFrom + base, to: range.to + base }));
    const text = node.textBetween(from - base, to - base, '', leaf => leaf.type.name === 'hardbreak' ? '\n' : '\uFFFC');
    let offset = from;
    for (const line of text.split('\n')) {
      if (line.length) edits.push(...colorEdits(ranges, offset, offset + line.length, kind, value, (a, b) => doc.textBetween(a, b)).edits);
      offset += line.length + 1;
    }
    return false;
  });
  const tr = view.state.tr;
  for (const edit of edits.sort((a, b) => b.from - a.from || b.to - a.to)) tr.insertText(edit.insert, edit.from, edit.to);
  if (caret != null) tr.setSelection(TextSelection.create(tr.doc, caret));
  else if (!selection.empty && selection instanceof TextSelection && edits.length) {
    // 保留选中边界上的完整标签；连续换色仍命中同一个范围，不出现半个标签选区。
    const from = tr.mapping.map(selection.from, -1), to = tr.mapping.map(selection.to, 1);
    tr.setSelection(TextSelection.create(tr.doc, selection.anchor > selection.head ? to : from, selection.anchor > selection.head ? from : to));
  }
  if (tr.docChanged) view.dispatch(tr.scrollIntoView());
  view.dom.focus({ preventScroll: true });
}

export function applySourceColor(view: SourceView, kind: ColorKind, value: string): void {
  if (!validColor(value)) return;
  const range = view.state.selection.main, edits: ColorEdit[] = [];
  let caret: number | undefined;
  const first = view.state.doc.lineAt(range.from), last = view.state.doc.lineAt(range.to > range.from && view.state.doc.lineAt(range.to).from === range.to ? range.to - 1 : range.to);
  for (let number = first.number; number <= last.number; number++) {
    const line = view.state.doc.line(number), from = Math.max(range.from, line.from), to = Math.min(range.to, line.to);
    if (from === to && !range.empty) continue;
    const result = colorEdits(sourceRanges(view, from, to, range.empty), from, to, kind, value, (a, b) => view.state.sliceDoc(a, b));
    edits.push(...result.edits); caret = result.caret ?? caret;
  }
  const changes = view.state.changes(edits.sort((a, b) => a.from - b.from || a.to - b.to));
  const from = changes.mapPos(range.from, -1), to = changes.mapPos(range.to, 1);
  const selection = caret != null ? EditorSelection.single(caret) : range.empty ? view.state.selection.map(changes)
    : EditorSelection.single(range.anchor > range.head ? to : from, range.anchor > range.head ? from : to);
  view.dispatch({ changes, selection, userEvent: 'input.format', scrollIntoView: true });
  view.contentDOM.focus({ preventScroll: true });
}
