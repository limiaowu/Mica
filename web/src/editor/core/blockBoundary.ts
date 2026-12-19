import { Fragment } from '@milkdown/prose/model';
import { GapCursor } from '@milkdown/prose/gapcursor';
import type { Node as ProseNode, ResolvedPos } from '@milkdown/prose/model';
import { liftListItem } from '@milkdown/prose/schema-list';
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection } from '@milkdown/prose/state';
import type { EditorState, SelectionBookmark, Transaction } from '@milkdown/prose/state';
import type { Mappable } from '@milkdown/prose/transform';
import { Decoration, DecorationSet } from '@milkdown/prose/view';
import type { EditorView } from '@milkdown/prose/view';
import { insertEmptyListItemBeside, isTaskCheckboxHit, listItemContextAt } from './listStructure';

export type BlockEdgeSide = -1 | 1;

export type BlockKeyboardEntryHandler = (
  view: EditorView,
  blockPos: number,
  direction: -1 | 1,
) => boolean;

// 这些节点内部仍使用最适合自身语义的结构，但对外统一表现为一件可从左右两侧进入的“行元素”。
const boundaryBlockNames = new Set([
  'image',
  'imageGroup',
  'code_block',
  'math_block',
  'table',
  'mica_html_block',
  'mica_details',
  'hr',
]);

// 原子块没有内部文本位置，方向键直接越过；其余非 atom 节点由 PM 选区进入首/末可编辑位置。
// 公式、块 HTML 等自持编辑器的 atom 节点通过注册入口接收方向，并自行打开内部编辑器。
const atomicKeyboardBlockNames = new Set(['image', 'imageGroup', 'hr']);
const blockKeyboardEntryHandlers = new Map<string, BlockKeyboardEntryHandler>();

export function registerBlockKeyboardEntry(
  nodeName: string,
  handler: BlockKeyboardEntryHandler,
): void {
  blockKeyboardEntryHandlers.set(nodeName, handler);
}

let blockDeleteConfirmNames = new Set(boundaryBlockNames);

/** 设置哪些语义块采用“第一次标红、第二次删除”。未列出的块直接删除。 */
export function setBlockDeleteConfirmTypes(names: Iterable<string>): void {
  blockDeleteConfirmNames = new Set([...names].filter((name) => boundaryBlockNames.has(name)));
}

interface PendingBlockDelete {
  pos: number;
}

interface BlockBoundaryPluginState {
  pending: PendingBlockDelete | null;
  structure: DecorationSet;
}

const blockDeleteKey = new PluginKey<BlockBoundaryPluginState>('mica-block-delete');
function pendingBlockDelete(state: EditorState): PendingBlockDelete | null {
  return blockDeleteKey.getState(state)?.pending ?? null;
}
const blockBoundaryLayoutEvent = 'mica:block-boundary-layout';

let primaryPointerDown = false;
const pointerSettlers = new Set<() => void>();
const selectionSettlers = new Set<() => void>();

/**
 * 内嵌编辑器失焦时，等本次鼠标选择真正结束后再判断是否应收起。
 * 这样从块边缘开始拖选跨过正在编辑的 HTML/公式时，只改变选区，不改变块形态。
 */
export function afterBlockPointerSelectionSettles(callback: () => void): void {
  if (!primaryPointerDown) {
    queueMicrotask(callback);
    return;
  }
  pointerSettlers.add(callback);
}

function settlePrimaryPointer(): void {
  primaryPointerDown = false;
  const callbacks = [...pointerSettlers];
  pointerSettlers.clear();
  queueMicrotask(() => callbacks.forEach((callback) => callback()));
}

/** 内嵌块编辑器订阅 PM 选区变化；拖选期间仍统一延迟到 mouseup 后判断最终状态。 */
export function onBlockSelectionChange(callback: () => void): () => void {
  selectionSettlers.add(callback);
  return () => selectionSettlers.delete(callback);
}

function notifyBlockSelectionChange(): void {
  for (const callback of selectionSettlers) callback();
}

/** body zoom、源码模式显隐等不会产生 PM 事务的布局变化，也要主动重量浮层。 */
export function refreshBlockBoundaryVisuals(): void {
  window.dispatchEvent(new Event(blockBoundaryLayoutEvent));
}

export function isBoundaryBlock(node: ProseNode | null | undefined): node is ProseNode {
  return !!node && boundaryBlockNames.has(node.type.name);
}

interface EdgeBlock {
  node: ProseNode;
  pos: number;
}

function clampPos(doc: ProseNode, pos: number): number {
  return Math.max(0, Math.min(pos, doc.content.size));
}

function blockAtEdge(doc: ProseNode, edgePos: number, side: BlockEdgeSide): EdgeBlock | null {
  const pos = clampPos(doc, edgePos);
  const $pos = doc.resolve(pos);
  const node = side < 0 ? $pos.nodeAfter : $pos.nodeBefore;
  if (!isBoundaryBlock(node)) return null;
  return { node, pos: side < 0 ? pos : pos - node.nodeSize };
}

class BlockEdgeBookmark implements SelectionBookmark {
  constructor(
    readonly pos: number,
    readonly side: BlockEdgeSide,
  ) {}

  map(mapping: Mappable): BlockEdgeBookmark {
    // “块前”随右侧块走，“块后”随左侧块走，边界处插入内容时不会跳到新内容的另一侧。
    return new BlockEdgeBookmark(mapping.map(this.pos, this.side < 0 ? 1 : -1), this.side);
  }

  resolve(doc: ProseNode): Selection {
    const pos = clampPos(doc, this.pos);
    return blockAtEdge(doc, pos, this.side)
      ? new BlockEdgeSelection(doc.resolve(pos), this.side)
      : Selection.near(doc.resolve(pos), this.side < 0 ? 1 : -1);
  }
}

class BlockRangeBookmark implements SelectionBookmark {
  constructor(readonly anchor: number, readonly head: number) {}

  map(mapping: Mappable): BlockRangeBookmark {
    return new BlockRangeBookmark(
      mapping.map(this.anchor, this.anchor <= this.head ? 1 : -1),
      mapping.map(this.head, this.head >= this.anchor ? -1 : 1),
    );
  }

  resolve(doc: ProseNode): Selection {
    const anchor = clampPos(doc, this.anchor);
    const head = clampPos(doc, this.head);
    return anchor === head
      ? Selection.near(doc.resolve(anchor), 1)
      : new BlockRangeSelection(doc.resolve(anchor), doc.resolve(head));
  }
}

/**
 * 语义块左右两侧的正式 ProseMirror 选区。
 *
 * 它不是临时 DOM 状态：事务映射、历史书签和 JSON 往返都保留 side，因此连续块之间同一个结构位置
 * 也能区分“前一块之后”和“后一块之前”。浏览器原生选区隐藏，视觉由统一竖光标绘制。
 */
export class BlockEdgeSelection extends Selection {
  constructor($pos: ResolvedPos, readonly side: BlockEdgeSide) {
    super($pos, $pos);
  }

  map(doc: ProseNode, mapping: Mappable): Selection {
    const pos = clampPos(doc, mapping.map(this.head, this.side < 0 ? 1 : -1));
    return blockAtEdge(doc, pos, this.side)
      ? new BlockEdgeSelection(doc.resolve(pos), this.side)
      : Selection.near(doc.resolve(pos), this.side < 0 ? 1 : -1);
  }

  eq(other: Selection): boolean {
    return other instanceof BlockEdgeSelection && other.head === this.head && other.side === this.side;
  }

  toJSON() {
    return { type: 'micaBlockEdge', pos: this.head, side: this.side };
  }

  getBookmark(): SelectionBookmark {
    return new BlockEdgeBookmark(this.head, this.side);
  }

  static fromJSON(doc: ProseNode, json: { pos?: unknown; side?: unknown }): Selection {
    if (typeof json.pos !== 'number' || (json.side !== -1 && json.side !== 1)) {
      throw new RangeError('Invalid input for BlockEdgeSelection.fromJSON');
    }
    const pos = clampPos(doc, json.pos);
    return blockAtEdge(doc, pos, json.side)
      ? new BlockEdgeSelection(doc.resolve(pos), json.side)
      : Selection.near(doc.resolve(pos), json.side < 0 ? 1 : -1);
  }
}

/**
 * 从块边缘开始、像文本选区一样持续扩展的结构范围选区。
 * anchor/head 可以位于块之间，Selection 基类仍负责剪贴板切片、删除和替换语义；
 * 完整覆盖到的语义块由 decoration 画统一外框。
 */
export class BlockRangeSelection extends Selection {
  constructor($anchor: ResolvedPos, $head: ResolvedPos) {
    super($anchor, $head);
  }

  map(doc: ProseNode, mapping: Mappable): Selection {
    const anchor = clampPos(doc, mapping.map(this.anchor, this.anchor <= this.head ? 1 : -1));
    const head = clampPos(doc, mapping.map(this.head, this.head >= this.anchor ? -1 : 1));
    return anchor === head
      ? Selection.near(doc.resolve(anchor), 1)
      : new BlockRangeSelection(doc.resolve(anchor), doc.resolve(head));
  }

  eq(other: Selection): boolean {
    return other instanceof BlockRangeSelection && other.anchor === this.anchor && other.head === this.head;
  }

  toJSON() {
    return { type: 'micaBlockRange', anchor: this.anchor, head: this.head };
  }

  getBookmark(): SelectionBookmark {
    return new BlockRangeBookmark(this.anchor, this.head);
  }

  static fromJSON(doc: ProseNode, json: { anchor?: unknown; head?: unknown }): Selection {
    if (typeof json.anchor !== 'number' || typeof json.head !== 'number') {
      throw new RangeError('Invalid input for BlockRangeSelection.fromJSON');
    }
    const anchor = clampPos(doc, json.anchor);
    const head = clampPos(doc, json.head);
    return anchor === head
      ? Selection.near(doc.resolve(anchor), 1)
      : new BlockRangeSelection(doc.resolve(anchor), doc.resolve(head));
  }
}

BlockEdgeSelection.prototype.visible = false;
Selection.jsonID('micaBlockEdge', BlockEdgeSelection);
Selection.jsonID('micaBlockRange', BlockRangeSelection);

export function createBlockEdgeSelection(
  doc: ProseNode,
  blockPos: number,
  side: BlockEdgeSide,
): BlockEdgeSelection | null {
  const block = doc.nodeAt(blockPos);
  if (!isBoundaryBlock(block)) return null;
  const edgePos = side < 0 ? blockPos : blockPos + block.nodeSize;
  return new BlockEdgeSelection(doc.resolve(edgePos), side);
}

/** 只按实际范围识别完整单块；菜单分发不改变选区类型或扩大范围。 */
export function singleSelectedBoundaryBlock(state: EditorState): EdgeBlock | null {
  const { selection, doc } = state;
  if (selection.empty) return null;
  const node = doc.nodeAt(selection.from);
  return isBoundaryBlock(node) && selection.to === selection.from + node.nodeSize
    ? { pos: selection.from, node }
    : null;
}

/** 图片、图册和分割线直接点击时共用的整块选中入口。 */
export function selectBoundaryBlock(view: EditorView, blockPos: number): boolean {
  const node = view.state.doc.nodeAt(blockPos);
  if (!isBoundaryBlock(node) || !NodeSelection.isSelectable(node)) return false;
  window.getSelection()?.removeAllRanges();
  view.dispatch(
    view.state.tr
      .setSelection(NodeSelection.create(view.state.doc, blockPos))
      .setMeta(blockDeleteKey, null)
      .setMeta('addToHistory', false),
  );
  view.focus();
  return true;
}

/**
 * 当前选区是否仍属于某个已展开的语义块。
 * 块前、块后、整块 NodeSelection 和完整覆盖该块的范围选区都保持形态；
 * 普通光标真正落到其他内容后才允许收起。
 */
