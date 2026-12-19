// GFM 和扩展 HTML 共用同一套可编辑表格节点。保存时优先写管道表格，只有超出 GFM 表达范围才写 HTML。
//
// 存储约定（见 docs/表格HTML改造计划.md）：
//   - 结构性（colspan/rowspan、列对齐 text-align、整表对齐 margin）→ 标准内联 HTML/style，跨应用可移植；
//   - 装饰性（圆角 radius、线宽 border、预设 preset）→ table 的 data-* 属性 + class，.md 干净、每表单独设，
//     别的渲染器忽略时仍是一张普通表格。
//
// 关键：**toDOM（编辑器内实时渲染）** 可以把 radius/border 直接写成内联 style 好让编辑器即时生效；
// **serializeTable（写进 .md）** 则写成 data-* 属性保持 .md 干净。两者都从同一份 node.attrs 派生。
import { DOMParser as PMDOMParser, DOMSerializer, Fragment, Slice } from '@milkdown/prose/model';
import { writeEditorClipboard } from './nativeClipboard';
import { hasImageExtensions, type ImageAttrs } from './imageNode';
import type { Node as ProseNode, Schema, ResolvedPos } from '@milkdown/prose/model';
import {
  tableNodes,
  tableEditing,
  goToNextCell,
  isInTable,
  selectedRect,
  findTable,
  CellSelection,
  TableMap,
  mergeCells,
  splitCell,
  addRowBefore,
  addRowAfter,
  addColumnBefore,
  addColumnAfter,
  addRow,
  removeRow,
  addColumn,
  removeColumn,
  deleteRow,
  deleteColumn,
  deleteTable,
} from '@milkdown/prose/tables';
import { keymap } from '@milkdown/prose/keymap';
import { Plugin, PluginKey, Selection, TextSelection, NodeSelection } from '@milkdown/prose/state';
import type { EditorState, Transaction } from '@milkdown/prose/state';
import { Decoration, DecorationSet } from '@milkdown/prose/view';
import type { EditorView as ProseEditorView } from '@milkdown/prose/view';
import { $nodeSchema, $prose, $remark } from '@milkdown/utils';
import { requestBoundaryBlockDelete, setBlockEdgeSelection } from './core/blockBoundary';

export type CellAlign = 'left' | 'center' | 'right';
export type TableAlign = 'left' | 'center' | 'right';
export type TableWidth = 'full' | 'auto'; // full=占满编辑行宽，auto=自适应内容宽
export type TablePreset = 'plain' | '3line' | 'grid' | 'borderless' | 'rainbow' | 'zebra';

// ===== prosemirror-tables 基础节点（含自定义 alignment 单元格属性）=====
// cellContent 用 'block+'：单元格可放段落/列表等块；DOMParser 会把裸内联自动包进段落。
const base = tableNodes({
  tableGroup: 'block',
  cellContent: 'block+',
  cellAttributes: {
    alignment: {
      default: null,
      getFromDOM: (dom) => (dom as HTMLElement).style.textAlign || null,
      setDOMAttr: (value, attrs) => {
        if (value) attrs.style = `${(attrs.style as string) ?? ''}text-align:${value};`;
      },
    },
    // 单元格底色：存内联 background-color（标准、可移植，跨格多选可批量设）。
    background: {
      default: null,
      getFromDOM: (dom) => (dom as HTMLElement).style.backgroundColor || null,
      setDOMAttr: (value, attrs) => {
        if (value) attrs.style = `${(attrs.style as string) ?? ''}background-color:${value};`;
      },
    },
    // 单元格文字颜色：存内联 color（整格文字色，非行内片段；与底色同套机制）。
    textColor: {
      default: null,
      getFromDOM: (dom) => (dom as HTMLElement).style.color || null,
      setDOMAttr: (value, attrs) => {
        if (value) attrs.style = `${(attrs.style as string) ?? ''}color:${value};`;
      },
    },
  },
});

// ===== 工具：attrs ↔ 样式/HTML =====

function tableClass(preset: unknown): string {
  return preset && preset !== 'plain' ? `mica-table mica-table-${preset}` : 'mica-table';
}

// 整表对齐 → margin（标准、可移植）。左对齐是默认，不写。
function tableAlignStyle(align: unknown): string {
  if (align === 'center') return 'margin-left:auto;margin-right:auto;';
  if (align === 'right') return 'margin-left:auto;margin-right:0;';
  return '';
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;');
}

// 单段落单元格解包成纯内联（`<td><p>x</p></td>` → `<td>x</td>`），让 .md 更干净。
// 重新解析时 DOMParser 会把裸内联自动包回段落，往返安全。
function unwrapSingleParagraph(html: string): string {
  const m = html.match(/^<p>([\s\S]*)<\/p>$/);
  if (m && !m[1].includes('<p>')) return m[1];
  return html;
}

function pipeTableAlignment(table: ProseNode): (CellAlign | null)[] | null {
  const { width, radius, border, preset, caption } = table.attrs;
  if (width !== 'full' || radius > 0 || (border != null && border !== 1) ||
      (preset && preset !== 'plain') || caption) return null;
  const align: (CellAlign | null)[] = [];
  const header = table.firstChild;
  if (!header?.childCount) return null;
  for (let col = 0; col < header.childCount; col++) align.push(header.child(col).attrs.alignment);
  for (let row = 0; row < table.childCount; row++) {
    const cells = table.child(row);
    if (cells.childCount !== align.length) return null;
    for (let col = 0; col < cells.childCount; col++) {
      const cell = cells.child(col);
      const attrs = cell.attrs;
      const paragraph = cell.firstChild;
      if (cell.type.name !== (row === 0 ? 'table_header' : 'table_cell') ||
          attrs.rowspan !== 1 || attrs.colspan !== 1 || attrs.colwidth ||
          attrs.background || attrs.textColor || (attrs.alignment ?? 'left') !== (align[col] ?? 'left') ||
          cell.childCount !== 1 || !paragraph) return null;
      if (paragraph.type.name === 'image' && !hasImageExtensions(paragraph.attrs as ImageAttrs) &&
          ![paragraph.attrs.src, paragraph.attrs.alt, paragraph.attrs.title].some(value => /[|\r\n]/.test(value ?? ''))) continue;
      if (paragraph.type.name !== 'paragraph') return null;
      if (/^\s|\s$/.test(paragraph.textContent)) return null;
      for (let i = 0; i < paragraph.childCount; i++) {
        const inline = paragraph.child(i);
        if (!inline.isText && inline.type.name !== 'hardbreak') return null;
        const value = inline.text ?? '';
        if (/[\r\n]/.test(value)) return null;
        // 这些源码直接交给 stringify，未经 GFM 的管道转义。保留 HTML 后备格式以免拆成两格。
        if (value.includes('|') && inline.marks.some(mark =>
          ['mica_inline_math_source', 'mica_html_inline_source', 'mica_inline_link_source',
            'mica_inline_format_marker'].includes(mark.type.name))) return null;
      }
    }
  }
  return align;
}

// PM 表格节点 → 单行 `<table>` HTML（**无空行**，否则 remark 会把它拆成多个 html 节点而解析失败）。
function serializeTable(node: ProseNode): string {
  const serializer = DOMSerializer.fromSchema(node.type.schema);
  const doc = window.document;
  const rowsHtml: string[] = [];
  node.forEach((row) => {
    const cellsHtml: string[] = [];
    row.forEach((cell) => {
      const tag = cell.type.name === 'table_header' ? 'th' : 'td';
      const a: string[] = [];
      const colspan = cell.attrs.colspan as number;
      const rowspan = cell.attrs.rowspan as number;
      if (colspan && colspan !== 1) a.push(`colspan="${colspan}"`);
      if (rowspan && rowspan !== 1) a.push(`rowspan="${rowspan}"`);
      if (cell.attrs.colwidth) a.push(`data-colwidth="${cell.attrs.colwidth.join(',')}"`);
      // 单元格内联样式：对齐 + 底色 + 文字色（都从 cell.attrs 派生，往返靠各属性的 getFromDOM/setDOMAttr）。
      const styleParts: string[] = [];
      const align = cell.attrs.alignment as CellAlign | null;
      if (align && align !== 'left') styleParts.push(`text-align:${align}`);
      const bg = cell.attrs.background as string | null;
      if (bg) styleParts.push(`background-color:${bg}`);
      const fg = cell.attrs.textColor as string | null;
      if (fg) styleParts.push(`color:${fg}`);
      if (styleParts.length) a.push(`style="${styleParts.join(';')}"`);
      const frag = serializer.serializeFragment(cell.content, { document: doc });
      const holder = doc.createElement('div');
      holder.appendChild(frag);
      const inner = unwrapSingleParagraph(holder.innerHTML);
      cellsHtml.push(`<${tag}${a.length ? ' ' + a.join(' ') : ''}>${inner}</${tag}>`);
    });
    rowsHtml.push(`<tr>${cellsHtml.join('')}</tr>`);
  });

  const { align, width, radius, border, preset, caption } = node.attrs;
  const tableAttrs: string[] = [`class="${tableClass(preset)}"`];
  if (caption) tableAttrs.push(`data-caption="${escapeAttr(String(caption))}"`);
  if (width === 'auto') tableAttrs.push('data-width="auto"');
  if (radius != null) tableAttrs.push(`data-radius="${radius}"`);
  if (border != null) tableAttrs.push(`data-border="${border}"`);
  // 整表对齐只在 auto 宽度下有意义（full 时占满，margin 无效）；style 仍写出以保可移植。
  const style = width === 'auto' ? tableAlignStyle(align) : '';
  if (style) tableAttrs.push(`style="${style}"`);
  return `<table ${tableAttrs.join(' ')}><tbody>${rowsHtml.join('')}</tbody></table>`;
}

