import { colorOpening } from './inlineColors';
// 通用 HTML 支持（对标 Typora）：让笔记里手写的 HTML 真正「渲染」而非显示成转义原码。
//
// 背景：Milkdown 自带的 html 节点（commonmark）只把 HTML 当**纯文本**显示（escape 后 textContent），
// 所以 `<p align="center">` 这类只会看到原码。本模块用一个块节点和一类行内源码 mark 接管剩余 HTML：
//   · mica_html_block —— 块级 HTML（块 atom），NodeView 渲染 sanitize 后的 HTML。
//   · mica_html_inline_source —— 行内 HTML 的定界符与内容都是 PM 真实文本，decoration 只负责预览。
//
// 块级编辑仍用原地 CodeMirror；行内编辑直接使用 ProseMirror 原生光标、选区、删除和撤销。
//
// 安全：这是单人本地笔记、渲染的是用户自己写的内容，但仍做**聚焦 sanitize**——剥掉 <script>/<style>/<iframe>
// 等危险标签、on* 事件属性、javascript: URL（编辑器跑在 https://editor.mica.local 源、带 IPC 桥，防脚本逃逸）。
// 不引入 DOMPurify（避免新依赖 + 代码分割 chunk 的双构建问题；后续要更硬可再换）。
//
// remark 顺序：本模块的 micaHtmlRemark **必须在** 图片/表格/图册 remark 之后注册——那三个先把各自的
// HTML（<img>/<table>/<div data-mica-gallery>）retype 成专用类型，剩下 type==='html' 的才是「通用 HTML」。
import { $nodeSchema, $prose, $remark } from '@milkdown/utils';
import type { Node as ProseNode } from '@milkdown/prose/model';
import type { EditorView } from '@milkdown/prose/view';
import { AllSelection, NodeSelection, Plugin, Selection, TextSelection } from '@milkdown/prose/state';
import {
  afterBlockPointerSelectionSettles,
  createBlockEdgeSelection,
  onBlockSelectionChange,
  refreshBlockBoundaryVisuals,
  registerBlockKeyboardEntry,
  requestBoundaryBlockDelete,
  selectionKeepsBoundaryBlockOpen,
} from './core/blockBoundary';
import type { BlockEdgeSide } from './core/blockBoundary';
import { InputRule } from '@milkdown/prose/inputrules';
import { EditorView as CmView, keymap, drawSelection } from '@codemirror/view';
import { EditorState as CmState } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, insertNewlineAndIndent } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';

// ===== sanitize：剥离危险标签/属性 =====
// 整块/整段 HTML 危险标签（连同内容移除）。<style> 一并禁（可污染全应用样式）。
const BLOCKED_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'link', 'meta', 'base',
  'form', 'input', 'button', 'textarea', 'select', 'option', 'noscript',
]);

// 渲染前 sanitize：用 <template> 离屏解析，遍历元素剥危险标签 + on* 事件 + javascript: URL。
export function sanitizeHtml(raw: string): string {
  const tpl = document.createElement('template');
  tpl.innerHTML = raw;
  const els = Array.from(tpl.content.querySelectorAll('*'));
  for (const el of els) {
    const tag = el.tagName.toLowerCase();
    if (BLOCKED_TAGS.has(tag)) {
      el.remove();
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value;
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name); // 事件处理器一律剥
      } else if ((name === 'href' || name === 'src' || name === 'xlink:href') && /^\s*javascript:/i.test(val)) {
        el.removeAttribute(attr.name); // javascript: 协议
      } else if (name === 'style' && /expression\s*\(|javascript:/i.test(val)) {
        el.removeAttribute(attr.name); // 老 IE expression / 内联 js
      }
    }
  }
  return tpl.innerHTML;
}

interface HtmlStructureValidation {
  valid: boolean;
  message?: string;
}

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);