export function selectionKeepsBoundaryBlockOpen(
  view: EditorView,
  blockPos: number,
  blockSize: number,
): boolean {
  const selection = view.state.selection;
  const end = blockPos + blockSize;
  if (selection instanceof BlockEdgeSelection) {
    return (selection.side < 0 && selection.head === blockPos) ||
      (selection.side > 0 && selection.head === end);
  }
  if (selection instanceof NodeSelection) return selection.from === blockPos;
  return !selection.empty && selection.from <= blockPos && selection.to >= end;
}

export function setBlockEdgeSelection(
  view: EditorView,
  blockPos: number,
  side: BlockEdgeSide,
  scrollIntoView = true,
): boolean {
  const selection = createBlockEdgeSelection(view.state.doc, blockPos, side);
  if (!selection) return false;
  let tr = view.state.tr
    .setSelection(selection)
    .setMeta(blockDeleteKey, null)
    .setMeta('addToHistory', false);
  if (scrollIntoView) tr = tr.scrollIntoView();
  view.dispatch(tr);
  // EditorView.focus() 本身使用 preventScroll，并会把自定义选区同步给 DOM。直接调用
  // HTMLElement.focus() 会留下旧的首/末单元格 DOM 光标，随后被浏览器同步回 PM，表现为闪烁后跳位。
  view.focus();
  return true;
}

function edgeBlock(selection: BlockEdgeSelection): EdgeBlock | null {
  return blockAtEdge(selection.$from.doc, selection.head, selection.side);
}

function hiddenDetailsBodyAroundPos(doc: ProseNode, rawPos: number): EdgeBlock | null {
  const pos = clampPos(doc, rawPos);
  const $pos = doc.resolve(pos);
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (node.type.name !== 'mica_details' || node.attrs.open) continue;
    const nodePos = $pos.before(depth);
    const bodyFrom = nodePos + 1 + (node.firstChild?.nodeSize ?? 0);
    const bodyTo = nodePos + node.nodeSize - 1;
    if (pos >= bodyFrom && pos < bodyTo) return { node, pos: nodePos };
  }
  return null;
}

function nodeDomElement(view: EditorView, pos: number): HTMLElement | null {
  // 原生 <details> 收起后正文节点仍在 PM 文档和 DOM 映射中，但不再是可见交互目标。
  if (hiddenDetailsBodyAroundPos(view.state.doc, pos)) return null;
  const dom = view.nodeDOM(pos);
  const element = dom instanceof HTMLElement ? dom : dom?.parentElement ?? null;
  if (!element) return null;
  // 表格外层现在同时承载标题栏、圆角与横向滚动；边界和整块选中都必须以这一层为几何基准。
  if (view.state.doc.nodeAt(pos)?.type.name === 'table') {
    return element.matches('.mica-table-scroll')
      ? element
      : element.closest('.mica-table-scroll') ?? element.querySelector('.mica-table-scroll') ?? element;
  }
  return element;
}

export function blockEdgeAnchorRect(
  view: EditorView,
  selection: BlockEdgeSelection,
): DOMRect | null {
  const target = edgeBlock(selection);
  if (!target) return null;
  const dom = nodeDomElement(view, target.pos);
  if (!dom) return null;
  const rect = dom.getBoundingClientRect();
  const row = Number.parseFloat(getComputedStyle(view.dom).lineHeight) || 27;
  const height = Math.max(1, Math.min(row, rect.height));
  const top = selection.side < 0 ? rect.top : Math.max(rect.top, rect.bottom - height);
  const left = selection.side < 0 ? rect.left : rect.right;
  return new DOMRect(left, top, 1, height);
}

function selectionInsideBlock(
  doc: ProseNode,
  blockPos: number,
  direction: -1 | 1,
): Selection | null {
  const block = doc.nodeAt(blockPos);
  if (!isBoundaryBlock(block)) return null;

  try {
    if (block.type.name === 'code_block') {
      const offset = direction > 0 ? 0 : block.content.size;
      return TextSelection.create(doc, blockPos + 1 + offset);
    }
    if (block.type.name === 'mica_details') {
      return selectionAtVisualEdge(doc, block, blockPos, direction);
    }
    const edge = direction > 0 ? blockPos + 1 : blockPos + block.nodeSize - 1;
    return Selection.near(doc.resolve(edge), direction);
  } catch {
    return null;
  }
}

/**
 * Find the first or last visual position inside a container. Unlike Selection.near, this
 * stops at a nested semantic block edge instead of diving into its deepest text position.
 */
function selectionAtVisualEdge(
  doc: ProseNode,
  node: ProseNode,
  pos: number,
  direction: -1 | 1,
): Selection | null {
  if (node.isTextblock) {
    const offset = direction > 0 ? 0 : node.content.size;
    return TextSelection.create(doc, pos + 1 + offset);
  }
  if (node.isLeaf || node.childCount === 0) return null;

  // The empty leading paragraph in a semantic list item only carries its marker.
  if (direction > 0 && node.type.name === 'list_item' && node.childCount > 1) {
    const marker = node.firstChild;
    const block = node.child(1);
    if (marker?.type.name === 'paragraph' && marker.content.size === 0 && isBoundaryBlock(block)) {
      return createBlockEdgeSelection(doc, pos + 1 + marker.nodeSize, -1);
    }
  }

  const index = direction > 0 ? 0 : node.childCount - 1;
  const child = node.child(index);
  const childPos = direction > 0
    ? pos + 1
    : pos + 1 + node.content.size - child.nodeSize;
  if (isBoundaryBlock(child)) {
    return createBlockEdgeSelection(doc, childPos, direction > 0 ? -1 : 1);
  }
  return selectionAtVisualEdge(doc, child, childPos, direction);
}
function dispatchInsideBlock(
  view: EditorView,
  tr: Transaction,
  blockPos: number,
  direction: -1 | 1,
): boolean {
  const block = tr.doc.nodeAt(blockPos);
  if (!isBoundaryBlock(block)) return false;

  // 图片、图册和分隔线按一个字符处理：方向键只跨越，不隐式进入对象选中态。
  if (atomicKeyboardBlockNames.has(block.type.name)) {
    const edge = createBlockEdgeSelection(tr.doc, blockPos, direction > 0 ? 1 : -1);
    if (!edge) return false;
    view.dispatch(tr.setSelection(edge).setMeta(blockDeleteKey, null));
    view.focus();
    return true;
  }

  const externalEntry = blockKeyboardEntryHandlers.get(block.type.name);
  if (externalEntry) return externalEntry(view, blockPos, direction);

  const selection = selectionInsideBlock(tr.doc, blockPos, direction);
  if (!selection) return false;
  view.dispatch(tr.setSelection(selection).setMeta(blockDeleteKey, null));
  view.focus();
  return true;
}

function insertParagraphAt(view: EditorView, pos: number, text = ''): boolean {
  const { state } = view;
  const paragraph = state.schema.nodes.paragraph;
  if (!paragraph) return false;
  const $pos = state.doc.resolve(pos);
  const index = $pos.index();
  if (!$pos.parent.canReplaceWith(index, index, paragraph)) return false;

  const content = text ? state.schema.text(text) : undefined;
  const node = paragraph.createAndFill(null, content);
  if (!node) return false;
  const tr = state.tr.insert(pos, node);
  tr.setSelection(TextSelection.create(tr.doc, pos + 1 + text.length));
  view.dispatch(tr.scrollIntoView());
  return true;
}

function adjacentEmptyParagraph(
  $pos: ResolvedPos,
  direction: -1 | 1,
): { node: ProseNode; pos: number } | null {
  const node = direction < 0 ? $pos.nodeBefore : $pos.nodeAfter;
  if (node?.type.name !== 'paragraph' || node.content.size !== 0) return null;
  return { node, pos: direction < 0 ? $pos.pos - node.nodeSize : $pos.pos };
}