// `<table>` HTML 串 → PM 表格节点。用 PM 的 DOMParser（依各节点 parseDOM 规则还原 colspan/对齐/标记等）。
// 也供 WinUI 启动器经 editor.insertTable 直接发 HTML 插入复用。
export function parseHtmlTable(schema: Schema, html: string): ProseNode | null {
  const trimmed = html.trim();
  if (!trimmed) return null;
  // 解析容器保持惰性，避免原始本地图在 PM 接管前按编辑器页面地址发起加载。
  const template = window.document.createElement('template');
  template.innerHTML = trimmed;
  const wrapper = template.content;
  if (!wrapper.querySelector('table')) return null;
  const parser = PMDOMParser.fromSchema(schema);
  const docNode = parser.parse(wrapper);
  let result: ProseNode | null = null;
  docNode.descendants((n) => {
    if (result) return false;
    if (n.type.name === 'table') {
      result = n;
      return false;
    }
    return true;
  });
  return result;
}

// 粘贴进表格时归一化剪贴板 slice：若 slice 里含 table 节点（不论被 .mica-table-scroll 外层 div、段落
// 或其它包了几层），抽出该 table 重建成「裸 table」slice（openStart/openEnd=0）。这样 prosemirror-tables
// 的 handlePaste→pastedCells 才能**稳定**识别成「单元格」去铺填（自动扩行列），而非把整张表当成块插进
// 单元格里嵌套——bug「有时正常铺、有时整表嵌套」的根因正是：ProseMirror 默认解析出的 preProcessedSlice
// 时而是干净 table-role 结构（识别成单元格）、时而被外层 div/段落包裹（识别不出 → 退化成整表嵌套）。
// 仅当光标在表格内才介入；不在表内原样返回（粘进正文仍是整表）。经 transformPasted 接入，故 tableEditing
// 与 milkdown clipboard 拿到的都是这份归一化后的 slice。
export function normalizeTablePasteSlice(view: ProseEditorView, slice: Slice): Slice {
  if (!isInTable(view.state)) return slice;
  let table: ProseNode | null = null;
  const scan = (frag: Fragment) => {
    frag.forEach((n) => {
      if (table) return;
      if (n.type.name === 'table') table = n;
      else scan(n.content);
    });
  };
  scan(slice.content);
  return table ? new Slice(Fragment.from(table), 0, 0) : slice;
}

// ===== 节点 schema 注册（Milkdown $nodeSchema）=====

// row/cell/header：整表已由 table 节点统一 序列化/反序列化，故它们的 md runner 永不匹配（占位）。
// parseDOM/toDOM 仍来自 base，供 PM 的 DOMParser/DOMSerializer 用。
const neverMd = {
  parseMarkdown: { match: () => false, runner: () => {} },
  toMarkdown: { match: () => false, runner: () => {} },
} as const;

export const tableSchema = $nodeSchema('table', () => ({
  ...base.table,
  attrs: {
    align: { default: null },
    width: { default: 'full' }, // 'full' 占满 / 'auto' 自适应
    radius: { default: null },
    border: { default: null },
    preset: { default: null },
    caption: { default: '' },
  },
  parseDOM: [
    {
      tag: 'table',
      getAttrs: (dom: HTMLElement) => {
        const radiusRaw = dom.getAttribute('data-radius');
        const borderRaw = dom.getAttribute('data-border');
        let preset: string | null = null;
        dom.classList.forEach((c) => {
          if (c.startsWith('mica-table-')) preset = c.slice('mica-table-'.length);
        });
        const width = dom.getAttribute('data-width') === 'auto' ? 'auto' : 'full';
        const ml = dom.style.marginLeft;
        const mr = dom.style.marginRight;
        let align: TableAlign | null = null;
        if (ml === 'auto' && mr === 'auto') align = 'center';
        else if (ml === 'auto') align = 'right';
        return {
          align,
          width,
          radius: radiusRaw != null && radiusRaw !== '' ? Number(radiusRaw) : null,
          border: borderRaw != null && borderRaw !== '' ? Number(borderRaw) : null,
          preset,
          caption: dom.getAttribute('data-caption') ?? '',
        };
      },
    },
  ],
  toDOM: (node: ProseNode) => {
    const { align, width, radius, border, preset, caption } = node.attrs;
    const noRadius = preset === '3line' || preset === 'borderless'; // 三线表/无框线强制直角（圆角会让贯穿线显得断/弯）
    const attrs: Record<string, string> = { class: tableClass(preset) };
    if (width === 'auto') attrs['data-width'] = 'auto';
    if (radius != null) attrs['data-radius'] = String(radius);
    if (border != null) attrs['data-border'] = String(border);
    // 实时渲染：把宽度/对齐/圆角/线宽直接写成内联 style（圆角靠 border-collapse:separate+overflow:hidden
    // 裁切，见 editor.css）；线宽给单元格用的 CSS 变量。full 宽度 → width:100%；auto → 不写宽度（CSS auto）+ margin 对齐。
    const styleParts: string[] = [];
    if (width === 'auto') styleParts.push(tableAlignStyle(align));
    else styleParts.push('width:100%;');
    if (radius != null && !noRadius) {
      styleParts.push(`border-radius:${radius}px;`);
      styleParts.push(`--mica-table-radius:${radius}px;`);
    }
    if (border != null) styleParts.push(`--mica-table-border-width:${border}px;`);
    const style = styleParts.join('');
    if (style) attrs.style = style;
    // 外层只承载横向滚动和整块几何；旧 caption 属性继续往返，避免保存旧文档时静默丢数据，
    // 但编辑器不再渲染或编辑表题。
    const wrapperAttrs: Record<string, string> = {
      class: 'mica-table-scroll',
      'data-width': width === 'auto' ? 'auto' : 'full',
      'data-align': align ?? 'left',
      'data-caption': String(caption ?? ''),
      style: `--mica-table-radius:${noRadius ? 0 : radius ?? 0}px;`,
    };
    return ['div', wrapperAttrs, ['table', attrs, ['tbody', 0]]];
  },
  parseMarkdown: {
    match: (node) => node.type === 'table' || node.type === 'mica_html_table',
    runner: (state, node, type) => {
      if (node.type === 'mica_html_table') {
        const pmNode = parseHtmlTable(state.schema, String(node.value ?? ''));
        if (pmNode) state.push(pmNode);
        return;
      }
      const rows = node.children ?? [];
      const align = node.align as (CellAlign | null)[] | undefined;
      const columns = rows[0]?.children?.length ?? 0;
      const { table_row, table_header, table_cell } = state.schema.nodes;
      state.openNode(type);
      rows.forEach((row, index) => {
        state.openNode(table_row);
        for (let col = 0; col < columns; col++) {
          state.openNode(index === 0 ? table_header : table_cell, { alignment: align?.[col] ?? null });
          state.next(row.children?.[col]?.children ?? [{ type: 'paragraph', children: [] }]);
          state.closeNode();
        }
        state.closeNode();
      });
      state.closeNode();
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'table',
    runner: (state, node) => {
      const align = pipeTableAlignment(node);
      if (!align) {
        state.addNode('html', undefined, serializeTable(node));
        return;
      }
      state.openNode('table', undefined, { align });
      node.forEach(row => {
        state.openNode('tableRow');
        row.forEach(cell => {
          state.openNode('tableCell');
          const content = cell.firstChild!;
          if (content.type.name === 'image') {
            const { src, alt, title } = content.attrs;
            state.addNode('image', undefined, undefined, { url: src, alt, title });
          } else {
            content.forEach(inline => {
              if (inline.type.name === 'hardbreak') state.addNode('html', undefined, '<br>');
              else state.next(inline);
            });
          }
          state.closeNode();
        });
        state.closeNode();
      });
      state.closeNode();
    },
  },
}));

export const tableRowSchema = $nodeSchema('table_row', () => ({ ...base.table_row, ...neverMd }));
export const tableCellSchema = $nodeSchema('table_cell', () => ({ ...base.table_cell, ...neverMd }));
export const tableHeaderSchema = $nodeSchema('table_header', () => ({ ...base.table_header, ...neverMd }));

// 单独标记 HTML 表格，避免被通用 HTML schema 接管。GFM 表格直接走 mdast。
interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
}

function isTableHtml(value: unknown): boolean {
  return typeof value === 'string' && /^\s*<table[\s>]/i.test(value);
}