// 浏览器的 innerHTML 会自动补齐 </p> 等缺失标签，这种“修好后的预览”会掩盖用户源码错误。
// 块 HTML 在 sanitize 前先做一次严格、引号感知的栈校验：只有真实闭合的源码才进入预览。
function validateHtmlStructure(raw: string): HtmlStructureValidation {
  const stack: string[] = [];
  let cursor = 0;

  while (cursor < raw.length) {
    const start = raw.indexOf('<', cursor);
    if (start < 0) break;

    if (raw.startsWith('<!--', start)) {
      const commentEnd = raw.indexOf('-->', start + 4);
      if (commentEnd < 0) return { valid: false, message: 'HTML 注释未闭合' };
      cursor = commentEnd + 3;
      continue;
    }

    let quote: '"' | "'" | null = null;
    let end = start + 1;
    for (; end < raw.length; end++) {
      const ch = raw[end];
      if (quote) {
        if (ch === quote && raw[end - 1] !== '\\') quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
    }
    if (end >= raw.length) return { valid: false, message: 'HTML 标签缺少右尖括号' };

    const token = raw.slice(start, end + 1);
    cursor = end + 1;
    if (/^<![A-Z]/i.test(token) || /^<\?/.test(token)) continue;

    const match = token.match(/^<\s*(\/?)\s*([A-Za-z][\w:-]*)\b[\s\S]*>$/);
    if (!match) return { valid: false, message: 'HTML 标签格式无效' };

    const closing = match[1] === '/';
    const tag = match[2].toLowerCase();
    const selfClosing = /\/\s*>$/.test(token) || VOID_HTML_TAGS.has(tag);
    if (closing) {
      const expected = stack.pop();
      if (expected !== tag) {
        return {
          valid: false,
          message: expected ? `应先闭合 </${expected}>` : `没有与 </${tag}> 匹配的开始标签`,
        };
      }
    } else if (!selfClosing) {
      stack.push(tag);
    }
  }

  if (stack.length > 0) {
    return { valid: false, message: `缺少 </${stack[stack.length - 1]}>` };
  }
  return { valid: true };
}
function escapeHtmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ===== 锚点（页内跳转目标）识别与渲染 =====
// 用户思路：把锚点做成「可识别的标识」（像行内代码/公式/标题等级那样），有文字显示文字、空的显示 #id，
// 都带锚点图标→用户一眼知道「这里是锚点」；单击进原码编辑、悬浮(title)显示原码（保持可编辑）。
// 船锚图标（用户提供的 anchor.svg，填满 viewBox 无留白）；fill:currentColor 跟随文字色，由 .mica-anchor-icon 给强调色。
const ANCHOR_ICON_SVG =
  '<svg viewBox="0 0 1024 1024" width="12" height="12" fill="currentColor" xmlns="http://www.w3.org/2000/svg">'
  + '<path d="M512 128a85.312 85.312 0 1 0 0 170.688A85.312 85.312 0 0 0 512 128zM341.312 213.312a170.688 170.688 0 1 1 213.376 165.312V448h192v85.312h-192v360.896c133.632-11.392 240.768-76.672 290.24-180.416l-52.48-52.48 172.672-172.672-5.76 110.912c-12.544 242.688-214.592 381.76-447.36 381.76S77.184 842.24 64.64 599.552L58.88 488.64l172.672 172.672-52.48 52.48c49.472 103.744 156.544 168.96 290.24 180.416V533.312h-192V448h192V378.624c-73.6-18.944-128-85.76-128-165.312z"/>'
  + '</svg>';

// 检测：容器内**唯一**元素、带 id/name、无 href，且（为空 或 是 <a>）→ 视为纯锚点。
// 「唯一元素 + 无 href」是为避免误判：带样式的富文本（如 <span id style>文字</span>）保持原渲染、
// 带 href 的是链接（交 linkClickPlugin）。空元素或 <a> 无 href 才是明确的页内跳转锚点。
function findAnchorEl(container: HTMLElement): HTMLElement | null {
  const els = container.querySelectorAll('*');
  if (els.length !== 1) return null;
  const el = els[0] as HTMLElement;
  if (!(el.hasAttribute('id') || el.hasAttribute('name'))) return null;
  if (el.hasAttribute('href')) return null;             // 带 href＝链接，交 linkClickPlugin
  if (el.hasAttribute('style')) return null;            // 带样式＝富文本，保持原渲染、不当锚点
  // 含 id/name、无 href/style 即锚点（用户选定方案：有内文＝内文作 chip 标签、无内文＝显示 #id）。
  return el;
}

// 渲染锚点 chip：链接图标 + 标签（有文字＝文字、空＝#id）。**把 id/name 保留到 chip 上**——
// scrollToAnchor 的 `[id=...]`/`[name=...]` 选择器仍能定位到此处，页内跳转不破。
function renderAnchor(dom: HTMLElement, el: HTMLElement): void {
  const id = el.getAttribute('id') || '';
  const name = el.getAttribute('name') || '';
  const idVal = id || name;
  const text = (el.textContent || '').trim();
  dom.classList.add('mica-anchor-host');
  const chip = document.createElement('span');
  chip.className = 'mica-anchor' + (text ? '' : ' mica-anchor-empty');
  if (idVal) chip.dataset.anchorId = idVal;              // 自绘悬浮框显示 #id（CSS :hover::after，非原生 title）
  if (id) chip.id = id;                                   // 保留为滚动目标
  if (name) chip.setAttribute('name', name);
  // 只显示船锚图标 + 内文；**无内文＝只显示空船锚图标**（不再回退显示 id，用户 #2），id 仅悬浮框里看。
  const labelHtml = text ? `<span class="mica-anchor-label">${escapeHtmlText(text)}</span>` : '';
  chip.innerHTML =
    `<span class="mica-anchor-icon" aria-hidden="true">${ANCHOR_ICON_SVG}</span>`
    + labelHtml;
  dom.innerHTML = '';
  dom.appendChild(chip);
}

// 行内 HTML 的渲染只负责“预览”，源码文本始终留在 ProseMirror 中。
// NodeView 与 decoration 共用这一入口，避免锚点、安全过滤和空内容占位出现两套行为。
export function renderInlineHtmlPreview(dom: HTMLElement, raw: string): void {
  dom.classList.remove('mica-anchor-host', 'mica-anchor-line-start');
  dom.innerHTML = sanitizeHtml(raw);
  const anchorEl = findAnchorEl(dom);
  if (anchorEl) {
    renderAnchor(dom, anchorEl);
    return;
  }
  if (!dom.textContent?.trim() && !dom.querySelector('img,hr,br,details,iframe')) {
    dom.innerHTML = '<span class="mica-html-empty">⌗</span>';
  }
}

// ===== 节点 schema =====
// 块级 HTML：块级 atom（无内部可编辑内容）。可选中/可删；**不可拖**（draggable 会和「单击进编辑」抢 mousedown）。
export const htmlBlockNode = $nodeSchema('mica_html_block', () => ({
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,
  isolating: true,
  attrs: { value: { default: '' } },
  parseDOM: [{
    tag: 'div[data-mica-html-block]',
    getAttrs: (dom) => ({ value: (dom as HTMLElement).getAttribute('data-value') ?? '' }),
  }],
  // 兜底 toDOM（实际显示由 NodeView 接管；这里给复制/序列化一个可逆形态）。
  toDOM: (node: ProseNode) => ['div', { 'data-mica-html-block': '', 'data-value': node.attrs.value as string }],
  parseMarkdown: {
    match: ({ type }: { type: string }) => type === 'mica_html_block',
    runner: (state: any, node: any, type: any) => {
      state.addNode(type, { value: String(node.value ?? '') });
    },
  },
  toMarkdown: {
    match: (node: ProseNode) => node.type.name === 'mica_html_block',
    runner: (state: any, node: ProseNode) => {
      // 存回原始 HTML 块（remark-stringify 原样输出 html 节点的 value）。
      state.addNode('html', undefined, String(node.attrs.value ?? ''));
    },
  },
}));

// ===== 折叠块（<details>/<summary>，原生可编辑节点，对标 Typora，完整版）=====
// 结构：mica_details = details_summary（行内可编辑标题）+ block+（富文本正文，可放标题/列表/代码/图片等）。
// NodeView 直接用原生 <details>：summary 是 <details> 的真子节点 → 浏览器原生折叠/展开生效；
// 点「左侧三角区」切换折叠、点标题文字只编辑不折叠（对标 Typora）。
// 序列化成 CommonMark 可往返的规范多行形（<details> 与 <summary> 同块、正文用空行分隔成真 markdown）。
export const detailsSummaryNode = $nodeSchema('details_summary', () => ({
  content: 'inline*',
  defining: true,
  parseDOM: [{ tag: 'summary' }],
  toDOM: () => ['summary', { class: 'mica-details-summary' }, 0],
  parseMarkdown: {
    match: ({ type }: { type: string }) => type === 'details_summary',
    runner: (state: any, node: any, type: any) => {
      state.openNode(type);
      if (node.children?.length) state.next(node.children);
      state.closeNode();
    },
  },
  // 序列化由父 mica_details 接管（拼进 <summary> 字符串），这里空 runner 占位避免「找不到 serializer」报错。
  toMarkdown: {
    match: (node: ProseNode) => node.type.name === 'details_summary',
    runner: () => { /* handled by parent mica_details */ },
  },
}));

export const detailsNode = $nodeSchema('mica_details', () => ({
  group: 'block',
  content: 'details_summary block+',
  // 折叠块只通过“从外部拖过”进入整体选区；内部交互不能被 PM 临时提升成 NodeSelection，
  // 否则拖过每个内部块时外框会闪一下。
  selectable: false,
  defining: true,
  attrs: { open: { default: true } },
  parseDOM: [{
    tag: 'details',
    getAttrs: (dom) => ({ open: (dom as HTMLElement).hasAttribute('open') }),
  }],
  toDOM: (node: ProseNode) => ['details', node.attrs.open ? { open: '', class: 'mica-details' } : { class: 'mica-details' }, 0],
  parseMarkdown: {
    match: ({ type }: { type: string }) => type === 'mica_details',
    runner: (state: any, node: any, type: any) => {
      state.openNode(type, { open: node.open ?? true });
      state.next(node.children);
      state.closeNode();
    },
  },
  toMarkdown: {
    match: (node: ProseNode) => node.type.name === 'mica_details',
    runner: (state: any, node: ProseNode) => {
      const open = node.attrs.open ? ' open' : '';
      const summary = node.childCount > 0 ? node.child(0).textContent : '';
      // <details> 与 <summary> 之间**无空行**＝CommonMark 同一个 HTML 块（一个 html 节点 value），回读时 summary 在开标签同节点里。
      state.addNode('html', undefined, `<details${open}>\n<summary>${escapeHtmlText(summary)}</summary>`);
      // 正文（summary 之后的块）当作普通 mdast 兄弟序列化 → remark-stringify 自动以空行分隔，正是「富正文」所需（与 </details> 也隔空行）。
      if (node.childCount > 1) state.next(node.content.cut(node.child(0).nodeSize));
      state.addNode('html', undefined, '</details>');
    },
  },
}));

// 折叠 NodeView：原生 <details>（contentDOM 即自身，summary+正文都是 PM 子节点）。
export function createDetailsView() {
  return (node: ProseNode, view: EditorView, getPos: GetPos) => {
    const dom = document.createElement('details');
    dom.className = 'mica-details';

    let current = node;
    if (node.attrs.open) dom.open = true;
    dom.addEventListener('toggle', () => {
      if (dom.open === current.attrs.open) return;
      const pos = getPos();
      if (typeof pos !== 'number') return;
      let tr = view.state.tr.setNodeMarkup(pos, undefined, { ...current.attrs, open: dom.open });
      if (!dom.open) {
        const selection = view.state.selection;
        // summary 在收起后仍可见、仍可编辑；只迁移其后的隐藏正文选区。
        const contentFrom = pos + 1 + (current.firstChild?.nodeSize ?? 0);
        const contentTo = pos + current.nodeSize - 1;
        const touchesHiddenContent = selection.empty
          ? selection.head > contentFrom && selection.head < contentTo
          : selection.from < contentTo && selection.to > contentFrom;
        if (touchesHiddenContent) {
          const edge = createBlockEdgeSelection(tr.doc, pos, 1);
          if (edge) tr = tr.setSelection(edge).setMeta('addToHistory', false);
        }
      }
      view.dispatch(tr);
      if (!dom.open) view.focus();
    });


    const triangleHit = (event: MouseEvent): boolean => {
      const summary = dom.querySelector(':scope > summary') as HTMLElement | null;
      if (!summary || !(event.target instanceof Node)) return false;
      if (event.target !== summary && !summary.contains(event.target)) return false;
      return (event.clientX - summary.getBoundingClientRect().left) < 22;
    };

    dom.addEventListener('mousedown', (event) => {
      if (event.button !== 0 || !triangleHit(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dom.open = !dom.open;
    });
    dom.addEventListener('click', (event) => {
      if (triangleHit(event)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const summary = dom.querySelector(':scope > summary') as HTMLElement | null;
      if (!summary || !(event.target instanceof Node)) return;
      if (event.target === summary || summary.contains(event.target)) event.preventDefault();
    });
    dom.addEventListener('dblclick', (event) => {
      if (!triangleHit(event)) return;
      event.preventDefault();
      event.stopPropagation();
    });

    return {
      dom,
      contentDOM: dom,
      selectNode: () => {
        dom.classList.add('ProseMirror-selectednode');
        window.getSelection()?.removeAllRanges();
      },
      deselectNode: () => dom.classList.remove('ProseMirror-selectednode'),
      ignoreMutation: (m: MutationRecord | { type: 'selection'; target: Node }) =>
        m.type === 'attributes' && (m as MutationRecord).attributeName === 'open',
      update: (n: ProseNode) => {
        if (n.type.name !== current.type.name) return false;
        current = n;
        if (dom.open !== n.attrs.open) dom.open = n.attrs.open;
        return true;
      },
    };
  };
}
// ===== 行内 CodeMirror6 原码编辑器（块/行内 HTML 共用，对标源码模式好看）=====
type GetPos = () => number | undefined;

// 极简高亮：HTML 标签/属性/字符串用次要色与强调色，正文常色（与源码模式同套 CSS 变量）。
const miniHighlight = HighlightStyle.define([
  { tag: [t.angleBracket, t.tagName, t.processingInstruction], color: 'var(--mica-accent)' },
  { tag: [t.attributeName, t.propertyName], color: 'var(--mica-fg-muted)' },
  { tag: [t.string, t.attributeValue], color: 'var(--cm-string, var(--mica-fg-muted))' },
  { tag: t.comment, color: 'var(--cm-comment, var(--mica-fg-muted))', fontStyle: 'italic' },
]);

const miniTheme = CmView.theme({
  '&': { backgroundColor: 'transparent', color: 'var(--mica-fg)' },
  '.cm-scroller': { fontFamily: 'var(--mica-font-mono)', lineHeight: '1.6', overflow: 'visible' },
  '.cm-content': { padding: '0', caretColor: 'var(--mica-fg)', overflowWrap: 'anywhere' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--mica-fg)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'rgba(120, 120, 120, 0.3)' },
  '&:not(.cm-focused) .cm-selectionBackground': { backgroundColor: 'transparent' },
  '&:not(.cm-focused) .cm-content ::selection': { backgroundColor: 'transparent' },
});

// 在 host 容器里建一个 CM 实例编辑块级 raw HTML。onCommit/onCancel 由 NodeView 接管去留。
function createMiniHtmlEditor(
  parent: HTMLElement,
  doc: string,
  wrap: boolean,
  cb: {
    onCommit: (v: string, below?: boolean) => void;
    onCancel: () => void;
    onBlur?: (v: string) => void;
    onExit?: (v: string, direction: BlockEdgeSide, deleteEmpty?: boolean) => void;
    onSelectDocument?: (v: string) => void;
  },
): CmView {
  const exitAtEdge = (
    cm: CmView,
    direction: BlockEdgeSide,
    unit: 'line' | 'char',
    deleteEmpty = false,
  ) => {
    if (!cb.onExit) return false;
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
    cb.onExit(cm.state.doc.toString(), direction, deleteEmpty && cm.state.doc.length === 0);
    return true;
  };

  const view = new CmView({
    parent,
    state: CmState.create({
      doc,
      extensions: [
        history(),
        drawSelection(),
        markdown({ base: markdownLanguage }), // 含内嵌 HTML 高亮（不另引 lang-html）
        // 进入块后仍支持手写闭合标签；输入处理器必须把触发的斜杠一起写入。
        CmView.inputHandler.of((cm, from, to, text) => {
          if (text !== '/' || from !== to || from === 0 || cm.state.doc.sliceString(from - 1, from) !== '<') return false;
          if (/^[a-zA-Z][a-zA-Z0-9-]*\s*>/.test(cm.state.doc.sliceString(to))) return false;
          const tag = nearestUnclosedTag(cm.state.doc.sliceString(0, from - 1));
          if (!tag) return false;
          const closing = `/${tag}>`;
          cm.dispatch({ changes: { from, to, insert: closing }, selection: { anchor: from + closing.length }, userEvent: 'input.type' });
          return true;
        }),
        ...(wrap ? [CmView.lineWrapping] : []),
        keymap.of([
          {
            key: 'Mod-a',
            run: (cm) => {
              const main = cm.state.selection.main;
              const allSourceSelected =
                cm.state.selection.ranges.length === 1 &&
                main.from === 0 &&
                main.to === cm.state.doc.length;
              if (!allSourceSelected) {
                cm.dispatch({ selection: { anchor: 0, head: cm.state.doc.length } });
                return true;
              }
              cb.onSelectDocument?.(cm.state.doc.toString());
              return true;
            },
          },
          // Ctrl+Enter 明确完成块编辑并落到块后真实文本行。
          { key: 'Mod-Enter', run: () => { cb.onCommit(view.state.doc.toString(), true); return true; } },
          // HTML 源码内部 Enter / Shift+Enter 完全一致，均只负责源码换行。
          { key: 'Shift-Enter', run: insertNewlineAndIndent },
          { key: 'Tab', run: () => true },
          { key: 'Shift-Tab', run: () => true },
          { key: 'Escape', run: () => { cb.onCancel(); return true; } },
          { key: 'ArrowUp', run: (cm) => exitAtEdge(cm, -1, 'line') },
          { key: 'ArrowLeft', run: (cm) => exitAtEdge(cm, -1, 'char') },
          { key: 'ArrowDown', run: (cm) => exitAtEdge(cm, 1, 'line') },
          { key: 'ArrowRight', run: (cm) => exitAtEdge(cm, 1, 'char') },
          { key: 'Backspace', run: (cm) => exitAtEdge(cm, -1, 'char', true) },
          { key: 'Delete', run: (cm) => exitAtEdge(cm, 1, 'char', true) },
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        syntaxHighlighting(miniHighlight),
        miniTheme,
        CmView.domEventHandlers({
          blur: () => {
            const value = view.state.doc.toString();
            if (cb.onBlur) cb.onBlur(value);
            else cb.onCommit(value);
            return false;
          },
        }),
      ],
    }),
  });
  return view;
}

// 模块级：同一时刻只允许一个 HTML 原码编辑器打开。**承重坑**：mousedown 里 preventDefault 会阻止
// 焦点转移→上一个 CM 收不到 blur 而保持展开（用户反馈「点别处还展开」）。故打开新框前主动提交上一个。
let activeHtmlCommit: (() => void) | null = null;
let pendingHtmlBlockAutoEdit: { pos: number; caret: number } | null = null;
const htmlBlockEntries = new Set<{
  view: EditorView;
  getPos: GetPos;
  enter: (direction: BlockEdgeSide) => void;
}>();

registerBlockKeyboardEntry('mica_html_block', (view, pos, direction) => {
  const entry = [...htmlBlockEntries].find((candidate) =>
    candidate.view === view && candidate.getPos() === pos);
  if (!entry) return false;
  entry.enter(direction);
  return true;
});

// ===== 块级 NodeView（单击进 CM6 编辑、自然渲染、空则删）=====
function createHtmlBlockNodeView() {
  return (node: ProseNode, view: EditorView, getPos: GetPos) => {
    const dom = document.createElement('div');
    dom.className = 'mica-html-block';
    dom.setAttribute('data-mica-html-block', '');
    let current = node;
    let editing = false;
    let cm: CmView | null = null;

    const createPreviewBody = () => {
      const body = document.createElement('div');
      body.className = 'mica-html-preview-body';
      dom.replaceChildren(body);
      return body;
    };

    const render = (n: ProseNode) => {
      dom.classList.remove('mica-html-editing', 'mica-html-invalid', 'mica-anchor-host');
      const raw = String(n.attrs.value ?? '');
      const validation = validateHtmlStructure(raw);
      const body = createPreviewBody();
      if (!validation.valid) {
        dom.classList.add('mica-html-invalid');
        const card = document.createElement('div');
        card.className = 'mica-html-invalid-card';
        const title = document.createElement('strong');
        title.textContent = validation.message ?? 'HTML 结构未闭合';
        const source = document.createElement('pre');
        source.textContent = raw;
        card.append(title, source);
        body.append(card);
        return;
      }

      body.innerHTML = sanitizeHtml(raw);
      const anchorEl = findAnchorEl(body);
      if (anchorEl) {
        renderAnchor(body, anchorEl);
        if (body.classList.contains('mica-anchor-host')) dom.classList.add('mica-anchor-host');
        return;
      }
      if (!body.textContent?.trim() && !body.querySelector('img,hr,br,details,iframe')) {
        body.innerHTML = '<span class="mica-html-empty">空 HTML 块</span>';
      }
    };
    render(node);

    const closeCm = () => { if (cm) { try { cm.destroy(); } catch { /* ignore */ } cm = null; } };

    const flush = (value: string) => {
      const pos = getPos();
      if (typeof pos !== 'number') return;
      const n = view.state.doc.nodeAt(pos);
      if (!n || n.type !== current.type || String(n.attrs.value ?? '') === value) return;
      view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...n.attrs, value }));
    };

    // below：块级 Ctrl+Enter 用——提交后在块下方新建/复用空段并把光标落进去。
    const placeAfter = (
      tr: import('@milkdown/prose/state').Transaction,
      pos: number,
      below: boolean,
      edge: BlockEdgeSide = 1,
    ) => {
      // 块级 + below：落到块下一行（无空段则建一个）。
      if (below) {
        const para = view.state.schema.nodes.paragraph;
        const after = pos + 1; // 块 atom nodeSize=1
        const next = tr.doc.resolve(Math.min(after, tr.doc.content.size)).nodeAfter;
        if (para && !(next && next.type.name === 'paragraph' && next.content.size === 0)) {
          tr = tr.insert(after, para.create());
        }
        try { tr = tr.setSelection(Selection.near(tr.doc.resolve(Math.min(after + 1, tr.doc.content.size)), 1)); } catch { /* ignore */ }
        return tr;
      }
      // 普通提交/方向键退出落到块左/右侧正式边缘选区，不再回退成结构横线。
      try {
        const selection = createBlockEdgeSelection(tr.doc, pos, edge);
        if (selection) tr = tr.setSelection(selection);
      } catch { /* ignore */ }
      return tr;
    };

    const commit = (
      save: boolean,
      valueOverride?: string,
      below = false,
      edge: BlockEdgeSide = 1,
      preserveSelection = false,
    ) => {
      if (!editing) return;
      const value = save ? (valueOverride ?? cm?.state.doc.toString() ?? String(current.attrs.value ?? '')) : String(current.attrs.value ?? '');
      editing = false;
      activeHtmlCommit = null;             // 同一时刻仅一个在编辑，提交即清
      closeCm();
      const pos = getPos();
      // 完成/失焦只提交并恢复预览。空块仍是一等对象，删除仅由明确的删除键发起。
      if (save && value !== current.attrs.value && typeof pos === 'number') {
        let tr = view.state.tr.setNodeMarkup(pos, undefined, { ...current.attrs, value });
        if (!preserveSelection) tr = placeAfter(tr, pos, below, edge);
        view.dispatch(tr);
        refreshBlockBoundaryVisuals();
        if (!preserveSelection) view.focus();
        return; // update() 会重渲染
      }
      render(current); // 无变化 / 取消：原地恢复渲染
      // 光标落到节点之后（或 below 时落到下一行），避免节点保持被选中（渲染态不显示任何框）。
      if (!preserveSelection && typeof pos === 'number') {
        try { view.dispatch(placeAfter(view.state.tr, pos, below, edge)); } catch { /* ignore */ }
      }
      refreshBlockBoundaryVisuals();
      if (!preserveSelection) view.focus();
    };

    const selectionKeepsEditorOpen = () => {
      const pos = getPos();
      if (typeof pos !== 'number') return false;
      return selectionKeepsBoundaryBlockOpen(view, pos, current.nodeSize);
    };

    const settleEditorAfterSelection = () => {
      afterBlockPointerSelectionSettles(() => {
        if (!editing || selectionKeepsEditorOpen()) return;
        // 这是用户已经把 PM 光标/选区放到别处后的被动收起，必须保留那个真实落点。
        // 只有“完成”、Escape 和源码边界退出才主动决定新的块边缘位置。
        commit(true, cm?.state.doc.toString() ?? String(current.attrs.value ?? ''), false, 1, true);
      });
    };

    const leaveEditorAtEdge = (value: string, direction: BlockEdgeSide) => {
      if (!editing) return;
      flush(value);
      const pos = getPos();
      if (typeof pos !== 'number') return;
      const edge = createBlockEdgeSelection(view.state.doc, pos, direction);
      if (!edge) return;
      view.dispatch(
        view.state.tr
          .setSelection(edge)
          .setMeta('addToHistory', false),
      );
      view.focus();
    };

    const openEditor = (requestedCaret?: number) => {
      if (editing) {
        if (requestedCaret != null && cm) {
          const at = Math.max(0, Math.min(requestedCaret, cm.state.doc.length));
          cm.dispatch({ selection: { anchor: at } });
          cm.contentDOM.focus({ preventScroll: true });
        }
        return;
      }
      if (activeHtmlCommit) { const prev = activeHtmlCommit; activeHtmlCommit = null; prev(); } // 先收起上一个

      // 从方向键到达时 PM 可能仍是 NodeSelection。编辑器内部必须只保留 CM 选区，
      // 先退回右边界选区，避免块选中框、删除遮罩和源码选区叠在一起。
      const pos = getPos();
      if (typeof pos === 'number') {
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
      dom.classList.remove('ProseMirror-selectednode', 'mica-block-pending-delete');
      dom.classList.add('mica-html-editing');
      dom.innerHTML = '';

      const card = document.createElement('div');
      card.className = 'mica-html-editor-card';
      const toolbar = document.createElement('div');
      toolbar.className = 'mica-html-editor-toolbar';
      const title = document.createElement('span');
      title.className = 'mica-html-editor-title';
      title.textContent = 'HTML';
      const done = document.createElement('button');
      done.className = 'mica-html-editor-done';
      done.type = 'button';
      done.textContent = '完成';
      done.title = '完成编辑';
      const sourceHost = document.createElement('div');
      sourceHost.className = 'mica-html-editor-source';
      toolbar.append(title, done);
      card.append(toolbar, sourceHost);
      dom.append(card);

      cm = createMiniHtmlEditor(sourceHost, String(current.attrs.value ?? ''), true, {
        onCommit: (v, below) => commit(true, v, below),
        onCancel: () => commit(false),
        onBlur: (v) => {
          flush(v);
          settleEditorAfterSelection();
        },
        onExit: (v, direction, deleteEmpty) => {
          if (deleteEmpty) {
            // 待删除只改变外部选区，不销毁当前编辑器或改变块形态。
            flush(v);
            const pos = getPos();
            if (typeof pos === 'number') requestBoundaryBlockDelete(view, pos, direction);
          }
          else leaveEditorAtEdge(v, direction);
        },
        onSelectDocument: (v) => {
          flush(v);
          view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)));
          view.focus();
        },
      });
      done.addEventListener('mousedown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      done.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        commit(true);
      });
      activeHtmlCommit = () => commit(true);
      requestAnimationFrame(() => {
        if (!cm) return;
        const at = requestedCaret == null
          ? 0
          : Math.max(0, Math.min(requestedCaret, cm.state.doc.length));
        cm.dispatch({ selection: { anchor: at } });
        cm.contentDOM.focus({ preventScroll: true });
      });
    };
    const stopSelectionWatch = onBlockSelectionChange(() => {
      if (editing) settleEditorAfterSelection();
    });

    const entry = {
      view,
      getPos,
      enter: (direction: BlockEdgeSide) => {
        const value = String(current.attrs.value ?? '');
        openEditor(direction > 0 ? 0 : value.length);
      },
    };
    htmlBlockEntries.add(entry);

    // 单击进编辑（对标 Typora）。preventDefault 阻止 PM 落 NodeSelection（不出块级选中框）。
    dom.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return; // 右键继续保留选区供菜单操作。
      if (editing) {
        const target = e.target as HTMLElement | null;
        if (cm && target?.closest('.cm-content')) {
          const pos = getPos();
          if (
            typeof pos === 'number' &&
            !view.state.selection.empty &&
            view.state.selection.from <= pos &&
            view.state.selection.to >= pos + current.nodeSize
          ) {
            const edge = createBlockEdgeSelection(view.state.doc, pos, 1);
            if (edge) {
              view.dispatch(
                view.state.tr
                  .setSelection(edge)
                  .setMeta('addToHistory', false),
              );
            }
          }
          return;
        }
        if (cm && target && !target.closest('.cm-content, button, input, select')) {
          // CodeMirror 内容右侧的留白仍属于编辑面。阻止外层 PM 抢回焦点，并把光标放到源码末尾。
          e.preventDefault();
          e.stopPropagation();
          cm.dispatch({ selection: { anchor: cm.state.doc.length } });
          cm.contentDOM.focus({ preventScroll: true });
        }
        return;
      }
      // 点 <summary>（折叠标题/三角）→ 放行原生 <details> 折叠，**不进原码编辑**（对标 Typora：
      // 点「点我」永远是展开/收起，只有点内容才编辑）。此时不可 preventDefault，否则浏览器不切换折叠。
      if ((e.target as HTMLElement)?.closest?.('summary')) return;
      // Ctrl/Cmd+点击渲染 HTML 里的链接 → 放行给 PM 的 linkClickPlugin 开系统浏览器（不进原码编辑、
      // 不可 preventDefault/stopPropagation，否则 handleClick 收不到）。普通单击仍进编辑。
      if (((e as MouseEvent).ctrlKey || (e as MouseEvent).metaKey) && (e.target as HTMLElement)?.closest?.('a')) return;
      e.preventDefault();
      e.stopPropagation();
      openEditor();
    }, true); // 先撤销外部整块选区，再由 CodeMirror 处理内部光标。

    return {
      dom,
      ignoreMutation: () => true,          // 内部 DOM（渲染 / CM）自管
      stopEvent: () => editing,            // 编辑中让 CM 自己吃事件
      selectNode: () => {
        dom.classList.add('ProseMirror-selectednode');
        const pos = getPos();
        if (typeof pos === 'number' && pendingHtmlBlockAutoEdit?.pos === pos) {
          const caret = pendingHtmlBlockAutoEdit.caret;
          pendingHtmlBlockAutoEdit = null;
          // selectNode 正在 PM 的 updateState 内运行，不能同步 dispatch 或搬走 DOM 焦点。
          queueMicrotask(() => {
            if (view.isDestroyed || !dom.isConnected || getPos() !== pos) return;
            const selection = view.state.selection;
            if (selection instanceof NodeSelection && selection.from === pos) openEditor(caret);
          });
        }
      },
      deselectNode: () => {
        dom.classList.remove('ProseMirror-selectednode');
        if (editing) settleEditorAfterSelection();
      },
      update: (n: ProseNode) => {
        if (n.type.name !== current.type.name) return false;
        const changed = n.attrs.value !== current.attrs.value;
        current = n;
        // 选区 decoration 变化也会调用 update；没有内容变化时保留 DOM range 的锚点。
        if (!editing && changed) render(n);
        return true;
      },
      destroy: () => {
        stopSelectionWatch();
        htmlBlockEntries.delete(entry);
        closeCm();
      },
    };
  };
}

