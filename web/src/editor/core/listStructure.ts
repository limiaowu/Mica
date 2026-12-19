import { BlockEdgeSelection, BlockRangeSelection, createBlockEdgeSelection, isBoundaryBlock, singleSelectedBoundaryBlock } from './blockBoundary';
import { Fragment, Slice } from '@milkdown/prose/model';
import type { Node as ProseNode, ResolvedPos } from '@milkdown/prose/model';
import { liftListItem, sinkListItem, wrapInList } from '@milkdown/prose/schema-list';
import { Selection, TextSelection } from '@milkdown/prose/state';
import type { EditorView } from '@milkdown/prose/view';

export interface ListItemContext {
  node: ProseNode;
  pos: number;
  depth: number;
}

export type MicaListKind = 'bullet' | 'ordered' | 'task';

/**
 * 任务框由 CSS ::before 绘制，DOM 中没有 input。命中测试直接读取伪元素的真实矩形，
 * 不能再把整条列表标记列都当成复选框，否则块左侧留白无法用于块边缘光标。
 */
export function isTaskCheckboxHit(event: MouseEvent, item?: HTMLElement | null): boolean {
  const target = event.target as HTMLElement | null;
  const task = item ?? target?.closest?.('li[data-item-type="task"]') as HTMLElement | null;
  if (!task) return false;
  const paragraph = task.querySelector(':scope > p:first-of-type');
  if (!(paragraph instanceof HTMLElement)) return false;

  const itemRect = task.getBoundingClientRect();
  const marker = getComputedStyle(paragraph, '::before');
  const zoom = Number.parseFloat(getComputedStyle(document.body).zoom) || 1;
  const left = itemRect.left + (Number.parseFloat(marker.left) || 0) * zoom;
  const top = itemRect.top + (Number.parseFloat(marker.top) || 0) * zoom;
  const width = (Number.parseFloat(marker.width) || 0) * zoom;
  const height = (Number.parseFloat(marker.height) || 0) * zoom;
  const slop = 2 * zoom;
  return event.clientX >= left - slop && event.clientX <= left + width + slop &&
    event.clientY >= top - slop && event.clientY <= top + height + slop;
}

/** 返回当前位置所属的最近一层列表项。 */
export function listItemContextAt($pos: ResolvedPos): ListItemContext | null {
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (node.type.name === 'list_item') {
      return { node, pos: $pos.before(depth), depth };
    }
  }
  return null;
}

interface ListContainerContext {
  node: ProseNode;
  pos: number;
  depth: number;
}

function listContainerAt($pos: ResolvedPos): ListContainerContext | null {
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (node.type.name === 'bullet_list' || node.type.name === 'ordered_list') {
      return { node, pos: $pos.before(depth), depth };
    }
  }
  return null;
}

/**
 * 选择只落在某层列表内时操作最近一层；一旦跨出该层，就逐级提升到能完整包住选区的列表。
 * 这样跨父项与子项选择时只改变“选区涉及的最高层级”，不会单独改坏内部某个子列表。
 */
function listContainerForSelection(selection: Selection): ListContainerContext | null {
  const candidates: ListContainerContext[] = [];
  const $from = selection.$from;
  const after = $from.nodeAfter;
  // 块范围选区可恰好包住列表外壳，此时起点不在任何 list_item 内。
  if (!selection.empty && after && ['ordered_list', 'bullet_list'].includes(after.type.name) &&
      selection.to === selection.from + after.nodeSize)
    return { node: after, pos: selection.from, depth: $from.depth + 1 };
  for (let depth = $from.depth; depth > 0; depth--) {
    const node = $from.node(depth);
    if (node.type.name === 'bullet_list' || node.type.name === 'ordered_list') {
      candidates.push({ node, pos: $from.before(depth), depth });
    }
  }
  if (selection.empty) return candidates[0] ?? null;
  return candidates.find((candidate) =>
    selection.to <= candidate.pos + candidate.node.nodeSize,
  ) ?? null;
}

