// CodeMirror 6 代码块配置（供 @milkdown/components 的 codeBlockComponent 使用）。
//
// 关键设计——语法配色用「CSS 变量」驱动：
// 代码块里的 CodeMirror 实例由组件按需创建/销毁、且【不随明暗主题重建】，所以不能用
// oneDark 之类的静态主题（切主题时无法热更新）。改为把每个 token 的颜色写成 var(--cm-*)，
// 真正的色值在 styles/editor.css 的 :root / body.dark 里定义，跟随 body.dark 经 CSS 级联
// 自动明暗切换，无需重建编辑器。想改配色就去 editor.css 调那批 --cm-* 变量。
import { EditorView, lineNumbers, highlightActiveLine, highlightActiveLineGutter, keymap } from '@codemirror/view';
import {
  history,
  defaultKeymap,
  historyKeymap,
  indentWithTab,
  insertNewlineAndIndent,
} from '@codemirror/commands';
import { bracketMatching, indentOnInput, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { Prec } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import type { EditorView as PmEditorView } from '@milkdown/prose/view';
import { AllSelection, TextSelection } from '@milkdown/prose/state';
import { requestBoundaryBlockDelete, setBlockEdgeSelection } from './core/blockBoundary';

function codeBlockPos(view: PmEditorView, cm: EditorView): number | null {
  let found: number | null = null;
  view.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'code_block') return true;
    const raw = view.nodeDOM(pos);
    const dom = raw instanceof HTMLElement ? raw : raw?.parentElement;
    if (dom?.contains(cm.dom)) found = pos;
    return false;
  });
  return found;
}

// CodeMirror 内部光标抵达首/末边界后，统一退到语义块左/右侧竖光标。
// 不再由代码块自己插空段；用户继续输入或按 Enter 时，公共块边界层才物化真实文本行。
function escapeToBlockEdge(
  cm: EditorView,
  getProseView: () => PmEditorView | null,
  direction: -1 | 1,
  unit: 'line' | 'char',
  deleteEmpty = false,
): boolean {
  const main = cm.state.selection.main;
  if (!main.empty) return false;
  const atEdge = direction < 0
    ? unit === 'line'
      ? cm.moveVertically(main, false).eq(main)
      : main.head === 0
    : unit === 'line'
      ? cm.moveVertically(main, true).eq(main)
      : main.head === cm.state.doc.length;
  if (!atEdge) return false;
  const view = getProseView();
  if (!view) return false;
  const pos = codeBlockPos(view, cm);
  if (
    pos != null &&
    direction < 0 &&
    unit === 'char' &&
    deleteEmpty &&
    cm.state.doc.length === 0
  ) {
    return requestBoundaryBlockDelete(view, pos, -1);
  }
  // 方向键只负责选区迁移。滚动统一交给编辑器的 scroll policy，避免 CM 与 PM
  // 同时 scrollIntoView 导致块附近视口逐次下移。
  return pos != null && setBlockEdgeSelection(view, pos, direction, false);
}

function blockEdgeEscapeKeymap(getProseView: () => PmEditorView | null): Extension {
  return Prec.highest(
    keymap.of([
      {
        key: 'Mod-a',
        run: (cm) => {
          const main = cm.state.selection.main;
          const allCodeSelected =
            cm.state.selection.ranges.length === 1 &&
            main.from === 0 &&
            main.to === cm.state.doc.length;
          if (!allCodeSelected) {
            cm.dispatch({ selection: { anchor: 0, head: cm.state.doc.length } });
            return true;
          }
          const view = getProseView();
          if (!view) return true;
          view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)));
          view.focus();
          return true;
        },
      },
      {
        key: 'Mod-Enter',
        run: (cm) => {
          const view = getProseView();
          if (!view) return false;
          const pos = codeBlockPos(view, cm);
          const block = pos == null ? null : view.state.doc.nodeAt(pos);
          const paragraph = view.state.schema.nodes.paragraph;
          if (pos == null || block?.type.name !== 'code_block' || !paragraph) return false;
          const after = pos + block.nodeSize;
          const next = view.state.doc.resolve(after).nodeAfter;
          let tr = view.state.tr;
          if (!(next?.type.name === 'paragraph' && next.content.size === 0)) {
            const inserted = paragraph.createAndFill();
            if (!inserted) return false;
            tr = tr.insert(after, inserted);
          }
          tr = tr.setSelection(TextSelection.create(tr.doc, after + 1));
          view.dispatch(tr.scrollIntoView());
          view.focus();
          return true;
        },
      },
      { key: 'Shift-Enter', run: insertNewlineAndIndent },
      {
        key: 'Escape',
        run: (cm) => {
          const view = getProseView();
          if (!view) return false;
          const pos = codeBlockPos(view, cm);
          return pos != null && setBlockEdgeSelection(view, pos, 1, false);
        },
      },
      { key: 'ArrowUp', run: (cm) => escapeToBlockEdge(cm, getProseView, -1, 'line') },
      { key: 'ArrowLeft', run: (cm) => escapeToBlockEdge(cm, getProseView, -1, 'char') },
      { key: 'ArrowDown', run: (cm) => escapeToBlockEdge(cm, getProseView, 1, 'line') },
      { key: 'ArrowRight', run: (cm) => escapeToBlockEdge(cm, getProseView, 1, 'char') },
      { key: 'Backspace', run: (cm) => escapeToBlockEdge(cm, getProseView, -1, 'char', true) },
      { key: 'Delete', run: (cm) => escapeToBlockEdge(cm, getProseView, 1, 'char') },
    ]),
  );
}

