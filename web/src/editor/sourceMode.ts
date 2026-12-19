// 源代码模式编辑器（CodeMirror 6）——替换原来的纯 <textarea>。
//
// 为什么换：纯 textarea 既没法显示行号、也没语法高亮，且在整体缩放（body.style.zoom）下
// 会和外层一起出两个滚动条。CodeMirror 行号 / Markdown 语法高亮都是标配，且能与 WYSIWYG
// 一样「随内容增高、由页面(body)统一滚动」——故不给它内部滚动条（auto-height + scroller
// overflow:visible），根治源码模式 160% 缩放下的双滚动条问题。
//
// 配色全走 CSS 变量（--mica-* / --cm-*），跟随 body.dark 自动明暗，无需重建实例。
import {
  Decoration,
  EditorView,
  ViewPlugin,
  lineNumbers,
  highlightActiveLineGutter,
  keymap,
  drawSelection,
} from '@codemirror/view';
import { Compartment, EditorState, Prec, Transaction } from '@codemirror/state';
import {
  defaultKeymap,
  history, undoDepth, redoDepth, undo as sourceUndo, redo as sourceRedo,
  deleteCharBackward,
  indentLess,
  indentMore,
  insertTab,
  insertNewlineAndIndent,
} from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { sourceHighlight, sourceTheme } from './sourceAppearance';
import { getInlineSourceStyleSpans } from './inlineSource';
import { refreshDocumentTools } from './documentTools';

const compositionFlushers = new WeakMap<EditorView, () => void>();
const historyCompartments = new WeakMap<EditorView, Compartment>();
export function flushSourceComposition(view: EditorView): void {
  compositionFlushers.get(view)?.();
}
export function runLocalSourceHistory(view: EditorView, redo: boolean): boolean {
  flushSourceComposition(view);
  return (redo ? sourceRedo : sourceUndo)(view);
}
export function hasLocalSourceHistory(view: EditorView): boolean {
  return undoDepth(view.state) > 0 || redoDepth(view.state) > 0;
}
export function resetSourceHistory(view: EditorView): void {
  const compartment = historyCompartments.get(view);
  if (!compartment) return;
  view.dispatch({ effects: compartment.reconfigure([]), userEvent: 'mica.sync' });
  view.dispatch({ effects: compartment.reconfigure(history()), userEvent: 'mica.sync' });
}

// Markdown token → 颜色/字号（CSS 变量驱动，明暗自动）。标题用 Windows 强调色（对标 Typora）。
// tag 名以 @lezer/markdown 的 styleTags 为准：标题正文 heading1~6、标记符（#/>/*/`/[] 等定界符）
// 统一是 processingInstruction（弱化为次要色，让正文更突出）。
// 标题【放大字号】体现大小对比（对标 Typora，用户要的）——行高变化导致的行号对齐问题，
// 由 CSS 把 gutter 行号【垂直居中】解决（见 sourceTheme 的 .cm-lineNumbers gutterElement）。


// 稀疏模式显示首行、当前行和整十行；完整模式显示每一条源码逻辑行。
// 独立 Compartment 热切换行号，不重建编辑器、不替换正文或清除撤销历史。
export type SourceLineNumberMode = 'sparse' | 'all';
const lineNumberCompartments = new WeakMap<EditorView, Compartment>();
function sourceLineNumbers(mode: SourceLineNumberMode) {
  return lineNumbers({
    formatNumber: (lineNo, state) => {
      const active = state.doc.lineAt(state.selection.main.head).number;
      return mode === 'all' || lineNo === active || lineNo === 1 || lineNo % 10 === 0 ? String(lineNo) : '';
    },
  });
}

export function setSourceLineNumberMode(view: EditorView, mode: SourceLineNumberMode): void {
  const compartment = lineNumberCompartments.get(view);
  if (compartment) view.dispatch({ effects: compartment.reconfigure(sourceLineNumbers(mode)) });
}

function isCodeSyntax(state: EditorState, at: number): boolean {
  let node: ReturnType<typeof syntaxTree>['topNode'] | null = syntaxTree(state).resolveInner(at, 1);
  while (node) {
    if (/Code/.test(node.name)) return true;
    node = node.parent;
  }
  return false;
}