function isTableHtmlNode(n: MdNode): boolean {
  return n.type === 'html' && isTableHtml(n.value);
}

// remark 往返后，独立的 `<table>` 常被当成「行内 html」包进一个段落里（段落只能装内联，表格塞进去会让
// 解析器报 "Cannot create node for paragraph"）。故把段落里的表格 html 提升到块级，前后非空文本仍留作段落。
function liftTablesFromParagraph(p: MdNode): MdNode[] {
  const result: MdNode[] = [];
  let buffer: MdNode[] = [];
  const flush = () => {
    if (buffer.some((b) => !(b.type === 'text' && !String(b.value ?? '').trim()))) {
      result.push({ type: 'paragraph', children: buffer });
    }
    buffer = [];
  };
  for (const k of p.children ?? []) {
    if (isTableHtmlNode(k)) {
      flush();
      result.push({ type: 'mica_html_table', value: k.value });
    } else {
      buffer.push(k);
    }
  }
  flush();
  return result;
}

function transformTree(node: MdNode): void {
  if (!node.children) return;
  const out: MdNode[] = [];
  for (const child of node.children) {
    if (isTableHtmlNode(child)) {
      out.push({ ...child, type: 'mica_html_table' });
      continue;
    }
    if (child.type === 'paragraph' && child.children?.some(isTableHtmlNode)) {
      out.push(...liftTablesFromParagraph(child));
      continue;
    }
    transformTree(child);
    out.push(child);
  }
  node.children = out;
}

export const micaTableRemark = $remark('micaHtmlTable', () => () => (tree: unknown) => {
  transformTree(tree as MdNode);
});

// 单元格装饰统一由 TableMap 计算：
//   1. 表格最右/最下边缘用于去掉重复边框；
//   2. CellSelection 只画所选范围的外轮廓；全表范围复用整块描边，不叠底色/逐格内框。
// 不用 DOM 的 :first/:last-child 判断，因为 rowspan/colspan 下 DOM 顺序不等于视觉网格边界。
function tableEdgeDecorations(state: EditorState): DecorationSet {
  const classesByPos = new Map<number, Set<string>>();
  const addClass = (pos: number, className: string) => {
    let classes = classesByPos.get(pos);
    if (!classes) {
      classes = new Set<string>();
      classesByPos.set(pos, classes);
    }
    classes.add(className);
  };

  state.doc.descendants((node, pos) => {
    if (node.type.name !== 'table') return true; // 继续下钻找表格（表格不嵌套，命中即不再进内部）
    const map = TableMap.get(node);
    const tableStart = pos + 1;
    const seen = new Set<number>();
    for (const rel of map.map) {
      if (seen.has(rel)) continue;
      seen.add(rel);
      const r = map.findCell(rel);
      const cellPos = tableStart + rel;
      if (r.right === map.width) addClass(cellPos, 'mica-edge-right');
      if (r.bottom === map.height) addClass(cellPos, 'mica-edge-bottom');
    }
    return false; // 不进入表格内部
  });

  const decos: Decoration[] = [];
  for (const [pos, classes] of classesByPos) {
    const cell = state.doc.nodeAt(pos);
    if (cell) decos.push(Decoration.node(pos, pos + cell.nodeSize, { class: [...classes].join(' ') }));
  }

  return decos.length ? DecorationSet.create(state.doc, decos) : DecorationSet.empty;
}

const tableEdgeDecorationKey = new PluginKey<DecorationSet>('mica-table-edge-decoration');

function selectionTouchesTable(state: EditorState): boolean {
  const selection = state.selection;
  if (selection instanceof CellSelection) return true;
  if (selection instanceof NodeSelection && selection.node.type.name === 'table') return true;
  for (let depth = selection.$from.depth; depth > 0; depth--) {
    if (selection.$from.node(depth).type.name === 'table') return true;
  }
  return false;
}

function tableDecorations(state: EditorState): DecorationSet {
  const edges = tableEdgeDecorationKey.getState(state) ?? DecorationSet.empty;
  const selection = state.selection;
  if (!(selection instanceof CellSelection)) return edges;
  const table = selection.$anchorCell.node(-1);
  const start = selection.$anchorCell.start(-1);
  const map = TableMap.get(table);
  const rect = map.rectBetween(selection.$anchorCell.pos - start, selection.$headCell.pos - start);
  if (rect.left !== 0 || rect.top !== 0 || rect.right !== map.width || rect.bottom !== map.height) return edges;
  // 完整单元格范围直接复用块范围的 DOM 装饰，几何和外扩距离完全一致。
  return DecorationSet.create(state.doc, [
    ...edges.find(),
    Decoration.node(start - 1, start - 1 + table.nodeSize, { class: 'mica-document-selected-block' }),
  ]);
}


// 使用独立矩形而不是拼接单元格边框；跨行格只参与网格定位，不扩张选区。
function tableSelectionView(view: ProseEditorView) {
  const outline = document.createElement('div');
  outline.className = 'mica-cell-selection-outline';
  // 单元格 DOMRect 已是缩放后的视口坐标；选框须挂在 body zoom 外，避免二次缩放。
  view.dom.ownerDocument.documentElement.append(outline);
  let frame = 0;
  let dragFrame = 0;
  let dragTable: HTMLElement | null = null;
  let pointer: MouseEvent | null = null;
  const draw = () => {
    frame = 0;
    outline.hidden = true;
    const sel = view.state.selection;
    if (!(sel instanceof CellSelection)) return;
    const start = sel.$anchorCell.start(-1);
    const table = sel.$anchorCell.node(-1);
    const map = TableMap.get(table);
    const range = map.rectBetween(sel.$anchorCell.pos - start, sel.$headCell.pos - start);
    if (range.left === 0 && range.top === 0 && range.right === map.width && range.bottom === map.height) return;
    const wrapper = view.nodeDOM(start - 1) as HTMLElement | null;
    const dom = wrapper?.querySelector('table');
    if (!dom || !wrapper || !dom.getClientRects().length) return;
    const rows = Array.from(dom.rows);
    const bounds = dom.getBoundingClientRect();
    const xs = new Map<number, number>();
    for (const rel of new Set(map.map)) {
      const cell = view.nodeDOM(start + rel) as HTMLElement | null;
      if (!cell) continue;
      const r = map.findCell(rel), box = cell.getBoundingClientRect();
      xs.set(r.left, box.left); xs.set(r.right, box.right);
    }
    // 被完全跨越的网格线没有可见单元格边缘时，按跨列格内的网格比例定位。
    const xAt = (col: number) => {
      if (xs.has(col)) return xs.get(col)!;
      const keys = [...xs.keys()].sort((a, b) => a - b);
      const left = keys.filter(k => k < col).pop() ?? 0;
      const right = keys.find(k => k > col) ?? map.width;
      return (xs.get(left) ?? bounds.left) + ((xs.get(right) ?? bounds.right) - (xs.get(left) ?? bounds.left)) * (col - left) / (right - left);
    };
    const top = rows[range.top]?.getBoundingClientRect().top ?? bounds.top;
    const bottom = range.bottom < rows.length ? rows[range.bottom].getBoundingClientRect().top : bounds.bottom;
    const left = xAt(range.left), right = xAt(range.right);
    const clip = wrapper.getBoundingClientRect();
    Object.assign(outline.style, {
      left: `${left}px`, top: `${top}px`, width: `${right - left}px`, height: `${bottom - top}px`,
      clipPath: `inset(0 ${Math.max(0, right - clip.right)}px 0 ${Math.max(0, clip.left - left)}px)`,
    });
    outline.hidden = false;
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(draw); };
  const stop = () => { cancelAnimationFrame(dragFrame); dragFrame = 0; dragTable = null; pointer = null; };
  const tick = () => {
    dragFrame = 0;
    if (!dragTable || !pointer) return;
    const sel = view.state.selection;
    if (sel instanceof CellSelection) {
      const box = dragTable.getBoundingClientRect();
      const edge = 28;
      const speed = pointer.clientX > box.right - edge ? Math.min(18, (pointer.clientX - box.right + edge) / 2)
        : pointer.clientX < box.left + edge ? -Math.min(18, (box.left + edge - pointer.clientX) / 2) : 0;
      if (speed) {
        dragTable.scrollLeft += speed;
        const el = document.elementFromPoint(Math.max(box.left + 2, Math.min(box.right - 2, pointer.clientX)), pointer.clientY)?.closest('td,th');
        if (el && dragTable.contains(el)) {
          const $pos = view.state.doc.resolve(view.posAtDOM(el, 0));
          for (let d = $pos.depth; d > 0; d--) {
            if (['cell', 'header_cell'].includes($pos.node(d).type.spec.tableRole ?? '')) {
              const next = CellSelection.create(view.state.doc, sel.$anchorCell.pos, $pos.before(d));
              if (!next.eq(sel)) view.dispatch(view.state.tr.setSelection(next));
              break;
            }
          }
        }
        schedule();
      }
    }
    dragFrame = requestAnimationFrame(tick);
  };
  const down = (e: MouseEvent) => {
    if (e.button !== 0) return;
    stop();
    dragTable = (e.target as Element).closest<HTMLElement>('.mica-table-scroll');
    if (dragTable) { pointer = e; dragFrame = requestAnimationFrame(tick); }
  };
  const move = (e: MouseEvent) => { if (!(e.buttons & 1)) stop(); else pointer = e; };
  window.addEventListener('mousedown', down, true);
  window.addEventListener('mousemove', move, true);
  window.addEventListener('mouseup', stop, true);
  window.addEventListener('blur', stop);
  window.addEventListener('scroll', schedule, true);
  window.addEventListener('resize', schedule);
  window.addEventListener('mica:block-boundary-layout', schedule);
  const resize = new ResizeObserver(schedule); resize.observe(view.dom);
  schedule();
  return { update: schedule, destroy() {
    stop(); cancelAnimationFrame(frame); resize.disconnect(); outline.remove();
    window.removeEventListener('mousedown', down, true); window.removeEventListener('mousemove', move, true);
    window.removeEventListener('mouseup', stop, true); window.removeEventListener('blur', stop);
    window.removeEventListener('scroll', schedule, true); window.removeEventListener('resize', schedule);
    window.removeEventListener('mica:block-boundary-layout', schedule);
  } };
}

