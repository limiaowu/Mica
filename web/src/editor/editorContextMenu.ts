import type { EditorView } from '@milkdown/prose/view';
import { AllSelection, NodeSelection, TextSelection } from '@milkdown/prose/state';
import { undo, redo } from '@milkdown/prose/history';
import { CellSelection } from '@milkdown/prose/tables';
import { sinkListItem, liftListItem } from '@milkdown/prose/schema-list';
import { EditorView as CmView } from '@codemirror/view';
import { undo as cmUndo, redo as cmRedo, undoDepth, redoDepth } from '@codemirror/commands';
import { notify, on } from '../ipc/bridge';
import { readEditorClipboard, writeEditorClipboard, copyImageSelection, pasteImageClipboard, reportClipboardIssue } from './nativeClipboard';
import { BlockRangeSelection, deleteBlockRangeSelection, deleteContextBlock, editContextBlock,
  isBoundaryBlock, selectBoundaryBlock, singleSelectedBoundaryBlock } from './core/blockBoundary';
import { runTableOp, showTableContextMenu } from './tableSetup';
import { showImageBlockContextMenu } from './imageSetup';
import { tableSelectAll } from './htmlTable';
import { getGroupSelection, setGalleryLayout } from './imageGroup';
import { applyProseColor, applySourceColor, proseColorContext, sourceColorContext, proseColorRange, type InlineColorContext } from './inlineColorEditing';
import { selectedReadableText } from './documentText';

let nextId = 0;
let active: { id: number; run: (command: string, value?: string) => void | Promise<void> } | null = null;
let execute: (command: string) => void = () => {};
let clipboardDocument: { copyAll(view: EditorView): Promise<unknown>; path(): string };
let clipboardCopyVersion = 0;
let menuHighlight: { id: number; dom: HTMLElement } | null = null;
let contextLoading = true;
export function setContextLoadPending(pending: boolean): void { contextLoading = pending; }

let detailsContext: { id: number; view: EditorView; pos: number; node: EditorView['state']['doc'] } | null = null;
function editingButton(view: EditorView, pos: number): HTMLButtonElement | null {
  const dom = view.nodeDOM(pos);
  return dom instanceof HTMLElement ? dom.querySelector<HTMLButtonElement>('.mica-html-editor-done, .mica-math-action[title="完成编辑"]') : null;
}
function toggleBlockEditing(view: EditorView, pos: number) {
  const done = editingButton(view, pos);
  if (done) done.click(); else editContextBlock(view, pos);
}


// 小型源码模板，不引入第二套公式或 HTML 编辑状态。
const snippets: Record<string, [string, string, string]> = {
  "mathBreak": [
    "\\\\\n",
    "",
    ""
  ],
  "fraction": [
    "\\frac{",
    "}{b}",
    "a"
  ],
  "root": [
    "\\sqrt{",
    "}",
    "x"
  ],
  "scripts": [
    "{",
    "}_{i}^{2}",
    "x"
  ],
  "sum": [
    "\\sum_{i=1}^{n} ",
    "",
    "a_i"
  ],
  "integral": [
    "\\int_{a}^{b} ",
    "\\,dx",
    "f(x)"
  ],
  "matrix": [
    "\\begin{pmatrix}\n",
    "\n\\end{pmatrix}",
    "a & b \\\\\nc & d"
  ],
  "cases": [
    "\\begin{cases}\n",
    "\n\\end{cases}",
    "x & x \\ge 0 \\\\\n-x & x < 0"
  ],
  "aligned": [
    "\\begin{aligned}\n",
    "\n\\end{aligned}",
    "a &= b \\\\\nc &= d"
  ],
  "htmlP": [
    "<p>",
    "</p>",
    "文本"
  ],
  "htmlBr": [
    "<br>",
    "",
    ""
  ],
  "htmlA": [
    "<a href=\"https://example.com\">",
    "</a>",
    "链接文字"
  ],
  "htmlStrong": [
    "<strong>",
    "</strong>",
    "文本"
  ],
  "htmlMark": [
    "<mark>",
    "</mark>",
    "文本"
  ],
  "htmlList": [
    "<ul>\n  <li>",
    "</li>\n</ul>",
    "列表项"
  ],
  "htmlDiv": [
    "<div>\n  ",
    "\n</div>",
    "内容"
  ],
  "htmlColor": [
    "<span style=\"color: #258453;\">",
    "</span>",
    "文本"
  ],
  "htmlCard": [
    "<div style=\"padding: 16px; border: 1px solid #888; border-radius: 8px;\">\n  ",
    "\n</div>",
    "内容"
  ]
};
function insertSnippet(target: CmView | HTMLTextAreaElement | HTMLInputElement, command: string): boolean {
  if (!command.startsWith('snippet.')) return false;
  const parts = snippets[command.slice(8)];
  if (!parts) return false;
  const cm = target instanceof CmView ? target : null;
  const input = cm ? null : target as HTMLTextAreaElement;
  const from = cm ? cm.state.selection.main.from : input!.selectionStart ?? 0;
  const to = cm ? cm.state.selection.main.to : input!.selectionEnd ?? from;
  const selected = cm ? cm.state.sliceDoc(from, to) : input!.value.slice(from, to);
  const [before, after, fallback] = parts;
  const content = selected || fallback;
  const value = before + content + after;
  if (cm) {
    cm.focus();
    cm.dispatch({ changes: { from, to, insert: value }, selection: { anchor: from + before.length, head: from + before.length + content.length }, scrollIntoView: true });
  } else {
    input!.focus({ preventScroll: true });
    input!.setRangeText(value, from, to, 'end');
    input!.setSelectionRange(from + before.length, from + before.length + content.length);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  }
  return true;
}
function insertBlockSnippet(view: EditorView, pos: number, command: string): boolean {
  const dom = view.nodeDOM(pos);
  if (!(dom instanceof HTMLElement)) return false;
  const input = dom.querySelector('textarea');
  if (input) return insertSnippet(input, command);
  const cmDom = dom.querySelector('.cm-editor');
  const cm = cmDom ? CmView.findFromDOM(cmDom as HTMLElement) : null;
  return !!cm && insertSnippet(cm, command);
}

