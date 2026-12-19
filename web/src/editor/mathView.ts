import { writeEditorClipboard } from './nativeClipboard';
// 公式（KaTeX）nodeView。
//
// 行内公式已改为真实文本 mark（见 inlineSource.ts），本文件保留块级公式的 nodeView，
// 并向行内装饰层提供 KaTeX 渲染函数。
//
// 块级公式有三态：普通预览；悬浮时在预览上方显示工具栏；点击“编辑”后显示带行号源码区
// 与固定预览区。NodeSelection 只表示整块选中，不再顺带进入编辑。存储：LaTeX 存在 attrs.value。
import katex from 'katex';
import type { Node as ProseNode } from '@milkdown/prose/model';
import type { EditorView, NodeView } from '@milkdown/prose/view';
import { AllSelection, NodeSelection, TextSelection } from '@milkdown/prose/state';
import {
  afterBlockPointerSelectionSettles,
  createBlockEdgeSelection,
  onBlockSelectionChange,
  refreshBlockBoundaryVisuals,
  registerBlockKeyboardEntry,
  requestBoundaryBlockDelete,
  selectionKeepsBoundaryBlockOpen,
} from './core/blockBoundary';

interface ActiveMathBlockEditor {
  view: EditorView;
  getPos: () => number | undefined;
  input: HTMLTextAreaElement;
}

let activeMathBlockEditor: ActiveMathBlockEditor | null = null;
let pendingMathBlockCursor: { view: EditorView; pos: number; offset: number } | null = null;
let pendingMathBlockAutoEditPos: number | null = null;
const mathBlockEntries = new Set<{
  view: EditorView;
  getPos: () => number | undefined;
  enter: (direction: -1 | 1) => void;
}>();
const mathBlockVisibilityHandlers = new WeakMap<Element, (visible: boolean) => void>();
const mathBlockVisibilityObserver = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
  for (const entry of entries) mathBlockVisibilityHandlers.get(entry.target)?.(entry.isIntersecting);
}, { rootMargin: '1400px 0px' });

export interface MathBlockCursor {
  pos: number;
  offset: number;
  value: string;
}

export function getActiveMathBlockCursor(view: EditorView): MathBlockCursor | null {
  if (!activeMathBlockEditor || activeMathBlockEditor.view !== view) return null;
  try {
    const pos = activeMathBlockEditor.getPos();
    if (pos == null) return null;
    const input = activeMathBlockEditor.input;
    return {
      pos,
      offset: Math.max(0, Math.min(input.selectionStart ?? input.value.length, input.value.length)),
      value: input.value,
    };
  } catch {
    return null;
  }
}

export function requestMathBlockCursorRestore(view: EditorView, pos: number, offset: number): void {
  pendingMathBlockCursor = { view, pos, offset };
}

/** 只给“刚新建公式块”使用；普通 NodeSelection 不应因为公式为空就自动进入编辑态。 */
export function requestMathBlockAutoEdit(pos: number): void {
  pendingMathBlockAutoEditPos = pos;
}

// 键盘从左侧进入公式时落到源码开头，从右侧进入时落到源码末尾。
// 直接调用对应 NodeView 的内部入口，NodeSelection 从此只表示用户真的选中了整个公式块。
registerBlockKeyboardEntry('math_block', (view, pos, direction) => {
  const entry = [...mathBlockEntries].find((candidate) =>
    candidate.view === view && candidate.getPos() === pos);
  if (!entry) return false;
  entry.enter(direction);
  return true;
});

// 行内公式渲染器：把 LaTeX 渲染进行内元素（displayMode=false）。
export function renderMathInline(el: HTMLElement, latex: string) {
  if (!latex.trim()) {
    el.innerHTML = '<span class="mica-embed-empty">空公式</span>';
    return;
  }
  try {
    katex.render(latex, el, { throwOnError: false, displayMode: false });
  } catch {
    el.textContent = latex;
  }
}

// 行内公式预览卡片渲染器（displayMode=true，展示更大的居中公式）。
export function renderMathPreview(el: HTMLElement, latex: string) {
  if (!latex.trim()) {
    el.innerHTML = '<span class="mica-embed-empty">预览</span>';
    return;
  }
  try {
    katex.render(latex, el, { throwOnError: false, displayMode: true });
  } catch {
    el.textContent = latex;
  }
}

