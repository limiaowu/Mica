import { captureNativeImagePlacement, completeNativeImagePlacement, pasteImagesFromHost, createEditor, setActiveNote, setEditorLoadPending, executeCommand, saveNow, setSourceMode, scrollToHeading, currentOutlineHeading, revealNode, setEditorConfig, insertTable, repositionTableToolbar, insertEmptyGallery, captureReadingPosition, readingPositionDelta, restoreReadingPosition, activeReadingMode, afterSourceLayout, beginOutlineViewportTransition, noteSourceZoomRestored } from './editor/createEditor';
import type { ReadingPosition } from './editor/createEditor';
import { pinReadingPosition, focusActiveEditor } from './editor/createEditor';
import { setTableOverlayDark } from './editor/tableToolbar';
import { runTableOp, checkInsertTable } from './editor/tableSetup';
import { captureImageContext, runImageOp } from './editor/imageSetup';
import type { EditorConfig } from './editor/createEditor';
import { beginViewportGeometry, cancelViewportRestore } from './editor/core/scrollCoordinator';

import { on, onRequest, notify } from './ipc/bridge';
import type { EditorLoadParams, ThemeUpdateParams } from './ipc/protocol';
import 'katex/dist/katex.min.css';   // 公式渲染样式（KaTeX）
import { capturePresentation } from './editor/createEditor';
import './styles/editor.css';
import { beginDocumentSession, finishDocumentSession, captureDocumentSession, setDocumentSavePaused, settleDocumentInput } from './editor/createEditor';

const root = document.getElementById('editor')!;
on('editor.conflictState', params => setDocumentSavePaused(String(params.session), !!params.paused));
onRequest('editor.documentSnapshot', async params => {
  // 空编辑器重置也走加载队列，紧接着新建/打开时等待它完成后再取值。
  if (loadInFlight) await editorLoadQueue;
  // 加载失败时 DOM 可能仍属于旧文档。此时只能返回宿主已经保留的输入，禁止序列化半成品。
  if (failedLoadSnapshot) return failedLoadSnapshot;
  const inputReady = !loadInFlight && await settleDocumentInput();
  const reason = loadInFlight ? 'loading' : !inputReady ? 'composition' : null;
  if (params.allowBusy && reason) return { busy: true, reason };
  if (reason) throw new Error(reason === 'loading' ? '文档正在加载，请稍后重试。' : '请先完成输入法输入。');
  return captureDocumentSession();
});
onRequest('editor.presentationSnapshot', params => capturePresentation(String(params.path ?? '')));

// 记住每个笔记的滚动位置：切标签会重新读盘+重渲染，默认回到顶部。这里按「绝对路径」存滚动量，
// 切走时存、切回时恢复。全应用共用同一个 WebView，这个内存表跨标签切换一直在，无需 IPC。
const SCROLL_STORAGE_KEY = 'mica.editor.scrollPositions.v1';

interface SavedScrollPosition { scrollTop: number; reading?: ReadingPosition }

function loadScrollPositions(): Map<string, SavedScrollPosition> {
  try {
    const raw = localStorage.getItem(SCROLL_STORAGE_KEY);
    if (!raw) return new Map();
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const entries: [string, SavedScrollPosition][] = [];
    for (const [path, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        entries.push([path, { scrollTop: value }]); // 兼容旧版绝对像素记录。
      } else if (value && typeof value === 'object') {
        const saved = value as SavedScrollPosition;
        if (Number.isFinite(saved.scrollTop) && saved.scrollTop >= 0) entries.push([path, saved]);
      }
    }
    return new Map(entries);
  } catch {
    return new Map();
  }
}

const scrollPositions = loadScrollPositions();
let scrollPersistTimer: number | null = null;
let scrollCaptureTimer: number | null = null;
let loadedPath: string | null = null;
let restoringReading = false;
let readingRestoreVersion = 0;
let previousViewportWidth = window.innerWidth;
let previousViewportHeight = window.innerHeight;
let resizeRestoreTimer: number | null = null;
let resizeFrame = 0;
let resizeReading: { path: string; position: ReadingPosition; height: number;
  overflowAnchor: string; finishOutline: () => void } | null = null;
const scroller = (): HTMLElement => (document.scrollingElement ?? document.documentElement) as HTMLElement;