function buildInlineSourceDecorations(view: EditorView) {
  const ranges: { from: number; to: number; value: Decoration }[] = [];
  const visited = new Set<string>();
  for (const visible of view.visibleRanges) {
    const firstLine = view.state.doc.lineAt(visible.from);
    const lastLine = view.state.doc.lineAt(visible.to);
    const from = firstLine.from;
    const to = lastLine.to;
    const key = `${from}:${to}`;
    if (visited.has(key)) continue;
    visited.add(key);
    const text = view.state.doc.sliceString(from, to);
    for (const span of getInlineSourceStyleSpans(text)) {
      const spanFrom = from + span.from;
      const spanTo = from + span.to;
      if (spanFrom >= spanTo || isCodeSyntax(view.state, spanFrom)) continue;
      ranges.push({
        from: spanFrom,
        to: spanTo,
        value: Decoration.mark({ class: `mica-source-${span.kind}` }),
      });
    }
    for (let i = 0; i < text.length; i++) {
      if (text.charAt(i) !== '*' && text.charAt(i) !== '_' && text.charAt(i) !== '~') continue;
      const at = from + i;
      if (isCodeSyntax(view.state, at)) continue;
      ranges.push({
        from: at,
        to: at + 1,
        value: Decoration.mark({ class: 'mica-source-format-marker' }),
      });
    }
    const task = /^(\s*[-+*]\s+)(\[[ xX]\])(?=\s|$)/.exec(text);
    if (task) {
      const markerFrom = from + task[1].length;
      ranges.push({
        from: markerFrom,
        to: markerFrom + task[2].length,
        value: Decoration.mark({ class: 'mica-source-task-marker' }),
      });
    }
  }
  return Decoration.set(ranges, true);
}

const micaInlineSourceHighlight = ViewPlugin.fromClass(class {
  decorations;

  constructor(view: EditorView) {
    this.decorations = buildInlineSourceDecorations(view);
  }

  update(update: {
    docChanged: boolean;
    selectionSet: boolean;
    viewportChanged: boolean;
    view: EditorView;
  }) {
    if (update.docChanged || update.viewportChanged) {
      this.decorations = buildInlineSourceDecorations(update.view);
    }
  }
}, {
  decorations: (plugin) => plugin.decorations,
});

// 任务列表统一为紧凑形态和 `- [ ]` 标记。只接管“有正文的任务项”；空任务项再次回车
// 仍交给 CodeMirror 官方 Markdown 命令退出列表，普通列表等也继续使用官方行为。
function continueTightTaskList(view: EditorView): boolean {
  const { state } = view;
  if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
  const pos = state.selection.main.head;
  const line = state.doc.lineAt(pos);
  const before = line.text.slice(0, pos - line.from);
  const match = /^(\s*)[-+*]\s+\[[ xX]\]\s+(.*)$/.exec(before);
  if (!match) return false;
  const body = match[2] + line.text.slice(pos - line.from);
  if (!body.trim()) return false;

  const insert = `${state.lineBreak}${match[1]}- [ ] `;
  view.dispatch({
    changes: { from: pos, insert },
    selection: { anchor: pos + insert.length },
    userEvent: 'input.type',
  });
  return true;
}

const MARKDOWN_LIST_LINE = /^[ \t]*(?:[-+*]|\d+[.)])[ \t]+/;

function selectionContainsOnlyListLines(state: EditorState): boolean {
  let found = false;
  for (const range of state.selection.ranges) {
    const fromLine = state.doc.lineAt(range.from);
    // 选区恰好结束在下一行行首时，不应把未选中的下一行纳入判定。
    const inclusiveTo = range.to > range.from && range.to === state.doc.lineAt(range.to).from
      ? range.to - 1
      : range.to;
    const toLine = state.doc.lineAt(inclusiveTo);
    for (let lineNo = fromLine.number; lineNo <= toLine.number; lineNo++) {
      const text = state.doc.line(lineNo).text;
      if (!text.trim()) continue;
      if (!MARKDOWN_LIST_LINE.test(text)) return false;
      found = true;
    }
  }
  return found;
}

function selectionInsideCode(state: EditorState): boolean {
  return state.selection.ranges.every((range) =>
    isCodeSyntax(state, range.from) && isCodeSyntax(state, range.to),
  );
}

// 源码模式也只保留“结构 Tab”：列表行升降层级，代码块源码仍可输入/反缩进。
// 正文、标题和引用只消费按键，不再插入真实 Tab，也不会把整行 Markdown 标记一起右移。
function handleSourceTab(view: EditorView, shift: boolean): boolean {
  if (selectionContainsOnlyListLines(view.state)) {
    (shift ? indentLess : indentMore)(view);
    return true;
  }
  if (selectionInsideCode(view.state)) {
    (shift ? indentLess : insertTab)(view);
    return true;
  }
  return true;
}

// 布局/光标/选区主题；色值走 CSS 变量。不设固定高度、scroller overflow:visible →
// 编辑器随内容增高、由页面(body)统一滚动（与 WYSIWYG 一致，避免双滚动条）。