function materializeEdgeSelection(
  view: EditorView,
  selection: BlockEdgeSelection,
  text = '',
): boolean {
  const empty = adjacentEmptyParagraph(selection.$from, selection.side);
  if (!empty) return insertParagraphAt(view, selection.from, text);

  const at = empty.pos + 1;
  let tr = view.state.tr;
  if (text) tr = tr.insertText(text, at);
  tr = tr
    .setSelection(TextSelection.create(tr.doc, at + text.length))
    .setMeta(blockDeleteKey, null);
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** 粘贴、IME 等需要真实 inline 容器时，把块边缘原地物化为一个空段落。 */
export function materializeBlockEdge(view: EditorView): boolean {
  const { selection } = view.state;
  return selection instanceof BlockEdgeSelection && materializeEdgeSelection(view, selection);
}

/**
 * 统一的“退出块容器到下一行”。既可用于边界语义块，也可用于引用这类普通块容器；
 * 调用方只提供块起点，公共层负责复用相邻空段或创建新段并落光标。
 */
export function exitBlockBelow(view: EditorView, blockPos: number): boolean {
  const block = view.state.doc.nodeAt(blockPos);
  if (!block?.isBlock) return false;
  const after = blockPos + block.nodeSize;
  const $after = view.state.doc.resolve(after);
  const empty = adjacentEmptyParagraph($after, 1);
  if (empty) {
    view.dispatch(
      view.state.tr
        .setSelection(TextSelection.create(view.state.doc, empty.pos + 1))
        .setMeta(blockDeleteKey, null)
        .scrollIntoView(),
    );
    return true;
  }
  return insertParagraphAt(view, after);
}

function canDeleteEmptyParagraph($from: ResolvedPos): boolean {
  if ($from.parent.type.name !== 'paragraph' || $from.parent.content.size !== 0) return false;
  const containerDepth = $from.depth - 1;
  if (containerDepth < 0) return false;
  const container = $from.node(containerDepth);
  const index = $from.index(containerDepth);
  // list_item 等节点可能强制要求首个 paragraph；让 schema 决定该空行是否真能删除。
  return container.canReplace(index, index + 1);
}

function finalCodePointLength(text: string): number {
  const points = Array.from(text);
  return points.length ? points[points.length - 1].length : 0;
}

function firstCodePointLength(text: string): number {
  return Array.from(text)[0]?.length ?? 0;
}

function selectionTowardBoundary(
  doc: ProseNode,
  pos: number,
  direction: -1 | 1,
): Selection | null {
  const $pos = doc.resolve(clampPos(doc, pos));
  const adjacent = direction < 0 ? $pos.nodeBefore : $pos.nodeAfter;
  if (isBoundaryBlock(adjacent)) {
    const blockPos = direction < 0 ? $pos.pos - adjacent.nodeSize : $pos.pos;
    return createBlockEdgeSelection(doc, blockPos, direction < 0 ? 1 : -1);
  }
  return Selection.findFrom($pos, direction, true);
}

function removeAdjacentEmptyParagraph(
  view: EditorView,
  boundaryPos: number,
  direction: -1 | 1,
  fallback: Selection,
): boolean {
  const $boundary = view.state.doc.resolve(boundaryPos);
  const empty = adjacentEmptyParagraph($boundary, direction);
  if (!empty) return false;

  const index = $boundary.index();
  const fromIndex = direction < 0 ? index - 1 : index;
  if (fromIndex < 0 || !$boundary.parent.canReplace(fromIndex, fromIndex + 1)) return false;

  // Milkdown trailing 会为块级文末自动维护一个空段。删掉它只会在追加事务里立刻补回，
  // 既制造一次无意义的布局变化，也容易让浏览器在两次事务间画出旧 DOM 选区。这里只移动光标。
  const isTrailingSafetyLine = direction > 0 && empty.pos + empty.node.nodeSize === view.state.doc.content.size;
  if (isTrailingSafetyLine) {
    const selection = TextSelection.create(view.state.doc, empty.pos + 1);
    view.dispatch(
      view.state.tr
        .setSelection(selection)
        .setMeta(blockDeleteKey, null)
        .setMeta('addToHistory', false)
        .scrollIntoView(),
    );
    return true;
  }

  const from = empty.pos;
  const to = empty.pos + empty.node.nodeSize;
  let tr = view.state.tr.delete(from, to);
  const newBoundary = direction < 0 ? from : boundaryPos;
  const outward = selectionTowardBoundary(tr.doc, newBoundary, direction);
  const mappedFallback = fallback.map(tr.doc, tr.mapping);
  tr = tr
    .setSelection(outward ?? mappedFallback)
    .setMeta(blockDeleteKey, null);
  view.dispatch(tr.scrollIntoView());
  return true;
}

function deleteInlineBesideSelection(
  view: EditorView,
  selection: TextSelection,
  direction: -1 | 1,
): boolean {
  const adjacent = direction < 0 ? selection.$from.nodeBefore : selection.$from.nodeAfter;
  if (!adjacent?.isInline) return false;

  const pos = direction < 0 ? selection.from - adjacent.nodeSize : selection.from;
  if (adjacent.type.name === 'image' || adjacent.type.name === 'imageGroup') {
    if (!NodeSelection.isSelectable(adjacent)) return false;
    view.dispatch(
      view.state.tr
        .setSelection(NodeSelection.create(view.state.doc, pos))
        .setMeta(blockDeleteKey, null)
        .setMeta('addToHistory', false)
        .scrollIntoView(),
    );
    return true;
  }

  const size = adjacent.isText && adjacent.text
    ? direction < 0
      ? finalCodePointLength(adjacent.text)
      : firstCodePointLength(adjacent.text)
    : adjacent.nodeSize;
  if (!size) return false;
  const from = direction < 0 ? selection.from - size : selection.from;
  const to = from + size;
  let tr = view.state.tr.delete(from, to);
  tr = tr
    .setSelection(TextSelection.create(tr.doc, from))
    .setMeta(blockDeleteKey, null);
  view.dispatch(tr.scrollIntoView());
  return true;
}

/**
 * 从一个结构边界向外执行字符式删除。它只修改相邻视觉行，不允许 ProseMirror 用 joinBackward/joinForward
 * 把当前块吞进列表、引用或其它容器。图片段落的左右光标也复用这里，所以列表与语义块遵守同一规则。
 */
export function deleteAcrossVisualBoundary(
  view: EditorView,
  boundaryPos: number,
  direction: -1 | 1,
  fallback: Selection = view.state.selection,
): boolean {
  const { state } = view;
  const $boundary = state.doc.resolve(clampPos(state.doc, boundaryPos));
  const adjacent = direction < 0 ? $boundary.nodeBefore : $boundary.nodeAfter;
  if (isBoundaryBlock(adjacent)) {
    const blockPos = direction < 0 ? $boundary.pos - adjacent.nodeSize : $boundary.pos;
    return setBlockEdgeSelection(view, blockPos, direction < 0 ? 1 : -1);
  }
  if (removeAdjacentEmptyParagraph(view, $boundary.pos, direction, fallback)) return true;

  const textSelection = Selection.findFrom($boundary, direction, true);
  if (!(textSelection instanceof TextSelection)) return false;
  const nestedBoundary = boundaryAncestorAtTextEdge(textSelection.$from, direction);
  if (nestedBoundary) {
    return setBlockEdgeSelection(view, nestedBoundary.pos, direction < 0 ? 1 : -1);
  }
  if (deleteInlineBesideSelection(view, textSelection, direction)) return true;

  // 空文本块没有字符可删，但它仍是正确的视觉落点。只移动选区，不把容器结构合并。
  view.dispatch(
    state.tr
      .setSelection(textSelection)
      .setMeta(blockDeleteKey, null)
      .setMeta('addToHistory', false)
      .scrollIntoView(),
  );
  return true;
}

/** 从块外边界只移动到相邻视觉行，不在同一次按键中顺带删除字符。 */
function moveAcrossVisualBoundary(
  view: EditorView,
  boundaryPos: number,
  direction: -1 | 1,
): boolean {
  const { state } = view;
  const $boundary = state.doc.resolve(clampPos(state.doc, boundaryPos));
  const adjacent = direction < 0 ? $boundary.nodeBefore : $boundary.nodeAfter;
  if (isBoundaryBlock(adjacent)) {
    const blockPos = direction < 0 ? $boundary.pos - adjacent.nodeSize : $boundary.pos;
    return setBlockEdgeSelection(view, blockPos, direction < 0 ? 1 : -1);
  }
  // 普通文本行先只移动光标；视觉空行没有可保留的字符，直接删除并落到再前/后的视觉位置。
  if (removeAdjacentEmptyParagraph(view, $boundary.pos, direction, state.selection)) return true;
  const selection = selectionAtAdjacentVisualPosition(state.doc, $boundary, direction);
  if (!selection) return true;
  view.dispatch(
    state.tr
      .setSelection(selection)
      .setMeta(blockDeleteKey, null)
      .setMeta('addToHistory', false)
      .scrollIntoView(),
  );
  return true;
}

export function selectionAfterBlockRemoval(doc: ProseNode, pos: number): Selection {
  const bounded = clampPos(doc, pos);
  const $pos = doc.resolve(bounded);
  const after = $pos.nodeAfter;
  const before = $pos.nodeBefore;

  // 删除一个对象后，插入点留在它原来的位置，不随 Backspace/Delete 方向漂移。
  // 后继仍是语义块时必须使用块前边缘，不能让 Selection.near 钻进表格首格或代码首字符。
  if (isBoundaryBlock(after)) {
    const edge = createBlockEdgeSelection(doc, bounded, -1);
    if (edge) return edge;
  }
  const right = selectionAtAdjacentVisualPosition(doc, $pos, 1);
  if (right) return right;
  if (isBoundaryBlock(before)) {
    const edge = createBlockEdgeSelection(doc, bounded - before.nodeSize, 1);
    if (edge) return edge;
  }
  return Selection.findFrom($pos, -1, true) ?? Selection.near($pos, 1);
}

/** 粘贴终点按插入步骤定位，不能使用已经被 Selection.near 吸到下一个块里的选区。 */
export function caretAfterPastedBlocks(tr: Transaction): Selection | null {
  // 册内粘贴只更新原图册的内容，保留子图/容器选区；没有插入新的外部语义块。
  if (tr.getMeta('micaPasteScope') === 'gallery-content') return null;
  let end: number | null = null;
  tr.mapping.maps.forEach((map, index) => {
    map.forEach((_a, _b, from, to) => {
      if (to > from) end = tr.mapping.slice(index + 1).map(to, -1);
    });
  });
  if (end == null) return null;
  const $end = tr.doc.resolve(clampPos(tr.doc, end));
  const before = $end.nodeBefore;
  const block = before ? boundaryAtOuterEdge(before, $end.pos - before.nodeSize, -1) : null;
  return block ? createBlockEdgeSelection(tr.doc, block.pos, 1) : null;
}

/** 拖选范围删除后落在原范围起点；若紧接另一个语义块，则明确落到该块之前而不是钻进内部。 */
export function deleteBlockRangeSelection(view: EditorView): boolean {
  const { state } = view;
  const { selection } = state;
  if (!(selection instanceof BlockRangeSelection) || selection.empty) return false;

  let tr = state.tr.deleteSelection();
  if (!tr.docChanged) return false;
  const pos = clampPos(tr.doc, tr.mapping.map(selection.from, -1));
  tr = tr
    .setSelection(selectionAfterBlockRemoval(tr.doc, pos))
    .setMeta(blockDeleteKey, null);
  view.dispatch(tr.scrollIntoView());
  return true;
}

function deleteBoundaryBlock(view: EditorView, target: EdgeBlock, _direction: -1 | 1): boolean {
  const { state } = view;
  const node = state.doc.nodeAt(target.pos);
  if (!isBoundaryBlock(node)) return false;
  const $pos = state.doc.resolve(target.pos);
  const index = $pos.index();
  let tr = state.tr;

  if ($pos.parent.canReplace(index, index + 1)) {
    tr = tr.delete(target.pos, target.pos + node.nodeSize);
  } else {
    // doc 必须保持 block+；折叠块正文也必须至少保留一个 block。删除唯一块时用空段落接住光标。
    const paragraph = state.schema.nodes.paragraph;
    const replacement = paragraph?.createAndFill();
    if (!paragraph || !replacement || !$pos.parent.canReplaceWith(index, index + 1, paragraph)) return false;
    tr = tr.replaceWith(target.pos, target.pos + node.nodeSize, replacement);
  }

  const landing = clampPos(tr.doc, target.pos);
  const next = tr.doc.nodeAt(landing);
  const paragraph = state.schema.nodes.paragraph;
  const $landing = tr.doc.resolve(landing);
  // 删除块后若紧接标题，不能把普通书写光标送进标题行。原块所在行保留为
  // 可编辑正文；下一次 Backspace 再按正常段落规则进入前面的引用/正文。
  if (next?.type.name === 'heading' && paragraph &&
      $landing.parent.canReplaceWith($landing.index(), $landing.index(), paragraph)) {
    tr = tr.insert(landing, paragraph.create());
    tr = tr.setSelection(TextSelection.create(tr.doc, landing + 1));
  } else {
    tr = tr.setSelection(selectionAfterBlockRemoval(tr.doc, landing));
  }
  tr = tr.setMeta(blockDeleteKey, null);
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** 菜单的显式删除跳过键盘两次确认，落点仍遵守同一块边界规则。 */
export function deleteContextBlock(view: EditorView, pos: number): boolean {
  const node = view.state.doc.nodeAt(pos);
  return isBoundaryBlock(node) && deleteBoundaryBlock(view, { pos, node }, 1);
}

export function editContextBlock(view: EditorView, pos: number): boolean {
  const node = view.state.doc.nodeAt(pos);
  return !!node && (blockKeyboardEntryHandlers.get(node.type.name)?.(view, pos, 1) ?? false);
}

function confirmBoundaryBlockDelete(view: EditorView, target: EdgeBlock, direction: -1 | 1): boolean {
  if (!blockDeleteConfirmNames.has(target.node.type.name)) {
    return deleteBoundaryBlock(view, target, direction);
  }
  const pending = pendingBlockDelete(view.state);
  if (pending?.pos === target.pos) return deleteBoundaryBlock(view, target, direction);

  // 第一次只进入待删态，不改文档、不进撤销历史；第二次删除才是一个正式历史步骤。
  view.dispatch(
    view.state.tr
      .setMeta(blockDeleteKey, { pos: target.pos })
      .setMeta('addToHistory', false),
  );
  return true;
}

/** NodeView 内部内容已清空时，复用公共语义块删除协议。 */
export function requestBoundaryBlockDelete(
  view: EditorView,
  blockPos: number,
  direction: -1 | 1,
): boolean {
  const node = view.state.doc.nodeAt(blockPos);
  if (!isBoundaryBlock(node)) return false;
  if (!blockDeleteConfirmNames.has(node.type.name)) {
    const deleted = deleteBoundaryBlock(view, { node, pos: blockPos }, direction);
    if (deleted) view.focus();
    return deleted;
  }

  const pending = pendingBlockDelete(view.state);
  if (pending?.pos === blockPos) {
    const deleted = deleteBoundaryBlock(view, { node, pos: blockPos }, direction);
    if (deleted) view.focus();
    return deleted;
  }

  const edge = createBlockEdgeSelection(view.state.doc, blockPos, direction < 0 ? 1 : -1);
  if (!edge) return false;
  view.dispatch(
    view.state.tr
      .setSelection(edge)
      .setMeta(blockDeleteKey, { pos: blockPos })
      .setMeta('addToHistory', false),
  );
  view.focus();
  return true;
}

function isSemanticallyEmptyBlock(node: ProseNode): boolean {
  if (node.type.name === 'math_block' || node.type.name === 'mica_html_block') {
    return !String(node.attrs.value ?? '').trim();
  }
  return !node.textContent.trim();
}

function clearPendingBlockDelete(view: EditorView): void {
  if (!pendingBlockDelete(view.state)) return;
  view.dispatch(
    view.state.tr
      .setMeta(blockDeleteKey, null)
      .setMeta('addToHistory', false),
  );
}

function gapHasBoundaryBlock($from: ResolvedPos): boolean {
  return isBoundaryBlock($from.nodeBefore) || isBoundaryBlock($from.nodeAfter);
}

function boundaryAncestorAtTextEdge(
  $from: ResolvedPos,
  direction: -1 | 1,
): EdgeBlock | null {
  if (!$from.parent.isTextblock) return null;
  const atEdge = direction < 0
    ? $from.parentOffset === 0
    : $from.parentOffset === $from.parent.content.size;
  if (!atEdge) return null;

  for (let depth = $from.depth; depth > 0; depth--) {
    const node = $from.node(depth);
    if (isBoundaryBlock(node)) return { node, pos: $from.before(depth) };

    const parentDepth = depth - 1;
    const parent = $from.node(parentDepth);
    const onOuterEdge = direction < 0
      ? $from.index(parentDepth) === 0
      : $from.indexAfter(parentDepth) === parent.childCount;
    if (!onOuterEdge) return null;
  }
  return null;
}

function boundaryAtOuterEdge(
  node: ProseNode,
  pos: number,
  direction: -1 | 1,
): EdgeBlock | null {
  if (boundaryBlockNames.has(node.type.name)) return { node, pos };
  if (node.isTextblock || node.isLeaf || node.childCount === 0) return null;

  // 列表里的语义块使用“空 paragraph + block”结构。这个首段只承载圆点、
  // 序号或任务框，向右寻找下一项的真实内容时必须跨过它，否则会暴露短原生光标。
  if (direction > 0 && node.type.name === 'list_item' && node.childCount > 1) {
    const marker = node.firstChild;
    const block = node.child(1);
    if (
      marker?.type.name === 'paragraph' &&
      marker.content.size === 0 &&
      isBoundaryBlock(block)
    ) {
      return { node: block, pos: pos + 1 + marker.nodeSize };
    }
  }

  const index = direction < 0 ? node.childCount - 1 : 0;
  const child = node.child(index);
  const childPos = direction < 0
    ? pos + 1 + node.content.size - child.nodeSize
    : pos + 1;
  return boundaryAtOuterEdge(child, childPos, direction);
}

/**
 * 只检查结构上紧邻当前文本块的内容。若紧邻内容是普通文本或空项就立即停止，绝不使用
 * Selection.findFrom 越过它继续搜索更远的表格、公式等块。
 */
function adjacentBoundaryBlock(
  doc: ProseNode,
  $from: ResolvedPos,
  direction: -1 | 1,
): EdgeBlock | null {
  for (let depth = $from.depth; depth > 0; depth--) {
    const boundaryPos = direction < 0 ? $from.before(depth) : $from.after(depth);
    const $boundary = doc.resolve(boundaryPos);
    const sibling = direction < 0 ? $boundary.nodeBefore : $boundary.nodeAfter;
    if (!sibling) continue;
    const siblingPos = direction < 0 ? boundaryPos - sibling.nodeSize : boundaryPos;
    return boundaryAtOuterEdge(sibling, siblingPos, direction);
  }
  return null;
}

/**
 * 从一个真实结构边界按视觉顺序寻找相邻位置。Selection.findFrom 会跨过外层容器并直接钻进
 * 深层表格单元格；这里每次只看一个兄弟节点，遇到语义块先停在块边界，遇到普通容器才递归
 * 到它的首/末可编辑位置。
 */
function selectionAtAdjacentVisualPosition(
  doc: ProseNode,
  $from: ResolvedPos,
  direction: -1 | 1,
): Selection | null {
  let boundaryPos = $from.pos;
  let $boundary = $from;

  for (let depth = $from.depth; depth >= 0; depth--) {
    const sibling = direction < 0 ? $boundary.nodeBefore : $boundary.nodeAfter;
    if (sibling) {
      const siblingPos = direction < 0 ? boundaryPos - sibling.nodeSize : boundaryPos;
      if (isBoundaryBlock(sibling)) {
        return createBlockEdgeSelection(doc, siblingPos, direction < 0 ? 1 : -1);
      }
      return selectionAtVisualEdge(doc, sibling, siblingPos, direction);
    }
    if (depth === 0) break;
    const container = $from.node(depth);
    if (isBoundaryBlock(container)) {
      return createBlockEdgeSelection(doc, $from.before(depth), direction < 0 ? -1 : 1);
    }
    boundaryPos = direction < 0 ? $from.before(depth) : $from.after(depth);
    $boundary = doc.resolve(boundaryPos);
  }
  return null;
}

function dispatchVisualSelection(view: EditorView, selection: Selection | null): boolean {
  if (!selection) return true;
  view.dispatch(
    view.state.tr
      .setSelection(selection)
      .setMeta(blockDeleteKey, null)
      .setMeta('addToHistory', false),
  );
  view.focus();
  return true;
}

function blockCanCreateListSibling(doc: ProseNode, target: EdgeBlock, side: BlockEdgeSide): boolean {
  const $block = doc.resolve(target.pos);
  const context = listItemContextAt($block);
  if (!context || $block.parent !== context.node) return false;
  const index = $block.index(context.depth);
  if (side > 0) return index === context.node.childCount - 1;
  const first = context.node.firstChild;
  return index === 1 && first?.type.name === 'paragraph' && first.content.size === 0;
}

/**
 * 列表项的 `paragraph block*` 结构要求表格等块前保留一个段落。块前退格不是删除这个必需段落，
 * 而是用官方 liftListItem 把整个块项移出当前列表，再在 schema 允许时去掉 lift 后的空承载段。
 */
function liftBoundaryBlockOutOfList(view: EditorView, target: EdgeBlock): boolean {
  const { state } = view;
  const $block = state.doc.resolve(target.pos);
  const context = listItemContextAt($block);
  const first = context?.node.firstChild;
  if (
    !context ||
    $block.parent !== context.node ||
    $block.index(context.depth) !== 1 ||
    first?.type.name !== 'paragraph' ||
    first.content.size !== 0
  ) return false;

  // liftListItem 只读取当前 TextSelection。临时 state 与真实 state 共享同一 doc，生成的结构事务可直接派发。
  const firstTextPos = context.pos + 2;
  const commandState = state.apply(
    state.tr
      .setSelection(TextSelection.create(state.doc, firstTextPos))
      .setMeta('addToHistory', false),
  );
  const captured: { tr: Transaction | null } = { tr: null };
  if (!liftListItem(context.node.type)(commandState, (tr) => { captured.tr = tr; }) || !captured.tr) {
    return false;
  }

  let tr = captured.tr;
  let blockPos = tr.mapping.map(target.pos, 1);
  if (!isBoundaryBlock(tr.doc.nodeAt(blockPos))) return false;

  const $mapped = tr.doc.resolve(blockPos);
  const previous = $mapped.nodeBefore;
  const index = $mapped.index();
  if (
    previous?.type.name === 'paragraph' &&
    previous.content.size === 0 &&
    index > 0 &&
    $mapped.parent.canReplace(index - 1, index)
  ) {
    tr = tr.delete(blockPos - previous.nodeSize, blockPos);
    blockPos -= previous.nodeSize;
  }

  const edge = createBlockEdgeSelection(tr.doc, blockPos, -1);
  if (!edge) return false;
  view.dispatch(tr.setSelection(edge).setMeta(blockDeleteKey, null).scrollIntoView());
  return true;
}

/**
 * 列表语义块前的空 paragraph 只是 schema 要求的标记承载位，不是用户可见的一行。
 * 向左离开块时跨过它，直接到上一项的真实末尾；上一项末尾也是语义块时保留块后边界。
 */
function moveBeforeBoundaryListItem(view: EditorView, target: EdgeBlock): boolean {
  const { state } = view;
  const $block = state.doc.resolve(target.pos);
  const context = listItemContextAt($block);
  const first = context?.node.firstChild;
  if (
    !context ||
    $block.parent !== context.node ||
    $block.index(context.depth) !== 1 ||
    first?.type.name !== 'paragraph' ||
    first.content.size !== 0
  ) return false;

  const $beforeItem = state.doc.resolve(context.pos);
  const previous = $beforeItem.nodeBefore;
  if (previous) {
    const previousPos = context.pos - previous.nodeSize;
    const boundary = boundaryAtOuterEdge(previous, previousPos, -1);
    if (boundary) return setBlockEdgeSelection(view, boundary.pos, 1, false);
  }

  // 只按视觉相邻节点移动，不跨过外层折叠块或列表直接钻进更远的表格单元格。
  return dispatchVisualSelection(
    view,
    selectionAtAdjacentVisualPosition(state.doc, $beforeItem, -1),
  );
}

/** 列表里表格/代码块前那个必需空段按 Enter：生成可退出的独立空列表项。 */
export function enterBeforeBoundaryListItem(view: EditorView): boolean {
  const { selection } = view.state;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  if (
    selection.$from.parent.type.name !== 'paragraph' ||
    selection.$from.parent.content.size !== 0
  ) return false;
  const context = listItemContextAt(selection.$from);
  if (
    !context ||
    context.node.childCount < 2 ||
    context.node.firstChild !== selection.$from.parent ||
    !isBoundaryBlock(context.node.child(1))
  ) return false;
  return insertEmptyListItemBeside(view, selection.$from, -1);
}

/** 块边缘或选中的语义块按 Enter：在对应边界落一个真正可编辑的段落。 */
export function handleBlockBoundaryEnter(view: EditorView): boolean {
  const { state } = view;
  const { selection } = state;
  if (selection instanceof BlockEdgeSelection) {
    const current = edgeBlock(selection);
    if (!current) return false;
    if (
      blockCanCreateListSibling(state.doc, current, selection.side) &&
      insertEmptyListItemBeside(view, state.doc.resolve(current.pos), selection.side)
    ) return true;
    if (selection.side > 0) return materializeEdgeSelection(view, selection);

    const paragraph = state.schema.nodes.paragraph;
    if (!paragraph) return false;
    const $pos = state.doc.resolve(selection.from);
    const index = $pos.index();
    if (!$pos.parent.canReplaceWith(index, index, paragraph)) return false;
    const inserted = paragraph.createAndFill();
    if (!inserted) return false;
    let tr = state.tr.insert(selection.from, inserted);
    const edge = createBlockEdgeSelection(tr.doc, current.pos + inserted.nodeSize, -1);
    if (!edge) return false;
    tr = tr.setSelection(edge).setMeta(blockDeleteKey, null);
    view.dispatch(tr.scrollIntoView());
    return true;
  }
  if (selection instanceof GapCursor) {
    if (!gapHasBoundaryBlock(selection.$from)) return false;
    return insertParagraphAt(view, selection.from);
  }
  if (!(selection instanceof NodeSelection) || !isBoundaryBlock(selection.node)) return false;

  const selected = { node: selection.node, pos: selection.from };
  if (
    blockCanCreateListSibling(state.doc, selected, 1) &&
    insertEmptyListItemBeside(view, state.doc.resolve(selection.from), 1)
  ) return true;

  const after = selection.to;
  const next = state.doc.resolve(after).nodeAfter;
  if (next?.type.name === 'paragraph' && next.content.size === 0) {
    view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, after + 1)).scrollIntoView());
    return true;
  }
  return insertParagraphAt(view, after);
}