function clearResizeReading(): void {
  if (resizeRestoreTimer != null) window.clearTimeout(resizeRestoreTimer);
  resizeRestoreTimer = null;
  if (resizeFrame) cancelAnimationFrame(resizeFrame);
  resizeFrame = 0;
  if (resizeReading) {
    scroller().style.overflowAnchor = resizeReading.overflowAnchor;
    resizeReading.finishOutline();
  }
  resizeReading = null;
}

function alignResizeReading(): void {
  const anchor = resizeReading;
  if (!anchor || !loadedPath || !samePath(anchor.path, loadedPath) || loadInFlight ||
      anchor.position.mode !== activeReadingMode()) return;
  const top = Math.max(12, Math.min(window.innerHeight - 12,
    anchor.position.top * window.innerHeight / anchor.height));
  const delta = readingPositionDelta({ ...anchor.position, top });
  if (delta != null && Math.abs(delta) >= 0.75) {

    scroller().scrollTop += delta;
  }
}

function restoreSavedReading(position: ReadingPosition, onComplete?: (settled: boolean) => void): void {
  const version = ++readingRestoreVersion;
  restoringReading = true;
  if (scrollCaptureTimer != null) {
    window.clearTimeout(scrollCaptureTimer);
    scrollCaptureTimer = null;
  }
  restoreReadingPosition(position, settled => {
    if (version !== readingRestoreVersion) { onComplete?.(false); return; }
    restoringReading = false;
    if (settled && loadedPath && !loadInFlight) rememberScrollPosition(loadedPath, scroller().scrollTop);
    onComplete?.(settled);
  });
}

function persistScrollPositions(): void {
  if (scrollPersistTimer != null) {
    window.clearTimeout(scrollPersistTimer);
    scrollPersistTimer = null;
  }
  try {
    // 会话历史只保留最近 100 篇，避免长期使用后 localStorage 无界增长。
    const recent = Array.from(scrollPositions.entries()).slice(-100);
    localStorage.setItem(SCROLL_STORAGE_KEY, JSON.stringify(Object.fromEntries(recent)));
  } catch {
    // WebView 本地存储不可用时仍保留本轮内存恢复。
  }
}

function rememberScrollPosition(path: string, value: number, reading = captureReadingPosition() ?? undefined): void {
  for (const key of scrollPositions.keys()) {
    if (samePath(key, path) && key !== path) scrollPositions.delete(key);
  }
  scrollPositions.delete(path);
  scrollPositions.set(path, { scrollTop: Math.max(0, value), reading });
  if (scrollPersistTimer != null) window.clearTimeout(scrollPersistTimer);
  scrollPersistTimer = window.setTimeout(persistScrollPositions, 180);
}

function savedScrollPosition(path: string): SavedScrollPosition {
  for (const [key, value] of scrollPositions) {
    if (samePath(key, path)) return value;
  }
  return { scrollTop: 0 };
}