// 合并后没有任何单元格起止的网格线已失去语义，压缩真实结构而非隐藏计数。
function mergeAndCompact(state: EditorState, dispatch: ProseEditorView['dispatch']) {
  return mergeCells(state, tr => {
    const found = findTable(tr.selection.$from);
    if (!found) { dispatch(tr); return; }
    const table = found.node, map = TableMap.get(table);
    const cells = [...new Set(map.map)].map(pos => ({ pos, rect: map.findCell(pos), node: table.nodeAt(pos)! }));
    const ys = [...new Set([0, map.height, ...cells.flatMap(c => [c.rect.top, c.rect.bottom])])].sort((a,b) => a-b);
    const xs = [...new Set([0, map.width, ...cells.flatMap(c => [c.rect.left, c.rect.right])])].sort((a,b) => a-b);
    if (ys.length === map.height + 1 && xs.length === map.width + 1) { dispatch(tr); return; }
    const rows: ProseNode[] = [];
    for (const y of ys.slice(0, -1)) {
      const content = cells.filter(c => c.rect.top === y).sort((a,b) => a.rect.left - b.rect.left).map(c => {
        const colwidth = c.node.attrs.colwidth as number[] | null;
        const widths = xs.filter(x => x >= c.rect.left && x < c.rect.right).map(x => {
          const end = xs[xs.indexOf(x) + 1];
          return colwidth?.slice(x - c.rect.left, end - c.rect.left).reduce((a,b) => a+b, 0) ?? 0;
        });
        return c.node.type.create({ ...c.node.attrs,
          rowspan: ys.indexOf(c.rect.bottom) - ys.indexOf(c.rect.top),
          colspan: xs.indexOf(c.rect.right) - xs.indexOf(c.rect.left), colwidth: colwidth ? widths : null,
        }, c.node.content, c.node.marks);
      });
      rows.push(table.child(y).type.create(table.child(y).attrs, content));
    }
    const compact = table.type.create(table.attrs, rows, table.marks);
    const anchor = tr.selection instanceof CellSelection
      ? map.findCell(tr.selection.$anchorCell.pos - found.pos - 1) : null;
    tr.replaceWith(found.pos, found.pos + table.nodeSize, compact);
    if (anchor) {
      const compactMap = TableMap.get(compact);
      const rel = compactMap.map[ys.indexOf(anchor.top) * compactMap.width + xs.indexOf(anchor.left)];
      tr.setSelection(CellSelection.create(tr.doc, found.pos + 1 + rel));
    } else tr.setSelection(Selection.near(tr.doc.resolve(found.pos + 2)));
    dispatch(tr);
  });
}

export function createPipeTableOnEnter(view: ProseEditorView): boolean {
  const { state } = view; const { $from, empty } = state.selection;
  if (!empty || $from.parent.type.name !== 'paragraph' || $from.parentOffset !== $from.parent.content.size || isInTable(state)) return false;
  const text = $from.parent.textContent.trim();
  if (!/^\|.*\|$/.test(text)) return false;
  const values = text.slice(1, -1).split(/(?<!\\)\|/).map(value => value.trim().replace(/\\\|/g, '|'));
  if (!values.length) return false;
  const { schema } = state;
  const row = schema.nodes.table_row.create(null, values.map(value => schema.nodes.table_header.create(null,
    schema.nodes.paragraph.create(null, value ? schema.text(value) : null))));
  const body = schema.nodes.table_row.create(null, values.map(() => schema.nodes.table_cell.createAndFill()!));
  const table = schema.nodes.table.create(null, [row, body]);
  const pos = $from.before();
  const tr = state.tr.replaceWith(pos, $from.after(), table);
  tr.setSelection(Selection.near(tr.doc.resolve(pos + 1 + row.nodeSize + 2)));
  view.dispatch(tr.scrollIntoView()); return true;
}

// 空格没有文字可拖选；超过拖动阈值后直接选择该格，并可继续扩展到同表其他格。
// 只接管空段落单元格，不改变有内容单元格的文字拖选或修饰键手势。
function emptyCellDragView(view: ProseEditorView) {
  let cancelDrag = () => {};
  const cellAt = (element: Element | null) => {
    const dom = element?.closest('td, th');
    if (!dom || !view.dom.contains(dom)) return null;
    const $pos = view.state.doc.resolve(view.posAtDOM(dom, 0));
    for (let d = $pos.depth; d > 0; d--) {
      const node = $pos.node(d);
      if (node.type.spec.tableRole === 'cell' || node.type.spec.tableRole === 'header_cell') {
        return { pos: $pos.before(d), node, table: dom.closest('table') };
      }
    }
    return null;
  };
  const onDown = (down: MouseEvent) => {
    if (!view.editable || down.button !== 0 || down.shiftKey || down.ctrlKey || down.metaKey || down.altKey) return;
    const anchor = cellAt(down.target instanceof Element ? down.target : null);
    if (!anchor || anchor.node.childCount !== 1 || anchor.node.firstChild?.type.name !== 'paragraph' ||
      anchor.node.firstChild.content.size !== 0) return;
    cancelDrag();
    const doc = view.state.doc;
    let dragging = false;
    down.preventDefault();
    down.stopImmediatePropagation();
    view.dispatch(view.state.tr.setSelection(Selection.near(doc.resolve(anchor.pos + 1))));
    view.focus();
    const move = (event: MouseEvent) => {
      if (!view.dom.isConnected || view.state.doc !== doc) { cancelDrag(); return; }
      if (!dragging && Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < 4) return;
      const head = cellAt(document.elementFromPoint(event.clientX, event.clientY));
      if (!head || head.table !== anchor.table) return;
      dragging = true;
      event.preventDefault();
      event.stopImmediatePropagation();
      const selection = CellSelection.create(doc, anchor.pos, head.pos);
      if (!selection.eq(view.state.selection)) view.dispatch(view.state.tr.setSelection(selection));
    };
    const onMove = (event: MouseEvent) => {
      if (!(event.buttons & 1)) { cancelDrag(); return; }
      move(event);
    };
    const onUp = (event: MouseEvent) => { move(event); cancelDrag(); };
    cancelDrag = () => {
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', onUp, true);
      window.removeEventListener('blur', cancelDrag);
      cancelDrag = () => {};
    };
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup', onUp, true);
    window.addEventListener('blur', cancelDrag);
  };
  view.dom.addEventListener('mousedown', onDown, true);
  return { destroy() { cancelDrag(); view.dom.removeEventListener('mousedown', onDown, true); } };
}

// ===== prose 插件：cell-selection / 良构维护 + Tab 单元格导航 =====
export const tableProsePlugins = [
  $prose(() => new Plugin({ view: tableSelectionView })),
  $prose(() => new Plugin({ view: emptyCellDragView })),
  // 保留整表 NodeSelection 的块级语义，不让 tableEditing 自动转换为 CellSelection。
  // 单元格拖选继续使用 CellSelection；两者仅统一外框效果。
  $prose(() => tableEditing({ allowTableNodeSelection: true })),
  $prose(() => keymap({ Tab: goToNextCell(1), 'Shift-Tab': goToNextCell(-1) })),
  // 表格边缘去重 + CellSelection 外轮廓（均按 TableMap 计算，合并单元格安全）。
  $prose(() => new Plugin({
    key: tableEdgeDecorationKey,
    state: {
      init: (_config, state) => tableEdgeDecorations(state),
      apply: (tr, decorations, oldState, newState) => {
        if (!tr.docChanged) return decorations;
        // 普通正文输入只平移已有表格边缘，不再逐键遍历全文中的所有表格。
        // 真正处于表格中的编辑、整表选择以及粘贴/拖放仍立即重建。
        const rebuild = selectionTouchesTable(oldState) || selectionTouchesTable(newState) ||
          tr.getMeta('uiEvent') === 'paste' || tr.getMeta('uiEvent') === 'drop';
        return rebuild ? tableEdgeDecorations(newState) : decorations.map(tr.mapping, tr.doc);
      },
    },
    props: { decorations: (state) => tableDecorations(state) },
  })),
  // 表头覆盖维护：任意改文档（合并/插入/粘贴）后，自动把「被表头 rowspan 盖住」的行提升为表头。
  // 无改动时返回 null → 不会自我循环（提升后下一轮已满足不变式）。载入已有表格由 createEditor 兜底跑一次。
  $prose(() =>
    new Plugin({
      appendTransaction: (trs, oldState, newState) => {
        if (!trs.some((t) => t.docChanged)) return null;
        // 表头覆盖规则只可能因表格内部编辑或粘贴/拖放而改变。正文逐键输入时
        // 全文扫描所有表格既没有意义，也是长文档中文输入卡顿的一处确定来源。
        const relevant = selectionTouchesTable(oldState) || selectionTouchesTable(newState) ||
          trs.some((t) => t.getMeta('uiEvent') === 'paste' || t.getMeta('uiEvent') === 'drop');
        return relevant ? enforceHeaderCoverage(newState) : null;
      },
    }),
  ),
];