export function createHtmlBlockView() { return createHtmlBlockNodeView(); }

// ===== remark：块级 HTML 变节点，行内 HTML 变真实源码 mark =====
interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  open?: boolean; // mica_details 折叠展开态
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
}

function isHtmlNode(n: MdNode): boolean {
  return n.type === 'html' && typeof n.value === 'string';
}

// 解析单个标签字符串的种类。
const INLINE_VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);

function tagInfo(v: string): { kind: 'open' | 'close' | 'self'; name: string } | null {
  const s = v.trim();
  let m = /^<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>$/.exec(s);
  if (m) return { kind: 'close', name: m[1].toLowerCase() };
  m = /^<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*\/>$/.exec(s);
  if (m) return { kind: 'self', name: m[1].toLowerCase() };
  m = /^<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>$/.exec(s);
  if (m) {
    const name = m[1].toLowerCase();
    return { kind: INLINE_VOID_TAGS.has(name) ? 'self' : 'open', name };
  }
  return null; // 多标签/不完整片段 → 不认（留原样）
}

function rawSource(node: MdNode, source: string): string {
  const from = node.position?.start?.offset;
  const to = node.position?.end?.offset;
  return from != null && to != null && from < to ? source.slice(from, to) : String(node.value ?? '');
}

function rawSourceRange(first: MdNode, last: MdNode, source: string): string | null {
  const from = first.position?.start?.offset;
  const to = last.position?.end?.offset;
  return from != null && to != null && from < to ? source.slice(from, to) : null;
}