/** 在块边缘直接打字时，先创建真实段落，再把文字写入其中。 */
export function handleBlockBoundaryTextInput(
  view: EditorView,
  from: number,
  to: number,
  text: string,
): boolean {
  const { selection } = view.state;
  if (from !== to || from !== selection.from) return false;
  // 整块选中不是文本选区。直接打字不能像替换普通文字一样删掉整块。
  if (selection instanceof NodeSelection && isBoundaryBlock(selection.node)) return true;
  if (selection instanceof BlockEdgeSelection) return materializeEdgeSelection(view, selection, text);
  if (!(selection instanceof GapCursor) || !gapHasBoundaryBlock(selection.$from)) return false;
  return insertParagraphAt(view, from, text);
}

/** 空列表项后紧接块：退格合入该项，保留原块前边界，不落入标记承载段。 */
function joinBlockIntoPreviousEmptyListItem(view: EditorView, current: EdgeBlock): boolean {
  const { state } = view;
  const $block = state.doc.resolve(current.pos);
  const list = $block.nodeBefore;
  if (!list || !['ordered_list', 'bullet_list'].includes(list.type.name)) return false;
  const last = list.lastChild;
  if (!last || last.childCount !== 1 || last.firstChild?.type.name !== 'paragraph' || last.firstChild.content.size) return false;
  const items: ProseNode[] = [];
  list.forEach((item, _offset, index) => items.push(index === list.childCount - 1
    ? item.copy(item.content.append(Fragment.from(current.node))) : item));
  const replacement = list.copy(Fragment.fromArray(items));
  const tr = state.tr.replaceWith(current.pos - list.nodeSize, current.pos + current.node.nodeSize, replacement);
  const edge = createBlockEdgeSelection(tr.doc, current.pos - 2, -1);
  if (!edge) return false;
  view.dispatch(tr.setSelection(edge).setMeta(blockDeleteKey, null).scrollIntoView());
  return true;
}