function normalizedWindowsPath(path: string): string {
  return path.replace(/\//g, '\\').replace(/[\\]+$/, '').toLowerCase();
}

function samePath(a: string | null, b: string): boolean {
  return !!a && normalizedWindowsPath(a) === normalizedWindowsPath(b);
}

function moveScrollPosition(oldPath: string, newPath: string): void {
  let oldKey: string | null = null;
  for (const key of scrollPositions.keys()) {
    if (samePath(key, oldPath)) { oldKey = key; break; }
  }
  const value = oldKey == null ? { scrollTop: scroller().scrollTop, reading: captureReadingPosition() ?? undefined } : scrollPositions.get(oldKey)!;
  if (oldKey != null) scrollPositions.delete(oldKey);
  rememberScrollPosition(newPath, value.scrollTop, value.reading);
}

// 「维护页定位」配套：editor.reveal 可能在 editor.load 还在渲染时到达（宿主先发 load 再发 reveal）。
// 加载中先暂存，等本次 createEditor 渲染完再执行，避免命中旧文档的同序号节点。
let loadInFlight = false;
let failedLoadSnapshot: ReturnType<typeof captureDocumentSession> | null = null;
let pendingReveal: { kind: string; index: number } | null = null;
// 抑制「本次 load 的滚动位置恢复」。**承重坑**：宿主定位时先发 load 后发 reveal，但 createEditor 若只经
// 微任务就 resolve（不让出宏任务），load 处理函数会在 reveal 消息任务之前**整体跑完**——此时 pendingReveal
// 还是 null，于是排了一次「恢复到 0」的 rAF；紧接着 reveal 跑起来开始定位滚动，那次迟到的恢复又把 scrollTop
// 砸回 0、还被定位的「用户手动滚动」守卫误判成用户在滚 → 停在开头（正是「只有某些文件 / 第一次定位失败、
// 回去再点就好」的真凶）。故 reveal 接管滚动时置此标志，让那次排队中的恢复自我跳过——不依赖 load/reveal 的先后。
let suppressRestore = false;
// bridge 的 notification 是同步分发，不会等待 async handler。若两个 editor.load 直接并发，二者会同时
// destroy/build 同一个 Milkdown 和 DOM，较早的旧标签甚至可能最后写回 currentRelPath。这里把加载收敛成
// 单通道，并在尚未开始时丢弃过时请求；正在构建的旧请求不可强杀，但完成后不再提交会话/滚动状态。
let editorLoadQueue: Promise<void> = Promise.resolve();
let requestedEditorLoad = 0;

async function runEditorLoad(params: EditorLoadParams, version: number): Promise<void> {
  if (version !== requestedEditorLoad) return;
  const { relPath, body } = params;
  let success = false;

  try {
    failedLoadSnapshot = null;
    cancelZoomGeometryCommit();
    if (loadedPath) rememberScrollPosition(loadedPath, scroller().scrollTop);
    clearResizeReading();
    suppressRestore = false;
    beginDocumentSession(params.session ?? '', body, params.paused);
    setActiveNote(relPath);
    const saved = relPath ? savedScrollPosition(relPath) : null;
    await createEditor(root, body, relPath,
      saved?.reading?.mode === 'prose' ? saved.reading.pos : null);
    finishDocumentSession();
    if (version !== requestedEditorLoad) return;

    loadedPath = relPath || null;
    if (pendingReveal) {
      // 维护页定位（reveal 在 load 渲染期间就到了）：本就要滚到某节点，跳过恢复，直接定位。
      const r = pendingReveal;
      pendingReveal = null;
      revealNode(r.kind, r.index);
    } else {
      // 新文档 DOM 已就位，立即安排下一绘制帧中的唯一定位，避免双 rAF 留下可见的迟到跳转。
      const target = relPath ? savedScrollPosition(relPath) : { scrollTop: 0 };
      if (suppressRestore) suppressRestore = false;
      else if (target.reading && target.reading.mode === activeReadingMode()) {
        restoreSavedReading(target.reading);
      } else {

        scroller().scrollTop = target.scrollTop;
      }
    }
    success = true;
  } catch (error) {
    if (version === requestedEditorLoad)
      failedLoadSnapshot = { relPath, body, session: params.session ?? '', edit: 0 };
    console.error('Failed to load editor document:', error);
    notify('log', { level: 'error', message: '编辑器文档加载失败', data: {
      path: relPath, session: params.session, error: error instanceof Error ? error.name : typeof error,
      stack: error instanceof Error ? error.stack?.split('\n').slice(1).join('\n') : undefined,
    } });
  } finally {
    if (version === requestedEditorLoad) {
      loadInFlight = false;
      setEditorLoadPending(!success);
      // 仅当前请求回报完成。会话令宿主丢弃已切走标签的回调，不改变加载/保存队列。
      if (params.session) notify('editor.loadFinished', { relPath, session: params.session, success });
    }
  }
}

window.addEventListener('scroll', () => {
  if (!loadedPath || loadInFlight || restoringReading || resizeReading) return;
  // 拖动滚动条期间不调用 PM posAtCoords；停稳后采集一次语义位置。
  if (scrollCaptureTimer != null) window.clearTimeout(scrollCaptureTimer);
  scrollCaptureTimer = window.setTimeout(() => {
    scrollCaptureTimer = null;
    if (loadedPath && !loadInFlight && !restoringReading) rememberScrollPosition(loadedPath, scroller().scrollTop);
  }, 180);
}, { passive: true });
window.addEventListener('mica:reading-position-changed', () => {
  if (loadedPath && !loadInFlight) rememberScrollPosition(loadedPath, scroller().scrollTop);
});
window.addEventListener('mica:reading-position-requested', (event) => {
  clearResizeReading();
  if (loadedPath && !loadInFlight) {
    rememberScrollPosition(loadedPath, scroller().scrollTop,
      (event as CustomEvent<ReadingPosition>).detail);
  }
});
window.addEventListener('resize', () => {
  const oldWidth = previousViewportWidth;
  const oldHeight = previousViewportHeight;
  previousViewportWidth = window.innerWidth;
  previousViewportHeight = window.innerHeight;
  if (!loadedPath || loadInFlight || oldHeight <= 0 ||
      (oldHeight === window.innerHeight && oldWidth === window.innerWidth)) return;
  if (oldWidth === window.innerWidth && !resizeReading) {
    const saved = savedScrollPosition(loadedPath).reading;
    if (!saved || saved.mode !== activeReadingMode()) return;
    const top = Math.max(12, Math.min(window.innerHeight - 12,
      saved.top * window.innerHeight / oldHeight));
    const finishOutline = beginOutlineViewportTransition();
    requestAnimationFrame(() => afterSourceLayout(() => restoreSavedReading({ ...saved, top }, finishOutline)));
    return;
  }
  if (!resizeReading || !samePath(resizeReading.path, loadedPath)) {
    const saved = savedScrollPosition(loadedPath).reading;
    const position = saved?.mode === activeReadingMode() ? saved : captureReadingPosition();
    if (!position) return;
    const page = scroller();
    resizeReading = { path: loadedPath, position, height: oldHeight,
      overflowAnchor: page.style.overflowAnchor,
      finishOutline: beginOutlineViewportTransition() };
    page.style.overflowAnchor = 'none';
    if (scrollCaptureTimer != null) {
      window.clearTimeout(scrollCaptureTimer);
      scrollCaptureTimer = null;
    }
  }
  if (!resizeFrame) resizeFrame = requestAnimationFrame(() => {
    resizeFrame = 0;
    afterSourceLayout(alignResizeReading);
  });
  if (resizeRestoreTimer != null) window.clearTimeout(resizeRestoreTimer);
  // 同一拖拽手势始终使用起始文档位置；每帧校正一次，结束后再补最后一次布局测量。
  resizeRestoreTimer = window.setTimeout(() => {
    afterSourceLayout(() => {
      alignResizeReading();
      clearResizeReading();
      if (loadedPath && !loadInFlight) rememberScrollPosition(loadedPath, scroller().scrollTop);
    });
  }, 360);
});
window.addEventListener('beforeunload', () => {
  if (loadedPath && !loadInFlight) rememberScrollPosition(loadedPath, scroller().scrollTop);
  persistScrollPositions();
});

on('editor.load', (params) => {
  const payload = params as unknown as EditorLoadParams;
  const version = ++requestedEditorLoad;
  // 正文已由宿主在旋转会话前保留；加载入口不再重复序列化旧正文。
  // DOM/视口准备也在 runEditorLoad 的异常边界内，失败仍回报 loadFinished。
  loadInFlight = true;
  setEditorLoadPending(true);
  editorLoadQueue = editorLoadQueue.catch(error => {
    console.error('Previous editor initialization failed:', error);
  }).then(() => runEditorLoad(payload, version));
});

// 文件树重命名/移动当前笔记时，不重建布局就先迁移会话身份。宿主在操作前已通过
// editor.save 排空旧路径的自动保存；随后会从新路径重读一次（资产搬运可能改写图片 src）。
on('editor.pathChanged', (params) => {
  const { oldPath, newPath } = params as { oldPath?: string; newPath?: string };
  if (!oldPath || !newPath || !samePath(loadedPath, oldPath)) return;
  moveScrollPosition(oldPath, newPath);
  loadedPath = newPath;
  beginDocumentSession('', ''); // 搬运后的正文可能改写资源路径，等待宿主重新建立版本。
  setActiveNote(newPath);
});

// 维护页「定位」：滚动到第 index 个 kind 类节点并高亮。若正加载，延后到 load 完成（见上）。
on('editor.reveal', (params) => {
  const r = params as unknown as { kind: string; index: number };
  if (loadInFlight) {
    pendingReveal = r;
  } else {
    // load 已跑完，它的滚动恢复可能正排在 rAF 队列里等执行 → 抑制它，由定位独占滚动。
    suppressRestore = true;
    revealNode(r.kind, r.index);
  }
});

on('theme.update', (params) => {
  const { vars, mode } = params as unknown as ThemeUpdateParams;
  const docRoot = document.documentElement;
  for (const [key, value] of Object.entries(vars)) {
    docRoot.style.setProperty(key, value);
  }
  document.body.classList.toggle('dark', mode === 'dark');
  // 表格浮层在 body 外（逃离 zoom），暗色变量靠它自带 .dark 命中——同步过去。
  setTableOverlayDark(mode === 'dark');
});

on('editor.focus', params => {
  // 请求绑定实际加载完成的文档，快速新建/切标签不能把焦点送给旧正文。
  const path = String(params.relPath ?? '');
  if (loadInFlight || !samePath(loadedPath, path)) return;
  focusActiveEditor();
});

on('editor.command', (params) => {
  const { command } = params as { command: string };
  executeCommand(command);
});

on('editor.insertTable', (params) => {
  // 宿主 WinUI 启动器直接生成 <table> HTML（含合并/样式），这里解析插入。
  insertTable((params as { html?: string }).html ?? '');
});

on('editor.checkInsertTable', () => {
  // 宿主菜单「插入表格」点击 → 检查光标是否在表格里（不能嵌套），回 host.shortcut。
  if (activeReadingMode() === 'source') notify('host.shortcut', { action: 'insertTable' });
  else checkInsertTable();
});

on('editor.tableOp', (params) => {
  const p = params as { op: string; value?: string | null };
  runTableOp(p.op, p.value);
});

on('editor.imageOp', (params) => {
  const p = params as { op: string; contextId?: number; srcs?: string[]; crop?: string | null; src?: string | null; value?: string | number | null; key?: string };
  runImageOp(p.op, { contextId: p.contextId, srcs: p.srcs, crop: p.crop, src: p.src, value: p.value, key: p.key });
});

onRequest('editor.captureImageContext', () => captureImageContext());
onRequest('editor.captureImagePlacement', params => captureNativeImagePlacement((params ?? {}) as { targetGalleryPos?: number; x?: number; y?: number }));
onRequest('editor.completeImagePlacement', params => {
  const p = params as { id: number; srcs: string[] };
  return { applied: completeNativeImagePlacement(p.id, p.srcs) };
});
on('editor.pasteImages', params => pasteImagesFromHost((params as { targetGalleryPos?: number })?.targetGalleryPos));

// 宿主「新建图册」→ 在选区插入空图册（占位态）。
on('editor.newGallery', () => {
  insertEmptyGallery();
});

on('editor.toggleSource', (params) => {
  const { enabled } = params as { enabled: boolean };
  setSourceMode(enabled);
});

on('editor.save', () => {
  saveNow();
});

onRequest('editor.save', async (params) => {
  await saveNow(typeof params.expectedPath === 'string' ? params.expectedPath : undefined);
  return { ok: true };
});

onRequest('editor.outlineCurrent', async () => {
  return { index: currentOutlineHeading() };
});

on('editor.scrollTo', (params) => {
  suppressRestore = true; // 显式大纲跳转优先于本次加载尚未执行的双帧恢复。
  const { index } = params as { index: number };
  scrollToHeading(index);
});

on('editor.config', (params) => {
  setEditorConfig(params as unknown as EditorConfig);
});

// ===== 缩放（整体功能，非按页/按笔记）=====
// 用 CSS `zoom` 缩放整个编辑器内容；Ctrl+滚轮 / Ctrl+Alt+加减 / Ctrl+Alt+0 重置。
// WebView2 自带缩放已在宿主关掉（IsZoomControlEnabled=false），由这里完全接管，
// 以便提供「重置 / 状态栏显示百分比 / 点击直接设 / 开关 Ctrl+滚轮」。当前比例上报宿主状态栏。
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 3;
let zoomFactor = 1;
let zoomWheelEnabled = true; // 是否允许 Ctrl+滚轮缩放（宿主设置可关）
let zoomTransitionId = 0;
let zoomOverflowAnchor: string | null = null;
let zoomGeometryTimer = 0;
let finishPendingZoomOutline: (() => void) | null = null;
function cancelZoomGeometryCommit() {
  if (zoomGeometryTimer) window.clearTimeout(zoomGeometryTimer);
  zoomGeometryTimer = 0;
  zoomTransitionId++;
  finishPendingZoomOutline?.();
  finishPendingZoomOutline = null;
  if (wheelZoomFrame) cancelAnimationFrame(wheelZoomFrame);
  if (wheelZoomGestureTimer) window.clearTimeout(wheelZoomGestureTimer);
  wheelZoomFrame = wheelZoomGestureTimer = wheelZoomSteps = 0;
  wheelZoomReading = null;
  if (zoomOverflowAnchor != null) {
    scroller().style.overflowAnchor = zoomOverflowAnchor;
    zoomOverflowAnchor = null;
  }
  window.dispatchEvent(new Event('mica:block-window-zoom-commit'));
}
window.addEventListener('mica:zoom-cancel-preview', cancelZoomGeometryCommit);
// 新的阅读操作先结束尚未提交的缩放几何，再撤销旧回调。不能留下冻结的旧宽度
// 占位，也不能在用户开始滚动后再执行源码测量回调或窗口拖拽恢复。
function takeViewportControl(): void {
  if (zoomGeometryTimer) commitZoomGeometry();
  if (wheelZoomFrame || wheelZoomGestureTimer || zoomOverflowAnchor != null || finishPendingZoomOutline)
    cancelZoomGeometryCommit();
  clearResizeReading();
}
window.addEventListener('wheel', event => {
  if (!event.ctrlKey && !event.metaKey) takeViewportControl();
}, { passive: true });
window.addEventListener('pointerdown', takeViewportControl, { passive: true });
window.addEventListener('touchstart', takeViewportControl, { passive: true });
window.addEventListener('keydown', event => {
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(event.key)) return;
  const zoomKey = (event.ctrlKey || event.metaKey) && event.altKey &&
    ['Equal', 'Minus', 'Digit0', 'NumpadAdd', 'NumpadSubtract', 'Numpad0'].includes(event.code);
  if (!zoomKey) takeViewportControl();
}, true);
function commitZoomGeometry() {
  if (zoomGeometryTimer) window.clearTimeout(zoomGeometryTimer);
  zoomGeometryTimer = 0;
  if (activeReadingMode() !== 'prose') {
    window.dispatchEvent(new Event('mica:block-window-zoom-commit'));
    return;
  }

  const page = scroller() as HTMLElement;
  const finishOutline = beginOutlineViewportTransition();
  const finishGeometry = beginViewportGeometry();
  const overflowAnchor = page.style.overflowAnchor;
  page.style.overflowAnchor = 'none';
  // 只保留提交当下的真实字符坐标。装饰与有界块共用同一次提交，内部不得补滚。
  const reading = captureReadingPosition();
  const release = pinReadingPosition(reading);
  try {
    window.dispatchEvent(new Event('mica:block-window-zoom-commit'));
    window.dispatchEvent(new Event('mica:inline-source-viewport-before-reveal'));
    window.dispatchEvent(new Event('mica:block-window-check-geometry'));
    window.dispatchEvent(new Event('mica:block-window-refresh-before-reveal'));
    const delta = reading ? readingPositionDelta(reading) : null;
    if (delta != null && Math.abs(delta) >= 0.75) {

      page.scrollTop += delta;
    }
    if (loadedPath && !loadInFlight) rememberScrollPosition(loadedPath, page.scrollTop);
  } finally {
    release();
    page.style.overflowAnchor = overflowAnchor;
    finishGeometry();
    finishOutline();

  }
}
function scheduleZoomGeometryCommit(delayMs: number) {
  window.clearTimeout(zoomGeometryTimer);
  zoomGeometryTimer = window.setTimeout(commitZoomGeometry, delayMs);
}
function applyZoom() {
  // body 上的 CSS zoom：内容整体缩放，滚动区自适应、无横向溢出（已验证）
  (document.body.style as CSSStyleDeclaration & { zoom: string }).zoom = String(zoomFactor);
  // 图/图册的整高插入符位于 zoom 内，普通 1px 会随 150%/200% 一起变粗。
  // 换算成一个物理像素，与挂在 documentElement 上的语义块插入符保持一致。
  const deviceScale = window.devicePixelRatio || 1;
  document.body.style.setProperty('--mica-caret-width', `${1 / (zoomFactor * deviceScale)}px`);
  // zoom 改了要重新摆放表格浮动工具条/把手（否则停旧坐标被缩放跑偏）。等本帧布局生效后再量。
  requestAnimationFrame(() => repositionTableToolbar());
}

