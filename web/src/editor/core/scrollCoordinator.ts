import type { EditorView } from '@milkdown/prose/view';

import { NodeSelection } from '@milkdown/prose/state';
import { BlockEdgeSelection, blockEdgeAnchorRect } from './blockBoundary';

export interface ViewportBookmark {
  offset: number;
  top: number;
  /** WYSIWYG 原子块在 ProseMirror 文档中的顶层位置；源码未改动时可无损往返。 */
  prosePos?: number;
  /** 关注线位于原子块高度中的比例。 */
  blockProgress?: number;
}

const VIEWPORT_EDGE = 12;
const RUNWAY_VARIABLE = '--mica-editor-runway';
let restoreGeneration = 0;
let cancelActiveRestore: (() => void) | null = null;
let geometryOwners = 0;

/** 同步布局提交只有外层拥有滚动写权限，内部装饰刷新只负责布局。 */
export function beginViewportGeometry(): () => void {
  geometryOwners++;
  let ended = false;
  return () => { if (!ended) { ended = true; geometryOwners--; } };
}

export function ownsViewportGeometry(): boolean { return geometryOwners > 0; }

function pageScroller(): HTMLElement {
  return (document.scrollingElement ?? document.documentElement) as HTMLElement;
}

// 页面滚动容器是未缩放的 html，body.zoom 后的 scrollHeight 已计入缩放；
// 其 scrollTop 与 DOMRect 都是视口 CSS 像素，不能再除以 body 的 zoom。

function selectionRect(view: EditorView): DOMRect | null {
  const selection = view.state.selection;
  if (selection instanceof BlockEdgeSelection) return blockEdgeAnchorRect(view, selection);
  if (selection instanceof NodeSelection) {
    const dom = view.nodeDOM(selection.from);
    if (dom instanceof HTMLElement) return dom.getBoundingClientRect();
  }
  try {
    const coords = view.coordsAtPos(selection.head, 1);
    return new DOMRect(coords.left, coords.top, Math.max(1, coords.right - coords.left), Math.max(1, coords.bottom - coords.top));
  } catch {
    return null;
  }
}

function lineHeight(view: EditorView): number {
  const value = Number.parseFloat(getComputedStyle(view.dom).lineHeight);
  return Number.isFinite(value) && value > 0 ? value : 27;
}

/**
 * ProseMirror 的官方滚动钩子：只在事务明确请求 scrollIntoView 时运行。
 * 光标进入视口底部两行时，做一次短距离平滑补滚；普通点击、浏览和手动滚动不接管。
 */