function clearMenuHighlight() {
  menuHighlight?.dom.classList.remove('mica-context-menu-open');
  menuHighlight = null;
}

on('editor.contextClosed', ({ id }) => {
  if (menuHighlight?.id === id) clearMenuHighlight();
});

on('editor.contextCommand', ({ id, command, value }) => {
  if (command === 'toggleEnclosingDetails') {
    const saved = detailsContext;
    if (saved && saved.id === id && saved.view.dom.isConnected && saved.view.state.doc.nodeAt(saved.pos) === saved.node) {
      saved.view.dispatch(saved.view.state.tr.setNodeMarkup(saved.pos, undefined, { ...saved.node.attrs, open: !saved.node.attrs.open }));
    }
    return;
  }
  if (!active || active.id !== id) return;
  void Promise.resolve(active.run(String(command), String(value ?? ''))).catch((error) => console.warn('Context command failed:', error));
});

const names: Record<string, string> = { code_block: '代码块', math_block: '公式块', mica_html_block: 'HTML 块',
  mica_details: '折叠块', imageGroup: '图册', hr: '分割线', image: '图片', table: '表格' };

function blockAtTarget(view: EditorView, target: HTMLElement): { pos: number; name: string } | null {
  let result: { pos: number; name: string } | null = null;
  view.state.doc.descendants((node, pos) => {
    if (!isBoundaryBlock(node)) return true;
    const dom = view.nodeDOM(pos);
    if (dom instanceof HTMLElement && dom.contains(target)) result = { pos, name: node.type.name };
    return true;
  });
  return result;
}

function showBlockMenu(view: EditorView, event: MouseEvent, block: { pos: number; name: string }) {
  if (block.name === 'table') { showTableContextMenu(view, event, block.pos); return; }
  if (block.name === 'image') { showImageBlockContextMenu(view, event, block.pos); return; }
  const kinds: Record<string, string> = { imageGroup: 'gallery', math_block: 'math', mica_html_block: 'html',
    mica_details: 'details', code_block: 'code', hr: 'block' };
  showTextContextMenu(view, event, { kind: kinds[block.name], blockPos: block.pos, blockName: names[block.name] });
}

