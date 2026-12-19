import { DOMSerializer, type Node as ProseNode } from '@milkdown/prose/model';
import { Plugin, PluginKey, type Transaction } from '@milkdown/prose/state';
import { Decoration, DecorationSet, type EditorView, type NodeViewConstructor } from '@milkdown/prose/view';

// 语义文档仍由一个 PM EditorState 持有。远离视口的普通顶层块和代码块换成等高 NodeView，
// 保留 PM 节点位置；代码进入窗口恢复原组件，文本表格沿用 schema DOM。
// 其他复杂块暂不纳入。未量高的块真实渲染。
const LONG_DOCUMENT = 100_000;
const WINDOW_CHARS = 18_000;
// 缓存标签切回先物化阅读位置附近，下一帧再扩到常规滚动缓冲区。
// 这样 updateState 不必同步重建完整 18k 字符缓冲；屏幕内块始终是真实 DOM。
const INITIAL_WINDOW_CHARS = 6_000;
const WINDOW_MARGIN = 3_000;
const WINDOW_META = 'mica.block-windowing';
const virtualKey = new PluginKey<DecorationSet>('mica-block-windowing');
const positionPins = new WeakMap<EditorView, (pos: number | null) => void>();
const pinOwners = new WeakMap<EditorView, object>();
const virtualPositions = new WeakMap<HTMLElement, () => number | undefined>();
let measuredHeights = new WeakMap<ProseNode, number>();
let measuredWidths = new WeakMap<ProseNode, number>();
const widthProfiles = new WeakMap<WeakMap<ProseNode, number>, WeakMap<ProseNode, number>>();
const shellUpdates = new WeakMap<EditorView, Set<() => void>>();
const blockElements = new WeakMap<EditorView, WeakMap<ProseNode, Set<HTMLElement>>>();

// 测量真实块直接使用 NodeView 的 DOM。nodeDOM(pos) 每次从头查找，
// 首次量高对所有块调用会形成平方级遍历。同一节点多处复用时仍按位置查询。
function trackBlock(view: EditorView, initial: ProseNode, dom: HTMLElement) {
  let elements = blockElements.get(view);
  if (!elements) blockElements.set(view, elements = new WeakMap());
  let current = initial;
  const add = () => {
    let set = elements.get(current);
    if (!set) elements.set(current, set = new Set());
    set.add(dom);
  };
  const remove = () => { elements.get(current)?.delete(dom); };
  add();
  return {
    update(next: ProseNode) { if (next !== current) { remove(); current = next; add(); } },
    destroy: remove,
  };
}

// NodeView 自持当前节点，宽度档切换直接更新存活空壳。
// 避免对每个占位调用 nodeDOM(pos)，反复从头扫描 PM 顶层视图。
function registerShell(view: EditorView, update: () => void): () => void {
  let updates = shellUpdates.get(view);
  if (!updates) shellUpdates.set(view, updates = new Set());
  updates.add(update);
  return () => { updates.delete(update); };
}
// 同一不可变 PM 节点在相同正文宽度下的块高可复用。覆盖常见的连续缩放往返，
// 避免刚测过的宽度档立刻被淘汰，重新把整篇普通块挂回 DOM 测量。
const HEIGHT_PROFILE_LIMIT = 16;
const heightProfiles = new Map<number, WeakMap<ProseNode, number>>();
let activeHeightWidth: number | null = null;
const nodeIds = new WeakMap<ProseNode, number>();
const eligibleCache = new WeakMap<ProseNode, boolean>();
const tableScrollLeft = new WeakMap<ProseNode, number>();
let nextNodeId = 0;
let nextStateHint: { doc: ProseNode; pos: number } | null = null;

/** 同一份已量高文档切回时，先在 EditorState 中放入占位，避免 updateState 重建整篇 DOM。 */
export function prepareWindowedState(doc: ProseNode, pos: number | null, editorDom?: HTMLElement): void {
  if (pos != null && editorDom) {
    // State.init 早于 Plugin.view；先选好几何档，不能把上个缩放倍率的块高用于初始占位。
    if (!activateHeightProfile(editorContentWidth(editorDom))) pos = null;
  }
  nextStateHint = pos == null ? null : { doc, pos: Math.max(0, Math.min(pos, doc.content.size)) };
}