export function createEditorScrollPolicy(getSurfaces: () => Array<HTMLElement | null>) {
  let animation = 0;
  let animationRunning = false;
  let requestFrame = 0;
  let runway = 0;
  let runwaySurface: HTMLElement | null = null;
  let comfortableUntil = 0;
  let suspended = false;
  let waitForUserInput = false;

  interface PendingRectRequest {
    getRect: () => DOMRect | null;
    getLineHeight: () => number;
    surface: HTMLElement | null;
    useComfortZone: boolean;
  }
  let pendingRectRequest: PendingRectRequest | null = null;

  const setRunway = (value: number, surface: HTMLElement | null = runwaySurface) => {
    runway = Math.max(0, value);
    for (const candidate of getSurfaces()) {
      if (candidate && candidate !== surface) candidate.style.removeProperty(RUNWAY_VARIABLE);
    }
    runwaySurface = runway > 0 ? surface : null;
    if (surface) {
      if (runway > 0) surface.style.setProperty(RUNWAY_VARIABLE, `${runway}px`);
      else surface.style.removeProperty(RUNWAY_VARIABLE);
    }
  };

  const cancelAnimation = () => {
    animation++;
    animationRunning = false;
  };
  const cancelPendingRequest = () => {
    if (requestFrame) cancelAnimationFrame(requestFrame);
    requestFrame = 0;
    pendingRectRequest = null;
  };

  const releaseRunwayIfPossible = () => {
    if (!runway) return;
    const scroller = pageScroller();
    const withoutRunwayMax = Math.max(0, scroller.scrollHeight - scroller.clientHeight - runway);
    if (scroller.scrollTop <= withoutRunwayMax - 1) setRunway(0);
  };

  window.addEventListener('wheel', (event) => {
    cancelAnimation();
    cancelPendingRequest();
    // Ctrl+滚轮由缩放系统接管。不能同时释放 runway 改变文档高度，否则一次缩放还会
    // 叠加一次页面位移；普通滚轮仍按原逻辑释放临时写作留白。
    if (event.ctrlKey || event.metaKey) return;
    requestAnimationFrame(releaseRunwayIfPossible);
  }, { passive: true });
  window.addEventListener('touchmove', () => {
    cancelAnimation();
    cancelPendingRequest();
    requestAnimationFrame(releaseRunwayIfPossible);
  }, { passive: true });
  window.addEventListener('pointerdown', () => { waitForUserInput = false; }, { passive: true });

  const animateTo = (target: number) => {
    const scroller = pageScroller();
    const start = scroller.scrollTop;
    const bounded = Math.max(0, Math.min(target, scroller.scrollHeight - scroller.clientHeight));
    const distance = bounded - start;
    if (Math.abs(distance) < 1) {
      animationRunning = false;
      return;
    }

    const id = ++animation;
    animationRunning = true;
    const started = performance.now();
    const duration = Math.min(180, Math.max(110, Math.abs(distance) * 1.5));
    const step = (now: number) => {
      if (id !== animation) return;
      const progress = Math.min(1, (now - started) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);

      scroller.scrollTop = start + distance * eased;
      if (progress < 1) requestAnimationFrame(step);
      else animationRunning = false;
    };
    requestAnimationFrame(step);
  };

  const requestRectScroll = (
    getRect: () => DOMRect | null,
    getLineHeight: () => number,
    surface: HTMLElement | null,
    useComfortZone: boolean,
  ) => {
    if (suspended) return;
    // 一次按键可能让多个插件连续派发 scrollIntoView。合并到同一帧，并让其中的
    // 舒适区意图保留下来，避免后来的普通可见请求把 Enter 的滚动覆盖掉。
    if (pendingRectRequest) {
      pendingRectRequest = {
        getRect,
        getLineHeight,
        surface,
        useComfortZone: pendingRectRequest.useComfortZone || useComfortZone,
      };
      return;
    }
    pendingRectRequest = { getRect, getLineHeight, surface, useComfortZone };
    requestFrame = requestAnimationFrame(() => {
      requestFrame = 0;
      const pending = pendingRectRequest;
      pendingRectRequest = null;
      if (!pending || suspended || !pending.surface?.isConnected) return;
      const rect = pending.getRect();
      if (!rect) return;

      const scroller = pageScroller();
      const row = pending.getLineHeight();
      // 约 1.6 行，既能看见下一行书写空间，又不会像固定两三行那样产生明显跳跃。
      const comfortableGap = Math.max(40, Math.min(56, row * 1.6));
      const comfortableBottom = window.innerHeight - (pending.useComfortZone ? comfortableGap : VIEWPORT_EDGE);
      let delta = 0;
      if (rect.top < VIEWPORT_EDGE) delta = rect.top - VIEWPORT_EDGE;
      else if (rect.bottom > comfortableBottom) delta = rect.bottom - comfortableBottom;

      const scrollDelta = delta;

      if (Math.abs(scrollDelta) < 1) {
        // 同一输入的后续事务可能在上一笔平滑滚动尚未结束时到达。无须滚动的请求不能
        // 中断前一笔动画，也不能提前撤掉它正在依赖的 runway。
        if (!animationRunning) releaseRunwayIfPossible();
        return;
      }

      if (scrollDelta > 0) {
        const available = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
        const missing = Math.max(0, scrollDelta - available);
        if (missing > 0) {
          // 先用尽页面本来就能向下滚的距离，只补“目标舒适距离 - 现有可滚距离”的差额。
          // missing 是增量，不是 runway 的绝对值；旧实现取 max 会在已有 runway 时少补一截。
          cancelAnimation();
          setRunway(runway + missing, pending.surface);
          const request = animation;
          requestAnimationFrame(() => {
            if (request !== animation || suspended) return;
            // 新的最大值正好等于“现有可滚距离 + 缺少的差额”，滚到底不会留下半截。
            animateTo(pageScroller().scrollHeight - pageScroller().clientHeight);
          });
          return;
        }
      }
      animateTo(scroller.scrollTop + scrollDelta);
    });
  };

  const handleScrollToSelection = (view: EditorView): boolean => {
    if (suspended || waitForUserInput) return true;
    const now = performance.now();
    const useComfortZone = now <= comfortableUntil;
    requestRectScroll(
      () => selectionRect(view),
      () => lineHeight(view),
      view.dom.closest('.mica-wysiwyg') as HTMLElement | null,
      useComfortZone,
    );
    return true;
  };

  const requestSourceComfortScroll = (
    getRect: () => DOMRect | null,
    getLineHeight: () => number,
    surface: HTMLElement | null,
  ) => {
    if (!suspended) requestRectScroll(getRect, getLineHeight, surface, true);
  };

  const reset = () => {
    cancelAnimation();
    cancelPendingRequest();
    comfortableUntil = 0;
    setRunway(0);
  };

  const noteKeyDown = (event: KeyboardEvent) => {
    if (suspended) return;
    if (!['Control', 'Shift', 'Alt', 'Meta'].includes(event.key)) waitForUserInput = false;
    // 普通 Enter 由 PM keymap 在 keydown 阶段完成，不一定产生 beforeinput。
    if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      // 同一按键可能跨多个事务/动画帧；短暂保留意图，后续普通 scrollIntoView 不能取消贴底请求。
      comfortableUntil = performance.now() + 140;
    }
  };

  const noteBeforeInput = (event: InputEvent) => {
    if (suspended) return;
    waitForUserInput = false;
    if (event.inputType.startsWith('insert')) {
      comfortableUntil = Math.max(comfortableUntil, performance.now() + 100);
    }
  };

  const setSuspended = (value: boolean, untilUserInput = false) => {
    suspended = value;
    if (!value) waitForUserInput = untilUserInput;
    // 模式切换只暂停滚动写入，不改变文档高度；清掉文末留白会把底部视口强制向上夹。
    cancelAnimation();
    cancelPendingRequest();
    comfortableUntil = 0;
  };

  return { handleScrollToSelection, requestSourceComfortScroll, noteKeyDown, noteBeforeInput, reset, setSuspended };
}