async function copySelection(view: EditorView, cut: boolean, blockPos?: number, format?: 'copyPlain' | 'copyHtml' | 'copyMarkdown') {
  const { doc, selection } = view.state;
  if (blockPos == null && selection.empty) return;
  const copyVersion = ++clipboardCopyVersion;
  const whole = selection.from === 0 && selection.to === doc.content.size &&
    !(selection instanceof CellSelection || selection instanceof NodeSelection);
  if (format === 'copyPlain') {
    await writeEditorClipboard(selectedReadableText(doc, selection));
    return;
  }
  const block = blockPos == null ? null : doc.nodeAt(blockPos);
  const slice = block ? doc.slice(blockPos!, blockPos! + block.nodeSize) : selection.content();
  if (format === 'copyHtml') {
    const selected = whole ? doc : doc.type.createAndFill(doc.attrs, slice.content);
    if (!selected) return;
    const path = clipboardDocument.path();
    const { buildPresentationSnapshot } = await import('../presentation/snapshot');
    const snapshot = await buildPresentationSnapshot(selected, path, true);
    if (copyVersion !== clipboardCopyVersion) return;
    await writeEditorClipboard(snapshot.html, snapshot.html);
    return;
  }
  if (whole && blockPos == null) {
    await clipboardDocument.copyAll(view);
  } else if (format === 'copyMarkdown') {
    // 用未改写的 Slice 生成 Markdown，保留笔记中的相对路径。
    const text = view.someProp('clipboardTextSerializer', serialize => ({ value: serialize(slice, view) }))?.value;
    if (text != null) await writeEditorClipboard(text);
    return;
  } else {
    if (blockPos == null && await copyImageSelection(view, cut)) return;
    const copied = view.serializeForClipboard(slice);
    // 保留原始 Slice 的开放深度与嵌套结构；图片地址已由 transformCopied 绝对化。
    copied.dom.setAttribute('data-mica-slice', JSON.stringify(copied.slice.toJSON()));
    await writeEditorClipboard(copied.text, copied.dom.outerHTML);
  }
  if (cut && view.dom.isConnected && view.state.doc === doc && view.state.selection.eq(selection)) {
    if (selection instanceof NodeSelection && isBoundaryBlock(selection.node)) deleteContextBlock(view, selection.from);
    else if (!deleteBlockRangeSelection(view)) view.dispatch(view.state.tr.deleteSelection().scrollIntoView());
    view.focus();
  }
}

export function runContextClipboard(view: EditorView, command: string): void {
  // 整格选择承载表格结构，不能交给文本插入命令覆盖单元格边界。
  if (['bold', 'italic', 'inlineCode', 'mathInline'].includes(command) && !(view.state.selection instanceof TextSelection)) return;
  if (command === 'copy' || command === 'cut' || command === 'copyPlain' || command === 'copyHtml' || command === 'copyMarkdown') {
    const format = command === 'copy' || command === 'cut' ? undefined : command;
    void copySelection(view, command === 'cut', undefined, format).catch((error) => reportClipboardIssue(`复制或剪切未完成：${String(error)}`));
  } else if (command === 'selectAll' && tableSelectAll(view)) view.focus();
  else execute(command);
}