export function clearWindowedStateHint(): void { nextStateHint = null; }

function nodeId(node: ProseNode): number {
  let id = nodeIds.get(node);
  if (id == null) { id = ++nextNodeId; nodeIds.set(node, id); }
  return id;
}

function topLevelCandidate(node: ProseNode): boolean {
  if (node.type.name === 'code_block') return true;
  const shape = node.type.name === 'paragraph' || node.type.name === 'heading' ||
    node.type.name === 'blockquote' || node.type.name === 'bullet_list' ||
    node.type.name === 'ordered_list' ||
    node.type.name === 'table';
  if (!shape) return false;
  const cached = eligibleCache.get(node);
  if (cached != null) return cached;
  let safe = true;
  node.descendants(child => {
    // 表格仅接入尺寸由文本排版决定的内容，行内 HTML 也可能含异步图片。
    if (node.type.name === 'table' && child.marks.some(mark =>
      mark.type.name === 'mica_html_inline_source')) safe = false;
    if (child.type.name === 'image' || child.type.name === 'imageGroup' ||
        child.type.name === 'code_block' || child.type.name === 'math_block' ||
        child.type.name === 'table' || child.type.name === 'mica_html_block' ||
        child.type.name === 'mica_details') {
      safe = false;
      return false;
    }
    return safe;
  });
  eligibleCache.set(node, safe);
  return safe;
}

/** 已实测的离屏代码块连同其 CM/Vue/观察器一起释放；进入窗口仍使用原组件。
 * 初次未知高度保留组件自身 pre 占位，禁止用行数估算覆盖其真实盒高。
 */
export function windowCodeBlockView(create: NodeViewConstructor): NodeViewConstructor {
  return (node, view, getPos, decorations, innerDecorations) => {
    const height = measuredHeights.get(node);
    if (!isVirtual(decorations) || height == null) {
      const real = create(node, view, getPos, decorations, innerDecorations);
      const tracked = real.dom instanceof HTMLElement ? trackBlock(view, node, real.dom) : null;
      const update = real.update;
      const destroy = real.destroy;
      real.destroy = () => { tracked?.destroy(); destroy?.call(real); };
      real.update = (next, nextDecorations, nextInner) => {
        if (isVirtual(nextDecorations)) return false;
        const updated = update?.call(real, next, nextDecorations, nextInner) ?? false;
        if (updated) tracked?.update(next);
        return updated;
      };
      return real;
    }
    const dom = document.createElement('div');
    dom.className = 'milkdown-code-block mica-windowed-block';
    dom.style.cssText = `box-sizing:border-box;height:${height}px;min-height:0;overflow:hidden`;
    dom.setAttribute('aria-hidden', 'true');
    virtualPositions.set(dom, getPos);
    const unregister = registerShell(view, () => {
      const height = measuredHeights.get(node);
      if (height != null && dom.style.height !== `${height}px`) dom.style.height = `${height}px`;
    });
    return {
      dom,
      destroy: unregister,
      update(next, nextDecorations) {
        const nextHeight = measuredHeights.get(next);
        if (next.type !== node.type || !isVirtual(nextDecorations) || nextHeight == null) return false;
        dom.style.height = `${nextHeight}px`;
        node = next;
        return true;
      },
      ignoreMutation: () => true,
    };
  };
}

function isVirtual(decorations: readonly Decoration[]): boolean {
  return decorations.some(deco => deco.spec.micaVirtual === true);
}