function literalHtmlNodes(value: string): MdNode[] {
  const out: MdNode[] = [];
  let plainFrom = 0;
  for (let i = 0; i < value.length; i++) {
    if (value.charAt(i) !== '<' && value.charAt(i) !== '>') continue;
    if (i > plainFrom) out.push({ type: 'text', value: value.slice(plainFrom, i) });
    out.push({ type: 'micaRawPunctuation', value: value.charAt(i) });
    plainFrom = i + 1;
  }
  if (plainFrom < value.length) out.push({ type: 'text', value: value.slice(plainFrom) });
  return out;
}

// 段落子节点里：把正确嵌套的开闭标签或 void 标签合并为一段真实 HTML 源码。
// 无法配对的标签降级为普通文本，但尖括号仍由 raw punctuation 节点原样托管。
function coalesceInline(children: MdNode[], source: string): MdNode[] {
  const out: MdNode[] = [];
  let i = 0;
  while (i < children.length) {
    const c = children[i];
    if (isHtmlNode(c)) {
      const info = tagInfo(c.value!);
      if (info?.kind === 'self' && info.name !== 'img') {
        out.push({ type: 'mica_html_inline_source', value: rawSource(c, source) });
        i++;
        continue;
      }
      if (info?.kind === 'open') {
        const stack = [info.name];
        let j = i + 1;
        for (; j < children.length; j++) {
          const d = children[j];
          if (isHtmlNode(d)) {
            const di = tagInfo(d.value!);
            if (di?.kind === 'open') {
              stack.push(di.name);
              continue;
            }
            if (di?.kind === 'close') {
              if (stack[stack.length - 1] !== di.name) break;
              stack.pop();
              if (!stack.length) break;
            }
          }
        }
        if (j < children.length && !stack.length) {
          const raw = rawSourceRange(c, children[j], source);
          if (raw != null) {
            // 简单颜色标签只托管边界，内部仍按 Markdown 解析，避免吞掉原有粗斜体。
            if (colorOpening(rawSource(c, source))) {
              out.push({ type: 'mica_html_inline_source', value: rawSource(c, source) });
              out.push(...coalesceInline(children.slice(i + 1, j), source));
              out.push({ type: 'mica_html_inline_source', value: rawSource(children[j], source) });
              i = j + 1;
              continue;
            }
            out.push({ type: 'mica_html_inline_source', value: raw });
            i = j + 1;
            continue;
          }
        }
        if (j < children.length && !stack.length) {
          const raw = children.slice(i, j + 1).map((node) => String(node.value ?? '')).join('');
          out.push({ type: 'mica_html_inline_source', value: raw });
          i = j + 1;
          continue;
        }
        // 配不上 → 原样
        out.push(c);
        i++;
        continue;
      }
    }
    out.push(c);
    i++;
  }
  // 未配对标签不是可渲染结构，但仍必须逐字保留。尖括号交 raw punctuation 节点托管，
  // 避免 remark-stringify 自动补反斜杠后改变用户源码。
  return out.flatMap((n) => (isHtmlNode(n) ? literalHtmlNodes(rawSource(n, source)) : [n]));
}