export function showTextContextMenu(view: EditorView, event: MouseEvent, options: { inTable?: boolean; kind?: string; blockPos?: number; blockName?: string; auto?: boolean; silent?: boolean } = {}) {
  if (contextLoading) return;
  const { doc, selection } = view.state;
  const id = ++nextId;
  const kind = options.kind ?? (selection instanceof BlockRangeSelection ? 'blocks' : 'text');
  if (options.auto) {
    // 自动菜单也提供当前位置的折叠操作，用选区祖先定位，不遍历文档或修改选区。
    detailsContext = null;
    for (let depth = selection.$from.depth; depth > 0; depth--) {
      const node = selection.$from.node(depth);
      if (node.type.name !== 'mica_details') continue;
      detailsContext = { id: ++nextId, view, node, pos: selection.$from.before(depth) }; break;
    }
    notify('host.textMenu', { kind: 'detailsContext', id: detailsContext?.id ?? 0,
      active: detailsContext ? ['details', ...(detailsContext.node.attrs.open ? ['open'] : [])] : [] });
  }
  active = { id, run: async (command, value) => {
    if (!view.dom.isConnected || view.state.doc !== doc || !view.state.selection.eq(selection)) return;
    if (command === 'foreground' || command === 'background') {
      applyProseColor(view, command, value ?? '');
      suppressedColorKey = colorContextKey(proseColorContext(view)); return;
    }
    if (command === 'copy' || command === 'cut' || command === 'copyBlock') {
      if (command !== 'copyBlock' && selection.empty) return;
      await copySelection(view, command === 'cut', command === 'copyBlock' ? options.blockPos : undefined); return;
    }
    if (command === 'copyPlain' || command === 'copyHtml' || command === 'copyMarkdown') {
      await copySelection(view, false, undefined, command); return;
    }
    if (command === 'selectAll' && options.inTable && tableSelectAll(view)) { view.focus(); return; }
    if (command.startsWith('table.')) { runTableOp(command.slice(6)); return; }
    if (command === 'indentList' || command === 'outdentList') {
      const item = view.state.schema.nodes.list_item;
      (command === 'indentList' ? sinkListItem(item) : liftListItem(item))(view.state, view.dispatch);
      view.focus(); return;
    }
    if (command === 'toggleTask') {
      for (let depth = selection.$from.depth; depth > 0; depth--) {
        const node = selection.$from.node(depth);
        if (node.type.name !== 'list_item') continue;
        view.dispatch(view.state.tr.setNodeMarkup(selection.$from.before(depth), undefined, { ...node.attrs, checked: !node.attrs.checked })); break;
      }
      return;
    }
    if (command === 'deleteSelection') {
      if (!deleteBlockRangeSelection(view)) view.dispatch(view.state.tr.deleteSelection().scrollIntoView());
      view.focus(); return;
    }
    if (options.blockPos != null) {
      const pos = options.blockPos;
      const block = doc.nodeAt(pos)!;
      if (insertBlockSnippet(view, pos, command)) return;
      if (command === 'deleteBlock') { deleteContextBlock(view, pos); return; }
      if (command === 'editBlock') { toggleBlockEditing(view, pos); return; }
      if (command === 'toggleDetails') { view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...block.attrs, open: !block.attrs.open })); return; }
      if (command === 'galleryClear') {
        view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...block.attrs, images: [], rows: [] })); return;
      }
      if (command === 'gallerySingleRow' || command === 'galleryAuto' || command === 'galleryFrame') {
        setGalleryLayout(view, pos, command === 'gallerySingleRow' ? 'oneRow' : command === 'galleryAuto' ? 'auto' : 'frameless'); return;
      }
      if (command === 'galleryPaste') { await pasteImageClipboard(view); return; }
      if (command === 'galleryAdd') {
        notify('host.shortcut', { action: 'insertImage', targetGalleryPos: pos }); return;
      }
    }
    if (command === 'insertImage' || command === 'newGallery') { notify('host.shortcut', { action: command }); return; }
    if (command === 'table') { notify('host.shortcut', { action: 'insertTable' }); return; }
    if (command === 'selectAll' && options.kind && options.kind !== 'text') {
      view.dispatch(view.state.tr.setSelection(new AllSelection(doc))); return;
    }
    execute(command);
  } };
  const marks = selection.$from.marks();
  const activeMarks: Record<string, string> = { mica_inline_strong_source: 'bold', mica_inline_emphasis_source: 'italic',
    mica_inline_strikethrough_source: 'strikethrough', mica_inline_code_source: 'inlineCode' };
  if (options.auto) automaticUIId = id;
  if (options.auto && kind.endsWith('Picker')) automaticColorId = id;
  if (!options.silent) notify('host.textMenu', { id, kind, auto: !!options.auto, x: event.clientX, y: event.clientY,
    hasSelection: !selection.empty, clipboardFormats: !options.auto, canUndo: undo(view.state), canRedo: redo(view.state), inTable: !!options.inTable,
    blockName: options.blockName ?? '', active: [...marks.map((mark) => activeMarks[mark.type.name]).filter(Boolean), ...(options.blockPos != null && editingButton(view, options.blockPos) ? ['editing'] : [])] });
}