/** 普通块及文本表格沿用 schema DOM；表格 contentDOM 仍为 tbody。 */
export function createWindowedBlockView(node: ProseNode, _view: EditorView,
  _getPos: () => number | undefined, decorations: readonly Decoration[]) {
  const height = measuredHeights.get(node);
  const virtual = isVirtual(decorations) && height != null;
  const spec = DOMSerializer.renderSpec(document, node.type.spec.toDOM!(node));
  const dom = spec.dom as HTMLElement;
  const updateSize = () => {
    const height = measuredHeights.get(node);
    if (height != null && dom.style.height !== `${height}px`) dom.style.height = `${height}px`;
    // 自适应表格空 tbody 没有固有宽度；占位也须保留实测宽度及原对齐。
    const width = measuredWidths.get(node);
    if (node.type.name === 'table' && node.attrs.width === 'auto' && width != null &&
        dom.style.width !== `${width}px`)
      dom.style.width = `${width}px`;
  };
  if (virtual) {
    virtualPositions.set(dom, _getPos);
    dom.classList.add('mica-windowed-block');
    dom.style.boxSizing = 'border-box';
    dom.style.height = `${height}px`;
    dom.style.minHeight = '0';
    dom.style.overflow = 'hidden';
    dom.setAttribute('aria-hidden', 'true');
    updateSize();
  }
  const unregister = virtual ? registerShell(_view, updateSize) : undefined;
  const tracked = virtual ? null : trackBlock(_view, node, dom);
  return {
    dom,
    destroy() { unregister?.(); tracked?.destroy(); },
    contentDOM: virtual ? undefined : spec.contentDOM,
    update(next: ProseNode, nextDecorations: readonly Decoration[]) {
      if (!next.sameMarkup(node) || isVirtual(nextDecorations) !== virtual) return false;
      // 宽度档切换时节点可能完全相同，但占位高必须换成该档的实测值。
      if (virtual) {
        const nextHeight = measuredHeights.get(next);
        if (nextHeight == null) return false;
        if (dom.style.height !== `${nextHeight}px`) dom.style.height = `${nextHeight}px`;
      }
      node = next;
      tracked?.update(next);
      if (virtual) updateSize();
      return true;
    },
    ignoreMutation: virtual ? () => true : undefined,
  };
}

/** 横向位置属于表格视图，不写入语义文档；释放离屏单元格后可恢复阅读列。 */
export const createWindowedTableView: NodeViewConstructor = (node, view, getPos, decorations) => {
  const result = createWindowedBlockView(node, view, getPos, decorations);
  if (isVirtual(decorations)) return result;
  const dom = result.dom;
  let restoreFrame = 0;
  const remember = () => tableScrollLeft.set(node, dom.scrollLeft);
  dom.addEventListener('scroll', remember, { passive: true });
  const left = tableScrollLeft.get(node) ?? 0;
  // NodeView 构造时尚未接入文档；等 PM 填完 tbody 后才能设置横向滚动。
  if (left) restoreFrame = requestAnimationFrame(() => {
    restoreFrame = 0;
    if (dom.isConnected) dom.scrollLeft = left;
  });
  const update = result.update;
  return {
    ...result,
    update(next, nextDecorations) {
      if (!update(next, nextDecorations)) return false;
      if (next !== node) tableScrollLeft.set(next, tableScrollLeft.get(node) ?? dom.scrollLeft);
      node = next;
      return true;
    },
    destroy() {
      result.destroy();
      if (restoreFrame) cancelAnimationFrame(restoreFrame);
      dom.removeEventListener('scroll', remember);
    },
  };
};

function pageZoom(): number {
  return Number.parseFloat(getComputedStyle(document.body).zoom) || 1;
}

/** 有界块高度按布局像素保存；只有正文可排版宽度改变才需要重新量高。 */
function editorContentWidth(element: HTMLElement): number {
  const style = getComputedStyle(element);
  return element.getBoundingClientRect().width / pageZoom() -
    (Number.parseFloat(style.paddingLeft) || 0) -
    (Number.parseFloat(style.paddingRight) || 0);
}

function activateHeightProfile(width: number): boolean {
  const key = Math.round(width * 2);
  if (activeHeightWidth === key) return true;
  const existing = heightProfiles.get(key);
  if (existing) heightProfiles.delete(key);
  measuredHeights = existing ?? new WeakMap<ProseNode, number>();
  measuredWidths = widthProfiles.get(measuredHeights) ?? new WeakMap<ProseNode, number>();
  widthProfiles.set(measuredHeights, measuredWidths);
  heightProfiles.set(key, measuredHeights);
  activeHeightWidth = key;
  while (heightProfiles.size > HEIGHT_PROFILE_LIMIT)
    heightProfiles.delete(heightProfiles.keys().next().value!);
  return !!existing;
}

function invalidateHeightProfiles(): void {
  heightProfiles.clear();
  activeHeightWidth = null;
  measuredHeights = new WeakMap<ProseNode, number>();
  measuredWidths = new WeakMap<ProseNode, number>();
}