export interface SourceCallbacks {
  onChange: (doc: string, editOffset: number, previous: string, change?: { from: number; to: number; insert: string }) => void;
  onInsert: (view: EditorView) => void;
  onUndo: () => boolean;
  onRedo: () => boolean;
  onCommand: (command: string) => boolean;
  onCompositionStart: (event: Event) => void;
  onCompositionEnd: (event: Event) => void;
  onSelectionChange: () => void;
}

// 创建源码模式 CodeMirror 实例。parent 是 .mica-source 容器；doc 为初始 Markdown。
export function createSourceView(parent: HTMLElement, doc: string, cb: SourceCallbacks, lineNumberMode: SourceLineNumberMode = 'sparse'): EditorView {
  const lineNumberCompartment = new Compartment();
  const historyCompartment = new Compartment();
  let composing = false;
  let compositionBase: string | null = null;
  const flushComposition = () => {
    if (compositionBase === null) return;
    const previous = compositionBase;
    compositionBase = null;
    const current = view.state.doc.toString();
    if (previous === current) return;
    let from = 0;
    while (from < previous.length && from < current.length && previous[from] === current[from]) from++;
    let to = previous.length, end = current.length;
    while (to > from && end > from && previous[to - 1] === current[end - 1]) { to--; end--; }
    cb.onChange(current, view.state.selection.main.head, previous, { from, to, insert: current.slice(from, end) });
  };
  const updateListener = EditorView.updateListener.of((u) => {
    if (u.selectionSet || u.docChanged) refreshDocumentTools();
    if (u.selectionSet && !u.transactions.some((transaction) => transaction.isUserEvent('mica.sync')))
      cb.onSelectionChange();
    if (!u.docChanged) return;
    // 切换模式/文件时的整篇替换不是用户输入，不能触发保存或任何追光标滚动。
    if (u.transactions.some((transaction) => transaction.isUserEvent('mica.sync'))) return;
    // 候选串先由 CM 呈现，组合提交时才进入共享 PM 历史；不能每次候选变化都同步解析全文。
    if (composing) {
      compositionBase ??= u.startState.doc.toString();
      return;
    }
    const changes: Array<{ from: number; to: number; insert: string }> = [];
    u.changes.iterChanges((from, to, _fromB, _toB, inserted) => changes.push({ from, to, insert: inserted.toString() }));
    cb.onChange(u.state.doc.toString(), u.state.selection.main.head, u.startState.doc.toString(), changes.length === 1 ? changes[0] : undefined);
    // 普通输入、Enter、粘贴会让文档不缩短；删除仍使用 CodeMirror 默认最小可见策略，不触发舒适区补滚。
    if (u.transactions.some((transaction) => transaction.isUserEvent('input')) &&
        u.state.doc.length >= u.startState.doc.length) cb.onInsert(u.view);
  });
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        // 只供文件里已有的 Tab 与代码块内部显示；普通文本键位不再创建 Tab。
        EditorState.tabSize.of(4),
        lineNumberCompartment.of(sourceLineNumbers(lineNumberMode)),
        highlightActiveLineGutter(),
        drawSelection(),
        // 源码编辑阶段在 CM 内即时撤销；切回渲染时作为一个检查点提交 PM。
        historyCompartment.of(history()),
        Prec.highest(keymap.of([
          { key: 'Mod-z', run: () => cb.onUndo() },
          { key: 'Mod-y', run: () => cb.onRedo() },
          { key: 'Shift-Mod-z', run: () => cb.onRedo() },
          // 复用菜单命令入口，由源码事务修改标记；不把命令送给隐藏的 PM 视图。
          ...Object.entries({
            'Mod-b': 'bold', 'Mod-i': 'italic', 'Mod-k': 'link',
            'Mod-1': 'heading1', 'Mod-2': 'heading2', 'Mod-3': 'heading3',
            'Mod-4': 'heading4', 'Mod-5': 'heading5', 'Mod-6': 'heading6', 'Mod-0': 'paragraph',
            'Mod-Shift-q': 'blockquote', 'Mod-Shift-k': 'codeBlock', 'Mod-Shift-m': 'mathBlock',
            'Mod-Shift-[': 'orderedList', 'Mod-Shift-{': 'orderedList',
            'Mod-Shift-]': 'bulletList', 'Mod-Shift-}': 'bulletList', 'Mod-Shift-x': 'taskList',
            'Mod-Shift-d': 'insertDetails', 'Mod-Shift-h': 'hr', 'Mod-Shift-t': 'insertTable',
            'Mod-Shift-`': 'inlineCode', 'Mod-Shift-~': 'inlineCode',
            'Mod-Shift-$': 'mathInline', 'Mod-Shift-4': 'mathInline',
          }).map(([key, command]) => ({ key, run: () => cb.onCommand(command) })),
          // 源码模式必须逐字符删除，不能让 Markdown 结构命令把 - [x] 当成一个整体。
          { key: 'Backspace', run: deleteCharBackward },
          { key: 'Enter', run: continueTightTaskList },
          // 源码视图没有语义块上下文，两个修饰键都退化为普通换行，避免按键被吞。
          { key: 'Mod-Enter', run: insertNewlineAndIndent },
          { key: 'Shift-Enter', run: insertNewlineAndIndent },
          { key: 'Tab', run: (view) => handleSourceTab(view, false), shift: (view) => handleSourceTab(view, true) },
        ])),
        keymap.of(defaultKeymap),
        markdown({ base: markdownLanguage }), // GFM 基（含任务列表/删除线/表格语法）
        syntaxHighlighting(sourceHighlight),
        micaInlineSourceHighlight,
        EditorView.lineWrapping, // 软换行，长行不出横向滚动条（对标 Typora）
        // CodeMirror 的鼠标选区事务会自带 scrollIntoView。外层页面统一滚动且 body 使用
        // CSS zoom 时，它的默认父级滚动判断可能把本来已可见的点击位置再向下推。
        // 已在 WebView 视口内就明确视为处理完毕；键盘移到屏幕外时仍交回默认滚动。
        EditorView.scrollHandler.of((editorView, range) => {
          const rect = editorView.coordsAtPos(range.head);
          return !!rect && rect.top >= 12 && rect.bottom <= window.innerHeight - 12;
        }),
        sourceTheme,
        ViewPlugin.fromClass(class {
          private observer: ResizeObserver;
          constructor(editorView: EditorView) {
            // 外层页面负责滚动，容器尺寸变化也必须通知 CM 重新测量虚拟行。
            this.observer = new ResizeObserver(() => editorView.requestMeasure());
            this.observer.observe(parent);
          }
          destroy() { this.observer.disconnect(); }
        }),
        updateListener,
      ],
    }),
  });
  // IME 统计：组合输入期间冻结字数（与 WYSIWYG 共用 onCompositionStart/End）。
  compositionFlushers.set(view, () => {
    if (!view.hasFocus) composing = false;
    flushComposition();
  });
  historyCompartments.set(view, historyCompartment);
  view.contentDOM.addEventListener('compositionstart', (event) => {
    composing = true;
    cb.onCompositionStart(event);
  }, true);
  view.contentDOM.addEventListener('compositionend', (event) => {
    composing = false;
    cb.onCompositionEnd(event);
    flushComposition();
  }, true);
  view.contentDOM.addEventListener('blur', (event) => {
    if (!composing) return;
    composing = false;
    cb.onCompositionEnd(event);
    flushComposition();
  });
  lineNumberCompartments.set(view, lineNumberCompartment);
  return view;
}