// ===== 编辑器内表格操作（右键菜单经 editor.tableOp 回传 op 后调用）=====

// 设某列对齐：无 keepTableAlignPlugin，故逐个写该列所有单元格（合并单元格去重）。
function setColumnAlign(view: ProseEditorView, align: CellAlign) {
  const { state } = view;
  if (!isInTable(state)) return;
  const rect = selectedRect(state);
  const map = rect.map;
  let tr = state.tr;
  const seen = new Set<number>();
  for (let col = rect.left; col < rect.right; col++) {
    for (let row = 0; row < map.height; row++) {
      const cellPos = rect.tableStart + map.map[row * map.width + col];
      if (seen.has(cellPos)) continue;
      seen.add(cellPos);
      const cell = state.doc.nodeAt(cellPos);
      if (cell) tr = tr.setNodeMarkup(cellPos, undefined, { ...cell.attrs, alignment: align === 'left' ? null : align });
    }
  }
  if (tr.docChanged) view.dispatch(tr);
}

// 设整表对齐（写 table 节点 align 属性 → toDOM 渲染 margin）。
function setTableAlign(view: ProseEditorView, align: TableAlign) {
  const found = findTable(view.state.selection.$from);
  if (!found) return;
  view.dispatch(
    view.state.tr.setNodeMarkup(found.pos, undefined, {
      ...found.node.attrs,
      align: align === 'left' ? null : align,
    }),
  );
}

// 设整表宽度（full 占满 / auto 自适应）。
function setTableWidth(view: ProseEditorView, width: TableWidth) {
  const found = findTable(view.state.selection.$from);
  if (!found) return;
  view.dispatch(view.state.tr.setNodeMarkup(found.pos, undefined, { ...found.node.attrs, width }));
}

// ===== 浮动工具条用：按「表格节点 pos」直接改整表属性 / 增减行列（不依赖选区）=====
// 浮动条操作的是「鼠标悬停的那张表」（按 pos 定位），而非光标所在表，故都收 pos 参数。
// 全部在 web 内执行（无 IPC）；改完 view.focus() 让后续编辑顺畅。

export interface TableInfo {
  align: TableAlign | null;   // 整表「位置」对齐（margin，仅 auto 宽度有效）
  content: CellAlign | null;  // 整表「内容」对齐（所有单元格统一时报该值，混合则 null → 不高亮）
  width: TableWidth;
  radius: number | null;
  border: number | null;
  preset: TablePreset | null;
  rows: number;
  cols: number;
}

// 读某张表的当前属性 + 行列数（供工具条回填状态/高亮当前项）。
export function getTableInfoAt(view: ProseEditorView, pos: number): TableInfo | null {
  const node = view.state.doc.nodeAt(pos);
  if (!node || node.type.name !== 'table') return null;
  const map = TableMap.get(node);
  // 整表内容对齐：扫所有唯一单元格，全一致才报该值（混合 → null，按钮不高亮）。
  const tableStart = pos + 1;
  const seen = new Set<number>();
  let uniform: CellAlign | undefined;
  let mixed = false;
  for (const rel of map.map) {
    const abs = tableStart + rel;
    if (seen.has(abs)) continue;
    seen.add(abs);
    const cell = view.state.doc.nodeAt(abs);
    const a = (cell?.attrs.alignment as CellAlign | null) ?? 'left';
    if (uniform === undefined) uniform = a;
    else if (uniform !== a) mixed = true;
  }
  return {
    align: (node.attrs.align as TableAlign | null) ?? null,
    content: mixed ? null : (uniform ?? 'left'),
    width: (node.attrs.width as TableWidth) ?? 'full',
    radius: node.attrs.radius == null ? null : (node.attrs.radius as number),
    border: node.attrs.border == null ? null : (node.attrs.border as number),
    preset: (node.attrs.preset as TablePreset | null) ?? null,
    rows: map.height,
    cols: map.width,
  };
}

// 设整表「内容」对齐：把表内所有单元格的 alignment 统一设为 align（left 还原成 null）。
export function setAllCellsAlignAt(view: ProseEditorView, pos: number, align: CellAlign) {
  const node = view.state.doc.nodeAt(pos);
  if (!node || node.type.name !== 'table') return;
  const map = TableMap.get(node);
  const tableStart = pos + 1;
  let tr = view.state.tr;
  const seen = new Set<number>();
  for (const rel of map.map) {
    const abs = tableStart + rel;
    if (seen.has(abs)) continue;
    seen.add(abs);
    const cell = view.state.doc.nodeAt(abs);
    if (cell) tr = tr.setNodeMarkup(abs, undefined, { ...cell.attrs, alignment: align === 'left' ? null : align });
  }
  if (tr.docChanged) view.dispatch(tr);
  view.focus();
}

// 合并 patch 到某张表的 attrs（对齐/宽度/圆角/线宽/预设均走这条）。
export function setTableAttrsAt(view: ProseEditorView, pos: number, patch: Record<string, unknown>) {
  const node = view.state.doc.nodeAt(pos);
  if (!node || node.type.name !== 'table') return;
  view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...patch }));
  view.focus();
}

// 把某张表调整到 targetRows × targetCols：**从右/下边缘**增减（对标用户要求），最大程度保留已有内容与
// 合并——加列追加到最右、加行追加到最底；减列从最右删、减行从最底删（removeColumn/Row 对跨格合并会
// 自动缩 colspan/rowspan，不会炸表）。每步都用「当前 tr.doc」重建 TableRect，因增删后表尺寸/映射会变。
export function resizeTableAt(view: ProseEditorView, pos: number, targetRows: number, targetCols: number) {
  targetRows = Math.max(1, Math.min(50, Math.round(targetRows)));
  targetCols = Math.max(1, Math.min(20, Math.round(targetCols)));
  let tr = view.state.tr;
  const rectOf = () => {
    const table = tr.doc.nodeAt(pos);
    if (!table || table.type.name !== 'table') return null;
    const map = TableMap.get(table);
    return { map, table, tableStart: pos + 1, left: 0, top: 0, right: map.width, bottom: map.height };
  };
  let rect = rectOf();
  if (!rect) return;
  let cols = rect.map.width;
  while (cols < targetCols) { const rc = rectOf(); if (!rc) break; tr = addColumn(tr, rc, rc.map.width); cols++; }
  while (cols > targetCols) { const rc = rectOf(); if (!rc) break; removeColumn(tr, rc, rc.map.width - 1); cols--; }
  let rows = rectOf()?.map.height ?? 0;
  while (rows < targetRows) { const rc = rectOf(); if (!rc) break; tr = addRow(tr, rc, rc.map.height); rows++; }
  while (rows > targetRows) { const rc = rectOf(); if (!rc) break; removeRow(tr, rc, rc.map.height - 1); rows--; }
  if (tr.docChanged) view.dispatch(tr);
  view.focus();
}

// ===== 行/列拖动重排（浮动条「排序」开关启用，详见 tableReorder.ts）=====
// **块模型**：「干净边界」（不被任何跨格跨过的边界）天然把表切成若干**原子块**——两条相邻干净边界之间
// 的行/列因被合并绑在一起、不能拆开，正好是一个「整体」。于是**每个块都可拖动**（拖到任意其它干净边界都合法），
// 合并的行/列只是变成更大的块，不再有「不可拖」的概念。对标用户直觉「跨行/跨列合并的视为一个整体拖动」。
// findCell(map.map[idx]) 返回该网格位被哪个单元格覆盖的矩形（top/left/right/bottom 为网格坐标）。

// 行边界 0..height 是否「干净」（无 rowspan 跨过该边界）→ 可作块分界 / 落点。
export function getCleanRowBoundaries(node: ProseNode): boolean[] {
  const map = TableMap.get(node);
  const res: boolean[] = [];
  for (let b = 0; b <= map.height; b++) {
    if (b === 0 || b === map.height) { res.push(true); continue; }
    let ok = true;
    for (let col = 0; col < map.width; col++) {
      if (map.findCell(map.map[b * map.width + col]).top !== b) { ok = false; break; } // 上方 rowspan 续延进 b 行
    }
    res.push(ok);
  }
  return res;
}