// ===== 块级公式 nodeView =====
export function createMathBlockView() {
  return (node: ProseNode, view: EditorView, getPos: () => number | undefined): NodeView => {
    const dom = document.createElement('div');
    dom.className = 'mica-math mica-math-block';

    const editorCard = document.createElement('div');
    editorCard.className = 'mica-math-editor-card';
    const toolbar = document.createElement('div');
    toolbar.className = 'mica-math-toolbar';
    const toolbarTitle = document.createElement('span');
    toolbarTitle.className = 'mica-math-toolbar-title';
    toolbarTitle.textContent = '公式';
    const copyButton = document.createElement('button');
    copyButton.className = 'mica-math-copy';
    copyButton.type = 'button';
    copyButton.title = '复制整个公式块';
    copyButton.textContent = '复制';
    const actionButton = document.createElement('button');
    actionButton.className = 'mica-math-action';
    actionButton.type = 'button';
    actionButton.title = '编辑公式';
    actionButton.textContent = '编辑';
    toolbar.append(toolbarTitle, copyButton, actionButton);

    const reveal = document.createElement('div');
    reveal.className = 'mica-math-reveal';
    const delimOpen = document.createElement('span');
    delimOpen.className = 'mica-math-delim';
    delimOpen.textContent = '$$';
    const delimClose = document.createElement('span');
    delimClose.className = 'mica-math-delim';
    delimClose.textContent = '$$';
    const input = document.createElement('textarea');
    input.className = 'mica-math-src';
    input.spellcheck = false;
    input.rows = 1;
    input.wrap = 'off';
    const sourceBody = document.createElement('div');
    sourceBody.className = 'mica-math-source-body';
    const sourceGutter = document.createElement('div');
    sourceGutter.className = 'mica-math-source-gutter';
    const lineNumbers = document.createElement('div');
    lineNumbers.className = 'mica-math-line-numbers';
    lineNumbers.setAttribute('aria-hidden', 'true');
    const sourceColumn = document.createElement('div');
    sourceColumn.className = 'mica-math-source-column';
    sourceGutter.append(delimOpen, lineNumbers, delimClose);
    sourceColumn.append(input);
    sourceBody.append(sourceGutter, sourceColumn);
    reveal.append(sourceBody);

    const preview = document.createElement('div');
    preview.className = 'mica-math-preview';

    editorCard.append(toolbar, reveal, preview);
    dom.append(editorCard);

    let current = node;
    let editing = false;
    let copiedResetTimer: ReturnType<typeof setTimeout> | null = null;
    const virtualized = view.state.doc.content.size >= 100_000;
    let nearViewport = !virtualized;
    let releaseTimer = 0;

    const getLatex = (n: ProseNode) => (n.attrs.value as string) ?? '';

    const renderInto = (el: HTMLElement, latex: string, hint: string) => {
      if (!latex.trim()) { el.innerHTML = `<span class="mica-math-empty">${hint}</span>`; return; }
      try { katex.render(latex, el, { throwOnError: false, displayMode: true }); }
      catch { el.textContent = latex; }
    };

    const autoSize = () => {
      const count = Math.max(1, input.value.split('\n').length);
      lineNumbers.textContent = Array.from({ length: count }, (_, index) => String(index + 1)).join('\n');
      input.style.height = 'auto';
      input.style.height = `${input.scrollHeight}px`;
    };

    const applyState = () => {
      if (editing) {
        dom.classList.add('is-active', 'is-editing');
        reveal.style.display = '';
        actionButton.textContent = '完成';
        actionButton.title = '完成编辑';
        preview.style.minHeight = '';
        preview.classList.remove('mica-math-preview-pending');
        renderInto(preview, input.value, '预览');
      } else {
        dom.classList.remove('is-active', 'is-editing');
        reveal.style.display = 'none';
        actionButton.textContent = '编辑';
        actionButton.title = '编辑公式';
        if (nearViewport) {
          preview.style.minHeight = '';
          preview.classList.remove('mica-math-preview-pending');
          renderInto(preview, getLatex(current), '空公式块');
        } else {
          // offsetHeight 是未缩放的布局像素；DOMRect 是屏幕像素，写回 zoom 内会逐次放大占位。
          const height = preview.offsetHeight;
          if (height > 0) preview.style.minHeight = `${height}px`;
          else if (!preview.style.minHeight) preview.style.minHeight = '3em';
          preview.replaceChildren();
          preview.classList.add('mica-math-preview-pending');
        }
      }
    };

    const onVisibility = (visible: boolean) => {
      if (visible) {
        if (releaseTimer) window.clearTimeout(releaseTimer);
        releaseTimer = 0;
        if (!nearViewport) {
          nearViewport = true;
          applyState();
        }
      } else if (!releaseTimer && nearViewport && !editing) {
        releaseTimer = window.setTimeout(() => {
          releaseTimer = 0;
          if (editing || !dom.isConnected) return;
          nearViewport = false;
          applyState();
        }, 1800);
      }
    };
    if (virtualized && mathBlockVisibilityObserver) {
      mathBlockVisibilityHandlers.set(dom, onVisibility);
      mathBlockVisibilityObserver.observe(dom);
    } else {
      nearViewport = true;
    }

    const copyWholeBlock = async () => {
      const latex = editing ? input.value : getLatex(current);
      const markdown = `$$\n${latex}\n$$`;
      try { await writeEditorClipboard(markdown); }
      catch (error) { console.warn('Math copy failed:', error); return; }
      copyButton.textContent = '已复制';
      if (copiedResetTimer) clearTimeout(copiedResetTimer);
      copiedResetTimer = setTimeout(() => { copyButton.textContent = '复制'; }, 1200);
    };

    const writeLatex = (latex: string) => {
      const pos = getPos();
      if (pos == null) return;
      const n = view.state.doc.nodeAt(pos);
      if (!n || n.type !== current.type) return;
      if (getLatex(n) === latex) return;
      view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { value: latex }));
    };

    const takeRequestedCaret = (): number | null => {
      if (!pendingMathBlockCursor || pendingMathBlockCursor.view !== view) return null;
      const pos = getPos();
      if (pos == null || pos !== pendingMathBlockCursor.pos) return null;
      const offset = pendingMathBlockCursor.offset;
      pendingMathBlockCursor = null;
      return offset;
    };

    const openEditor = (requestedCaretOverride?: number) => {
      const requestedCaret = requestedCaretOverride ?? takeRequestedCaret();
      if (editing) {
        if (requestedCaret != null) {
          const at = Math.max(0, Math.min(requestedCaret, input.value.length));
          input.focus({ preventScroll: true });
          input.setSelectionRange(at, at);
        }
        return;
      }
      const pos = getPos();
      if (pos != null) {
        const edge = createBlockEdgeSelection(view.state.doc, pos, 1);
        if (edge) {
          view.dispatch(
            view.state.tr
              .setSelection(edge)
              .setMeta('addToHistory', false),
          );
        }
      }
      editing = true;
      activeMathBlockEditor = { view, getPos, input };
      input.value = getLatex(current);
      applyState();
      autoSize();
      let focusApplied = false;
      const focusInput = () => {
        if (focusApplied || !editing) return;
        focusApplied = true;
        // preventScroll：编辑框获焦时别再把页面滚一段——插入公式块时滚动已由 PM 的 scrollIntoView 负责，
        // 这里的原生 focus 滚动会和它叠加，表现为「组件出来后滚动条又往上跳一段」（用户反馈）。
        input.focus({ preventScroll: true });
        const at = requestedCaret == null
          ? input.value.length
          : Math.max(0, Math.min(requestedCaret, input.value.length));
        input.setSelectionRange(at, at);
      };
      requestAnimationFrame(focusInput);
      setTimeout(focusInput, 60);
    };

    const closeEditor = () => {
      editing = false;
      if (activeMathBlockEditor?.input === input) activeMathBlockEditor = null;
      applyState();
      // 编辑卡片收起会改变下方所有块的视口坐标；PM 选区没变时插件不会收到 update，
      // 必须显式让 fixed 块边缘光标在下一帧重新测量目标块。
      refreshBlockBoundaryVisuals();
    };

    const selectionKeepsEditorOpen = () => {
      const pos = getPos();
      if (pos == null) return false;
      return selectionKeepsBoundaryBlockOpen(view, pos, current.nodeSize);
    };

    const settleEditorAfterSelection = () => {
      afterBlockPointerSelectionSettles(() => {
        if (editing && !selectionKeepsEditorOpen()) closeEditor();
      });
    };
    const stopSelectionWatch = onBlockSelectionChange(() => {
      if (editing) settleEditorAfterSelection();
    });

    const entry = {
      view,
      getPos,
      enter: (direction: -1 | 1) => {
        const value = getLatex(current);
        openEditor(direction > 0 ? 0 : value.length);
      },
    };
    mathBlockEntries.add(entry);

    const finishEditing = (below = false) => {
      const pos = getPos();
      writeLatex(input.value);
      closeEditor();
      if (pos == null) return;
      if (below) {
        const block = view.state.doc.nodeAt(pos);
        const paragraph = view.state.schema.nodes.paragraph;
        if (!block || !paragraph) return;
        const after = pos + block.nodeSize;
        const next = view.state.doc.resolve(after).nodeAfter;
        let tr = view.state.tr;
        if (!(next?.type.name === 'paragraph' && next.content.size === 0)) {
          const inserted = paragraph.createAndFill();
          if (!inserted) return;
          tr = tr.insert(after, inserted);
        }
        tr = tr.setSelection(TextSelection.create(tr.doc, after + 1));
        view.dispatch(tr.scrollIntoView());
        view.focus();
        return;
      }
      const edge = createBlockEdgeSelection(view.state.doc, pos, 1);
      if (!edge) return;
      view.dispatch(view.state.tr.setSelection(edge).setMeta('addToHistory', false));
      view.focus();
    };

    // 退出编辑：先 blur 提交，再落到公式块对应的左/右竖光标；是否创建文本行由公共边界层决定。
    const leaveEditorAtEdge = (dir: -1 | 1) => {
      const pos = getPos();
      writeLatex(input.value);
      if (pos == null) { view.focus(); return; }
      const state = view.state;
      let tr = state.tr;
      const edge = createBlockEdgeSelection(state.doc, pos, dir);
      if (!edge) return;
      tr = tr.setSelection(edge).setMeta('addToHistory', false);
      // 方向键退出不主动滚动；统一由外层编辑器滚动策略处理。
      view.dispatch(tr);
      view.focus();
    };

    preview.addEventListener('mousedown', (event) => {
      if (editing || event.button !== 0) return;
      event.preventDefault();
      openEditor();
    });

    copyButton.addEventListener('mousedown', (event) => event.preventDefault());
    copyButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void copyWholeBlock();
    });
    actionButton.addEventListener('mousedown', (event) => event.preventDefault());
    actionButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (editing) finishEditing();
      else openEditor();
    });
    editorCard.addEventListener('mousedown', (event) => {
      if (editing || event.button !== 0 || event.target !== editorCard) return;
      event.preventDefault();
      openEditor();
    });

    input.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      const pos = getPos();
      if (
        pos == null ||
        view.state.selection.empty ||
        view.state.selection.from > pos ||
        view.state.selection.to < pos + current.nodeSize
      ) return;
      const edge = createBlockEdgeSelection(view.state.doc, pos, 1);
      if (edge) {
        view.dispatch(
          view.state.tr
            .setSelection(edge)
            .setMeta('addToHistory', false),
        );
      }
    });
    input.addEventListener('input', () => {
      autoSize();
      renderInto(preview, input.value, '预览');
    });
    input.addEventListener('blur', () => {
      writeLatex(input.value);
      settleEditorAfterSelection();
    });
    input.addEventListener('keydown', (e: KeyboardEvent) => {
      const collapsed = input.selectionStart === input.selectionEnd;
      const caret = input.selectionStart ?? 0;
      const onFirstLine = input.value.lastIndexOf('\n', caret - 1) === -1;
      const onLastLine = input.value.indexOf('\n', caret) === -1;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        const allSourceSelected =
          input.selectionStart === 0 &&
          input.selectionEnd === input.value.length;
        if (allSourceSelected) {
          e.preventDefault();
          writeLatex(input.value);
          view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)));
          view.focus();
        }
      } else if (e.key === 'Tab') {
        // 公式块是整体语义块，Tab 不改变源码，也不把焦点跳出 WebView。
        e.preventDefault();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finishEditing();
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        finishEditing(true);
      } else if (collapsed && e.key === 'Backspace' && caret === 0) {
        e.preventDefault();
        const pos = getPos();
        if (!input.value && pos != null) {
          writeLatex('');
          requestBoundaryBlockDelete(view, pos, -1);
        }
        else leaveEditorAtEdge(-1);
      } else if (collapsed && e.key === 'Delete' && caret === input.value.length) {
        e.preventDefault();
        const pos = getPos();
        if (!input.value && pos != null) {
          writeLatex('');
          requestBoundaryBlockDelete(view, pos, 1);
        } else leaveEditorAtEdge(1);
      } else if (collapsed && e.key === 'ArrowLeft' && caret === 0) {
        e.preventDefault();
        leaveEditorAtEdge(-1);
      } else if (collapsed && e.key === 'ArrowRight' && caret === input.value.length) {
        e.preventDefault();
        leaveEditorAtEdge(1);
      } else if (collapsed && e.key === 'ArrowUp' && onFirstLine) {
        e.preventDefault();
        leaveEditorAtEdge(-1);
      } else if (collapsed && e.key === 'ArrowDown' && onLastLine) {
        e.preventDefault();
        leaveEditorAtEdge(1);
      }
    });

    applyState();

    return {
      dom,
      stopEvent: (e) => editorCard.contains(e.target as HTMLElement),
      ignoreMutation: () => true,
      // 选中与编辑解耦：方向键和留白点击只选中整块；新建的空公式仍直接进入源码区，
      // 源码/渲染模式往返则按 pendingMathBlockCursor 恢复公式内部光标。
      selectNode: () => {
        dom.classList.add('ProseMirror-selectednode');
        const nativeSelection = window.getSelection();
        if (nativeSelection?.anchorNode && dom.contains(nativeSelection.anchorNode)) nativeSelection.removeAllRanges();
        const pos = getPos();
        const autoEditRequested = pos != null && pendingMathBlockAutoEditPos === pos;
        if (autoEditRequested) pendingMathBlockAutoEditPos = null;
        if (
          pos != null && (
            autoEditRequested ||
            (pendingMathBlockCursor?.view === view && pendingMathBlockCursor.pos === pos)
          )
        ) queueMicrotask(() => {
          if (!view.isDestroyed && dom.isConnected && getPos() === pos &&
              view.state.selection instanceof NodeSelection && view.state.selection.from === pos) openEditor();
        });
      },
      deselectNode: () => {
        dom.classList.remove('ProseMirror-selectednode');
        if (editing) settleEditorAfterSelection();
      },
      update: (updated: ProseNode) => {
        if (updated.type !== current.type) return false;
        const changed = getLatex(updated) !== getLatex(current);
        current = updated;
        // 仅选区装饰变化不重建 KaTeX DOM，避免正在退出块选区的原生锚点失效。
        if (!changed) return true;
        if (editing) {
          renderInto(preview, input.value, '预览');
          autoSize();
        }
        else applyState();
        return true;
      },
      destroy: () => {
        stopSelectionWatch();
        if (releaseTimer) window.clearTimeout(releaseTimer);
        mathBlockVisibilityObserver?.unobserve(dom);
        mathBlockVisibilityHandlers.delete(dom);
        if (copiedResetTimer) clearTimeout(copiedResetTimer);
        if (activeMathBlockEditor?.input === input) activeMathBlockEditor = null;
        if (pendingMathBlockCursor?.view === view) pendingMathBlockCursor = null;
        mathBlockEntries.delete(entry);
        editorCard.remove();
      },
    };
  };
}