function currentWindow(view: EditorView, buffer = WINDOW_CHARS): { from: number; to: number } {
  const rect = view.dom.getBoundingClientRect();
  const left = Math.max(rect.left + 2, Math.min(rect.right - 2, window.innerWidth / 2));
  const top = Math.max(1, Math.min(window.innerHeight - 2, rect.top + 1));
  const bottom = Math.max(top, Math.min(window.innerHeight - 2, rect.bottom - 1));
  const a = view.posAtCoords({ left, top })?.pos ?? view.state.selection.head;
  const b = view.posAtCoords({ left, top: bottom })?.pos ?? a;
  return {
    from: Math.max(0, Math.min(a, b) - buffer),
    to: Math.min(view.state.doc.content.size, Math.max(a, b) + buffer),
  };
}

/** posAtCoords 在空占位内部可能落到相邻块；直接从命中的 NodeView 取真实位置。 */
function visiblePlaceholders(view: EditorView): Set<number> {
  const positions = new Set<number>();
  const rect = view.dom.getBoundingClientRect();
  const x = Math.max(1, Math.min(window.innerWidth - 2, (rect.left + rect.right) / 2));
  const start = Math.max(1, Math.floor(rect.top));
  const end = Math.min(window.innerHeight - 2, Math.ceil(rect.bottom));
  for (let y = start + 2; y < end; y += 120) {
    const block = document.elementFromPoint(x, y)?.closest('.mica-windowed-block') as HTMLElement | null;
    const pos = block && virtualPositions.get(block)?.();
    if (pos != null) positions.add(pos);
  }
  return positions;
}

function selectionEndpointInPlaceholder(decorations: DecorationSet, from: number, to: number,
  docSize: number): boolean {
  return decorations.find(from, Math.min(docSize, from + 1)).length > 0 ||
    decorations.find(to, Math.min(docSize, to + 1)).length > 0;
}

/** 模式切回时先恢复阅读锚点所在块，再读取字符坐标；完成定位后释放此临时钉住。 */
export function pinWindowedPosition(view: EditorView, pos: number | null): () => void {
  const setPin = positionPins.get(view);
  if (!setPin || pos == null) return () => {};
  const owner = {};
  pinOwners.set(view, owner);
  setPin(pos);
  return () => {
    if (positionPins.get(view) === setPin && pinOwners.get(view) === owner) {
      pinOwners.delete(view);
      setPin(null);
    }
  };
}

/** 全文检查点的 replace 可跨过许多未改块；不能让 StepMap 删除它们的所有占位。
 * 仅复用顺序对齐且 PM 节点 eq 的块，高度在进入 DOM 更新前一起移交。
 */
function checkpointDecorations(tr: Transaction, previous: DecorationSet): DecorationSet {

  const old: { node: ProseNode; pos: number }[] = [];
  const next: { node: ProseNode; pos: number }[] = [];
  tr.before.forEach((node, pos) => old.push({ node, pos }));
  tr.doc.forEach((node, pos) => next.push({ node, pos }));
  const oldDecorations = new Map(previous.find().map(deco => [deco.from, deco]));
  const kept: Decoration[] = [];
  const reuse = (a: number, b: number): boolean => {
    const before = old[a], after = next[b];
    if (!before.node.eq(after.node)) return false;
    if (before.node !== after.node) {
      for (const profile of heightProfiles.values()) {
        const height = profile.get(before.node);
        if (height != null) profile.set(after.node, height);
        const widths = widthProfiles.get(profile);
        const width = widths?.get(before.node);
        if (width != null) widths!.set(after.node, width);
      }
    }
    const deco = oldDecorations.get(before.pos);
    const height = measuredHeights.get(after.node);
    if (deco && height != null) kept.push(Decoration.node(after.pos, after.pos + after.node.nodeSize,
      { 'data-mica-windowed': 'true' }, { micaVirtual: true, nodeId: nodeId(after.node), height }));
    return true;
  };
  let start = 0;
  while (start < Math.min(old.length, next.length) && reuse(start, start)) start++;
  let a = old.length - 1, b = next.length - 1;
  while (a >= start && b >= start && reuse(a, b)) { a--; b--; }
  if (a === b) for (let i = start; i <= a; i++) reuse(i, i);

  return kept.length ? DecorationSet.create(tr.doc, kept) : DecorationSet.empty;
}