// 锚点属性判定：含 id/name、无 href、无 style 才是「纯锚点」（带 href＝链接、带 style＝富文本，都不算）。
function isAnchorAttrs(attrs: string): boolean {
  return /\b(?:id|name)\s*=/.test(attrs) && !/\bhref\s*=/.test(attrs) && !/\bstyle\s*=/.test(attrs);
}

// 把「块级 HTML = 单个锚点元素（可带后随文字）」拆成行内锚点 + 后随文字（用户：锚点必须是行内、不该是块）。
// 用户选定方案：**锚点内的文字＝chip 标签**（有内文显示内文、无内文显示 #id），不再把 div 内文强制挪到外面。
// · <a id>文字</a> / <div id>文字</div> 一视同仁 → 整个标签作锚点（renderAnchor 用其 textContent 当标签）。
// · 后随文字（标签之后的部分）仍作普通文本跟在 chip 后。
// 配不上（多元素/含嵌套/非锚点）→ 返回 null，仍按块级 mica_html_block 处理。
function splitInlineAnchor(value: string): { anchorHtml: string; trailing: string } | null {
  const s = value.trim();
  // 自闭合：<tag .../>
  let m = /^<([a-zA-Z][a-zA-Z0-9-]*)\b([^<>]*?)\/>/.exec(s);
  if (m) {
    if (!isAnchorAttrs(m[2])) return null;
    return { anchorHtml: m[0], trailing: s.slice(m[0].length).trim() };
  }
  // 成对：<tag attrs>inner</tag>（inner 仅纯文本、无 < >）
  m = /^<([a-zA-Z][a-zA-Z0-9-]*)\b([^<>]*)>([^<>]*)<\/\1>/.exec(s);
  if (!m) return null;
  const [whole, , attrs] = m;
  if (!isAnchorAttrs(attrs)) return null;
  return { anchorHtml: whole, trailing: s.slice(whole.length).trim() }; // 内文随标签保留，后随文字作普通文本
}