export function getSourceDoc(view: EditorView): string {
  return view.state.doc.toString();
}

// 同步源码内容时只替换真正变化的区间。整篇 replace 会让 CodeMirror 重建全部虚拟行，
// 浏览器随即重算页面滚动锚点，表现为源码撤销后当前行跳到视口顶部甚至离开视口。
// selectionAnchor 与内容变化放在同一事务里，避免先映射到临时位置、再发第二笔选区事务。
export function setSourceDoc(view: EditorView, doc: string, selectionAnchor?: number): void {
  const current = view.state.doc.toString();
  const anchor = selectionAnchor == null ? undefined : Math.max(0, Math.min(selectionAnchor, doc.length));
  if (current === doc) {
    if (anchor != null && view.state.selection.main.head !== anchor) {
      view.dispatch({ selection: { anchor }, userEvent: 'mica.sync' });
    }
    return;
  }

  let from = 0;
  const shared = Math.min(current.length, doc.length);
  while (from < shared && current.charCodeAt(from) === doc.charCodeAt(from)) from++;

  let oldTo = current.length;
  let newTo = doc.length;
  while (oldTo > from && newTo > from &&
         current.charCodeAt(oldTo - 1) === doc.charCodeAt(newTo - 1)) {
    oldTo--;
    newTo--;
  }

  view.dispatch({
    changes: { from, to: oldTo, insert: doc.slice(from, newTo) },
    selection: anchor == null ? undefined : { anchor },
    userEvent: 'mica.sync',
    // 模式同步不是用户输入；否则 Ctrl+Z 会先撤销同步事务，看起来像源码/渲染各有一份文档。
    annotations: Transaction.addToHistory.of(false),
  });
}