export function createBlockWindowingPlugin(): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    key: virtualKey,
    state: {
      init: (_, state) => {
        const hint = nextStateHint;
        nextStateHint = null;
        if (!hint || hint.doc !== state.doc || state.doc.content.size < LONG_DOCUMENT) return DecorationSet.empty;

        const from = Math.max(0, hint.pos - INITIAL_WINDOW_CHARS);
        const to = Math.min(state.doc.content.size, hint.pos + INITIAL_WINDOW_CHARS);
        const decorations: Decoration[] = [];
        state.doc.forEach((node, pos) => {
          const end = pos + node.nodeSize;
          if (!topLevelCandidate(node)) return;
          const height = measuredHeights.get(node);
          const selected = end >= state.selection.from && pos <= state.selection.to;
          if (height != null && !selected && (end < from || pos > to)) {
            decorations.push(Decoration.node(pos, end, { 'data-mica-windowed': 'true' },
              { micaVirtual: true, nodeId: nodeId(node), height }));
          }
        });
        const next = decorations.length ? DecorationSet.create(state.doc, decorations) : DecorationSet.empty;

        return next;
      },
      apply(tr, previous) {
        const replacement = tr.getMeta(WINDOW_META) as DecorationSet | undefined;
        if (!replacement && tr.docChanged && tr.getMeta('mica.source.full'))
          return checkpointDecorations(tr, previous);
        return replacement ?? (tr.docChanged ? previous.map(tr.mapping, tr.doc) : previous);
      },
    },
    props: { decorations: state => virtualKey.getState(state) ?? DecorationSet.empty },
    view: view => {
      let frame = 0;
      let disabled = false;
      let zoomPreview = false;
      let geometryTimer = 0;
      let geometryContentWidth = editorContentWidth(view.dom);
      activateHeightProfile(geometryContentWidth);
      let windowRange: { from: number; to: number } | null = null;
      let pinnedPos: number | null = null;
      const refresh = () => {
        frame = 0;
        if (disabled || zoomPreview || view.isDestroyed || view.composing ||
            view.state.doc.content.size < LONG_DOCUMENT || !view.dom.getClientRects().length) return;
        // Milkdown 在 Plugin.view 初始化后才补 .editor 样式/外层容器。
        // 首次实际测块高之前核对最终正文宽度，否则会把 800px 排版的高度
        // 写入临时全窗口宽度档，直到切模式才发现不匹配并全篇展开重测。
        if (!windowRange && Math.abs(editorContentWidth(view.dom) - geometryContentWidth) >= 0.5) {
          onResize(new Event('mica:block-window-check-geometry'));
          return;
        }
        // 宽度档提交/主动定位期间，临时 scrollTop 对应的章节可能已改变。
        // 必须围绕语义目标构建真实窗口，不能刚恢复 DOM 就把目标再次卸载。
        const range = pinnedPos == null ? currentWindow(view) : {
          from: Math.max(0, pinnedPos - WINDOW_CHARS),
          to: Math.min(view.state.doc.content.size, pinnedPos + WINDOW_CHARS),
        };
        const visible = visiblePlaceholders(view);
        const selection = view.state.selection;
        const oldDecorations = virtualKey.getState(view.state) ?? DecorationSet.empty;
        const selectionInPlaceholder = selectionEndpointInPlaceholder(oldDecorations,
          selection.from, selection.to, view.state.doc.content.size);
        // currentWindow 已经包含两侧各 18k 字符缓冲。比较两个“带缓冲”的范围时
        // 允许它移动 3k 字符，实际可见内容仍距旧占位边界至少约 15k；
        // 旧条件反而要求新范围缩进旧范围 3k，逐键输入几乎永远无法满足。
        if (!visible.size && !selectionInPlaceholder && windowRange &&
            range.from >= windowRange.from - WINDOW_MARGIN &&
            range.to <= windowRange.to + WINDOW_MARGIN) return;

        windowRange = range;
        const zoom = pageZoom();
        // 旧集合已随 PM 事务映射到当前文档。快拖时只更新进出窗口的块，避免每帧
        // 重建上千个未变化的占位 decoration 和整棵 DecorationSet。
        const old = oldDecorations.find();
        const remaining = new Map(old.map(deco => [deco.from, deco]));
        const removed: Decoration[] = [];
        const added: Decoration[] = [];
        view.state.doc.forEach((node, pos) => {
          const previous = remaining.get(pos);
          remaining.delete(pos);
          if (!topLevelCandidate(node)) {
            if (previous) removed.push(previous);
            return;
          }
          let height = measuredHeights.get(node);
          // 同一 PM 节点的装饰显隐也会改变换行；活跃 DOM 的新实测值覆盖旧值。
          // 只测真实块，离屏空壳绝不能反向污染测量缓存。
          if (!previous) {
            const elements = blockElements.get(view)?.get(node);
            const dom = elements?.size === 1 ? elements.values().next().value : view.nodeDOM(pos);
            if (dom instanceof HTMLElement && !dom.classList.contains('mica-windowed-block')) {
              const rect = dom.getBoundingClientRect();
              height = rect.height / zoom;
              if (height > 0) {
                measuredHeights.set(node, height);
                if (node.type.name === 'table') measuredWidths.set(node, rect.width / zoom);
              }
            }
          }
          const end = pos + node.nodeSize;
          const nearViewport = visible.has(pos) || (end >= range.from && pos <= range.to);
          // 仅两端需要真实 DOM 承载原生选区锚点；拖选跨过的离屏中间块仍由 PM
          // 保存完整选区，进入视口时再显示正文，避免长选区一次重建半篇 DOM。
          const inSelection = (end >= selection.from && pos <= selection.from) ||
            (end >= selection.to && pos <= selection.to) ||
            (pinnedPos != null && end >= pinnedPos && pos <= pinnedPos);
          if (height != null && !nearViewport && !inSelection) {
            const id = nodeId(node);
            // 尺寸由 NodeView 的宽度档回调直接更新，不属于装饰的身份。
            // 否则缩放往返会把上千个仍然离屏的装饰删除再添加，重复更新 PM 视图。
            if (previous?.to === end && previous.spec.nodeId === id) return;
            if (previous) removed.push(previous);
            added.push(Decoration.node(pos, end, { 'data-mica-windowed': 'true' },
              { micaVirtual: true, nodeId: id, height }));
          } else if (previous) {
            removed.push(previous);
          }
        });
        removed.push(...remaining.values());
        if (removed.length || added.length) {
          const next = oldDecorations.remove(removed).add(view.state.doc, added);
          view.dispatch(view.state.tr.setMeta(WINDOW_META, next).setMeta('addToHistory', false));
          // 展开一个大占位后，原先在它下方的块可能随之进入视口。
          if (visible.size) schedule();
        }

      };
      const schedule = () => { if (!frame) frame = requestAnimationFrame(refresh); };
      const setPin = (pos: number | null) => {
        pinnedPos = pos;
        // 释放只是解除语义目标约束，现有窗口仍然有效。旧实现清空范围并强制
        // 下一帧重建，缩放提交后又替换 2–12 个块；交回正常滚动的迟滞判断即可。
        if (pos == null) return;
        windowRange = null;
        if (frame) cancelAnimationFrame(frame);
        refresh();
      };
      positionPins.set(view, setPin);
      const disable = () => {
        disabled = true;
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        windowRange = null;
        if (virtualKey.getState(view.state)?.find().length) {
          view.dispatch(view.state.tr.setMeta(WINDOW_META, DecorationSet.empty).setMeta('addToHistory', false));
        }
        // 真实 DOM 已恢复；等最后一次宽度/缩放变化完成，再以新几何重新量高并窗口化。
        // 永久停在 disabled 会使一次窗口调整后整篇 DOM 在后续输入中一直常驻。
        if (geometryTimer) window.clearTimeout(geometryTimer);
        geometryTimer = window.setTimeout(() => {
          geometryTimer = 0;
          if (view.dom.getClientRects().length) {
            geometryContentWidth = editorContentWidth(view.dom);
            activateHeightProfile(geometryContentWidth);
          }
          disabled = false;
          windowRange = null;
          schedule();
        }, 320);
      };
      const reset = () => {
        if (geometryTimer) window.clearTimeout(geometryTimer);
        geometryTimer = 0;
        disabled = false;
        windowRange = null;
        if (view.dom.getClientRects().length) {
          geometryContentWidth = editorContentWidth(view.dom);
          activateHeightProfile(geometryContentWidth);
        }
        schedule();
      };
      const onStyleChange = () => {
        invalidateHeightProfiles();
        if (view.dom.getClientRects().length) activateHeightProfile(editorContentWidth(view.dom));
        disable();
      };
      const onResize = (event: Event) => {
        if (zoomPreview) return;
        // 源码模式隐藏了 PM 视图；零宽几何不能用于重测/拆除其有界块。
        if (!view.dom.getClientRects().length) return;
        const width = editorContentWidth(view.dom);
        // CSS zoom 改变屏幕像素，但正文的布局宽度不变时，旧块高仍是同一 CSS 像素高度。
        if (Math.abs(width - geometryContentWidth) < 0.5) {
          if (!disabled) schedule();
          return;
        }

        geometryContentWidth = width;

        const reused = activateHeightProfile(width);
        if (reused) {
          if (geometryTimer) window.clearTimeout(geometryTimer);
          geometryTimer = 0;
          disabled = false;
          windowRange = null;
          // Decoration 的 DOM 属性未含高度，PM 可能复用旧 NodeView 而不调用 update。
          // 先把现存空壳的高度换到当前宽度档，再让 refresh 处理未知节点与窗口边界。
          for (const update of shellUpdates.get(view) ?? []) update();
          // 已量过的新宽度直接替换占位高；无需先把整篇真实 DOM 挂回去。
          if (frame) cancelAnimationFrame(frame);
          refresh();
        } else {
          disable();
          if (event.type === 'mica:block-window-check-geometry') {
            // 缩放与模式切换要在呈现前把新宽度的真实块量高并重新窗口化。
            // 仅窗口连续拖拽沿用延迟重测，避免每一个 resize 都扫描整篇。
            if (geometryTimer) window.clearTimeout(geometryTimer);
            geometryTimer = 0;
            disabled = false;
            refresh();
          }
        }

      };
      const refreshBeforeReveal = () => {
        if (frame) { cancelAnimationFrame(frame); frame = 0; }
        windowRange = null;
        refresh();
      };
      const beginZoomPreview = () => {
        zoomPreview = true;
        if (frame) { cancelAnimationFrame(frame); frame = 0; }
      };
      const endZoomPreview = () => { zoomPreview = false; };
      window.addEventListener('resize', onResize);
      window.addEventListener('mica:block-window-check-geometry', onResize);
      window.addEventListener('mica:block-window-zoom-preview', beginZoomPreview);
      window.addEventListener('mica:block-window-zoom-commit', endZoomPreview);
      window.addEventListener('mica:block-window-refresh-before-reveal', refreshBeforeReveal);
      window.addEventListener('mica:block-window-disable', onStyleChange);
      window.addEventListener('mica:block-window-reset', reset);
      window.addEventListener('scroll', schedule, { passive: true });
      view.dom.addEventListener('compositionend', schedule);
      schedule();
      return {
        update: () => {
          if (!windowRange) { schedule(); return; }
          const selection = view.state.selection;
          const placeholders = virtualKey.getState(view.state);
          if (placeholders && selectionEndpointInPlaceholder(placeholders,
            selection.from, selection.to, view.state.doc.content.size)) schedule();
        },
        destroy: () => {
          if (frame) cancelAnimationFrame(frame);
          if (geometryTimer) window.clearTimeout(geometryTimer);
          positionPins.delete(view);
          window.removeEventListener('resize', onResize);
          window.removeEventListener('mica:block-window-check-geometry', onResize);
          window.removeEventListener('mica:block-window-zoom-preview', beginZoomPreview);
          window.removeEventListener('mica:block-window-zoom-commit', endZoomPreview);
          window.removeEventListener('mica:block-window-refresh-before-reveal', refreshBeforeReveal);
          window.removeEventListener('mica:block-window-disable', onStyleChange);
          window.removeEventListener('mica:block-window-reset', reset);
          window.removeEventListener('scroll', schedule);
          view.dom.removeEventListener('compositionend', schedule);
        },
      };
    },
  });
}