// 列边界 0..width 是否「干净」（无 colspan 跨过该边界）→ 可作块分界 / 落点。
export function getCleanColBoundaries(node: ProseNode): boolean[] {
  const map = TableMap.get(node);
  const res: boolean[] = [];
  for (let b = 0; b <= map.width; b++) {
    if (b === 0 || b === map.width) { res.push(true); continue; }
    let ok = true;
    for (let row = 0; row < map.height; row++) {
      if (map.findCell(map.map[row * map.width + b]).left !== b) { ok = false; break; } // 左侧 colspan 续延进 b 列
    }
    res.push(ok);
  }
  return res;
}

// 把干净边界数组转成「块」区间 [start,end)（每对相邻干净边界之间一个块）。
export function boundariesToBlocks(clean: boolean[]): Array<[number, number]> {
  const blocks: Array<[number, number]> = [];
  let start = 0;
  for (let b = 1; b < clean.length; b++) {
    if (clean[b]) { blocks.push([start, b]); start = b; }
  }
  return blocks;
}

// 把行块 [from,from+count) 移到边界 to（0..height，须为干净边界）。行是真实 table_row 节点：重排子节点数组后整表重建。
export function moveTableRowsAt(view: ProseEditorView, pos: number, from: number, count: number, to: number) {
  const node = view.state.doc.nodeAt(pos);
  if (!node || node.type.name !== 'table') return;
  if (to === from || to === from + count) return; // 原地，免造无意义历史
  const rows: ProseNode[] = [];
  node.forEach((r) => rows.push(r));
  if (from < 0 || from + count > rows.length) return;
  const seg = rows.splice(from, count);
  const insertAt = to > from ? to - count : to; // 删除块后索引前移
  rows.splice(Math.max(0, Math.min(rows.length, insertAt)), 0, ...seg);
  const newTable = node.type.create(node.attrs, rows);
  const tr = view.state.tr.replaceWith(pos, pos + node.nodeSize, newTable);
  // 把光标落回新表内（否则 replaceWith 后选区被映射到表「外」下一行 → syncToCaret 判定不在表里、浮动条消失）。
  tr.setSelection(Selection.near(tr.doc.resolve(pos + 1), 1));
  view.dispatch(tr.scrollIntoView());
  view.focus();
}

// 把列块 [from,from+count) 移到边界 to（0..width，须为干净边界）。列不是节点：逐行把「起始于此块」的连续单元格
// 节点段搬到 to 边界处；被上方 rowspan 盖住块内某列的行只含部分/不含节点、原样按现有顺序保留（「洞」随被移动
// 的合并格一起换列，节点相对顺序不变 → 仍良构，左移右移皆成立）。
export function moveTableColumnsAt(view: ProseEditorView, pos: number, from: number, count: number, to: number) {
  const node = view.state.doc.nodeAt(pos);
  if (!node || node.type.name !== 'table') return;
  if (to === from || to === from + count) return;
  const map = TableMap.get(node);
  const width = map.width;
  const newRows: ProseNode[] = [];
  let rowIdx = 0;
  node.forEach((row) => {
    // 本行「起始于此」的单元格的列号（升序，与 row 子节点顺序一一对应）
    const startCols: number[] = [];
    for (let col = 0; col < width; col++) {
      const r = map.findCell(map.map[rowIdx * width + col]);
      if (r.top === rowIdx && r.left === col) startCols.push(col);
    }
    const cells: ProseNode[] = [];
    row.forEach((c) => cells.push(c));
    // 块内节点段 [sliceStart,sliceEnd)：起始列落在 [from,from+count)（边界干净 → 必是连续段）
    let sliceStart = 0;
    while (sliceStart < startCols.length && startCols[sliceStart] < from) sliceStart++;
    let sliceEnd = sliceStart;
    while (sliceEnd < startCols.length && startCols[sliceEnd] < from + count) sliceEnd++;
    // 目标节点位：起始列 >= to 的首个节点
    let toIdx = 0;
    while (toIdx < startCols.length && startCols[toIdx] < to) toIdx++;
    const seg = cells.splice(sliceStart, sliceEnd - sliceStart); // 可能为空（该行块内全被盖住）→ 原样
    const insertAt = toIdx > sliceStart ? toIdx - seg.length : toIdx;
    cells.splice(Math.max(0, Math.min(cells.length, insertAt)), 0, ...seg);
    newRows.push(row.type.create(row.attrs, cells));
    rowIdx++;
  });
  const newTable = node.type.create(node.attrs, newRows);
  const tr = view.state.tr.replaceWith(pos, pos + node.nodeSize, newTable);
  // 同上：光标落回新表内，保持浮动条不消失。
  tr.setSelection(Selection.near(tr.doc.resolve(pos + 1), 1));
  view.dispatch(tr.scrollIntoView());
  view.focus();
}

// 判断某行是否含表头单元格（th）。
function rowHasHeader(state: ProseEditorView['state'], rowTop: number): boolean {
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  const map = rect.map;
  if (rowTop < 0 || rowTop >= map.height) return false;
  for (let col = 0; col < map.width; col++) {
    const cell = state.doc.nodeAt(rect.tableStart + map.map[rowTop * map.width + col]);
    if (cell && cell.type.name === 'table_header') return true;
  }
  return false;
}

// 把某行所有单元格转成 th / td（用于表头插入时的「上移表头」）。读实时 state。
function convertRowCells(view: ProseEditorView, rowTop: number, toHeader: boolean) {
  const { state } = view;
  if (!isInTable(state)) return;
  const rect = selectedRect(state);
  const map = rect.map;
  if (rowTop < 0 || rowTop >= map.height) return;
  const newType = toHeader ? state.schema.nodes.table_header : state.schema.nodes.table_cell;
  let tr = state.tr;
  const seen = new Set<number>();
  for (let col = 0; col < map.width; col++) {
    const cellPos = rect.tableStart + map.map[rowTop * map.width + col];
    if (seen.has(cellPos)) continue;
    seen.add(cellPos);
    const cell = state.doc.nodeAt(cellPos);
    if (cell && cell.type !== newType) tr = tr.setNodeMarkup(cellPos, newType, cell.attrs);
  }
  if (tr.docChanged) view.dispatch(tr);
}

// 自动提升表头（全文扫描）：把每张表里「被来自上方的表头(th)rowspan 盖住」的行，其真正起始的单元格
// 也提升为 th。对标用户直觉「表头往下合并，下面的行天然成为表头」（顶部表头优先）。**规则安全的前提**：
// Markdown/Typora/Obsidian 只有顶部表头、无侧边表头，故 th 的 rowspan 只会是「顶部表头块向下延伸」，被盖
// 的行就是子表头——不会误伤「左侧标签纵向跨数据行」（那种左标签是普通合并 td、不是 th，不触发本规则）。
// 多级表头的二级表头(val/testA…)由此自动成为 th，三线表 CSS 才能画出贯穿中线 + 组分隔线。
// 经 appendTransaction 插件（合并/插入/粘贴等任意改文档时）+ 载入后一次性兜底（已有表格）触发，故全自动。
// 返回需应用的 tr（无改动 → null）。setNodeMarkup 不改节点尺寸（th↔td 等大），故多处/多表的绝对位置不失效。
export function enforceHeaderCoverage(state: EditorState): Transaction | null {
  const headerType = state.schema.nodes.table_header;
  if (!headerType) return null;
  let tr = state.tr;
  let changed = false;
  state.doc.descendants((node, pos) => {
    if (node.type.name !== 'table') return true;
    const map = TableMap.get(node);
    const tableStart = pos + 1;
    for (let row = 1; row < map.height; row++) {
      // 该行是否被「上方 th」的 rowspan 盖住
      let coveredByHeader = false;
      for (let col = 0; col < map.width; col++) {
        const rel = map.map[row * map.width + col];
        if (map.findCell(rel).top < row) {
          const c = state.doc.nodeAt(tableStart + rel);
          if (c && c.type === headerType) { coveredByHeader = true; break; }
        }
      }
      if (!coveredByHeader) continue;
      // 提升本行「真正起始」的单元格为 th（跳过来自上方的 rowspan 续延，避免误改上一行的合并单元格）
      const seen = new Set<number>();
      for (let col = 0; col < map.width; col++) {
        const rel = map.map[row * map.width + col];
        if (map.findCell(rel).top !== row) continue;
        const abs = tableStart + rel;
        if (seen.has(abs)) continue;
        seen.add(abs);
        const cell = state.doc.nodeAt(abs);
        if (cell && cell.type !== headerType) { tr = tr.setNodeMarkup(abs, headerType, cell.attrs); changed = true; }
      }
    }
    return false; // 不进入表格内部（不允许嵌套表）
  });
  return changed ? tr : null;
}