/**
 * Backspace 遵循字符模型：块后边缘面向该块，第一次整块标红、第二次删除；块前边缘只处理其左侧内容。
 * 相邻文本行退格时先落到块后边缘，绝不越过该边缘直接钻进末单元格或 CodeMirror。
 */
export function handleBlockBoundaryBackspace(view: EditorView): boolean {
  const { state } = view;
  const { selection } = state;
  if (deleteBlockRangeSelection(view)) return true;
  if (selection instanceof BlockEdgeSelection) {
    const current = edgeBlock(selection);
    if (!current) return false;
    if (selection.side > 0) return confirmBoundaryBlockDelete(view, current, -1);
    // 列表项的空首段只承载序号/任务框。块前退格应直接移除这一层列表语义，
    // 不能先落进一个用户看不见、还会触发浏览器滚动的结构位置。
    if (liftBoundaryBlockOutOfList(view, current)) return true;
    if (joinBlockIntoPreviousEmptyListItem(view, current)) return true;
    if (moveAcrossVisualBoundary(view, selection.from, -1)) return true;
    clearPendingBlockDelete(view);
    return true;
  }
  if (selection instanceof GapCursor) {
    const previous = selection.$from.nodeBefore;
    if (isBoundaryBlock(previous)) {
      return setBlockEdgeSelection(view, selection.from - previous.nodeSize, 1);
    }
    const after = selection.$from.nodeAfter;
    return isBoundaryBlock(after) ? setBlockEdgeSelection(view, selection.from, -1) : false;
  }
  if (selection instanceof NodeSelection && isBoundaryBlock(selection.node)) {
    return confirmBoundaryBlockDelete(view, { node: selection.node, pos: selection.from }, -1);
  }
  if (!selection.empty) return false;
  if (
    selection instanceof TextSelection &&
    selection.$from.parent.type.name === 'paragraph' &&
    selection.$from.parent.content.size === 0
  ) {
    const context = listItemContextAt(selection.$from);
    if (
      context &&
      context.node.childCount > 1 &&
      context.node.firstChild === selection.$from.parent &&
      isBoundaryBlock(context.node.child(1))
    ) {
      const blockPos = context.pos + 1 + context.node.firstChild.nodeSize;
      const block = state.doc.nodeAt(blockPos);
      if (isBoundaryBlock(block) && liftBoundaryBlockOutOfList(view, { node: block, pos: blockPos })) {
        return true;
      }
    }
  }
  const nested = boundaryAncestorAtTextEdge(selection.$from, -1);
  if (nested) {
    return isSemanticallyEmptyBlock(nested.node)
      ? requestBoundaryBlockDelete(view, nested.pos, -1)
      : setBlockEdgeSelection(view, nested.pos, -1);
  }

  const { $from } = selection;
  if (!$from.parent.isTextblock || $from.parentOffset !== 0) return false;
  // 真实首段行首先交回列表退格命令，不越过编号跳向上一项的块。
  const item = listItemContextAt($from);
  if (item?.node.firstChild === $from.parent) return liftListItem(item.node.type)(state, view.dispatch);
  const paragraphPos = $from.before();
  const previous = state.doc.resolve(paragraphPos).nodeBefore;
  if (!isBoundaryBlock(previous)) {
    const reached = adjacentBoundaryBlock(state.doc, $from, -1);
    if (!reached) return false;

    // 空列表项第一次退格由官方 liftListItem 去掉圆点并保留空段；第二次退格应当真正消费
    // 这条空段，再落到前一个语义块的右边界。过去这里只改选区，视觉上就成了“跳到代码块后，
    // 但空行永远删不掉”。删除与选区迁移必须在同一事务内完成，避免出现一帧原生光标跳动。
    if ($from.parent.content.size === 0 && canDeleteEmptyParagraph($from)) {
      const tr = state.tr.delete(paragraphPos, $from.after());
      const edge = createBlockEdgeSelection(tr.doc, reached.pos, 1);
      if (!edge) return false;
      view.dispatch(tr.setSelection(edge).setMeta(blockDeleteKey, null).scrollIntoView());
      return true;
    }
    return setBlockEdgeSelection(view, reached.pos, 1);
  }

  const blockPos = paragraphPos - previous.nodeSize;
  let tr = state.tr;
  // 文末空段由 Milkdown trailing 主动维护。删掉它会被同一 dispatch 的追加事务立刻补回，
  // 既没有改变文档语义，还会让自定义边界选区在两次映射间短暂退化成浏览器范围选区。
  const isTrailingSafetyLine = $from.after() === state.doc.content.size;
  if (!isTrailingSafetyLine && canDeleteEmptyParagraph($from)) {
    tr = tr.delete(paragraphPos, $from.after());
  }
  const edge = createBlockEdgeSelection(tr.doc, blockPos, 1);
  if (!edge) return false;
  view.dispatch(tr.setSelection(edge).setMeta(blockDeleteKey, null).scrollIntoView());
  return true;
}

/** Delete 是 Backspace 的镜像：块前边缘删除当前块，块后边缘只处理右侧内容。 */
export function handleBlockBoundaryDelete(view: EditorView): boolean {
  const { state } = view;
  const { selection } = state;
  if (deleteBlockRangeSelection(view)) return true;
  if (selection instanceof BlockEdgeSelection) {
    const current = edgeBlock(selection);
    if (!current) return false;
    if (selection.side < 0) return confirmBoundaryBlockDelete(view, current, 1);
    if (moveAcrossVisualBoundary(view, selection.from, 1)) return true;
    clearPendingBlockDelete(view);
    return true;
  }
  if (selection instanceof GapCursor) {
    const next = selection.$from.nodeAfter;
    if (isBoundaryBlock(next)) return setBlockEdgeSelection(view, selection.from, -1);
    const before = selection.$from.nodeBefore;
    return isBoundaryBlock(before)
      ? setBlockEdgeSelection(view, selection.from - before.nodeSize, 1)
      : false;
  }
  if (selection instanceof NodeSelection && isBoundaryBlock(selection.node)) {
    return confirmBoundaryBlockDelete(view, { node: selection.node, pos: selection.from }, 1);
  }
  if (!selection.empty) return false;
  const nested = boundaryAncestorAtTextEdge(selection.$from, 1);
  if (nested) return setBlockEdgeSelection(view, nested.pos, 1);

  const { $from } = selection;
  if (!$from.parent.isTextblock || $from.parentOffset !== $from.parent.content.size) return false;
  const afterParagraph = $from.after();
  const next = state.doc.resolve(afterParagraph).nodeAfter;
  if (!isBoundaryBlock(next)) {
    const reached = adjacentBoundaryBlock(state.doc, $from, 1);
    return reached ? setBlockEdgeSelection(view, reached.pos, -1) : false;
  }

  let tr = state.tr;
  let blockPos = afterParagraph;
  if (canDeleteEmptyParagraph($from)) {
    blockPos = $from.before();
    tr = tr.delete(blockPos, afterParagraph);
  }
  const edge = createBlockEdgeSelection(tr.doc, blockPos, -1);
  if (!edge) return false;
  view.dispatch(tr.setSelection(edge).setMeta(blockDeleteKey, null).scrollIntoView());
  return true;
}

/** 左右方向键在“块外边缘 ↔ 块内部”之间连续移动，嵌套组件也遵循同一规则。 */
export function handleBlockBoundaryArrow(view: EditorView, direction: -1 | 1): boolean {
  const { state } = view;
  const { selection } = state;

  if (selection instanceof BlockEdgeSelection) {
    const current = edgeBlock(selection);
    if (!current) return false;
    const pointsIntoCurrent = (selection.side < 0 && direction > 0) ||
      (selection.side > 0 && direction < 0);
    if (pointsIntoCurrent) return dispatchInsideBlock(view, state.tr, current.pos, direction);

    if (selection.side < 0 && direction < 0 && moveBeforeBoundaryListItem(view, current)) {
      return true;
    }

    return dispatchVisualSelection(
      view,
      selectionAtAdjacentVisualPosition(state.doc, selection.$from, direction),
    );
  }

  if (selection instanceof NodeSelection && isBoundaryBlock(selection.node)) {
    return setBlockEdgeSelection(view, selection.from, direction < 0 ? -1 : 1, false);
  }

  if (!selection.empty) return false;

  // 用户点击或历史映射偶尔会把选区落进列表块前的结构性空段。方向键在这里仍按
  // “上一真实内容 ↔ 块前边界”移动，不暴露原生小光标。
  if (
    selection instanceof TextSelection &&
    selection.$from.parent.type.name === 'paragraph' &&
    selection.$from.parent.content.size === 0
  ) {
    const context = listItemContextAt(selection.$from);
    const block = context && context.node.childCount > 1
      ? context.node.child(1)
      : null;
    if (
      context &&
      context.node.firstChild === selection.$from.parent &&
      isBoundaryBlock(block)
    ) {
      const blockPos = context.pos + 1 + context.node.firstChild.nodeSize;
      if (direction > 0) return setBlockEdgeSelection(view, blockPos, -1, false);
      return moveBeforeBoundaryListItem(view, { node: block, pos: blockPos });
    }
  }

  const nested = boundaryAncestorAtTextEdge(selection.$from, direction);
  if (nested) return setBlockEdgeSelection(view, nested.pos, direction < 0 ? -1 : 1, false);

  const { $from } = selection;
  if (!$from.parent.isTextblock) return false;
  if (direction < 0 && $from.parentOffset === 0) {
    const before = state.doc.resolve($from.before()).nodeBefore;
    if (isBoundaryBlock(before)) {
      return setBlockEdgeSelection(view, $from.before() - before.nodeSize, 1, false);
    }
    const reached = adjacentBoundaryBlock(state.doc, $from, -1);
    if (reached) return setBlockEdgeSelection(view, reached.pos, 1, false);
  }
  if (direction > 0 && $from.parentOffset === $from.parent.content.size) {
    const after = state.doc.resolve($from.after()).nodeAfter;
    if (isBoundaryBlock(after)) return setBlockEdgeSelection(view, $from.after(), -1, false);
    const reached = adjacentBoundaryBlock(state.doc, $from, 1);
    if (reached) return setBlockEdgeSelection(view, reached.pos, -1, false);
  }
  return false;
}

function pointInsideBoundaryScope(
  view: EditorView,
  blockPos: number,
  clientX: number,
  clientY: number,
): boolean {
  const scopes = enclosingDetailsBlocks(view.state.doc, blockPos);
  const scope = scopes[scopes.length - 1];
  if (!scope) return true;
  const scopeDom = nodeDomElement(view, scope.pos);
  if (!scopeDom) return false;
  const rect = scopeDom.getBoundingClientRect();
  return clientX >= rect.left && clientX <= rect.right &&
    clientY >= rect.top && clientY <= rect.bottom;
}