// 块级 HTML → 节点：若是「锚点 + 文字」则降级为行内锚点段落，否则块级 atom。
function emitFromHtmlValue(value: string, out: MdNode[]): void {
  const split = splitInlineAnchor(value);
  if (split) {
    const children: MdNode[] = [{ type: 'mica_html_inline_source', value: split.anchorHtml }];
    if (split.trailing) children.push({ type: 'text', value: split.trailing });
    out.push({ type: 'paragraph', children });
    return;
  }
  out.push({ type: 'mica_html_block', value });
}

// 取「这个 child 代表的块级 HTML 原码」：html 节点本身、或 commonmark 把块级 HTML 包进的 paragraph。
function htmlValueOf(child: MdNode): string | null {
  if (isHtmlNode(child)) return child.value!;
  if (child.type === 'paragraph' && child.children && child.children.length === 1 && isHtmlNode(child.children[0])) {
    return child.children[0].value!;
  }
  return null;
}

// 折叠块：从 startIdx 的 `<details …>`（含 <summary>）一路吃到 `</details>`，中间的块＝富正文。
// 返回 mica_details mdast 节点 + 闭合标签下标；配不上规范形（无 summary / 行内含闭合 / 找不到闭合）→ null（交通用块）。
function consumeDetails(
  children: MdNode[],
  startIdx: number,
  openValue: string,
  source: string,
): { node: MdNode; nextIndex: number } | null {
  const s = openValue.trim();
  const om = /^<details\b([^>]*)>/i.exec(s);
  if (!om) return null;
  if (/<\/details>/i.test(s)) return null; // 行内单节点写法（开闭同节点）→ 交通用块当静态可折叠
  const sm = /<summary[^>]*>([\s\S]*?)<\/summary>/i.exec(s);
  if (!sm) return null;                     // 无 summary → 非规范形
  const open = /(^|\s)open(\s|=|$)/i.test(om[1]);
  const summaryText = sm[1].replace(/<[^>]*>/g, '').trim(); // summary 内只取纯文本（剥内部标签，v1）
  const body: MdNode[] = [];
  let j = startIdx + 1;
  let found = false;
  let depth = 1;
  for (; j < children.length; j++) {
    const cv = htmlValueOf(children[j]);
    const trimmed = cv?.trim() ?? '';
    // details 正文允许继续嵌套 details。只有深度回到 0 的闭合标签才属于当前容器；
    // 内层开闭标签完整保留在 body，随后递归 transform 成内层 mica_details。
    if (/^<details\b/i.test(trimmed) && !/<\/details>/i.test(trimmed)) {
      depth++;
    } else if (/^<\/details>\s*$/i.test(trimmed)) {
      depth--;
      if (depth === 0) { found = true; break; }
    }
    body.push(children[j]);
  }
  if (!found) return null;                   // 没闭合 → 交通用块
  const detailsMd: MdNode = {
    type: 'mica_details',
    open,
    children: [
      { type: 'details_summary', children: summaryText ? [{ type: 'text', value: summaryText }] : [] },
      ...(body.length ? body : [{ type: 'paragraph', children: [] }]), // 正文至少一个空段（content 要求 block+）
    ],
  };
  transform(detailsMd, source);
  return { node: detailsMd, nextIndex: j };
}

