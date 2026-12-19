// 源码与只读比较共用的呈现规则。
import { EditorView } from '@codemirror/view';
import { HighlightStyle } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
export const sourceHighlight = HighlightStyle.define([
  { tag: t.heading1, color: 'var(--mica-accent)', fontWeight: '700', fontSize: '1.45em' },
  { tag: t.heading2, color: 'var(--mica-accent)', fontWeight: '700', fontSize: '1.3em' },
  { tag: t.heading3, color: 'var(--mica-accent)', fontWeight: '700', fontSize: '1.15em' },
  { tag: t.heading4, color: 'var(--mica-accent)', fontWeight: '700', fontSize: '1.08em' },
  { tag: [t.heading5, t.heading6], color: 'var(--mica-accent)', fontWeight: '700' },
  { tag: t.strong, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: [t.link, t.url], color: 'var(--mica-accent)', textDecoration: 'underline' },
  { tag: t.monospace, color: 'var(--cm-string)', fontFamily: 'var(--mica-font-mono)' },
  { tag: t.quote, color: 'var(--mica-fg-muted)', fontStyle: 'italic' },
  // 列表【不上强调色】（用户反馈：太多）。`-`/`*`/`1.` 等列表标记本就是 processingInstruction → 走次要色。
  { tag: t.contentSeparator, color: 'var(--mica-fg-muted)' },
  // 标记符 / 链接标签：弱化为次要色。
  { tag: [t.processingInstruction, t.labelName], color: 'var(--mica-fg-muted)' },
  { tag: t.comment, color: 'var(--cm-comment)', fontStyle: 'italic' },
]);
export const sourceTheme = EditorView.theme({
  '&': {
    backgroundColor: 'transparent',
    color: 'var(--mica-fg)',
    fontSize: 'var(--mica-font-size)',
  },
  '.cm-scroller': {
    // 源码正文与渲染正文使用同一设置字体；只有代码 token 由高亮规则切回等宽字体。
    // 旧值固定 Cascadia/Consolas，中文缺字时 Chromium 会回退到宋体。
    fontFamily: 'var(--mica-font-body)',
    lineHeight: '1.7',
    // 纵向不自带滚动条（由页面 body 滚——避免 body.zoom 下双滚动条）；
    // 横向 clip：消除「行号 gutter 横向粘连重合到文字上」——根因是页面横向溢出 +
    // sticky gutter，clip 掉横向溢出即可（lineWrapping 已软换行，正常内容不会真溢出）。
    overflowX: 'clip',
    overflowY: 'visible',
  },
  // 文本列与 WYSIWYG 同宽居中（切换源码模式不横移）；行号 gutter 在最左、不进居中列。
  // min-height 让正文下方空白处点击也能聚焦（与 .milkdown .editor 一致）。
  '.cm-content': {
    boxSizing: 'border-box',
    // CodeMirror 按 content 的边界绘制跨行选区；左右留白放在外边距，避免选区铺满页面。
    marginInline: 'max(48px, calc((100% - var(--mica-editor-width)) / 2))',
    minWidth: '0',
    padding: '24px 0',
    paddingBottom: 'calc(24px + var(--mica-editor-runway, 0px))',
    minHeight: '100vh',
    caretColor: 'var(--mica-fg)',
    overflowWrap: 'anywhere',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-gutters': { backgroundColor: 'transparent', border: 'none', color: 'var(--mica-fg-muted)' },
  // 行号【垂直居中】到所在行——标题行更高时数字仍与文字对齐（不会顶对齐跑到上面）。
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 6px 0 14px',
    minWidth: '32px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
  },
  // 当前行号高亮成强调色（不加整行背景，对标 Typora 源码模式的克制风格）。
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--mica-accent)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--mica-fg)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'rgba(120, 120, 120, 0.3)' },
  '.mica-source-strong': { fontWeight: '700' },
  '.mica-source-emphasis': { fontStyle: 'italic' },
  '.mica-source-strikethrough': { textDecoration: 'line-through' },
  // Markdown 定界符本身保持统一字形和基线；语义样式只作用于内容。
  '.mica-source-format-marker, .mica-source-format-marker *': {
    fontStyle: 'normal !important',
    fontWeight: '400 !important',
    // Cascadia Code 会把 `***`、`~~` 等运算符串替换成上下错落的上下文字形。
    // Markdown 定界符需要逐字符保持同一基线，因此只在这些字符上关闭连字。
    fontVariantLigatures: 'none !important',
    fontFeatureSettings: '"liga" 0, "calt" 0 !important',
  },
  // 空任务行末的 `[x]` 会被 Lezer 暂时识别为链接标签；任务标记应始终使用普通正文色。
  '.mica-source-task-marker, .mica-source-task-marker *': {
    color: 'var(--mica-fg) !important',
    fontStyle: 'normal !important',
    fontWeight: '400 !important',
  },
});