// token → CSS 变量。颜色值见 editor.css 的 --cm-* 定义。
const micaHighlight = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.controlKeyword, t.operatorKeyword, t.moduleKeyword], color: 'var(--cm-keyword)' },
  { tag: [t.string, t.special(t.string), t.regexp, t.character], color: 'var(--cm-string)' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: 'var(--cm-comment)', fontStyle: 'italic' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'var(--cm-number)' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: 'var(--cm-function)' },
  { tag: [t.typeName, t.className, t.namespace], color: 'var(--cm-type)' },
  { tag: [t.propertyName, t.attributeName], color: 'var(--cm-property)' },
  { tag: [t.tagName, t.angleBracket], color: 'var(--cm-tag)' },
  { tag: [t.definition(t.variableName), t.definition(t.propertyName)], color: 'var(--cm-def)' },
  { tag: [t.meta, t.documentMeta, t.annotation, t.processingInstruction], color: 'var(--cm-meta)' },
  { tag: [t.operator, t.punctuation, t.separator, t.bracket, t.derefOperator], color: 'var(--cm-punct)' },
  { tag: [t.link, t.url], color: 'var(--cm-keyword)', textDecoration: 'underline' },
  { tag: t.strong, fontWeight: 'bold' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: t.invalid, color: 'var(--cm-invalid)' },
]);

// 仅做布局/光标/选区，背景透明融进代码块卡片；色值同样走 CSS 变量。
const micaCmTheme = EditorView.theme({
  '&': { backgroundColor: 'transparent', color: 'var(--cm-fg)' },
  '.cm-scroller': { fontFamily: 'var(--mica-font-mono)', fontSize: '13px', lineHeight: '1.6' },
  '.cm-content': { padding: '6px 0', caretColor: 'var(--cm-fg)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-gutters': { backgroundColor: 'var(--mica-codeblock-bg)', border: 'none', color: 'var(--mica-fg-muted)', zIndex: '3' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 4px', minWidth: '20px' },
  '.cm-activeLine': { backgroundColor: 'rgba(128,128,128,0.07)' },
  '.cm-activeLineGutter': { backgroundColor: 'rgba(128,128,128,0.07)' },
  // 失焦时不要再高亮「当前行」，否则光标移出代码块后仍残留一条阴影（用户反馈）
  '&:not(.cm-focused) .cm-activeLine': { backgroundColor: 'transparent' },
  '&:not(.cm-focused) .cm-activeLineGutter': { backgroundColor: 'transparent' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--cm-fg)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'rgba(120,120,120,0.3)' },
  '&:not(.cm-focused) .cm-selectionBackground': { backgroundColor: 'transparent' },
  '&:not(.cm-focused) .cm-content ::selection': { backgroundColor: 'transparent' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: 'rgba(120,120,120,0.25)', outline: 'none' },
});

// 叠加在组件内置扩展（readOnly/drawSelection/语言加载）之上。
// 不重复 drawSelection；边界键位使用 Prec.highest，必须先于组件自己的退出逻辑执行。
// 行号是否显示由设置控制（editor.config → showLineNumbers）；因 CodeMirror 实例由组件
// 管理、不随配置热重建，切换该项需重建编辑器（createEditor 里改设置时会重载当前文档）。
export function buildCodeMirrorExtensions(
  showLineNumbers: boolean,
  getProseView: () => PmEditorView | null,
): Extension[] {
  return [
    blockEdgeEscapeKeymap(getProseView),
    ...(showLineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : []),
    highlightActiveLine(),
    history(),
    bracketMatching(),
    indentOnInput(),
    keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
    syntaxHighlighting(micaHighlight),
    micaCmTheme,
  ];
}

// 代码块工具栏图标（语言选择展开箭头 / 复制 / 搜索 / 清除）。
// 组件用 DOMPurify.sanitize 后 innerHTML 渲染，故可直接传 SVG；用 currentColor 跟随文字色。
const svg = (path: string) =>
  `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;

export const codeBlockIcons = {
  expandIcon: svg('<path d="M4 6l4 4 4-4"/>'),
  copyIcon: svg('<rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.2"/><path d="M10.5 5.5V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v5.5a1 1 0 0 0 1 1h1.5"/>'),
  searchIcon: svg('<circle cx="7" cy="7" r="4"/><path d="M13 13l-3-3"/>'),
  clearSearchIcon: svg('<path d="M4 4l8 8M12 4l-8 8"/>'),
};