function transform(node: MdNode, source: string): void {
  if (!node.children) return;
  const children = node.children;
  const out: MdNode[] = [];
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    // ⓪ 折叠块：<details>…</details> 区间 → mica_details（含富正文）。须先于通用块判定。
    const hv = htmlValueOf(child);
    if (hv && /^<details\b/i.test(hv.trim())) {
      const consumed = consumeDetails(children, i, hv, source);
      if (consumed) { out.push(consumed.node); i = consumed.nextIndex; continue; } // continue→i++ 跳过 </details>
    }
    // ① 块级：段落只含「单个 html 子节点」（commonmark 的 remarkHtmlTransformer 把块级 HTML 包进了 paragraph）。
    if (node.type !== 'tableCell' && child.type === 'paragraph' && child.children && child.children.length === 1 && isHtmlNode(child.children[0])) {
      emitFromHtmlValue(String(child.children[0].value ?? ''), out);
      continue;
    }
    // ② 极少：html 直接挂在块容器下（未被包进 paragraph）→ 块级。
    if (isHtmlNode(child)) {
      emitFromHtmlValue(String(child.value ?? ''), out);
      continue;
    }
    // ③ 段落内行内 html → 合并成对的。
    if (child.children && child.children.some(isHtmlNode)) {
      child.children = coalesceInline(child.children, source);
    }
    transform(child, source);
    out.push(child);
  }
  node.children = out;
}

export const micaHtmlRemark = $remark('micaHtml', () => () => (tree: unknown, file: { value?: unknown }) => {
  transform(tree as MdNode, typeof file.value === 'string' ? file.value : '');
});

/**
 * 紧凑列表会把 listItem 内块之间的空行压成单换行。对普通 Markdown 块这是合法的，
 * 但 details 的开标签属于 CommonMark HTML block：summary 后若没有空行，后面的围栏代码、
 * 公式和嵌套 details 都会被同一个 HTML 节点吞掉。这里仅在解析副本中恢复 details 所需
 * 的边界空行，兼容已经由旧版本写出的紧凑源码；不改用户正在编辑的源码字符串。
 */
export function normalizeDetailsMarkdownForParsing(markdown: string): string {
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const kinds: Array<'open' | 'summary' | 'close' | null> = new Array(lines.length).fill(null);
  let detailsDepth = 0;
  let fence: { marker: '`' | '~'; length: number } | null = null;

  for (let index = 0; index < lines.length; index++) {
    const trimmed = lines[index].trim();
    const fenceRun = /^(`{3,}|~{3,})/.exec(trimmed)?.[1] ?? '';
    if (fence) {
      if (
        fenceRun &&
        fenceRun[0] === fence.marker &&
        fenceRun.length >= fence.length &&
        trimmed.slice(fenceRun.length).trim() === ''
      ) fence = null;
      continue;
    }
    if (fenceRun) {
      fence = { marker: fenceRun[0] as '`' | '~', length: fenceRun.length };
      continue;
    }

    if (/^<details\b[^>]*>\s*$/i.test(trimmed)) {
      const next = lines[index + 1]?.trim() ?? '';
      if (/^<summary\b[^>]*>[\s\S]*<\/summary>\s*$/i.test(next)) {
        kinds[index] = 'open';
        detailsDepth++;
      }
      continue;
    }
    if (detailsDepth > 0 && /^<summary\b[^>]*>[\s\S]*<\/summary>\s*$/i.test(trimmed)) {
      kinds[index] = 'summary';
      continue;
    }
    if (detailsDepth > 0 && /^<\/details>\s*$/i.test(trimmed)) {
      kinds[index] = 'close';
      detailsDepth--;
    }
  }

  const isListShell = (line: string) =>
    /^\s*(?:[-+*]|\d+[.)])(?:\s+\[[ xX]\])?\s*$/.test(line);
  const out: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const kind = kinds[index];
    const previous = out[out.length - 1] ?? '';
    if (
      (kind === 'open' || kind === 'close') &&
      previous.trim() !== '' &&
      !(kind === 'open' && isListShell(previous))
    ) out.push('');

    out.push(lines[index]);

    const next = lines[index + 1] ?? '';
    if ((kind === 'summary' || kind === 'close') && next.trim() !== '') out.push('');
  }
  return out.join(eol);
}

// 完整块标签在最后一个 `>` 输入时立即转为语义块。粘贴会重新走整篇 Markdown 解析，
// 手打则只产生普通 PM 文本事务，因此必须在输入边界做同一层语义提升。
const DIRECT_BLOCK_HTML_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'div', 'footer', 'header', 'main',
  'nav', 'p', 'pre', 'section',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'figure', 'figcaption', 'dl', 'dt', 'dd',
]);

/**
 * 块级开始标签一旦完整就直接建立可编辑 HTML 块，并补齐闭合标签。
 * 光标进入内嵌 CodeMirror 后落在开闭标签之间；后续输入不再经过 PM 的 `</` 规则，
 * 因而不会出现斜杠刚输入又被外层规则消费的闪烁。
 */