function currentListKind(list: ProseNode, item: ProseNode): MicaListKind {
  if (list.type.name === 'ordered_list') return 'ordered';
  return item.attrs.checked == null ? 'bullet' : 'task';
}

function listAttrsFor(kind: MicaListKind, source: ProseNode): Record<string, unknown> {
  return kind === 'ordered'
    ? { ...source.attrs, order: Number(source.attrs.order) || 1, spread: false }
    : { ...source.attrs, spread: false };
}

function itemAttrsFor(
  kind: MicaListKind,
  target: ProseNode,
  source?: ProseNode,
): Record<string, unknown> {
  const checked = kind === 'task'
    ? (source?.attrs.checked == null ? false : Boolean(source.attrs.checked))
    : null;
  // Milkdown 的编号同步插件会用首项 listType 反推外层类型。
  // 转换时必须同时清理旧类型和标记，否则 bullet_list 会被自动改回 ordered_list。
  return {
    ...target.attrs, ...source?.attrs,
    listType: kind === 'ordered' ? 'ordered' : 'bullet',
    label: kind === 'ordered' ? (source?.attrs.label ?? target.attrs.label) : '•',
    spread: false, checked,
  };
}

function flattenDirectListItems(list: ProseNode): Fragment {
  const blocks: ProseNode[] = [];
  list.forEach((item) => item.forEach((block) => blocks.push(block)));
  return Fragment.fromArray(blocks);
}

/** 去掉列表外壳后重新建立覆盖替换内容的文本选区，不能使用 replaceWith 的默认近邻光标。 */
function selectReplacementContents(
  tr: import('@milkdown/prose/state').Transaction,
  from: number,
  to: number,
  backwards: boolean,
): import('@milkdown/prose/state').Transaction {
  const start = Selection.findFrom(tr.doc.resolve(Math.max(0, Math.min(from, tr.doc.content.size))), 1, true);
  const end = Selection.findFrom(tr.doc.resolve(Math.max(0, Math.min(to, tr.doc.content.size))), -1, true);
  if (!start || !end) return tr;
  const anchor = backwards ? end.from : start.from;
  const head = backwards ? start.from : end.from;
  try { return tr.setSelection(TextSelection.create(tr.doc, anchor, head)); } catch { return tr; }
}