function setZoom(factor: number, anchorY = window.innerHeight * 0.3,
  readingAnchor?: ReadingPosition | null, commitDelayMs = 140) {
  const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(factor * 100) / 100));
  if (clamped === zoomFactor) { notify('editor.zoom', { factor: zoomFactor }); return; }
  const page = scroller() as HTMLElement;
  const transitionId = ++zoomTransitionId;
  const oldZoom = zoomFactor;
  const oldScrollTop = page.scrollTop;
  const reading = readingAnchor === undefined ? captureReadingPosition(anchorY) : readingAnchor;

  finishPendingZoomOutline?.();
  const finishOutline = beginOutlineViewportTransition();
  finishPendingZoomOutline = finishOutline;
  // 已测有界块高度按布局像素保存。缩放后只有正文可排版宽度变化才需要拆除旧占位。
  const y = Math.max(0, Math.min(window.innerHeight, anchorY));
  // 已有语义阅读锚点时无需再查询 DOM 后备锚点；长文档一次命中和测量也会触发布局。
  let anchor: HTMLElement | null = null;
  let before: DOMRect | undefined;
  if (!reading || reading.mode !== activeReadingMode()) {
    const hit = document.elementFromPoint(window.innerWidth / 2, y);
    anchor = hit?.closest('.cm-line, p, td, th, .mica-image-wrap, .mica-math-block, .mica-html-block') as HTMLElement | null;
    before = anchor?.getBoundingClientRect();
  }
  const fraction = before && before.height ? Math.max(0, Math.min(1, (y - before.top) / before.height)) : 0;
  const anchorTop = before ? before.top + before.height * fraction : y;
  cancelViewportRestore();
  clearResizeReading();
  if (zoomOverflowAnchor == null) zoomOverflowAnchor = page.style.overflowAnchor;
  page.style.overflowAnchor = 'none';
  const finishZoom = () => {
    if (transitionId === zoomTransitionId) {
      page.style.overflowAnchor = zoomOverflowAnchor ?? '';
      zoomOverflowAnchor = null;
      notify('editor.zoom', { factor: zoomFactor }); // 内容位置确定后再上报状态栏。
    }
    finishOutline();
    if (finishPendingZoomOutline === finishOutline) finishPendingZoomOutline = null;
  };
  if (activeReadingMode() === 'prose')
    window.dispatchEvent(new Event('mica:block-window-zoom-preview'));
  zoomFactor = clamped;
  applyZoom();
  if (activeReadingMode() === 'prose') scheduleZoomGeometryCommit(commitDelayMs);
  if (reading && reading.mode === activeReadingMode()) {
    if (reading.mode === 'prose') {
      // 连续滚轮会取消前一次 rAF。正文在本次缩放布局后立即校正，避免下一事件
      // 读到尚未恢复的临时视口；整次缩放只写一次滚动条。
      const delta = readingPositionDelta(reading);
      if (delta != null && Math.abs(delta) >= 0.75) {

        page.scrollTop += delta;
      }
      if (loadedPath && !loadInFlight) rememberScrollPosition(loadedPath, page.scrollTop, reading);
      finishZoom();
    } else {
      // CodeMirror 的虚拟行须先完成测量；在它回调前保持禁用浏览器滚动锚定。
      afterSourceLayout(() => {
        if (transitionId !== zoomTransitionId || activeReadingMode() !== 'source') {
          finishZoom();
          return;
        }
        restoreSavedReading(reading, settled => {
          if (settled) noteSourceZoomRestored(oldScrollTop);
          finishZoom();
        });
      });
    }
  } else if (anchor?.isConnected && before) {
    const after = anchor.getBoundingClientRect();
    // 无法采集字符锚点时，才使用段落几何作为后备。

    page.scrollTop += after.top + after.height * fraction - anchorTop;
    finishZoom();
  } else {

    page.scrollTop = Math.max(0, oldScrollTop * clamped / oldZoom + y * (clamped / oldZoom - 1));
    finishZoom();
  }
  if (!reading && loadedPath && !loadInFlight) rememberScrollPosition(loadedPath, page.scrollTop);

}

