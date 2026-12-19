import { MergeView, goToNextChunk, goToPreviousChunk } from '@codemirror/merge';
import { EditorState, StateEffect, StateField } from '@codemirror/state';
import { EditorView, lineNumbers, drawSelection, Decoration, ViewPlugin, type DecorationSet } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxHighlighting } from '@codemirror/language';
import { sourceHighlight, sourceTheme } from '../editor/sourceAppearance';
import './style.css';

let merge: MergeView | null = null;
let snapshot = { local: '', disk: '', dark: false };
let collapsed = true;
let swapped = false;
let frame = 0;
const root = document.getElementById('compare')!;
const connectors = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
connectors.classList.add('mica-connectors');
connectors.setAttribute('aria-hidden', 'true');
const setKinds = StateEffect.define<DecorationSet>();
const kinds = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setKinds)) return effect.value;
    return value;
  },
  provide: field => EditorView.decorations.from(field),
});
function scheduleConnectors() {
  if (!frame) frame = requestAnimationFrame(() => { frame = 0; drawConnectors(); });
}
// 使用实际行几何，包括软换行、折叠和对齐空白，不按行号估算高度。
function drawConnectors() {
  if (!merge) return;
  connectors.replaceChildren();
  const height = root.clientHeight;
  if (!height) return;
  connectors.setAttribute('viewBox', `0 0 ${root.clientWidth} ${height}`);
  const rect = root.getBoundingClientRect();
  const top = rect.top;
  const left = merge.a.contentDOM.getBoundingClientRect().right;
  const right = merge.b.contentDOM.getBoundingClientRect().left;
  connectors.style.left = "0px";
  connectors.style.width = "100%";
  const x1 = left - rect.left, x2 = right - rect.left, mid = (x1 + x2) / 2;
  // 可见行优先读实际行元素，避开同位置的 MergeView 对齐占位块。
  const visibleLineRect = (view: EditorView, pos: number) => {
    if (!view.visibleRanges.some(r => pos >= r.from && pos <= r.to)) return null;
    const { node } = view.domAtPos(pos);
    const element = node instanceof Element ? node : node.parentElement;
    return element?.closest('.cm-line')?.getBoundingClientRect() ?? null;
  };
  const bounds = (view: EditorView, from: number, to: number) => {
    const limit = view.state.doc.length;
    const first = visibleLineRect(view, Math.min(from, limit));
    const previous = from === to && from > 0 ? visibleLineRect(view, Math.min(from - 1, limit)) : null;
    const start = previous ? previous.bottom - top : first ? first.top - top : view.lineBlockAt(Math.min(from, limit)).top + view.documentTop - top;
    const lastPos = Math.min(Math.max(from, to - 1), limit);
    const last = visibleLineRect(view, lastPos);
    const end = from === to ? start : last ? last.bottom - top : view.lineBlockAt(lastPos).bottom + view.documentTop - top;
    return [start, end];
  };
  for (const chunk of merge.chunks) {
    const [a1, a2] = bounds(merge.a, chunk.fromA, chunk.toA);
    const [b1, b2] = bounds(merge.b, chunk.fromB, chunk.toB);
    if (Math.max(a2, b2) < 0 || Math.min(a1, b1) > height) continue;
    const kind = chunk.fromA === chunk.toA ? (swapped ? 'removed' : 'added') : chunk.fromB === chunk.toB ? (swapped ? 'added' : 'removed') : 'modified';
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('class', kind);
    path.setAttribute('d', `M${x1} ${a1} H${mid - 8} C${mid} ${a1} ${mid} ${b1} ${mid + 8} ${b1} H${x2} L${x2} ${b2} H${mid + 8} C${mid} ${b2} ${mid} ${a2} ${mid - 8} ${a2} H${x1} Z`);
    connectors.append(path);
    // 没有正文的一侧以细线连接到窗口内缘，不用大片空白伪装内容。
    if (a1 === a2 || b1 === b2) {
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      line.setAttribute('class', kind);
      line.setAttribute('d', a1 === a2 ? `M0 ${a1} H${x1}` : `M${x2} ${b1} H${root.clientWidth}`);
      connectors.append(line);
    }
  }
}
function buildComparison(preservePosition = false) {
  const position = preservePosition && merge ? merge.dom.scrollTop : 0;
  const selectionA = merge?.a.state.selection;
  const selectionB = merge?.b.state.selection;
  merge?.destroy();
  const extensions = [EditorState.readOnly.of(true), EditorView.editable.of(false),
    EditorState.phrases.of({ '$ unchanged lines': '相同内容：$ 行（点击展开）' }),
    lineNumbers(), drawSelection(), markdown(), syntaxHighlighting(sourceHighlight), sourceTheme, kinds,
    ViewPlugin.fromClass(class { update() { scheduleConnectors(); } }),
    EditorView.lineWrapping, EditorView.theme({}, { dark: snapshot.dark })];
  document.body.classList.toggle('dark', snapshot.dark);
  const leftDoc = swapped ? snapshot.disk : snapshot.local;
  const rightDoc = swapped ? snapshot.local : snapshot.disk;
  merge = new MergeView({
    a: { doc: leftDoc, extensions, selection: preservePosition && selectionA && selectionA.ranges.every(r => r.to <= leftDoc.length) ? selectionA : undefined },
    b: { doc: rightDoc, extensions, selection: preservePosition && selectionB && selectionB.ranges.every(r => r.to <= rightDoc.length) ? selectionB : undefined },
    parent: root, highlightChanges: true, gutter: true,
    collapseUnchanged: collapsed ? { margin: 4, minSize: 12 } : undefined,
  });
  root.append(connectors);
  for (const side of ['a', 'b'] as const) {
    const view = merge[side];
    const lines = new Map<number, string>();
    for (const chunk of merge.chunks) {
      const kind = chunk.fromA === chunk.toA ? (swapped ? 'removed' : 'added') : chunk.fromB === chunk.toB ? (swapped ? 'added' : 'removed') : 'modified';
      const from = side === 'a' ? chunk.fromA : chunk.fromB;
      const to = side === 'a' ? chunk.toA : chunk.toB;
      for (let pos = from; pos < to && pos <= view.state.doc.length;) {
        const line = view.state.doc.lineAt(pos);
        lines.set(line.from, kind);
        pos = line.to + 1;
      }
    }
    const marks = [...lines].sort((a, b) => a[0] - b[0]).map(([pos, kind]) => Decoration.line({ class: `mica-diff-${kind}` }).range(pos));
    view.dispatch({ effects: setKinds.of(Decoration.set(marks)) });
  }
  merge.dom.addEventListener('scroll', scheduleConnectors, { passive: true });
  merge.dom.scrollTop = position;
  scheduleConnectors();
  window.chrome.webview.postMessage({ action: 'summary', count: merge.chunks.length });
}
new ResizeObserver(scheduleConnectors).observe(root);
window.chrome.webview.addEventListener('message', (event: MessageEvent) => {
  const message = event.data;
  try {
    if (message.action === 'load') {
      if (message.fontFamily) document.body.style.setProperty('--mica-font-body', message.fontFamily);
      if (message.fontSize > 0) document.body.style.setProperty('--mica-font-size', `${message.fontSize}px`);
      snapshot = { local: message.local, disk: message.disk, dark: !!message.dark };
      buildComparison(!!merge);
    } else if (merge && message.action === 'swap') {
      swapped = !swapped;
      buildComparison(false);
    } else if (merge && (message.action === 'expand' || message.action === 'collapse')) {
      collapsed = message.action === 'collapse';
      buildComparison(true);
    } else if (merge) {
      const view = merge.a.hasFocus ? merge.a : merge.b.hasFocus ? merge.b : merge.a;
      if (message.action === 'next') goToNextChunk(view);
      if (message.action === 'previous') goToPreviousChunk(view);
      view.focus();
    }
  } catch (error) {
    window.chrome.webview.postMessage({ action: 'error', message: String(error) });
  }
});
window.chrome.webview.postMessage({ action: 'ready' });