/** 列表类型操作只处理选区触及的直属项；前后未选中项保持原列表及起号。 */
export function convertCurrentListType(view: EditorView, kind: MicaListKind): boolean {
  const { state } = view;
  const original = state.selection;
  let selection = original;
  const siblings = selectedSiblingRange(selection);
  if (siblings && siblings.parent.type.name !== 'list_item') {
    let from = siblings.from, to = siblings.to;
    const nodes = [...siblings.nodes];
    while (nodes.length && isOrdinaryEmptyParagraph(nodes[0])) from += nodes.shift()!.nodeSize;
    while (nodes.length && isOrdinaryEmptyParagraph(nodes[nodes.length - 1])) to -= nodes.pop()!.nodeSize;
    if (nodes.length === 1 && ['ordered_list', 'bullet_list'].includes(nodes[0].type.name)) {
      from = Math.max(from, selection.from);
      to = Math.min(to, selection.to);
      selection = new BlockRangeSelection(state.doc.resolve(from), state.doc.resolve(to));
    }
  }
  const list = listContainerForSelection(selection);
  if (!list) return false;
  const entries: Array<{ node: ProseNode; pos: number; index: number }> = [];
  list.node.forEach((node, offset, index) => entries.push({ node, pos: list.pos + 1 + offset, index }));
  const touched = entries.filter(({ node, pos }) => {
    if (selection.empty) return selection.from >= pos && selection.from < pos + node.nodeSize;
    if (selection.to <= pos || selection.from >= pos + node.nodeSize) return false;
    // 端点恰好到下一项首段开头，不把该项也纳入操作。
    if (selection.to === pos + 2 && selection.$to.parentOffset === 0) return false;
    return true;
  });
  if (!touched.length) return false;
  const first = touched[0].index, last = touched[touched.length - 1].index;
  const remove = touched.every(({ node }) => currentListKind(list.node, node) === kind);
  const targetType = state.schema.nodes[kind === 'ordered' ? 'ordered_list' : 'bullet_list'];
  if (!targetType) return false;
  const output: ProseNode[] = [];
  const spans: Array<{ from: number; to: number; next: number }> = [];
  let size = 0;
  const push = (node: ProseNode) => { output.push(node); size += node.nodeSize; };
  const originalListPart = (start: number, end: number) => {
    if (start >= end) return;
    const attrs = { ...list.node.attrs };
    if (list.node.type.name === 'ordered_list') attrs.order = (Number(attrs.order) || 1) + start;
    push(list.node.type.create(attrs, entries.slice(start, end).map(entry => entry.node)));
  };
  originalListPart(0, first);
  const changedFrom = list.pos + size;
  if (remove) {
    for (const { node, pos } of touched) {
      node.forEach((block, offset, index) => {
        const shell = index === 0 && isOrdinaryEmptyParagraph(block) && node.childCount > 1 &&
          (isBoundaryBlock(node.child(1)) || node.child(1).type.name === 'blockquote');
        if (shell) return;
        spans.push({ from: pos + 1 + offset, to: pos + 1 + offset + block.nodeSize, next: list.pos + size });
        push(block);
      });
    }
  } else {
    const attrs = listAttrsFor(kind, list.node);
    if (kind === 'ordered') attrs.order = list.node.type.name === 'ordered_list'
      ? (Number(list.node.attrs.order) || 1) + first : 1;
    let itemOffset = 1;
    const items = touched.map(({ node, pos }, index) => {
      const itemAttrs = itemAttrsFor(kind, node, node);
      if (kind === 'ordered') itemAttrs.label = `${Number(attrs.order) + index}.`;
      spans.push({ from: pos, to: pos + node.nodeSize, next: list.pos + size + itemOffset });
      itemOffset += node.nodeSize;
      return node.type.create(itemAttrs, node.content, node.marks);
    });
    push(targetType.create(attrs, items));
  }
  const changedTo = list.pos + size;
  originalListPart(last + 1, entries.length);
  const fragment = Fragment.fromArray(output);
  const $list = state.doc.resolve(list.pos);
  if (!$list.parent.canReplace($list.index(), $list.index() + 1, fragment)) return false;
  const tr = state.tr.replaceWith(list.pos, list.pos + list.node.nodeSize, fragment);
  const mapPoint = (pos: number, bias: -1 | 1) => {
    if (pos < list.pos || pos > list.pos + list.node.nodeSize) return tr.mapping.map(pos, bias);
    const span = spans.find(entry => pos >= entry.from && pos <= entry.to);
    return span ? span.next + pos - span.from : bias < 0 ? changedFrom : changedTo;
  };
  const selectedBlock = singleSelectedBoundaryBlock(state);
  if (original instanceof BlockEdgeSelection) {
    const oldPos = original.side < 0 ? original.head : original.head - (original.$from.nodeBefore?.nodeSize ?? 0);
    const nextPos = mapPoint(oldPos, -1);
    const edge = createBlockEdgeSelection(tr.doc, nextPos, original.side);
    if (edge) tr.setSelection(edge);
  } else if (selectedBlock) {
    const pos = mapPoint(selectedBlock.pos, -1);
    tr.setSelection(new BlockRangeSelection(tr.doc.resolve(pos), tr.doc.resolve(pos + selectedBlock.node.nodeSize)));
  } else {
    const backwards = original.anchor > original.head;
    let anchor = mapPoint(original.anchor, backwards ? 1 : -1);
    let head = original.empty ? anchor : mapPoint(original.head, backwards ? -1 : 1);
    if (original instanceof TextSelection) {
      anchor = Selection.near(tr.doc.resolve(anchor), backwards ? -1 : 1).head;
      head = original.empty ? anchor : Selection.near(tr.doc.resolve(head), backwards ? 1 : -1).head;
      tr.setSelection(TextSelection.create(tr.doc, anchor, head));
    } else tr.setSelection(new BlockRangeSelection(tr.doc.resolve(anchor), tr.doc.resolve(head)));
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}
interface SelectedSiblingRange {
  parent: ProseNode;
  startIndex: number;
  endIndex: number;
  from: number;
  to: number;
  nodes: ProseNode[];
}

function isOrdinaryEmptyParagraph(node: ProseNode): boolean {
  return node.type.name === 'paragraph' && node.content.size === 0;
}

/** 找到选区直接覆盖的同一父容器块；只用于“普通块 + 已有子列表”的重新包裹。 */
function selectedSiblingRange(selection: Selection): SelectedSiblingRange | null {
  if (selection.empty) return null;
  let parentDepth = selection.$from.sharedDepth(selection.to);
  if (selection.$from.node(parentDepth).isTextblock) parentDepth--;
  if (parentDepth < 0 || selection.$to.node(parentDepth) !== selection.$from.node(parentDepth)) return null;

  const parent = selection.$from.node(parentDepth);
  const startIndex = selection.$from.index(parentDepth);
  const endIndex = selection.$to.indexAfter(parentDepth);
  if (startIndex >= endIndex) return null;
  const parentStart = selection.$from.start(parentDepth);
  let from = parentStart;
  for (let index = 0; index < startIndex; index++) from += parent.child(index).nodeSize;
  let to = from;
  const nodes: ProseNode[] = [];
  for (let index = startIndex; index < endIndex; index++) {
    const node = parent.child(index);
    nodes.push(node);
    to += node.nodeSize;
  }
  return { parent, startIndex, endIndex, from, to, nodes };
}

/** 三种列表共用多块包装：每个直属段落或语义块对应一项，已有列表展开为直属项。 */
export function wrapSelectedBlocksInList(view: EditorView, kind: MicaListKind): boolean {
  const { state } = view;
  const range = selectedSiblingRange(state.selection);
  if (!range || range.parent.isTextblock || range.parent.type.name === 'list_item' ||
      range.parent.type.name === 'ordered_list' || range.parent.type.name === 'bullet_list') return false;
  const type = state.schema.nodes[kind === 'ordered' ? 'ordered_list' : 'bullet_list'];
  const itemType = state.schema.nodes.list_item, paragraph = state.schema.nodes.paragraph;
  if (!type || !itemType || !paragraph) return false;
  let items: ProseNode[] = [];
  const blocks: ProseNode[] = [];
  const flush = () => {
    if (items.length) blocks.push(type.create({ order: 1, spread: false }, items));
    items = [];
  };
  for (const node of range.nodes) {
    if (isOrdinaryEmptyParagraph(node)) {
      flush();
      blocks.push(node);
      continue;
    }
    if (node.type.name === 'ordered_list' || node.type.name === 'bullet_list') {
      node.forEach(item => items.push(itemType.create(itemAttrsFor(kind, item, item), item.content)));
    } else {
      const content = node.type === paragraph ? Fragment.from(node)
        : Fragment.fromArray([paragraph.create(), node]);
      items.push(itemType.create({ checked: kind === 'task' ? false : null, spread: false }, content));
    }
  }
  flush();
  const list = Fragment.fromArray(blocks);
  if (!range.parent.canReplace(range.startIndex, range.endIndex, list)) return false;
  let tr = state.tr.replaceWith(range.from, range.to, list);
  if (state.selection instanceof BlockRangeSelection)
    tr.setSelection(new BlockRangeSelection(tr.doc.resolve(range.from), tr.doc.resolve(range.from + list.size)));
  else tr = selectReplacementContents(tr, range.from, range.from + list.size, state.selection.anchor > state.selection.head);
  view.dispatch(tr.scrollIntoView());
  return true;
}

function continuedOrderedListOrder(range: SelectedSiblingRange): number {
  if (range.startIndex <= 0) return 1;
  const previous = range.parent.child(range.startIndex - 1);
  if (previous.type.name !== 'ordered_list') return 1;
  return (Number(previous.attrs.order) || 1) + previous.childCount;
}

/**
 * 重新包裹“正文 + 已有子列表 + 后续正文”时，官方 wrapInList 会把末尾正文当成第一个
 * list_item 的续段。这里按正文块切项，位于两段正文之间的既有列表归入前一项，恢复原层级。
 */
function wrapMixedSiblingsInOrderedList(view: EditorView, range: SelectedSiblingRange): boolean {
  if (!range.nodes.some((node) => node.type.name === 'ordered_list' || node.type.name === 'bullet_list')) {
    return false;
  }
  const ordered = view.state.schema.nodes.ordered_list;
  const itemType = view.state.schema.nodes.list_item;
  const paragraphType = view.state.schema.nodes.paragraph;
  if (!ordered || !itemType || !paragraphType) return false;

  const groups: ProseNode[][] = [];
  for (const node of range.nodes) {
    if (node.isTextblock) {
      const paragraph = node.type === paragraphType
        ? node
        : paragraphType.create(null, node.content, node.marks);
      groups.push([paragraph]);
      continue;
    }
    if (groups.length === 0) groups.push([paragraphType.create()]);
    groups[groups.length - 1].push(node);
  }
  const items = groups.map((content) =>
    itemType.createAndFill(
      { spread: false, checked: null },
      Fragment.fromArray(content),
    ),
  );
  if (items.some((item) => !item)) return false;
  const list = ordered.createAndFill(
    { order: continuedOrderedListOrder(range), spread: false },
    Fragment.fromArray(items as ProseNode[]),
  );
  if (!list) return false;

  const $from = view.state.doc.resolve(range.from);
  const index = $from.index();
  if (!$from.parent.canReplaceWith(index, range.endIndex, ordered)) return false;
  let tr = view.state.tr.replaceWith(range.from, range.to, list);
  tr = selectReplacementContents(
    tr,
    range.from,
    range.from + list.nodeSize,
    view.state.selection.anchor > view.state.selection.head,
  );
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** 创建有序列表时延续紧邻上一列表的序号，并修复混合层级选区的重新包裹。 */
export function wrapSelectionInOrderedList(view: EditorView): boolean {
  const range = selectedSiblingRange(view.state.selection);
  if (range && wrapMixedSiblingsInOrderedList(view, range)) return true;
  const ordered = view.state.schema.nodes.ordered_list;
  if (!ordered) return false;
  const order = range ? continuedOrderedListOrder(range) : 1;
  return wrapInList(ordered, { order, spread: false })(view.state, view.dispatch);
}

function isEmptyPasteTarget(view: EditorView): ListItemContext | null {
  const { selection } = view.state;
  if (!(selection instanceof TextSelection) || !selection.empty) return null;
  const item = listItemContextAt(selection.$from);
  if (
    !item ||
    item.node.childCount !== 1 ||
    item.node.firstChild !== selection.$from.parent ||
    selection.$from.parent.type.name !== 'paragraph' ||
    selection.$from.parent.content.size !== 0
  ) return null;
  return item;
}

function adaptSourceListItem(
  source: ProseNode,
  target: ProseNode,
  kind: MicaListKind,
): ProseNode | null {
  if (source.type.name !== 'list_item') return null;
  return target.type.createAndFill(itemAttrsFor(kind, target, source), source.content);
}

function splitParagraphAtHardbreaks(block: ProseNode): ProseNode[] {
  if (block.type.name !== 'paragraph') return [block];
  const lines: ProseNode[][] = [[]];
  block.forEach((child) => {
    if (child.type.name === 'hardbreak') {
      lines.push([]);
    } else {
      lines[lines.length - 1].push(child);
    }
  });
  if (lines.length === 1) return [block];
  return lines.map((line) =>
    block.type.create(block.attrs, Fragment.fromArray(line), block.marks),
  );
}

function itemsForTopLevelBlock(
  block: ProseNode,
  target: ProseNode,
  kind: MicaListKind,
  paragraph: ProseNode,
): ProseNode[] {
  return splitParagraphAtHardbreaks(block)
    .map((part) => {
      const content = part.type.name === 'paragraph'
        ? Fragment.from(part)
        : Fragment.fromArray([paragraph, part]);
      return target.type.createAndFill(itemAttrsFor(kind, target), content);
    })
    .filter((item): item is ProseNode => item != null);
}

/**
 * 空列表项是明确的“粘贴入口”：
 * - 来源本身是列表时，保留每个来源项的内部多块结构，但继承目标列表类型并成为同级项；
 * - 来源是普通多块时，每个顶层段落/语义块各成为一个同级项。
 *
 * 非空项与单个普通块不介入，继续使用 ProseMirror/Milkdown 的常规粘贴语义。
 */
export function pasteStructuredContentIntoEmptyList(view: EditorView, slice: Slice | null | undefined): boolean {
  if (!slice) return false;
  const target = isEmptyPasteTarget(view);
  const list = target ? listContainerAt(view.state.selection.$from) : null;
  const paragraph = view.state.schema.nodes.paragraph?.createAndFill();
  if (!target || !list || !paragraph) return false;

  const kind = currentListKind(list.node, target.node);
  const items: ProseNode[] = [];
  let containsSourceList = false;
  let containsSemanticBlock = false;
  let unsupportedInline = false;

  slice.content.forEach((node) => {
    if (node.type.name === 'bullet_list' || node.type.name === 'ordered_list') {
      containsSourceList = true;
      node.forEach((child) => {
        const adapted = adaptSourceListItem(child, target.node, kind);
        if (adapted) items.push(adapted);
      });
      return;
    }
    if (node.type.name === 'list_item') {
      containsSourceList = true;
      const adapted = adaptSourceListItem(node, target.node, kind);
      if (adapted) items.push(adapted);
      return;
    }
    if (!node.isBlock) {
      unsupportedInline = true;
      return;
    }
    if (node.type.name !== 'paragraph') containsSemanticBlock = true;
    items.push(...itemsForTopLevelBlock(node, target.node, kind, paragraph));
  });

  if (unsupportedInline || items.length === 0) return false;
  // 单个普通段落/块让默认管道处理；列表来源即便只有一项也必须提升为同级，防止嵌套。
  if (!containsSourceList && !containsSemanticBlock && items.length === 1) return false;

  const replacement = Fragment.fromArray(items);
  let tr = view.state.tr.replaceWith(
    target.pos,
    target.pos + target.node.nodeSize,
    replacement,
  );
  const end = Math.min(tr.doc.content.size, target.pos + replacement.size);
  tr = tr.setSelection(Selection.near(tr.doc.resolve(Math.max(0, end - 1)), -1)).setMeta('uiEvent', 'paste');
  view.dispatch(tr.scrollIntoView());
  view.focus();
  return true;
}

function continuationAttrs(item: ProseNode): Record<string, unknown> {
  const attrs = { ...item.attrs } as Record<string, unknown>;
  if ('checked' in attrs && attrs.checked != null) attrs.checked = false;
  if ('spread' in attrs) attrs.spread = false;
  return attrs;
}

/**
 * 在当前列表项前/后插入一个真正的空列表项。块前后按 Enter 不能在同一个 list_item 内无限堆段落，
 * 否则第二次 Enter 永远无法触发标准的“空列表项退出列表”。
 */
export function insertEmptyListItemBeside(
  view: EditorView,
  $pos: ResolvedPos,
  side: -1 | 1,
): boolean {
  const context = listItemContextAt($pos);
  if (!context) return false;

  const paragraph = view.state.schema.nodes.paragraph?.createAndFill();
  const item = paragraph
    ? context.node.type.createAndFill(continuationAttrs(context.node), paragraph)
    : null;
  if (!item) return false;

  const insertPos = side < 0 ? context.pos : context.pos + context.node.nodeSize;
  const $insert = view.state.doc.resolve(insertPos);
  const index = $insert.index();
  if (!$insert.parent.canReplaceWith(index, index, item.type)) return false;

  const tr = view.state.tr.insert(insertPos, item);
  tr.setSelection(TextSelection.create(tr.doc, insertPos + 2));
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** 空列表项再次按 Enter：使用 ProseMirror 官方结构命令退出/降低列表层级。 */
export function liftEmptyListItemOnEnter(view: EditorView): boolean {
  const { selection } = view.state;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  if (
    selection.$from.parent.type.name !== 'paragraph' ||
    selection.$from.parent.content.size !== 0
  ) return false;

  const context = listItemContextAt(selection.$from);
  if (context && context.node.childCount > 1 &&
      selection.$from.depth === context.depth + 1 &&
      selection.$from.index(context.depth) === context.node.childCount - 1) {
    // 引用退出后的空续段：本次 Enter 创建同级项，不能让默认 lift 把整项提前移出列表。
    const next = context.node.type.create(continuationAttrs(context.node), selection.$from.parent);
    const kept = context.node.copy(context.node.content.cut(0, context.node.content.size - selection.$from.parent.nodeSize));
    const tr = view.state.tr.replaceWith(context.pos, context.pos + context.node.nodeSize, [kept, next]);
    tr.setSelection(TextSelection.create(tr.doc, context.pos + kept.nodeSize + 2));
    view.dispatch(tr.scrollIntoView());
    return true;
  }
  if (!context || context.node.childCount !== 1 || context.node.firstChild !== selection.$from.parent) {
    return false;
  }
  return liftListItem(context.node.type)(view.state, view.dispatch);
}

/**
 * 空列表项行首退格只移除列表标记，保留用户刚创建的空行。
 * 该规则必须先于块边界处理，否则向外搜索会越过相邻原子块并落到更早的块边缘。
 */
export function liftEmptyListItemOnBackspace(view: EditorView): boolean {
  const { selection } = view.state;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  if (
    selection.$from.parent.type.name !== 'paragraph' ||
    selection.$from.parent.content.size !== 0 ||
    selection.$from.parentOffset !== 0
  ) return false;

  const context = listItemContextAt(selection.$from);
  if (!context || context.node.childCount !== 1 || context.node.firstChild !== selection.$from.parent) {
    return false;
  }
  const $item = view.state.doc.resolve(context.pos);
  const index = $item.index();
  if (index === 0) return liftListItem(context.node.type)(view.state, view.dispatch);
  // 退格把空标记行并入前一项，保留缩进续段；列表容器不断开，后续序号自然递减。
  const previous = $item.parent.child(index - 1);
  const previousPos = context.pos - previous.nodeSize;
  const joined = previous.copy(previous.content.append(context.node.content));
  const tr = view.state.tr.replaceWith(previousPos, context.pos + context.node.nodeSize, joined);
  tr.setSelection(TextSelection.create(tr.doc, previousPos + previous.nodeSize - 1 + 1));
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** 图段行首退格时按普通列表项规则移除圆点，而不是让原生 join 把图吞进上一项。 */
export function liftCurrentListItem(view: EditorView): boolean {
  const context = listItemContextAt(view.state.selection.$from);
  return !!context && liftListItem(context.node.type)(view.state, view.dispatch);
}

/** Tab / Shift+Tab 只改变当前列表项层级；表格单元格导航由上层输入路由放行。 */
export function indentCurrentListItem(view: EditorView): boolean {
  const context = listItemContextAt(view.state.selection.$from);
  return !!context && sinkListItem(context.node.type)(view.state, view.dispatch);
}

export function outdentCurrentListItem(view: EditorView): boolean {
  const context = listItemContextAt(view.state.selection.$from);
  return !!context && liftListItem(context.node.type)(view.state, view.dispatch);
}