function showCodeMenu(cm: CmView, view: EditorView | null, event: MouseEvent, source: boolean, block: { pos: number; name: string } | null, options: { kind?: string; auto?: boolean; silent?: boolean } = {}) {
  if (contextLoading) return;
  if (options.auto) {
    detailsContext = null;
    notify('host.textMenu', { kind: 'detailsContext', id: 0, active: [] });
  }
  const id = ++nextId;
  const state = cm.state;
  const pmDoc = view?.state.doc;
  clearMenuHighlight();
  menuHighlight = { id, dom: cm.dom.parentElement! };
  menuHighlight.dom.classList.add('mica-context-menu-open');
  active = { id, run: async (command, value) => {
    if (!cm.dom.isConnected || cm.state.doc !== state.doc || !cm.state.selection.eq(state.selection)) return;
    if (source && (command === 'foreground' || command === 'background')) {
      applySourceColor(cm, command, value ?? '');
      suppressedColorKey = colorContextKey(sourceColorContext(cm)); return;
    }
    if (insertSnippet(cm, command)) return;
    const { from, to } = state.selection.main;
    if (command === 'copy' || command === 'cut') {
      if (from === to) return;
      await writeEditorClipboard(state.sliceDoc(from, to));
      if (command === 'cut' && cm.dom.isConnected && cm.state.doc === state.doc && cm.state.selection.eq(state.selection)) {
        cm.focus(); // Milkdown 仅在 CM 获焦时把内容修改同步回 PM。
        cm.dispatch({ changes: { from, to, insert: '' } });
      }
    } else if (command === 'paste') {
      const data = await readEditorClipboard();
      if (cm.dom.isConnected && cm.state.doc === state.doc && cm.state.selection.eq(state.selection)) {
        cm.focus();
        cm.dispatch(cm.state.replaceSelection(data.getData('text/plain')));
      }
    } else if (command === 'selectAll') cm.dispatch({ selection: { anchor: 0, head: state.doc.length } });
    else if (command === 'undo' || command === 'redo') {
      if (source) execute(command); else (command === 'undo' ? cmUndo : cmRedo)(cm);
    } else if (source) {
      if (command === 'table' || command === 'insertImage' || command === 'newGallery') notify('host.shortcut', { action: command === 'table' ? 'insertTable' : command });
      else execute(command);
    } else if (block && view && view.state.doc === pmDoc) {
      if (command === 'copyBlock') await copySelection(view, false, block.pos);
      if (command === 'editBlock') { toggleBlockEditing(view, block.pos); return; }
      if (command === 'deleteBlock') { deleteContextBlock(view, block.pos); return; }
    }
    if (cm.dom.isConnected) cm.focus();
  } };
  if (options.auto) automaticUIId = id;
  if (options.auto && options.kind?.endsWith('Picker')) automaticColorId = id;
  if (!options.silent) notify('host.textMenu', { id, auto: !!options.auto, kind: options.kind ?? (source ? 'source' : block?.name === 'mica_html_block' ? 'html' : 'code'), x: event.clientX, y: event.clientY,
    hasSelection: !state.selection.main.empty, canUndo: source && view ? undo(view.state) : undoDepth(state) > 0,
    canRedo: source && view ? redo(view.state) : redoDepth(state) > 0, blockName: block ? names[block.name] : '', active: block?.name === 'mica_html_block' ? ['editing'] : [] });
}