function blockSideHit(view: EditorView, event: MouseEvent): { pos: number; side: BlockEdgeSide } | null {
  // 已经位于块边缘时，允许从可见竖光标本身起拖。这样单独一块也能像文字一样
  // 从左向右或从右向左框选，而不会把表格首格边缘的普通点击误判为块边界。
  const current = view.state.selection;
  if (current instanceof BlockEdgeSelection) {
    const target = edgeBlock(current);
    const dom = target ? nodeDomElement(view, target.pos) : null;
    if (target && dom) {
      const rect = dom.getBoundingClientRect();
      const edgeX = current.side < 0 ? rect.left : rect.right;
      if (
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom &&
        Math.abs(event.clientX - edgeX) <= 4 &&
        pointInsideBoundaryScope(view, target.pos, event.clientX, event.clientY)
      ) return { pos: target.pos, side: current.side };
    }
  }

  const best: { value: { pos: number; side: BlockEdgeSide; depth: number; distance: number } | null } = {
    value: null,
  };
  view.state.doc.descendants((node, pos) => {
    if (!isBoundaryBlock(node)) return true;
    const dom = nodeDomElement(view, pos);
    if (!dom) return !node.isAtom;
    const rect = dom.getBoundingClientRect();
    if (event.clientY < rect.top || event.clientY > rect.bottom) return !node.isAtom;
    // 嵌套块的边缘光标只在其最内层折叠容器内有效。鼠标越过 details 外框后，
    // 内部表格/代码/公式不再参与候选；由外层折叠块或普通文档落点自然接管。
    if (!pointInsideBoundaryScope(view, pos, event.clientX, event.clientY)) return !node.isAtom;

    const side: BlockEdgeSide | null = event.clientX < rect.left
      ? -1
      : event.clientX > rect.right
        ? 1
        : null;
    if (side != null) {
      const distance = side < 0 ? rect.left - event.clientX : event.clientX - rect.right;
      const depth = view.state.doc.resolve(pos).depth;
      const hit = best.value;
      if (!hit || depth > hit.depth || (depth === hit.depth && distance < hit.distance)) {
        best.value = { pos, side, depth, distance };
      }
    }
    return !node.isAtom;
  });
  return best.value ? { pos: best.value.pos, side: best.value.side } : null;
}

function boundaryBlockAroundPos(doc: ProseNode, rawPos: number): EdgeBlock | null {
  const $pos = doc.resolve(clampPos(doc, rawPos));
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (isBoundaryBlock(node)) return { node, pos: $pos.before(depth) };
  }
  const after = $pos.nodeAfter;
  if (isBoundaryBlock(after)) return { node: after, pos: $pos.pos };
  const before = $pos.nodeBefore;
  return isBoundaryBlock(before)
    ? { node: before, pos: $pos.pos - before.nodeSize }
    : null;
}

function boundaryBlockAtPoint(view: EditorView, clientX: number, clientY: number): EdgeBlock | null {
  const hit = view.posAtCoords({ left: clientX, top: clientY });
  if (!hit) return null;
  const direct = hit.inside >= 0 ? view.state.doc.nodeAt(hit.inside) : null;
  const candidate = isBoundaryBlock(direct)
    ? { node: direct, pos: hit.inside }
    : boundaryBlockAroundPos(view.state.doc, hit.pos);
  if (!candidate) return null;
  const dom = nodeDomElement(view, candidate.pos);
  if (!dom) return null;
  const rect = dom.getBoundingClientRect();
  return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom
    ? candidate
    : null;
}

function enclosingDetailsBlocks(doc: ProseNode, rawPos: number): EdgeBlock[] {
  const $pos = doc.resolve(clampPos(doc, rawPos));
  const result: EdgeBlock[] = [];
  for (let depth = 1; depth <= $pos.depth; depth++) {
    const node = $pos.node(depth);
    if (node.type.name === 'mica_details') {
      result.push({ node, pos: $pos.before(depth) });
    }
  }
  return result;
}

function normalizeDetailsRangeSelection(selection: Selection): BlockRangeSelection | null {
  if (selection.empty || selection instanceof NodeSelection) return null;
  const doc = selection.$from.doc;
  const originalAnchor = selection.anchor;
  const originalHead = selection.head;
  const anchorScopes = enclosingDetailsBlocks(doc, originalAnchor);
  const internalScope = anchorScopes[anchorScopes.length - 1];
  if (internalScope) {
    // 起点在折叠块内部时建立严格选择域：无论指针拖到哪里，head 都只能停在
    // 当前最内层 details 的内容边界内。这样既不会点亮外框，也不会选择任何外部元素。
    const contentFrom = internalScope.pos + 1;
    const contentTo = internalScope.pos + internalScope.node.nodeSize - 1;
    const head = Math.max(contentFrom, Math.min(originalHead, contentTo));
    return head === originalHead
      ? null
      : new BlockRangeSelection(doc.resolve(originalAnchor), doc.resolve(head));
  }

  // 起点在外部时，落入折叠正文的 head 吸附到整个容器另一侧，外部拖选仍把 details
  // 当成不可拆分的单个块。
  let head = originalHead;
  const headCrossed = enclosingDetailsBlocks(doc, originalHead).find(({ node, pos }) =>
    !(originalAnchor > pos && originalAnchor < pos + node.nodeSize));
  if (headCrossed) {
    head = originalAnchor <= headCrossed.pos
      ? headCrossed.pos + headCrossed.node.nodeSize
      : headCrossed.pos;
  }

  if (head === originalHead) return null;
  return new BlockRangeSelection(doc.resolve(originalAnchor), doc.resolve(head));
}

function rangeTouchesExternalBoundaryBlock(doc: ProseNode, anchor: number, head: number): boolean {
  const from = Math.min(anchor, head);
  const to = Math.max(anchor, head);
  if (from === to) return false;
  let found = false;
  // 鼠标拖选每帧都会检查该范围；只走经过的节点，不能从文首扫描整棵长文档。
  doc.nodesBetween(from, to, (node, pos) => {
    if (found) return false;
    if (!isBoundaryBlock(node)) return true;
    const end = pos + node.nodeSize;
    const containsAnchor = anchor > pos && anchor < end;
    if (!containsAnchor && from < end && to > pos) {
      found = true;
      return false;
    }
    // 折叠块可能包含待吸附的表格/代码等内部块；起点在折叠正文内时忽略外壳但继续向下找。
    return !node.isAtom;
  });
  return found;
}

function dragHeadAtPoint(view: EditorView, anchor: number, clientX: number, clientY: number): number {
  const editorRect = view.dom.getBoundingClientRect();
  if (clientY < editorRect.top) return 0;
  if (clientY > editorRect.bottom) return view.state.doc.content.size;
  const hit = view.posAtCoords({ left: clientX, top: clientY });
  if (!hit) return clientY < editorRect.top ? 0 : view.state.doc.content.size;
  // 从折叠块外部拖入时，折叠块是不可拆开的选择单元，不能因为鼠标靠近中间而继续
  // 命中它内部的表格、代码或公式。只有锚点本来就在该折叠块内部，才允许选择内部内容。
  const externalDetails = enclosingDetailsBlocks(view.state.doc, hit.pos).find(({ node, pos }) =>
    !(anchor > pos && anchor < pos + node.nodeSize));
  if (externalDetails) {
    return externalDetails.pos >= anchor
      ? externalDetails.pos + externalDetails.node.nodeSize
      : externalDetails.pos;
  }
  const block = boundaryBlockAtPoint(view, clientX, clientY);
  if (!block) return clampPos(view.state.doc, hit.pos);
  // 起点位于某个 details 正文内时，该 details 只是限制选区不能越界的“域”，不是内部拖选
  // 应吸附的目标。否则命中普通正文也会按整个外框的中线跳到容器首/尾，表现为靠近拖动
  // 末端的正文迟迟没有选中，直到 mouseup 的最终坐标才补上。更深、且不包含 anchor 的
  // 嵌套 details 已在上面的 externalDetails 分支作为原子块处理。
  if (
    block.node.type.name === 'mica_details' &&
    anchor > block.pos &&
    anchor < block.pos + block.node.nodeSize
  ) {
    return clampPos(view.state.doc, hit.pos);
  }
  if (block.pos + block.node.nodeSize <= anchor) return block.pos;
  if (block.pos >= anchor) return block.pos + block.node.nodeSize;
  const dom = nodeDomElement(view, block.pos);
  if (!dom) return clampPos(view.state.doc, hit.pos);
  const rect = dom.getBoundingClientRect();
  const afterMiddle = clientY > rect.top + rect.height / 2 ||
    (Math.abs(clientY - (rect.top + rect.height / 2)) < 4 && clientX > rect.left + rect.width / 2);
  return afterMiddle ? block.pos + block.node.nodeSize : block.pos;
}

function startTextToBlockPointerGesture(view: EditorView, event: MouseEvent): void {
  const startHit = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!startHit) return;
  const startBlock = boundaryBlockAtPoint(view, event.clientX, event.clientY);
  // 表格单元格、代码/HTML/公式编辑器等内部选择继续归组件自己；折叠块里的普通正文
  // 允许升级，因为外层 details 只是选择域，不应阻止正文跨内部语义块拖选。
  if (startBlock && startBlock.node.type.name !== 'mica_details') return;

  const anchor = clampPos(view.state.doc, startHit.pos);
  const startX = event.clientX;
  const startY = event.clientY;
  let active = false;
  let done = false;
  let autoScrollFrame = 0;
  let lastMove: MouseEvent | null = null;

  const ownerDocument = view.dom.ownerDocument;
  let expectedDom: { anchor: Node | null; anchorOffset: number; head: Node | null; headOffset: number } | null = null;
  const rememberDomSelection = () => {
    const selection = ownerDocument.getSelection();
    expectedDom = selection ? { anchor: selection.anchorNode, anchorOffset: selection.anchorOffset,
      head: selection.focusNode, headOffset: selection.focusOffset } : null;
  };
  // mouseDown.done() 只结束 PM 鼠标会话，Chromium 已启动的文本拖选仍会发送
  // selectionchange。仅在正文跨块接管后拦住这条写回路径，恢复 PM 的正式块范围。
  const onNativeSelectionChange = (change: Event) => {
    if (!active || done || view.isDestroyed || !view.dom.isConnected) return;
    const selection = ownerDocument.getSelection();
    if (!selection || !expectedDom) return;
    if (selection.anchorNode === expectedDom.anchor && selection.anchorOffset === expectedDom.anchorOffset &&
        selection.focusNode === expectedDom.head && selection.focusOffset === expectedDom.headOffset) return;
    change.stopImmediatePropagation();
    view.focus(); // PM 将 state.selection 同步回 DOM，不产生新事务。
    rememberDomSelection();
  };

  const cleanup = () => {
    if (done) return;
    done = true;
    if (autoScrollFrame) cancelAnimationFrame(autoScrollFrame);
    window.removeEventListener('mousemove', onMove, true);
    window.removeEventListener('mouseup', onUp, true);
    ownerDocument.removeEventListener('selectionchange', onNativeSelectionChange, true);
    window.removeEventListener('blur', cleanup);
  };

  const updateRange = (move: MouseEvent) => {
    const head = dragHeadAtPoint(view, anchor, move.clientX, move.clientY);
    if (head === anchor) return;
    const selection = new BlockRangeSelection(
      view.state.doc.resolve(clampPos(view.state.doc, anchor)),
      view.state.doc.resolve(clampPos(view.state.doc, head)),
    );
    if (selection.eq(view.state.selection)) return;
    view.dispatch(
      view.state.tr
        .setSelection(selection)
        .setMeta(blockDeleteKey, null)
        .setMeta('addToHistory', false),
    );
  };

  const autoScroll = () => {
    autoScrollFrame = 0;
    if (!active || !lastMove || done || (lastMove.buttons & 1) === 0) return;
    const margin = 40;
    const y = lastMove.clientY;
    const speed = y < margin
      ? -Math.min(20, Math.max(2, (margin - y) * 0.45))
      : y > window.innerHeight - margin
        ? Math.min(20, Math.max(2, (y - (window.innerHeight - margin)) * 0.45))
        : 0;
    if (speed !== 0) {
      window.scrollBy(0, speed);
      updateRange(lastMove);
      autoScrollFrame = requestAnimationFrame(autoScroll);
    }
  };

  const onMove = (move: MouseEvent) => {
    if ((move.buttons & 1) === 0) {
      cleanup();
      return;
    }
    lastMove = move;
    if (!active) {
      if (Math.hypot(move.clientX - startX, move.clientY - startY) < 4) return;
      const rawHit = view.posAtCoords({ left: move.clientX, top: move.clientY });
      if (!rawHit || !rangeTouchesExternalBoundaryBlock(view.state.doc, anchor, rawHit.pos)) return;
      active = true;
      // ProseMirror 在 mousedown 后持有自己的 MouseDown 会话。Chrome 下只要该会话仍处于
      // allowDefault 状态，selectionToDOM 就会把程序化选区同步推迟到 mouseup，导致折叠块
      // 两端的普通文字虽然 state 已选中，DOM 高亮却要松手后才出现。仅在跨入语义块、Mica
      // 正式接管拖选时结束原生会话；纯文本拖选完全不受影响。
      const nativeMouseDown = (view as unknown as {
        input?: { mouseDown?: { done?: () => void } | null };
      }).input?.mouseDown;
      nativeMouseDown?.done?.();
      ownerDocument.addEventListener('selectionchange', onNativeSelectionChange, true);
      window.getSelection()?.removeAllRanges();
    }
    // 捕获阶段阻止 tableEditing、CodeMirror 和浏览器原生选择继续改写同一手势。
    move.preventDefault();
    move.stopPropagation();
    updateRange(move);
    view.focus();
    rememberDomSelection();
    if (!autoScrollFrame) autoScrollFrame = requestAnimationFrame(autoScroll);
  };

  const onUp = (up: MouseEvent) => {
    if (active) {
      up.preventDefault();
      updateRange(up);
      view.focus();
      rememberDomSelection();
    }
    // 保留 mouseup 的传播和本次默认动作期间的守卫，下一帧解除；不改变后续点击。
    if (active) requestAnimationFrame(cleanup);
    else cleanup();
  };

  window.addEventListener('mousemove', onMove, true);
  window.addEventListener('mouseup', onUp, true);
  window.addEventListener('blur', cleanup);
}