/** 用语义锚点恢复一次视口。异步内容须自行保持占位高度，不能持续接管用户滚动。 */
export function restoreViewportBookmark(
  bookmark: ViewportBookmark | null,
  anchorRect: () => DOMRect | null,
  onComplete?: (settled: boolean) => void,
  _surface?: HTMLElement | null,
  exactScrollTop?: number,
) {
  cancelActiveRestore?.();

  const generation = ++restoreGeneration;
  const scroller = pageScroller();
  const previousOverflowAnchor = scroller.style.overflowAnchor;
  let frame = 0;
  let finished = false;

  const finish = (settled = false) => {
    if (finished) return;
    finished = true;

    if (frame) cancelAnimationFrame(frame);
    scroller.style.overflowAnchor = previousOverflowAnchor;
    if (cancelActiveRestore === finish) cancelActiveRestore = null;
    onComplete?.(settled);
  };
  cancelActiveRestore = finish;

  if (!bookmark && exactScrollTop == null) {
    frame = requestAnimationFrame(() => finish());
    return;
  }

  scroller.style.overflowAnchor = 'none';
  const correct = () => {
    frame = 0;
    if (finished || generation !== restoreGeneration) {
      finish();
      return;
    }

    const rect = exactScrollTop == null ? anchorRect() : null;

    if (exactScrollTop != null) {

      scroller.scrollTop = exactScrollTop;
    } else if (rect && bookmark) {
      const delta = rect.top - bookmark.top;
      if (Math.abs(delta) >= 0.75) {

        scroller.scrollTop += delta;
      }
    }
    finish(exactScrollTop != null || !!rect);
  };
  frame = requestAnimationFrame(correct);
}

export function cancelViewportRestore() {
  restoreGeneration++;
  cancelActiveRestore?.();
}

// 用户开始交互时取消尚未执行的定位，避免它覆盖新的滚动意图。
// Ctrl+滚轮是编辑器缩放；连续滚轮事件之间仍需保留同一个语义阅读锚点。
window.addEventListener('wheel', (event) => {
  if (!event.ctrlKey && !event.metaKey) cancelViewportRestore();
}, { passive: true });
window.addEventListener('touchstart', cancelViewportRestore, { passive: true });
window.addEventListener('pointerdown', cancelViewportRestore, { passive: true });
window.addEventListener('keydown', cancelViewportRestore, true);