export function setupTextContextMenu(container: HTMLElement, getView: () => EditorView | null,
  run: (command: string) => void, clipboard: typeof clipboardDocument) {
  execute = run;
  clipboardDocument = clipboard;
  getCurrentView = getView;
  setupAutomaticMenus(container, getView);
  active = null;
  clearMenuHighlight();
  container.addEventListener('mousedown', (event) => {
    if (event.button === 0) clearMenuHighlight();
    if (event.button !== 2) return;
    const view = getView();
    const target = event.target as HTMLElement;
    if (target.closest('.cm-editor,textarea,input')) {
      // 右键不是重新拖选：先保住内嵌编辑器选区，再由 contextmenu 决定是否移动落点。
      event.preventDefault(); event.stopPropagation(); return;
    }
    if (!view) return;
    const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
    if (pos != null && !view.state.selection.empty && pos >= view.state.selection.from && pos <= view.state.selection.to) {
      event.preventDefault(); event.stopPropagation();
    }
  }, true);
  container.addEventListener('contextmenu', (event) => {
    const target = event.target as HTMLElement;
    const view = getView();
    const block = view ? blockAtTarget(view, target) : null;
    detailsContext = null;
    const detailsDom = target.closest('.mica-details');
    if (view && detailsDom) view.state.doc.descendants((node, pos) => {
      if (node.type.name === 'mica_details' && view.nodeDOM(pos) === detailsDom)
        detailsContext = { id: ++nextId, view, pos, node };
      return true;
    });
    const enclosing = detailsContext as { id: number; node: EditorView['state']['doc'] } | null;
    notify('host.textMenu', { kind: 'detailsContext', id: enclosing?.id ?? 0, active: enclosing ? ['details', ...(enclosing.node.attrs.open ? ['open'] : [])] : [] });

    if (view && !target.closest('.mica-source')) {
      const selection = view.state.selection;
      const single = singleSelectedBoundaryBlock(view.state);
      const selectedDom = single ? view.nodeDOM(single.pos) : null;
      const groupChildSelected = single?.node.type.name === 'imageGroup' && !!getGroupSelection(view)?.indices.length;
      if (single && selectedDom instanceof HTMLElement && selectedDom.contains(target) && !groupChildSelected) {
        event.preventDefault(); event.stopImmediatePropagation();
        showBlockMenu(view, event, { pos: single.pos, name: single.node.type.name }); return;
      }
      const found = view.posAtCoords({ left: event.clientX, top: event.clientY });
      let containsBlock = false;
      if (!selection.empty && !single && !(selection instanceof CellSelection)) view.state.doc.nodesBetween(selection.from, selection.to, (node, pos) => {
        if (isBoundaryBlock(node) && selection.from <= pos && selection.to >= pos + node.nodeSize) containsBlock = true;
        return !containsBlock;
      });
      if (!single && (selection instanceof BlockRangeSelection || containsBlock) && found &&
        found.pos >= selection.from && found.pos <= selection.to) {
        event.preventDefault(); event.stopImmediatePropagation();
        showTextContextMenu(view, event, { kind: 'blocks' }); return;
      }
    }
    const cmElement = target.closest('.cm-editor') as HTMLElement | null;
    const cm = cmElement ? CmView.findFromDOM(cmElement) : null;
    if (cm) {
      const hit = cm.posAtCoords({ x: event.clientX, y: event.clientY });
      if (hit != null && (cm.state.selection.main.empty || hit < cm.state.selection.main.from || hit > cm.state.selection.main.to)) cm.dispatch({ selection: { anchor: hit } });
      event.preventDefault(); event.stopImmediatePropagation();
      showCodeMenu(cm, view, event, !!target.closest('.mica-source'), block); return;
    }
    // 公式源码 textarea 使用自己的文本选区，不把它变成整个公式块选区。
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
      event.preventDefault(); event.stopImmediatePropagation();
      const id = ++nextId;
      const start = target.selectionStart ?? 0, end = target.selectionEnd ?? start, value = target.value;
      const math = block?.name === 'math_block' && view ? block : null;
      active = { id, run: async (command) => {
        if (!target.isConnected || target.value !== value) return;
        if (insertSnippet(target, command)) return;
        if (math && view && command === 'deleteBlock') { deleteContextBlock(view, math.pos); return; }
        if (command === 'editBlock' && math && view) { toggleBlockEditing(view, math.pos); return; }
        if (command === 'copy' || command === 'cut') {
          await writeEditorClipboard(math && start === end ? `$$\n${value}\n$$` : value.slice(start, end));
          if (!target.isConnected || target.value !== value) return;
          if (math && view && command === 'cut' && start === end) { deleteContextBlock(view, math.pos); return; }
        }
        const text = command === 'paste' ? (await readEditorClipboard()).getData('text/plain') : '';
        if (!target.isConnected || target.value !== value) return;
        if (command === 'paste' || command === 'cut') { target.setRangeText(text, start, end, 'end'); target.dispatchEvent(new Event('input', { bubbles: true })); }
        if (command === 'selectAll') target.select();
        if (command === 'undo' || command === 'redo') execute(command);
        target.focus({ preventScroll: true });
      } };
      notify('host.textMenu', { id, kind: math ? 'math' : 'input', blockName: math ? names.math_block : '',
        x: event.clientX, y: event.clientY, hasSelection: start !== end || !!math, active: math ? ['editing'] : [],
        canUndo: view ? undo(view.state) : false, canRedo: view ? redo(view.state) : false }); return;
    }
    if (!view) return;
    const found = view.posAtCoords({ left: event.clientX, top: event.clientY });
    const selection = view.state.selection;
    if (target.closest('img.mica-image')) return;
    const isObject = block && (['imageGroup', 'math_block', 'mica_html_block', 'code_block', 'hr'].includes(block.name) ||
      (block.name === 'mica_details' && target.tagName === 'DETAILS'));
    if (!isObject && target.closest('table')) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (isObject && block) {
      selectBoundaryBlock(view, block.pos);
      showBlockMenu(view, event, block); return;
    }
    if (found && (selection.empty || found.pos < selection.from || found.pos > selection.to)) view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(found.pos))));
    const literal = target.closest('[data-mica-inline-source="code"], [data-mica-inline-source="math"], [data-mica-inline-source="html"]');
    const colorText = !!target.closest('[data-mica-color-boundary]') ||
      !!proseColorRange(view, 'foreground') || !!proseColorRange(view, 'background');
    // 非空文字选区优先于鼠标所落的标签/正文元素；简单颜色范围一直属于普通文本。
    const literalSelection = !!literal && !colorText && view.state.selection.empty;
    showTextContextMenu(view, event, literalSelection ? { kind: 'literal' } : {});
  }, true);
}