function startBlockEdgePointerGesture(
  view: EditorView,
  hit: { pos: number; side: BlockEdgeSide },
  event: MouseEvent,
): boolean {
  const dom = nodeDomElement(view, hit.pos);
  if (!dom) return setBlockEdgeSelection(view, hit.pos, hit.side, false);
  const rect = dom.getBoundingClientRect();
  const startX = event.clientX;
  const startY = event.clientY;
  const anchor = hit.side < 0 ? hit.pos : hit.pos + (view.state.doc.nodeAt(hit.pos)?.nodeSize ?? 0);
  let active = false;
  let done = false;
  let autoScrollFrame = 0;
  let lastMove: MouseEvent | null = null;

  const cleanup = () => {
    if (done) return;
    done = true;
    if (autoScrollFrame) cancelAnimationFrame(autoScrollFrame);
    window.removeEventListener('mousemove', onMove, true);
    window.removeEventListener('mouseup', onUp, true);
    settlePrimaryPointer();
  };

  const updateRange = (move: MouseEvent) => {
    const head = dragHeadAtPoint(view, anchor, move.clientX, move.clientY);
    if (head === anchor) return;
    const selection = new BlockRangeSelection(
      view.state.doc.resolve(clampPos(view.state.doc, anchor)),
      view.state.doc.resolve(clampPos(view.state.doc, head)),
    );
    if (selection.eq(view.state.selection)) return;
    view.dispatch(
      view.state.tr
        .setSelection(selection)
        .setMeta(blockDeleteKey, null)
        .setMeta('addToHistory', false),
    );
  };

  const autoScroll = () => {
    autoScrollFrame = 0;
    if (!lastMove || done || (lastMove.buttons & 1) === 0) return;
    const margin = 40;
    const y = lastMove.clientY;
    const speed = y < margin
      ? -Math.min(20, Math.max(2, (margin - y) * 0.45))
      : y > window.innerHeight - margin
        ? Math.min(20, Math.max(2, (y - (window.innerHeight - margin)) * 0.45))
        : 0;
    if (speed !== 0) {
      window.scrollBy(0, speed);
      updateRange(lastMove);
      autoScrollFrame = requestAnimationFrame(autoScroll);
    }
  };

  const onMove = (move: MouseEvent) => {
    if ((move.buttons & 1) === 0) {
      cleanup();
      return;
    }
    lastMove = move;
    if (!active) {
      const distance = Math.hypot(move.clientX - startX, move.clientY - startY);
      const inset = Math.min(64, Math.max(28, rect.width * 0.18));
      const crossedCurrent = hit.side < 0
        ? move.clientX >= rect.left + inset
        : move.clientX <= rect.right - inset;
      const leftCurrentRow = move.clientY < rect.top - 8 || move.clientY > rect.bottom + 8;
      if (distance < 8 || (!crossedCurrent && !leftCurrentRow)) return;
      active = true;
    }
    updateRange(move);
    if (!autoScrollFrame) autoScrollFrame = requestAnimationFrame(autoScroll);
  };
  const onUp = (up: MouseEvent) => {
    if (active) updateRange(up);
    cleanup();
  };

  primaryPointerDown = true;
  setBlockEdgeSelection(view, hit.pos, hit.side, false);
  window.addEventListener('mousemove', onMove, true);
  window.addEventListener('mouseup', onUp, true);
  return true;
}
/** 从块边界回点表格时先恢复一个合法的单元格选区，再让表格插件继续处理鼠标事件。 */
function restoreTableCellSelection(view: EditorView, event: MouseEvent): boolean {
  if (!(view.state.selection instanceof BlockEdgeSelection)) return false;
  const target = event.target as HTMLElement | null;
  if (!target?.closest?.('td, th')) return false;
  const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!hit) return false;
  try {
    const selection = Selection.near(view.state.doc.resolve(hit.pos), 1);
    event.preventDefault();
    view.dispatch(view.state.tr.setSelection(selection).setMeta(blockDeleteKey, null));
    view.focus();
    return true;
  } catch {
    return false;
  }
}

function createBlockEdgeCaretView(view: EditorView) {
  let surface = view.dom.closest('.mica-wysiwyg') as HTMLElement | null;
  const caret = document.createElement('span');
  caret.className = 'mica-block-edge-caret';
  caret.setAttribute('aria-hidden', 'true');
  (surface ?? document.documentElement).appendChild(caret);
  const deleteOverlay = document.createElement('span');
  deleteOverlay.className = 'mica-block-delete-overlay';
  deleteOverlay.setAttribute('aria-hidden', 'true');
  document.documentElement.appendChild(deleteOverlay);
  let frame = 0;
  let previousSelection = view.state.selection;

  const hideCaret = (keepNativeCaretHidden = false) => {
    caret.style.display = 'none';
    view.dom.classList.toggle('mica-block-edge-active', keepNativeCaretHidden);
  };

  const updateVisuals = () => {
    frame = 0;
    const currentSurface = view.dom.closest('.mica-wysiwyg') as HTMLElement | null;
    if (currentSurface && currentSurface !== surface) {
      surface = currentSurface;
      surface.appendChild(caret);
    }
    const selection = view.state.selection;
    const target = selection instanceof BlockEdgeSelection ? edgeBlock(selection) : null;
    const dom = target ? nodeDomElement(view, target.pos) : null;

    const pending = pendingBlockDelete(view.state);
    const pendingNode = pending ? view.state.doc.nodeAt(pending.pos) : null;
    const pendingDom = pending && isBoundaryBlock(pendingNode)
      ? nodeDomElement(view, pending.pos)
      : null;

    const pendingUsesOwnVisual = pendingNode?.type.name === 'image' || pendingNode?.type.name === 'imageGroup';
    if (pendingDom && view.hasFocus() && !pendingUsesOwnVisual) {
      const rect = pendingDom.getBoundingClientRect();
      const left = Math.max(0, rect.left);
      const right = Math.min(window.innerWidth, rect.right);
      const top = Math.max(0, rect.top);
      const bottom = Math.min(window.innerHeight, rect.bottom);
      if (right > left && bottom > top) {
        deleteOverlay.style.display = 'block';
        deleteOverlay.style.left = `${left}px`;
        deleteOverlay.style.top = `${top}px`;
        deleteOverlay.style.width = `${right - left}px`;
        deleteOverlay.style.height = `${bottom - top}px`;
        const radius = getComputedStyle(pendingDom).borderRadius;
        deleteOverlay.style.borderRadius = radius && radius !== '0px' ? radius : '6px';
      } else {
        deleteOverlay.style.display = 'none';
      }
    } else {
      deleteOverlay.style.display = 'none';
    }

    if (
      !(selection instanceof BlockEdgeSelection) ||
      !target ||
      !dom ||
      !view.hasFocus() ||
      pending?.pos === target.pos
    ) {
      // 待删时只收起自绘竖线。BlockEdgeSelection 的原生 DOM 选区仍位于结构边界，
      // 若此时解除 caret-color 隐藏，浏览器会提前在“删除后的候选位置”画出第二根光标。
      // 与文本选区一致：只要选区非空就不显示插入光标。BlockRangeSelection 的 DOM
      // head 否则会被 Chromium 画成一根短光标；BlockEdgeSelection 虽为空，也由自绘光标接管。
      hideCaret(view.hasFocus() && (
        !selection.empty ||
        selection instanceof BlockEdgeSelection
      ));
      return;
    }

    const rect = dom.getBoundingClientRect();
    if (rect.height < 1 || rect.width < 1) {
      hideCaret();
      return;
    }
    // 光标跟随文档所在的滚动层，由 Chromium 合成器与块一起移动。
    // fixed 光标必须等 JS 下一帧重算坐标，快速滚动时必然落后于块。
    const surfaceRect = surface?.getBoundingClientRect();
    const zoom = surface ? Number.parseFloat(getComputedStyle(document.body).zoom) || 1 : 1;
    const deviceScale = window.devicePixelRatio || 1;
    const edgeX = selection.side < 0 ? rect.left : rect.right;
    caret.style.display = 'block';
    caret.style.left = `${(edgeX - (surfaceRect?.left ?? 0)) / zoom}px`;
    caret.style.width = `${1 / (zoom * deviceScale)}px`;
    caret.style.top = `${(rect.top - (surfaceRect?.top ?? 0)) / zoom}px`;
    caret.style.height = `${Math.max(1, rect.height / zoom)}px`;
    view.dom.classList.add('mica-block-edge-active');
  };

  const schedule = () => {
    // 滚轮连续触发时只保留一个待绘制帧。反复取消会让 fixed 光标一直停在旧坐标。
    if (frame) return;
    frame = requestAnimationFrame(updateVisuals);
  };
  const update = () => {
    schedule();
    const selection = view.state.selection;
    if (selection.eq(previousSelection)) return;
    previousSelection = selection;
    notifyBlockSelectionChange();
  };
  const onFocusOut = () => {
    schedule();
    queueMicrotask(() => {
      if (
        view.dom.isConnected &&
        !view.hasFocus() &&
        pendingBlockDelete(view.state)
      ) {
        view.dispatch(
          view.state.tr
            .setMeta(blockDeleteKey, null)
            .setMeta('addToHistory', false),
        );
      }
    });
  };

  const onPointerDown = (event: MouseEvent) => {
    if (event.button === 0) primaryPointerDown = true;
  };
  const onPointerUp = () => settlePrimaryPointer();

  view.dom.addEventListener('focusin', schedule);
  view.dom.addEventListener('focusout', onFocusOut);
  window.addEventListener('mousedown', onPointerDown, true);
  window.addEventListener('mouseup', onPointerUp, true);
  window.addEventListener('resize', schedule);
  window.addEventListener(blockBoundaryLayoutEvent, schedule);
  schedule();

  return {
    update,
    destroy: () => {
      if (frame) cancelAnimationFrame(frame);
      view.dom.removeEventListener('focusin', schedule);
      view.dom.removeEventListener('focusout', onFocusOut);
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('mouseup', onPointerUp, true);
      window.removeEventListener('resize', schedule);
      window.removeEventListener(blockBoundaryLayoutEvent, schedule);
      view.dom.classList.remove('mica-block-edge-active');
      caret.remove();
      deleteOverlay.remove();
    },
  };
}