export const htmlOpenBlockInputRule = new InputRule(
  /^<([a-zA-Z][a-zA-Z0-9-]*)\b[^<>]*>$/,
  (state, match, start, end) => {
    const tag = String(match[1] ?? '').toLowerCase();
    if (!DIRECT_BLOCK_HTML_TAGS.has(tag) || VOID_TAGS.has(tag)) return null;
    const $start = state.doc.resolve(start);
    if (!$start.parent.isTextblock || $start.parentOffset !== 0) return null;
    if (end !== $start.end()) return null; // 不吞掉光标后的已有正文。
    const type = state.schema.nodes.mica_html_block;
    if (!type) return null;
    const opening = String(match[0] ?? '');
    const value = opening.endsWith('/>') ? opening : `${opening}</${tag}>`;
    if (!validateHtmlStructure(value).valid) return null;
    const parentPos = $start.before();
    const parent = $start.node($start.depth - 1);
    const index = $start.index($start.depth - 1);
    const shell = parent.type.name === 'list_item' && index === 0 ? state.schema.nodes.paragraph.create() : null;
    const blockPos = parentPos + (shell?.nodeSize ?? 0);
    if (!shell && !parent.canReplaceWith(index, index + 1, type)) return null;
    pendingHtmlBlockAutoEdit = { pos: blockPos, caret: opening.length };
    const block = type.create({ value, micaWhitespace: $start.parent.attrs.micaWhitespace });
    const tr = state.tr.replaceWith(parentPos, $start.after(), shell ? [shell, block] : block);
    return tr.setSelection(NodeSelection.create(tr.doc, blockPos));
  },
);

export const htmlBlockInputRule = new InputRule(
  /^<([a-zA-Z][a-zA-Z0-9-]*)\b[^<>]*>[\s\S]*<\/\1>$/,
  (state, match, start) => {
    const tag = String(match[1] ?? '').toLowerCase();
    if (!DIRECT_BLOCK_HTML_TAGS.has(tag)) return null;
    const $start = state.doc.resolve(start);
    if (!$start.parent.isTextblock || $start.parentOffset !== 0) return null;
    const type = state.schema.nodes.mica_html_block;
    if (!type) return null;
    const value = String(match[0] ?? '');
    const parentPos = $start.before();
    let tr = state.tr.replaceWith(parentPos, $start.after(), type.create({ value }));
    const edge = createBlockEdgeSelection(tr.doc, parentPos, 1);
    if (edge) tr = tr.setSelection(edge);
    return tr;
  },
);

/**
 * `</` 标签补全会在一笔程序事务里直接写入整个闭合标签，不会再次产生用户输入的 `>`，
 * 因而单靠 htmlBlockInputRule 永远等不到触发点。这里在任意文档事务后只检查当前纯文本块，
 * 完整块 HTML 一旦闭合就立即提升为 mica_html_block；不完整源码和混合行内内容完全不碰。
 */
export const htmlBlockAutoConvertPlugin = $prose(() =>
  new Plugin({
    appendTransaction: (transactions, _oldState, state) => {
      if (!transactions.some((transaction) => transaction.docChanged)) return null;
      const { selection } = state;
      if (!(selection instanceof TextSelection) || !selection.empty) return null;
      const { $from } = selection;
      const paragraph = $from.parent;
      if (!paragraph.isTextblock || paragraph.type.name !== 'paragraph') return null;
      if (paragraph.childCount && !Array.from({ length: paragraph.childCount }, (_, index) => paragraph.child(index)).every((child) => child.isText)) {
        return null;
      }
      const match = /^<([a-zA-Z][a-zA-Z0-9-]*)\b[^<>]*>[\s\S]*<\/\1>$/.exec(paragraph.textContent);
      if (!match || !DIRECT_BLOCK_HTML_TAGS.has(match[1].toLowerCase())) return null;

      const type = state.schema.nodes.mica_html_block;
      if (!type) return null;
      const paragraphPos = $from.before();
      const containerDepth = $from.depth - 1;
      const index = $from.index(containerDepth);
      if (!$from.node(containerDepth).canReplaceWith(index, index + 1, type)) return null;

      let tr = state.tr.replaceWith(
        paragraphPos,
        paragraphPos + paragraph.nodeSize,
        type.create({ value: paragraph.textContent }),
      );
      const edge = createBlockEdgeSelection(tr.doc, paragraphPos, 1);
      if (edge) tr = tr.setSelection(edge);
      return tr;
    },
  }),
);
// ===== 标签补全：输入 `</` 自动补出「最近一个未闭合标签」的闭合形 =====
// 用户澄清：不要弹窗让用户选，只需补全最近的未闭合标签即可。故不做下拉补全 UI，
// 用 InputRule：键入 `/`（紧接 `<` 成 `</`）时，扫描块内光标前文本算出最近未闭合标签名，补成 `</tag>`。
// 空元素（br/img/hr 等）无需闭合、不参与；已配对的标签会出栈。
const VOID_TAGS = new Set([
  'br', 'img', 'hr', 'input', 'meta', 'link', 'area', 'base', 'col', 'embed', 'source', 'track', 'wbr',
]);

// 扫描 text 里的标签，返回栈顶（=最近一个未闭合标签名）；都闭合/无标签 → null。
function nearestUnclosedTag(text: string): string | null {
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^<>]*)?(\/?)>/g;
  const stack: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const slash = m[1];
    const name = m[2].toLowerCase();
    const selfClose = m[3];
    if (selfClose || VOID_TAGS.has(name)) continue; // 自闭合 / 空元素不入栈
    if (slash) {
      // 闭合标签：从栈顶往下找同名的弹出（容忍中间未闭合的异常嵌套）。
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k] === name) { stack.length = k; break; }
      }
    } else {
      stack.push(name);
    }
  }
  return stack.length ? stack[stack.length - 1] : null;
}

// `</` → `</tag>`：补出最近未闭合标签的闭合形，光标落到补全之后。
// **承重坑**：InputRule 触发时只有 `<` 在文档里（在 [start,end]），刚打的 `/` 被规则消费、不会自动插入。
// 故必须补 `/${tag}>`（含斜杠），否则会得到 `<sup>ok<sup>`（丢了斜杠＝又一个开标签，不渲染）。
export const htmlCloseTagInputRule = new InputRule(/<\/$/, (state, _match, start, end) => {
  const $start = state.doc.resolve(start);
  if (!$start.parent.isTextblock) return null;
  // **冲突修复**：光标后若已紧跟 `tagname>`（如 `<sup>ok<|sup>` 里在 `<` 后插 `/`），说明用户是把现有 `<tag>`
  // 改成 `</tag>`、只想插一个 `/`——此时**不补全**（返回 null 让 `/` 正常插入），否则会多补 `/sup>` 致 `sup>` 落单。
  // 补完整后由 inlineSource tokenizer 即时识别。仅当光标后不是「现成标签收尾」时才主动补全。
  const after = state.doc.textBetween(end, $start.end(), '\n', '\n');
  if (/^[a-zA-Z][a-zA-Z0-9-]*\s*>/.test(after)) return null;
  const before = state.doc.textBetween($start.start(), start, '\n', '\n'); // `<`（`</` 的 `<`）之前的块内文本
  const tag = nearestUnclosedTag(before);
  if (!tag) return null;
  const closing = `/${tag}>`;
  const tr = state.tr.insertText(closing, end);
  return tr.setSelection(TextSelection.create(tr.doc, end + closing.length));
});