let getCurrentView: () => EditorView | null = () => null;
let automaticSelectionMenu = false;
let automaticColorId: number | null = null;
let automaticUIId: number | null = null;
let suppressedColorKey: string | null = null;
let documentEpoch = 0;
export function setAutomaticSelectionMenu(enabled: boolean): void {
  automaticSelectionMenu = enabled;
  if (!enabled) notify('host.textMenu', { kind: 'dismissAutomaticUI' });
}

on('editor.load', () => {
  ++documentEpoch; active = null; automaticColorId = null; automaticUIId = null; suppressedColorKey = null;
  notify('host.textMenu', { kind: 'dismissEditorUI' });
});
on('editor.contextClosed', ({ id }) => {
  if (automaticColorId === id) automaticColorId = null;
  if (automaticUIId === id) automaticUIId = null;
});

function visibleSource(): CmView | null {
  const container = document.querySelector<HTMLElement>('.mica-source');
  if (!container || container.style.display === 'none') return null;
  const dom = container.querySelector<HTMLElement>('.cm-editor');
  return dom ? CmView.findFromDOM(dom) : null;
}

function menuPoint(x: number, y: number): MouseEvent {
  return new MouseEvent('contextmenu', { clientX: Math.max(0, Math.min(window.innerWidth - 1, x)),
    clientY: Math.max(0, Math.min(window.innerHeight - 1, y)) });
}

function captureCurrentMenu(options: { kind?: string; silent?: boolean }): boolean {
  if (contextLoading) return false;
  const view = getCurrentView(), source = visibleSource();
  if (source) {
    const rect = source.coordsAtPos(source.state.selection.main.head);
    showCodeMenu(source, view, menuPoint(rect?.left ?? 12, rect?.bottom ?? 12), true, null, options);
    return true;
  }
  if (!view?.dom.isConnected) return false;
  const rect = view.coordsAtPos(view.state.selection.head);
  showTextContextMenu(view, menuPoint(rect.left, rect.bottom), options);
  return true;
}

on('editor.openColorPicker', () => { captureCurrentMenu({ kind: 'colorPicker' }); });
on('editor.toolbarCommand', ({ command }) => {
  if (command === 'colors' || command === 'foreground' || command === 'background') { captureCurrentMenu({ kind: 'colorPicker' }); return; }
  if (captureCurrentMenu({ silent: true })) void Promise.resolve(active?.run(String(command)))
    .catch(error => console.warn('Toolbar command failed:', error));
});

function colorContextKey(context: InlineColorContext): string | null {
  if (!context.foreground && !context.background) return null;
  return `${documentEpoch}:${context.foreground?.from ?? -1}:${context.background?.from ?? -1}`;
}