// 在上方插入行：若当前是「含表头的首行」，对标 Typora——新行成为表头、原表头降为普通行
// （否则照常插入），避免「表头跑到中间」。
function addRowBeforeSmart(view: ProseEditorView) {
  const { state } = view;
  let promote = false;
  if (isInTable(state)) {
    const rect = selectedRect(state);
    promote = rect.top === 0 && rowHasHeader(state, 0);
  }
  addRowBefore(state, view.dispatch);
  if (promote) {
    convertRowCells(view, 0, true);  // 新的首行 → 表头
    convertRowCells(view, 1, false); // 原表头（现在第二行）→ 普通行
  }
}

// 右键菜单「上移/下移行、左移/右移列」：把当前单元格所在的「块」与相邻块对调（dir<0 上/左，dir>0 下/右）。
// 复用块模型——干净边界把表切成原子块，移动整块到相邻块的外边界即「跳过相邻块一格」，跨行/跨列合并整体走。
function moveBlockStep(view: ProseEditorView, axis: 'row' | 'col', dir: number) {
  const state = view.state;
  if (!isInTable(state)) return;
  const rect = selectedRect(state);
  const tablePos = rect.tableStart - 1; // table 节点 pos（tableStart 是表内首位）
  const node = state.doc.nodeAt(tablePos);
  if (!node || node.type.name !== 'table') return;
  const clean = axis === 'row' ? getCleanRowBoundaries(node) : getCleanColBoundaries(node);
  const blocks = boundariesToBlocks(clean);
  const at = axis === 'row' ? rect.top : rect.left; // 当前单元格起始行/列
  const idx = blocks.findIndex((b) => at >= b[0] && at < b[1]);
  if (idx < 0) return;
  const [bs, be] = blocks[idx];
  const count = be - bs;
  if (dir < 0) {
    if (idx === 0) return;
    const to = blocks[idx - 1][0]; // 移到上/左一块之前
    if (axis === 'row') moveTableRowsAt(view, tablePos, bs, count, to);
    else moveTableColumnsAt(view, tablePos, bs, count, to);
  } else {
    if (idx === blocks.length - 1) return;
    const to = blocks[idx + 1][1]; // 移到下/右一块之后
    if (axis === 'row') moveTableRowsAt(view, tablePos, bs, count, to);
    else moveTableColumnsAt(view, tablePos, bs, count, to);
  }
}

// ===== 单元格底色 / 文字色（单元格级，作用于跨格多选或当前格）=====

// 遍历「当前要作用的单元格」：跨格 CellSelection → 全部选中格；否则 → 光标所在的那一格。
function eachSelectedCell(state: EditorState, cb: (cell: ProseNode, pos: number) => void) {
  const sel = state.selection;
  if (sel instanceof CellSelection) {
    sel.forEachCell((cell, pos) => cb(cell, pos));
    return;
  }
  if (!isInTable(state)) return;
  const rect = selectedRect(state);
  const pos = rect.tableStart + rect.map.map[rect.top * rect.map.width + rect.left];
  const cell = state.doc.nodeAt(pos);
  if (cell) cb(cell, pos);
}

// 给选中单元格设某个样式属性（background / textColor）。value 为空 → 清除该属性（还原透明/默认）。
function setCellsAttr(view: ProseEditorView, attr: 'background' | 'textColor', value: string | null) {
  const { state } = view;
  if (!isInTable(state) && !(state.selection instanceof CellSelection)) return;
  let tr = state.tr;
  const seen = new Set<number>();
  eachSelectedCell(state, (cell, pos) => {
    if (seen.has(pos)) return;
    seen.add(pos);
    tr = tr.setNodeMarkup(pos, undefined, { ...cell.attrs, [attr]: value || null });
  });
  if (tr.docChanged) view.dispatch(tr);
}

// ===== 手动设/取消表头行 =====
// 把光标所在行整行在 th/td 间切换（已含 th → 全转 td；否则全转 th）。解决「PPT 粘贴无表头」。
// 注意：enforceHeaderCoverage 只会「补」th（被上方表头 rowspan 盖住的行），不会移除手动 td；故取消顶部
// 表头行可行，唯一边缘情况是取消「被上方表头合并盖住的行」会被自动规则重新提升（合理，少见）。
function toggleHeaderRow(view: ProseEditorView) {
  const { state } = view;
  if (!isInTable(state)) return;
  const rect = selectedRect(state);
  const isHeader = rowHasHeader(state, rect.top);
  convertRowCells(view, rect.top, !isHeader);
}

// ===== 复制整表 =====
// 选中整张 table 节点（NodeSelection）后触发浏览器 copy——复用编辑器自身的剪贴板序列化（HTML + markdown），
// 故粘贴回来（含粘进别的表，配合 normalizeTablePasteSlice）都正确。execCommand 在 WebView2 同步可用。
function copyTable(view: ProseEditorView) {
  const found = findTable(view.state.selection.$from);
  if (!found) return;
  const copied = view.serializeForClipboard(view.state.doc.slice(found.pos, found.pos + found.node.nodeSize));
  void writeEditorClipboard(copied.text, copied.dom.outerHTML).catch((error) => console.warn('Copy table failed:', error));
}

// ===== Ctrl+A 渐进选择（对标 Typora：单元格 → 整表 → 整文档）=====
// 返回 true = 已处理（阻止默认 selectAll）；返回 false = 交回默认（选整个文档）。
// 三态：① 光标在某格、未全选该格内容 → 选该格内容；② 已全选某格内容 / 单格 CellSelection → 选整表（CellSelection）；
// ③ 已是「整表」CellSelection → 返回 false → 由 createEditor 兜底 selectAll 选整文档。
export function tableSelectAll(view: ProseEditorView): boolean {
  const { state } = view;
  const sel = state.selection;
  if (!isInTable(state) && !(sel instanceof CellSelection)) return false;
  const rect = selectedRect(state);
  const map = rect.map;
  const selectWholeTable = () => {
    const first = rect.tableStart + map.map[0];
    const last = rect.tableStart + map.map[map.width * map.height - 1];
    view.dispatch(state.tr.setSelection(CellSelection.create(state.doc, first, last)));
  };
  if (sel instanceof CellSelection) {
    const spansAll = rect.left === 0 && rect.top === 0 && rect.right === map.width && rect.bottom === map.height;
    if (spansAll) return false; // 已选整表 → 第三次：交回默认选整文档
    selectWholeTable();
    return true;
  }
  // 文本选区：判断是否已全选当前格内容
  const $from = sel.$from;
  const d = cellDepthOf($from);
  if (d < 0) return false;
  const cellStart = $from.start(d);
  const cellEnd = $from.end(d);
  // cellStart/end 位于 block+ 容器，不是合法 TextSelection 端点。
  // 从两端向内查找真实文本位置，兼容空段落、多个段落以及列表。
  const first = Selection.findFrom(state.doc.resolve(cellStart), 1, true);
  const last = Selection.findFrom(state.doc.resolve(cellEnd), -1, true);
  if (!first || !last || first.from >= cellEnd || last.to <= cellStart) {
    selectWholeTable();
    return true;
  }
  if (sel.from <= first.from && sel.to >= last.to) {
    selectWholeTable(); // 已全选该格 → 升到整表
    return true;
  }
  view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, first.from, last.to)));
  return true;
}

type ProseCommand = (state: ProseEditorView['state'], dispatch: ProseEditorView['dispatch']) => boolean;

// 直接改动 PM 管理的 DOM（如表格圆角/线宽的预览态改内联样式）时，先停掉 PM 的 DOMObserver 再改、改完恢复——
// 否则 PM 会把这次属性变更当成「外部 DOM 改动」flush 进来、重建整张表 DOM（每次拖动都重建 = 卡顿）。
// domObserver 是 prosemirror-view 内部成员（无公开类型），故 as 取用并做存在性兜底（取不到就直接改，退回原行为不崩）。
function mutateSilently(view: ProseEditorView, fn: () => void) {
  const obs = (view as unknown as { domObserver?: { stop(): void; start(): void } }).domObserver;
  if (!obs) { fn(); return; }
  obs.stop();
  try { fn(); } finally { obs.start(); }
}