function listBoundaryDecorations(doc: ProseNode, from = 0, to = doc.content.size): Decoration[] {
  const decorations: Decoration[] = [];
  doc.nodesBetween(Math.max(0, from), Math.min(doc.content.size, to), (node, pos) => {
    if (node.type.name !== 'list_item' || node.childCount < 2) return true;
    const markerParagraph = node.firstChild;
    if (
      markerParagraph?.type.name === 'paragraph' &&
      markerParagraph.content.size === 0 &&
      (isBoundaryBlock(node.child(1)) || node.child(1).type.name === 'blockquote')
    ) {
      decorations.push(Decoration.node(
        pos,
        pos + node.nodeSize,
        { class: 'mica-list-boundary-item' },
        { micaListBoundary: true },
      ));
    }
    return true;
  });
  return decorations;
}

function changedDecorationRange(tr: Transaction): { from: number; to: number } | null {
  let from = Number.POSITIVE_INFINITY;
  let to = Number.NEGATIVE_INFINITY;
  tr.mapping.maps.forEach((map, index) => {
    map.forEach((_oldFrom, _oldTo, newFrom, newTo) => {
      const tail = tr.mapping.slice(index + 1);
      const mappedFrom = tail.map(newFrom, -1);
      const mappedTo = tail.map(newTo, 1);
      from = Math.min(from, mappedFrom, mappedTo);
      to = Math.max(to, mappedFrom, mappedTo);
    });
  });
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return {
    from: Math.max(0, from - 2),
    to: Math.min(tr.doc.content.size, to + 2),
  };
}

function dynamicBlockDecorations(state: EditorState): Decoration[] {
  const selection = state.selection;
  const decorations: Decoration[] = [];
  const pendingDelete = pendingBlockDelete(state);
  if (pendingDelete) {
    const node = state.doc.nodeAt(pendingDelete.pos);
    if (isBoundaryBlock(node)) {
      decorations.push(Decoration.node(
        pendingDelete.pos,
        pendingDelete.pos + node.nodeSize,
        { class: 'mica-block-pending-delete' },
      ));
    }
  }
  if (selection instanceof BlockEdgeSelection) {
    const anchor = document.createElement('span');
    anchor.className = 'mica-block-edge-dom-anchor';
    anchor.setAttribute('aria-hidden', 'true');
    decorations.push(Decoration.widget(selection.head, anchor, {
      side: selection.side,
      key: `mica-block-edge-anchor-${selection.side}`,
    }));
  }
  if (selection.empty || selection instanceof NodeSelection) return decorations;

  // 只遍历实际选区。旧实现每次按键都会多次 descendants 全文扫描，长文档中即使只是
  // 折叠光标也会持续制造主线程长任务。
  const from = selection.to - selection.from > 24_000
    ? Math.max(selection.from, selection.head - 12_000) : selection.from;
  const to = selection.to - selection.from > 24_000
    ? Math.min(selection.to, selection.head + 12_000) : selection.to;
  state.doc.nodesBetween(from, to, (node, pos, parent) => {
    if (node.type.name === 'paragraph' && node.content.size === 0) {
      if (!(parent?.type.name === 'list_item' && parent.firstChild === node &&
        parent.childCount > 1 && (isBoundaryBlock(parent.child(1)) || parent.child(1).type.name === 'blockquote'))) {
        decorations.push(Decoration.node(pos, pos + node.nodeSize, {
          class: 'mica-empty-paragraph mica-empty-paragraph-selected',
        }));
      }
    }
    if (
      isBoundaryBlock(node) &&
      !(node.type.name === 'mica_details' && selection.anchor > pos && selection.anchor < pos + node.nodeSize) &&
      selection.from <= pos && selection.to >= pos + node.nodeSize
    ) {
      decorations.push(Decoration.node(pos, pos + node.nodeSize, {
        class: 'mica-document-selected-block',
      }));
      return false;
    }
    return true;
  });
  return decorations;
}

/**
 * 公共块边界插件：侧边点击、旧 GapCursor 迁移、IME 容器物化与整高竖光标都只在这里实现。
 */
export function createBlockBoundaryPlugin(): Plugin {
  return new Plugin<BlockBoundaryPluginState>({
    key: blockDeleteKey,
    state: {
      init: (_config, state) => ({
        pending: null,
        structure: DecorationSet.create(state.doc, listBoundaryDecorations(state.doc)),
      }),
      apply(tr, value) {
        const explicit = tr.getMeta(blockDeleteKey) as PendingBlockDelete | null | undefined;
        let pending = explicit !== undefined ? explicit : value.pending;
        // 光标移走、输入或其他文档变化都取消待删，避免稍后误删已经不是用户眼前那一块的内容。
        if (explicit === undefined && pending && (tr.selectionSet || tr.docChanged)) pending = null;
        let structure = value.structure;
        if (tr.docChanged) {
          structure = structure.map(tr.mapping, tr.doc);
          const range = changedDecorationRange(tr);
          if (range) {
            const stale = structure.find(range.from, range.to,
              (spec) => spec.micaListBoundary === true);
            if (stale.length) structure = structure.remove(stale);
            const fresh = listBoundaryDecorations(tr.doc, range.from, range.to);
            if (fresh.length) structure = structure.add(tr.doc, fresh);
          }
        }
        return { pending, structure };
      },
    },
    props: {
      decorations: (state) => {
        const structure = blockDeleteKey.getState(state)?.structure ?? DecorationSet.empty;
        const dynamic = dynamicBlockDecorations(state);
        return dynamic.length ? structure.add(state.doc, dynamic) : structure;
      },
      handleDOMEvents: {
        mousedown: (view, event) => {
          const mouse = event as MouseEvent;
          if (
            !view.editable ||
            mouse.button !== 0 ||
            mouse.ctrlKey ||
            mouse.metaKey ||
            mouse.altKey ||
            mouse.shiftKey
          ) return false;

          // 任务框与列表内块的左边界会占用同一片横向区域。复选框必须先放行给任务插件，
          // 否则表格/公式的边界命中会提前 preventDefault，表现为“永远只能点出块光标”。
          if (isTaskCheckboxHit(mouse)) return false;

          // 自定义块边界选区没有稳定的原生 DOM 锚点可供浏览器直接改回首格；先恢复一次 PM
          // 单元格选区，再让后续 tableEditing / 浏览器继续按真实点击坐标细化。
          if (restoreTableCellSelection(view, mouse)) return true;

          // 分割线自身就是明显的对象，和图片、图册一样允许直接点击选中。
          if ((mouse.target as HTMLElement | null)?.closest('hr')) {
            const direct = boundaryBlockAtPoint(view, mouse.clientX, mouse.clientY);
            if (direct?.node.type.name === 'hr') {
              mouse.preventDefault();
              return selectBoundaryBlock(view, direct.pos);
            }
          }

          const hit = blockSideHit(view, mouse);
          if (!hit) {
            // 自定义块选区转回正文时显式恢复文本位置。原生 DOM range 的锚点可能仍在
            // ignoreMutation 的预览 NodeView 中，浏览器点击留白不保证通知 PM 改选区。
            if (view.state.selection instanceof BlockRangeSelection || view.state.selection instanceof NodeSelection) {
              const point = view.posAtCoords({ left: mouse.clientX, top: mouse.clientY });
              if (point && !boundaryBlockAtPoint(view, mouse.clientX, mouse.clientY)) {
                const $point = view.state.doc.resolve(point.pos);
                if ($point.parent.inlineContent) {
                  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, point.pos))
                    .setMeta('addToHistory', false));
                }
              }
            }
            // 文本内部起拖仍先走浏览器原生选择；一旦范围跨入语义块，捕获监听会接管并
            // 升级成 BlockRangeSelection，从而整块吸附而不是逐单元格/行号/预览文本选中。
            startTextToBlockPointerGesture(view, mouse);
            return false;
          }

          // 必须在 mousedown 阶段截住浏览器的原生落点。若等 click/mouseup，表格首单元格或
          // CodeMirror 已先获得焦点，随后再改 PM 选区就会出现“组件内闪一下后跳到文首”。
          mouse.preventDefault();
          return startBlockEdgePointerGesture(view, hit, mouse);
        },
        beforeinput: (view, event) => {
          const inputType = (event as InputEvent).inputType;
          if (
            view.state.selection instanceof NodeSelection &&
            isBoundaryBlock(view.state.selection.node) &&
            (inputType === 'insertText' || inputType === 'insertCompositionText' || inputType === 'insertReplacementText')
          ) {
            event.preventDefault();
            return true;
          }
          if (inputType !== 'insertCompositionText') return false;
          materializeBlockEdge(view);
          // 只准备原生文本容器，不吞掉本次组合输入。
          return false;
        },
      },
    },
    appendTransaction: (_transactions, oldState, newState) => {
      const pasted = _transactions.findIndex((tr) => tr.docChanged && tr.getMeta('uiEvent') === 'paste');
      if (pasted >= 0) {
        const tr = _transactions[pasted];
        const fixed = caretAfterPastedBlocks(tr);
        if (fixed) {
          let next: Selection = fixed;
          for (const later of _transactions.slice(pasted + 1)) next = next.map(later.doc, later.mapping);
          if (!next.eq(newState.selection)) return newState.tr.setSelection(next).setMeta('addToHistory', false);
        }
      }
      const selection = newState.selection;
      const normalizedDetails = normalizeDetailsRangeSelection(selection);
      if (normalizedDetails && !normalizedDetails.eq(selection)) {
        return newState.tr
          .setSelection(normalizedDetails)
          .setMeta('addToHistory', false);
      }
      const hiddenDetails = hiddenDetailsBodyAroundPos(newState.doc, selection.head);
      if (hiddenDetails) {
        const edge = createBlockEdgeSelection(newState.doc, hiddenDetails.pos, 1);
        if (edge) {
          return newState.tr
            .setSelection(edge)
            .setMeta('addToHistory', false);
        }
      }
      if (!(selection instanceof GapCursor) || !gapHasBoundaryBlock(selection.$from)) return null;
      const before = selection.$from.nodeBefore;
      const after = selection.$from.nodeAfter;
      let edge: BlockEdgeSelection | null = null;
      if (isBoundaryBlock(before) && isBoundaryBlock(after)) {
        edge = oldState.selection.head > selection.head
          ? createBlockEdgeSelection(newState.doc, selection.head, -1)
          : createBlockEdgeSelection(newState.doc, selection.head - before.nodeSize, 1);
      } else if (isBoundaryBlock(before)) {
        edge = createBlockEdgeSelection(newState.doc, selection.head - before.nodeSize, 1);
      } else if (isBoundaryBlock(after)) {
        edge = createBlockEdgeSelection(newState.doc, selection.head, -1);
      }
      return edge
        ? newState.tr.setSelection(edge).setMeta('addToHistory', false)
        : null;
    },
    view: createBlockEdgeCaretView,
  });
}