// Ctrl+滚轮缩放
let wheelZoomReading: ReadingPosition | null = null;
let wheelZoomAnchorY = 0;
let wheelZoomGestureTimer = 0;
let wheelZoomFrame = 0;
let wheelZoomSteps = 0;
window.addEventListener('wheel', (e) => {
  if (!zoomWheelEnabled || !(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  // 同一手势的多次 wheel 可能赶在前一次 rAF 定位前到达。只在首个事件采集阅读
  // 字符，否则下一次会把尚未校正的临时视口当作新锚点，缩放次数越多漂移越大。
  if (!wheelZoomGestureTimer) {
    wheelZoomAnchorY = e.clientY;
    wheelZoomReading = captureReadingPosition(wheelZoomAnchorY);
  }
  window.clearTimeout(wheelZoomGestureTimer);
  wheelZoomGestureTimer = window.setTimeout(() => { wheelZoomGestureTimer = 0; wheelZoomReading = null; }, 250);
  // 一帧内的滚轮脉冲合并为一次布局，避免每个脉冲都同步重测长文档。
  wheelZoomSteps += e.deltaY < 0 ? 1 : -1;
  if (!wheelZoomFrame) wheelZoomFrame = requestAnimationFrame(() => {
    wheelZoomFrame = 0;
    const steps = wheelZoomSteps;
    wheelZoomSteps = 0;
    setZoom(zoomFactor + steps * 0.1, wheelZoomAnchorY, wheelZoomReading, 300);
  });
}, { passive: false });

// 宿主推送缩放设置：初始比例 + 是否启用滚轮缩放（WebReady / 设置变更 / 状态栏点选时）
on('editor.zoomConfig', (params) => {
  const p = params as { factor?: number; wheelEnabled?: boolean };
  if (typeof p.wheelEnabled === 'boolean') zoomWheelEnabled = p.wheelEnabled;
  if (typeof p.factor === 'number') setZoom(p.factor);
});

// app 级快捷键转发：编辑器（WebView2）持有焦点时，宿主顶部菜单的 XAML 快捷键收不到按键，
// 故在 web 端捕获后通过 IPC（host.shortcut）转发给宿主执行。焦点不在编辑器时（如目录树），
// 宿主的 XAML accelerator 本就能触发、web 收不到键，故不会重复。编辑器内容类快捷键
// （Ctrl+1~6 标题 / Ctrl+B/I 等）由 Milkdown/ProseMirror 自己处理，不在此列。
window.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  // Alt 留给缩放，Shift 加减用于上/下标；按物理键兼容主键盘和数字键盘。
  if (mod && e.altKey) {
    const delta = e.code === 'Equal' || e.code === 'NumpadAdd' ? 1 : e.code === 'Minus' || e.code === 'NumpadSubtract' ? -1 : 0;
    if (delta || e.code === 'Digit0' || e.code === 'Numpad0') {
      e.preventDefault(); e.stopPropagation();
      setZoom(delta ? zoomFactor + delta * 0.1 : 1); return;
    }
  }
  if (mod && !e.altKey && !e.isComposing) {
    const format = e.shiftKey && (e.code === 'Equal' || e.code === 'NumpadAdd') ? 'htmlSup'
      : e.shiftKey && (e.code === 'Minus' || e.code === 'NumpadSubtract') ? 'htmlSub'
      : !e.shiftKey && e.code === 'KeyM' ? 'htmlMark'
      : !e.shiftKey && e.code === 'KeyU' ? 'htmlUnderline' : null;
    if (format) { e.preventDefault(); e.stopPropagation(); executeCommand(format); return; }
  }
  let action: string | null = null;
  if (mod && !e.shiftKey && e.code === 'KeyF') action = 'find';
  else if (mod && !e.shiftKey && e.code === 'KeyH') action = 'replace';
  else if (e.key === 'F3') action = e.shiftKey ? 'findPrevious' : 'findNext';
  else if (mod && e.shiftKey && e.code === 'KeyE') action = 'toggleSidebar';
  else if (mod && e.shiftKey && e.code === 'KeyU') action = 'toggleSource';
  else if (mod && !e.shiftKey && e.code === 'KeyS') action = 'save';
  else if (mod && e.shiftKey && e.code === 'KeyS') action = 'saveAs';
  else if (mod && !e.shiftKey && e.code === 'KeyW') action = 'closeTab';
  else if (mod && !e.shiftKey && e.code === 'KeyN') action = 'newNote';
  else if (mod && !e.shiftKey && e.code === 'KeyO') action = 'openFile';
  else if (mod && e.shiftKey && e.code === 'KeyO') action = 'openFolder';
  else if (mod && e.shiftKey && e.code === 'KeyI') action = 'insertImage';   // 插入图片（格式▸图像）
  else if (mod && e.shiftKey && e.code === 'KeyG') action = 'newGallery';    // 新建图册（格式▸图像）
  else if (e.key === 'F5') action = 'presentation';
  else if (e.key === 'F11') action = 'fullscreen';
  else if (e.key === 'F12' && !mod && !e.shiftKey && !e.altKey) action = 'devTools';
  if (action) {
    e.preventDefault();
    e.stopPropagation();
    notify('host.shortcut', { action });
  }
}, true);

// 页面导航期间先建立空的 Milkdown 外壳；后续 editor.load 仍走同一条串行队列，
// 只替换文档状态，避免首篇长文档同时支付插件初始化与全文 DOM 构建的成本。
editorLoadQueue = createEditor(root, '', '')
  .then(() => undefined)
  .catch(error => { console.warn('Editor shell warmup failed:', error); });
console.log('Mica editor initialized');