function setupAutomaticMenus(container: HTMLElement, getView: () => EditorView | null): void {
  let frame = 0, lastMark = '', pointerSelecting = false, keyboardSelecting = false, composing = false;
  let interactionGeneration = 0;
  let manualMenuPending = false;
  let pointerSelection = '';
  const selectionKey = () => {
    const source = visibleSource();
    const selection = source?.state.selection.main ?? getView()?.state.selection;
    return `${documentEpoch}:${source ? 'source' : 'prose'}:${selection?.anchor}:${selection?.head}`;
  };
  const dismissAutomatic = () => {
    interactionGeneration++;
    if (automaticUIId == null) return;
    automaticUIId = null;
    notify('host.textMenu', { kind: 'dismissAutomaticUI' });
  };
  const abort = new AbortController();
  const scheduleHighlight = () => {
    if (!container.isConnected) { abort.abort(); return; }
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (pointerSelecting || manualMenuPending || composing || contextLoading || !container.isConnected) return;
      const anchor = document.getSelection()?.anchorNode;
      const element = anchor instanceof Element ? anchor : anchor?.parentElement;
      if (!element || !container.contains(element)) return;
      const view = getView(), cmElement = element.closest<HTMLElement>('.mica-source .cm-editor');
      const cm = cmElement ? CmView.findFromDOM(cmElement) : null;
      const selectionEmpty = cm ? cm.state.selection.main.empty : view?.state.selection.empty;
      const context = selectionEmpty ? cm ? sourceColorContext(cm) : view ? proseColorContext(view) : null : null;
      const key = context ? colorContextKey(context) : null;
      if (!key) {
        lastMark = '';
        suppressedColorKey = null;
        if (automaticColorId != null) { notify('host.textMenu', { kind: 'dismissPicker', id: automaticColorId }); automaticColorId = null; }
        return;
      }
      if (suppressedColorKey === key) { lastMark = key; suppressedColorKey = null; return; }
      suppressedColorKey = null;
      if (key === lastMark || !(cm ? cm.hasFocus : view?.hasFocus())) return;
      lastMark = key;
      const rect = cm ? cm.coordsAtPos(cm.state.selection.main.head) : view!.coordsAtPos(view!.state.selection.head);
      const event = menuPoint(rect?.left ?? 12, rect?.bottom ?? 12);
      if (cm) showCodeMenu(cm, view, event, true, null, { kind: 'colorPicker', auto: true });
      else showTextContextMenu(view!, event, { kind: 'colorPicker', auto: true });
    });
  };
  document.addEventListener('selectionchange', scheduleHighlight, { signal: abort.signal });
  const showSelection = (previous?: string) => {
    if (!automaticSelectionMenu || composing || contextLoading) return;
    const epoch = documentEpoch;
    const generation = interactionGeneration;
    requestAnimationFrame(() => {
      if (epoch !== documentEpoch || generation !== interactionGeneration || pointerSelecting || contextLoading || composing || !container.isConnected ||
        previous === selectionKey()) return;
      const view = getView(), source = container.classList.contains('mica-source') ? visibleSource() : null;
      if (source?.hasFocus && !source.state.selection.main.empty) {
        const rect = source.coordsAtPos(source.state.selection.main.head);
        showCodeMenu(source, view, menuPoint(rect?.left ?? 12, rect?.bottom ?? 12), true, null, { auto: true });
      } else if (view?.hasFocus() && !visibleSource() && view.state.selection instanceof TextSelection && !view.state.selection.empty) {
        let containsBlock = false;
        view.state.doc.nodesBetween(view.state.selection.from, view.state.selection.to, node => {
          if (isBoundaryBlock(node)) containsBlock = true;
          return !containsBlock;
        });
        if (containsBlock) return;
        const rect = view.coordsAtPos(view.state.selection.head);
        showTextContextMenu(view, menuPoint(rect.left, rect.bottom), { auto: true,
          inTable: !!(document.getSelection()?.anchorNode?.parentElement?.closest('table')) });
      }
    });
  };
  container.addEventListener('pointerdown', event => {
    dismissAutomatic();
    if (event.button === 2) manualMenuPending = true;
    if (event.button === 0) {
      manualMenuPending = false;
      lastMark = ''; suppressedColorKey = null;
      pointerSelection = selectionKey(); pointerSelecting = true;
    }
  }, true);
  container.addEventListener('contextmenu', () => { manualMenuPending = true; dismissAutomatic(); }, true);
  container.addEventListener('compositionstart', () => { dismissAutomatic(); composing = true; });
  container.addEventListener('compositionend', () => { composing = false; scheduleHighlight(); });
  document.addEventListener('pointerup', event => {
    if (event.button !== 0 || !pointerSelecting) return;
    pointerSelecting = false; scheduleHighlight(); showSelection(pointerSelection);
  }, { signal: abort.signal });
  document.addEventListener('pointercancel', () => { pointerSelecting = false; }, { signal: abort.signal });
  document.addEventListener('scroll', dismissAutomatic, { capture: true, passive: true, signal: abort.signal });
  container.addEventListener('keydown', event => {
    // 自动浮层没有键盘焦点；只关闭浮层，让同一个原始按键继续进入 PM/CM。
    dismissAutomatic();
    manualMenuPending = false;
    if (event.shiftKey && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) keyboardSelecting = true;
  }, true);
  container.addEventListener('keyup', event => {
    if (event.key === 'Shift' && keyboardSelecting) { keyboardSelecting = false; showSelection(); }
    else if ((event.ctrlKey || event.metaKey) && event.code === 'KeyA') showSelection();
  });
}