// 在给定 view 上执行表格 op（op 名与宿主右键菜单约定一致）。value 仅颜色类 op 用（十六进制色，空串=清除）。
export function runTableOp(view: ProseEditorView, op: string, value?: string | null) {
  const cmd = (c: ProseCommand) => c(view.state, view.dispatch);
  switch (op) {
    case 'addRowBefore': addRowBeforeSmart(view); break;
    case 'addRowAfter': cmd(addRowAfter); break;
    case 'addColBefore': cmd(addColumnBefore); break;
    case 'addColAfter': cmd(addColumnAfter); break;
    case 'deleteRow': cmd(deleteRow); break;
    case 'deleteCol': cmd(deleteColumn); break;
    case 'deleteTable': cmd(deleteTable); break;
    case 'mergeCells': cmd(mergeAndCompact); break; // 合并后被表头盖住的行由 headerCoveragePlugin 自动提升
    case 'splitCell': cmd(splitCell); break;
    case 'alignLeft': setColumnAlign(view, 'left'); break;
    case 'alignCenter': setColumnAlign(view, 'center'); break;
    case 'alignRight': setColumnAlign(view, 'right'); break;
    case 'tableAlignLeft': setTableAlign(view, 'left'); break;
    case 'tableAlignCenter': setTableAlign(view, 'center'); break;
    case 'tableAlignRight': setTableAlign(view, 'right'); break;
    case 'tableWidthFull': setTableWidth(view, 'full'); break;
    case 'tableWidthAuto': setTableWidth(view, 'auto'); break;
    // 整表「位置对齐 + 占满」四选一（从浮动条迁入右键菜单，对标 Word 行对齐）：靠左/居中/靠右 = 自适应宽度下定位；
    // 占满 = 占满编辑宽度。各发一个 setNodeMarkup（同时改 width+align），与原浮条 setTableAttrsAt 语义一致。
    case 'tablePosLeft': { const f = findTable(view.state.selection.$from); if (f) setTableAttrsAt(view, f.pos, { width: 'auto', align: null }); break; }
    case 'tablePosCenter': { const f = findTable(view.state.selection.$from); if (f) setTableAttrsAt(view, f.pos, { width: 'auto', align: 'center' }); break; }
    case 'tablePosRight': { const f = findTable(view.state.selection.$from); if (f) setTableAttrsAt(view, f.pos, { width: 'auto', align: 'right' }); break; }
    case 'tablePosFull': { const f = findTable(view.state.selection.$from); if (f) setTableAttrsAt(view, f.pos, { width: 'full' }); break; }
    // 样式预设 / 圆角 / 线宽 / 行列数（同样从浮条迁入）。value: preset 名（''→null 即普通）、px 数、目标行/列数。
    case 'tablePreset': { const f = findTable(view.state.selection.$from); if (f) setTableAttrsAt(view, f.pos, { preset: value ? value : null }); break; }
    case 'tableRadius': { const f = findTable(view.state.selection.$from); if (f) setTableAttrsAt(view, f.pos, { radius: Number(value) }); break; }
    case 'tableBorder': { const f = findTable(view.state.selection.$from); if (f) setTableAttrsAt(view, f.pos, { border: Number(value) }); break; }
    // 圆角/线宽的「拖动实时预览」：只改 <table> 的内联 style（borderRadius / --mica-table-border-width，与 toDOM 一致）、
    // 不提交、不抢焦点。松手由宿主再发 tableRadius/tableBorder 提交。
    // **卡顿根因 + 修法**：表格无 NodeView（由 toDOM 渲染），直接改 tableEl.style 会被 PM 的 DOMObserver 当成「外部 DOM
    // 改动」→ 每拖一下重建整张表 DOM = 卡。图片那侧 preview 改的是 NodeView 内 DOM（ignoreMutation:()=>true 天然跳过）
    // 故丝滑。这里手动 mutateSilently（停 DOMObserver 再改）让 PM 忽略这次纯预览改动，达到同样丝滑。
    case 'tablePreviewRadius':
    case 'tablePreviewBorder': {
      const f = findTable(view.state.selection.$from);
      if (f) {
        const dom = view.nodeDOM(f.pos);
        const tableEl = dom instanceof HTMLElement ? (dom.tagName === 'TABLE' ? dom : dom.querySelector('table')) : null;
        if (tableEl instanceof HTMLElement) {
          mutateSilently(view, () => {
            if (op === 'tablePreviewRadius') tableEl.style.borderRadius = `${Number(value)}px`;
            else tableEl.style.setProperty('--mica-table-border-width', `${Number(value)}px`);
          });
        }
      }
      return;
    }
    case 'tableRows': { const f = findTable(view.state.selection.$from); if (f) { const info = getTableInfoAt(view, f.pos); if (info) resizeTableAt(view, f.pos, Number(value), info.cols); } break; }
    case 'tableCols': { const f = findTable(view.state.selection.$from); if (f) { const info = getTableInfoAt(view, f.pos); if (info) resizeTableAt(view, f.pos, info.rows, Number(value)); } break; }
    case 'moveRowUp': moveBlockStep(view, 'row', -1); break;
    case 'moveRowDown': moveBlockStep(view, 'row', 1); break;
    case 'moveColLeft': moveBlockStep(view, 'col', -1); break;
    case 'moveColRight': moveBlockStep(view, 'col', 1); break;
    case 'cellBg': setCellsAttr(view, 'background', value ?? null); break;
    case 'cellColor': setCellsAttr(view, 'textColor', value ?? null); break;
    case 'toggleHeader': toggleHeaderRow(view); break;
    case 'copyTable': copyTable(view); return; // copy 自己管选区，不再 view.focus 抢
    default: return;
  }
  view.focus();
}

// ===== 表格内部的键盘交互（对标 Typora）=====
// 表格外侧的 Enter / Backspace / Delete 已统一交给 core/blockBoundary；这里只保留单元格内部的换格与退出。
// 返回 true = 已处理、阻止默认。

// 从 $pos 向上找「单元格」所在深度（td/th）。找不到返回 -1。
function cellDepthOf($pos: ResolvedPos): number {
  for (let d = $pos.depth; d > 0; d--) {
    const name = $pos.node(d).type.name;
    if (name === 'table_cell' || name === 'table_header') return d;
  }
  return -1;
}

// 表格内任意单元格、任意位置按 Ctrl+Enter → 直接跳出表格，光标落到表格下方第一行。
// 普通 Enter 由统一输入路由插入单元格内硬换行。表格下方若紧跟一个空段落则复用它，否则
// 在表格后新建空段落；都让光标落到那行行首，可立即输入。
export function exitTableBelow(view: ProseEditorView): boolean {
  const { state } = view;
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  const tablePos = rect.tableStart - 1;
  const table = state.doc.nodeAt(tablePos);
  if (!table || table.type.name !== 'table') return false;
  const paragraph = state.schema.nodes.paragraph;
  if (!paragraph) return false;
  const after = tablePos + table.nodeSize;
  const next = state.doc.resolve(after).nodeAfter;
  let tr = state.tr;
  if (!(next && next.type.name === 'paragraph' && next.content.size === 0)) {
    tr = tr.insert(after, paragraph.createAndFill()!); // 下方无现成空行 → 新建
  }
  tr = tr.setSelection(TextSelection.create(tr.doc, after + 1)); // 落到表格下方第一行行首
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** Shift+Enter：在当前表格行下增加一行，保持表格编辑上下文。 */
export function addTableRowBelow(view: ProseEditorView): boolean {
  if (!isInTable(view.state)) return false;
  return addRowAfter(view.state, view.dispatch);
}

/**
 * Tab / Shift+Tab：逐格导航；末格 Tab 自动加行，首格 Shift+Tab 回到表格前边缘。
 * 统一在最高优先级输入路由处理，避免最后一格落回浏览器焦点导航。
 */
export function handleTableTab(view: ProseEditorView, shift: boolean): boolean {
  if (!isInTable(view.state)) return false;
  if (goToNextCell(shift ? -1 : 1)(view.state, view.dispatch)) return true;

  const table = findTable(view.state.selection.$from);
  if (!table) return true;
  if (shift) return setBlockEdgeSelection(view, table.pos, -1);

  if (!addRowAfter(view.state, view.dispatch)) return true;
  // dispatch 同步更新 view.state；从原末格继续前进即落到新行首格。
  goToNextCell(1)(view.state, view.dispatch);
  return true;
}

// Bug 5：光标在某单元格「内容最前」（第一个块的行首）按退格 → 跳到上一个单元格末尾（不删行、不合并、不删单元格），
// 对标 Typora「逐格往前跳、只删内容不删空行」。当前单元格是某行第一格时，上一个单元格 = 上一行最后一格（自然覆盖
// 「删完一行内容跳上一行末格」）。表格第一个单元格（左上角）则跳到表格左侧的统一竖光标。
export function backspaceInCellToPrev(view: ProseEditorView): boolean {
  const { state } = view;
  if (!isInTable(state)) return false;
  const sel = state.selection;
  if (!sel.empty) return false;
  const $from = sel.$from;
  if ($from.parentOffset !== 0) return false; // 须在某块行首
  const d = cellDepthOf($from);
  if (d < 0) return false;
  if ($from.before() !== $from.start(d)) return false; // 当前块须是单元格第一个块（光标在单元格内容最前）
  const rect = selectedRect(state);
  const map = rect.map;
  const curIdx = rect.top * map.width + rect.left; // 当前单元格左上格的线性索引
  const tablePos = rect.tableStart - 1;
  if (curIdx === 0) {
    const table = state.doc.nodeAt(tablePos);
    if (table?.type.name === 'table' && !table.textContent) {
      return requestBoundaryBlockDelete(view, tablePos, -1);
    }
    // 左上角单元格 → 表格左侧竖光标；文首也是真实可停位置，不再静默吞键。
    return setBlockEdgeSelection(view, tablePos, -1, false);
  }
  const prevCellPos = rect.tableStart + map.map[curIdx - 1]; // 上一个网格格所属单元格
  const prevCell = state.doc.nodeAt(prevCellPos);
  if (!prevCell) return false;
  const end = prevCellPos + prevCell.nodeSize - 1;
  view.dispatch(state.tr.setSelection(Selection.near(state.doc.resolve(end), -1)).scrollIntoView());
  return true;
}
