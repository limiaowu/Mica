import { mapSourceOffset, mapUnchangedSourceRange } from './core/sourceOffsetMapping';
import { clearInlineViewportHint, prepareInlineViewport, inlineSourceRefreshMeta, normalizeSourceTextblock } from './inlineSource';
import { RecentCache } from './core/recentCache';
import { createHeadingIdPlugin } from './core/headingIds';
import { clearWindowedStateHint, createBlockWindowingPlugin, createWindowedBlockView, createWindowedTableView, windowCodeBlockView, pinWindowedPosition, prepareWindowedState } from './core/blockWindowing';
import { serializedDocument, rememberSerializedDocument, sourceBlocks, blockAtSource, blockAtProse, liftSelection, warmSourceBlocks, reuseCheckpointSerialization, reuseSourceBlockTexts, rememberSourceTextChange } from './core/sourcePositionIndex';

import {
  Editor,
  rootCtx,
  defaultValueCtx,
  editorViewCtx,
  editorViewOptionsCtx,
  serializerCtx,
  parserCtx,
  remarkStringifyOptionsCtx,
} from '@milkdown/core';
import { commonmark } from '@milkdown/preset-commonmark';
import {
  toggleEmphasisCommand,
  wrapInHeadingCommand,
  turnIntoTextCommand,
  wrapInBlockquoteCommand,
  createCodeBlockCommand,
  wrapInBulletListCommand,
  wrapInOrderedListCommand,
  bulletListSchema,
  orderedListSchema,
  paragraphSchema,
  headingSchema,
  codeBlockSchema,
  headingIdGenerator,
  syncHeadingIdPlugin,
  blockquoteSchema,
  hardbreakSchema,
  emphasisAttr,
  emphasisSchema,
  emphasisStarInputRule,
  emphasisUnderscoreInputRule,
  emphasisKeymap,
  strongAttr,
  strongSchema,
  strongInputRule,
  strongKeymap,
  toggleStrongCommand,
  linkAttr,
  linkSchema,
  toggleLinkCommand,
  updateLinkCommand,
} from '@milkdown/preset-commonmark';
// 行内代码/公式保留完整 Markdown 源字符，mark 只负责 mdast 往返，decoration 负责所见即所得外观。
// commonmark 自带 inlineCode mark 与 plugin-math 的 math_inline atom 会吞掉定界符，因此按引用过滤。
import {
  inlineCodeAttr,
  inlineCodeSchema,
  inlineCodeInputRule,
  inlineCodeKeymap,
  toggleInlineCodeCommand,
} from '@milkdown/preset-commonmark';
// 图片改用自定义节点（混合序列化：普通图 ![]()、带样式图 <img>），故把 commonmark 自带的 image
// schema/输入规则/命令按引用剔除（同 inlineCode 套路），否则两个 image 节点冲突。
import {
  imageAttr,
  imageSchema,
  insertImageCommand,
  insertImageInputRule,
  updateImageCommand,
} from '@milkdown/preset-commonmark';
// 空行保真：剔除 commonmark 自带的「空行保留」插件。它把空段落序列化成 `<br />` 标记——既污染 .md，
// 又与本项目「<br/> 是行内 HTML 换行元素」冲突，还导致源码里敲的「真·空行」不被保留。剔除后空段落
// 序列化成真·空段，改由 micaBlankLineRemark（解析补空段 + 序列化 join 定制）做真·空行往返（见 blankLine.ts）。
import { remarkPreserveEmptyLinePlugin } from '@milkdown/preset-commonmark';
import {
  gfm,
  strikethroughAttr,
  strikethroughSchema,
  strikethroughInputRule,
  strikethroughKeymap,
  toggleStrikethroughCommand,
} from '@milkdown/preset-gfm';
// 表格采用支持合并和多表头的节点（见 htmlTable.ts）：把 gfm 自带的表格节点/插件/输入规则/
// 键位/命令按引用从 gfm 数组里剔除（保留任务列表/autolink 与 remarkGFM；删除线改由真实文本 mark 接管）。
import {
  tableSchema as gfmTableSchema,
  tableHeaderRowSchema as gfmTableHeaderRowSchema,
  tableRowSchema as gfmTableRowSchema,
  tableHeaderSchema as gfmTableHeaderSchema,
  tableCellSchema as gfmTableCellSchema,
  keepTableAlignPlugin,
  autoInsertSpanPlugin,
  tableEditingPlugin as gfmTableEditingPlugin,
  insertTableInputRule,
  tableKeymap as gfmTableKeymap,
  goToNextTableCellCommand,
  goToPrevTableCellCommand,
  exitTable,
  insertTableCommand,
  moveRowCommand,
  moveColCommand,
  selectRowCommand,
  selectColCommand,
  selectTableCommand,
  deleteSelectedCellsCommand,
  addRowBeforeCommand,
  addRowAfterCommand,
  addColBeforeCommand,
  addColAfterCommand,
  setAlignCommand,
} from '@milkdown/preset-gfm';
import {
  tableSchema as micaTableSchema,
  tableRowSchema as micaTableRowSchema,
  tableCellSchema as micaTableCellSchema,
  tableHeaderSchema as micaTableHeaderSchema,
  micaTableRemark,
  tableProsePlugins,
  parseHtmlTable,
  enforceHeaderCoverage,
  exitTableBelow,
  backspaceInCellToPrev,
  normalizeTablePasteSlice,
  tableSelectAll,
  createPipeTableOnEnter,
  addTableRowBelow,
  handleTableTab,
} from './htmlTable';
import { isInTable } from '@milkdown/prose/tables';
import { history } from '@milkdown/plugin-history';
import { undoCommand, redoCommand } from '@milkdown/plugin-history';
import { closeHistory, redo, undo } from '@milkdown/prose/history';
import { createDocumentEventsPlugin } from './core/documentEvents';
import { clipboard } from './clipboard';
import { trailing } from '@milkdown/plugin-trailing';
import { math, mathBlockSchema, mathInlineSchema, mathInlineInputRule } from '@milkdown/plugin-math'; // 行内公式由 Mica 真实文本 mark 接管，插件仅保留块公式
import { codeBlockComponent, codeBlockConfig, codeBlockView } from '@milkdown/components/code-block'; // CodeMirror 6 代码块
import { buildCodeMirrorExtensions, codeBlockIcons } from './codeSetup';
import { codeLanguagePicker, codeLanguages } from './codeLanguagePicker';
import {
  createMathBlockView,
  getActiveMathBlockCursor,
  requestMathBlockAutoEdit,
  requestMathBlockCursorRestore,
} from './mathView';
import {
  inlineCodeSourceMark,
  inlineMathSourceMark,
  inlineHtmlSourceMark,
  inlineFormatMarkerMark,
  inlineEscapeSourceMark,
  inlineRawPunctuationMark,
  inlineStrikethroughSourceMark,
  inlineLinkSourceMark,
  inlineSourceRemark,
  inlineStrongSourceMark,
  inlineEmphasisSourceMark,
  inlineSourcePlugin,
  beginInlineSourceComposition,
  endInlineSourceComposition,
  insertInlineSource,
  insertLinkSource,
  transformPastedLinkHTML,
  pasteStandaloneLink,
  linkTitlePlugin,
  getContextLink,
} from './inlineSource';
import {
  imageNode,
  micaImageRemark,
  imageInputRule,
  setImageBaseDir,
  imageAbsPath,
  imageDisplayUrl,
  buildImageNode,
  createImageNodeView,
} from './imageNode'; // 图片节点（替换 commonmark image）+ 显示 URL 基准目录 + NodeView（原地改样式不重载）
import type { ImageAttrs } from './imageNode';
import {
  imageGroupNode,
  micaImageGroupRemark,
  createImageGroupNodeView,
  imageGroupActivePlugin,
  imageGroupActiveKey,
  buildImageGroupNode,
  defaultImage,
  placeImagesInGallery,
  getActiveGroupImage,
  getGroupSelection,
  normalizeRows,
  deleteGroupImages,
} from './imageGroup'; // 图册块节点：子图存 attrs.images，NodeView 负责组内交互
import { galleryRegistry } from './imageDrag'; // 外部图片文件落到图册时的 DOM→节点位置登记表
import {
  htmlBlockNode,
  micaHtmlRemark,
  createHtmlBlockView,
  htmlBlockInputRule,
  htmlOpenBlockInputRule,
  htmlBlockAutoConvertPlugin,
  htmlCloseTagInputRule,
  detailsNode,
  detailsSummaryNode,
  createDetailsView,
  normalizeDetailsMarkdownForParsing,
} from './htmlNode'; // 通用 HTML：块级节点 + 行内真实源码 + remark 接管 + 闭合标签补全
import { micaBlankLineRemark, micaWhitespaceSchema } from './blankLine'; // 源码模式空行保真：解析补空段 + 序列化定制 join（对标 Typora）
import { micaTaskListItemSchema, micaTightListRemark } from './listPolicy'; // 所有列表统一紧凑；空任务与任务块在 list_item 写出阶段保真
import { setupTableContextMenu } from './tableSetup'; // 表格右键菜单（增删行列/对齐/删表）
import { setupImageContextMenu } from './imageSetup'; // 图片复制 + 右键菜单
import { setupTextContextMenu, runContextClipboard, setAutomaticSelectionMenu, setContextLoadPending } from './editorContextMenu';
import { DOCUMENT_SLICE_FORMAT, readEditorClipboard, writeEditorClipboard, writeDocumentClipboard,
  setImageClipboardHandlers, reportClipboardIssue } from './nativeClipboard';
import { setupTableToolbar } from './tableToolbar'; // 表格非缩放浮层 + 行/列拖动重排管理（浮条已下线，仅 reorder）
import { getMarkdown, $prose, $view } from '@milkdown/utils';
import { Fragment, Slice } from '@milkdown/prose/model';
import type { Node as ProseNode } from '@milkdown/prose/model';
import { liftListItem, splitListItem, wrapInList } from '@milkdown/prose/schema-list'; // 任务列表：先包无序列表再设 checked
import { keymap } from '@milkdown/prose/keymap';
import { inputRules } from '@milkdown/prose/inputrules';
import { gapCursor } from '@milkdown/prose/gapcursor'; // 让光标能停到块（代码块/公式块）上下空隙，可在首行块前另起一行
import { AllSelection, TextSelection, NodeSelection, Selection, Plugin, PluginKey, EditorState as ProseEditorState } from '@milkdown/prose/state';
import type { Command, EditorState, Transaction } from '@milkdown/prose/state';
import { baseKeymap, lift, splitBlock } from '@milkdown/prose/commands';
import { Decoration, DecorationSet } from '@milkdown/prose/view';
import * as proseViewModule from '@milkdown/prose/view';
import type { EditorView as ProseEditorView } from '@milkdown/prose/view';
import { createEditorInputRouter } from './core/editorInputRouter';
import {
  BlockEdgeSelection,
  BlockRangeSelection,
  blockEdgeAnchorRect,
  createBlockEdgeSelection,
  createBlockBoundaryPlugin,
  enterBeforeBoundaryListItem,
  handleBlockBoundaryArrow,
  handleBlockBoundaryBackspace,
  handleBlockBoundaryDelete,
  handleBlockBoundaryEnter,
  handleBlockBoundaryTextInput,
  isBoundaryBlock,
  singleSelectedBoundaryBlock,
  deleteBlockRangeSelection,
  deleteContextBlock,
  materializeBlockEdge,
  exitBlockBelow,
  refreshBlockBoundaryVisuals,
  setBlockDeleteConfirmTypes,
} from './core/blockBoundary';
import {
  convertCurrentListType,
  insertEmptyListItemBeside,
  indentCurrentListItem,
  isTaskCheckboxHit,
  liftEmptyListItemOnBackspace,
  liftEmptyListItemOnEnter,
  listItemContextAt,
  outdentCurrentListItem,
  pasteStructuredContentIntoEmptyList,
  wrapSelectionInOrderedList,
  wrapSelectedBlocksInList,
} from './core/listStructure';
import { pasteWindowsPathLiterally } from './core/clipboardPipeline';
import {
  beginViewportGeometry,
  cancelViewportRestore,
  createEditorScrollPolicy,
  restoreViewportBookmark,
} from './core/scrollCoordinator';
import { collectHeadings, headingElement, headingSourceMap, notifyActiveHeading, flashHeading } from './outline';
import type { HeadingTarget } from './outline';
import type { ViewportBookmark } from './core/scrollCoordinator';
import { notifyContentChange, notify, request } from '../ipc/bridge';
import { createSourceView, getSourceDoc, setSourceDoc, flushSourceComposition, runLocalSourceHistory, hasLocalSourceHistory, resetSourceHistory, setSourceLineNumberMode, type SourceLineNumberMode } from './sourceMode';
import { runSourceFormat, insertSourceBlock } from './sourceCommands';
import { EditorView as CmEditorView } from '@codemirror/view';
import { createDocumentToolsPlugin, isSourceOutlineReady, refreshDocumentTools, setupDocumentTools, sourceHeadingCount, sourceHeadingIndexAt, sourceHeadingOffset } from './documentTools';

let currentRelPath: string | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let editorInstance: Editor | null = null;
// editor.load 的共享编辑器重建期间不接受异步图片粘贴。否则用户刚切标签时，剪贴板事件可能仍落在
// 上一份 DOM 上，图片却被写入下一份（或反之）。由 main.ts 的有序加载器维护。
let editorLoadPending = false;
let documentSession = '';
let documentSavePaused = false;
export function setDocumentSavePaused(session: string, paused: boolean) {
  if (session !== documentSession) return;
  documentSavePaused = paused;
  if (paused && debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
}
let originalSessionBody = '';
let originalSessionDoc: ProseNode | null = null;
let documentEdit = 0;
let lastSessionBody = '';
let lastSnapshotDoc: ProseNode | null = null;
let lastSnapshotBody = '';
let renderDerivationTimer: ReturnType<typeof setTimeout> | null = null;
let deletingWithHeldKey = false;
window.addEventListener('keydown', event => {
  if (event.key === 'Backspace' || event.key === 'Delete') deletingWithHeldKey = true;
}, true);
window.addEventListener('keyup', event => {
  if (event.key !== 'Backspace' && event.key !== 'Delete') return;
  deletingWithHeldKey = false;
  if (renderDerivationTimer) scheduleRenderDerivations();
}, true);
window.addEventListener('blur', () => {
  deletingWithHeldKey = false;
  if (renderDerivationTimer) scheduleRenderDerivations();
});
const parsedDocumentCache = new RecentCache<string, { body: string; doc: ProseNode }>(4);
function cacheParsedDocument(relPath: string | null, body: string, doc: ProseNode | null): void {
  if (relPath && doc) parsedDocumentCache.set(relPath, { body, doc });
}
function trackSessionBody(body: string) {
  if (body !== lastSessionBody) { lastSessionBody = body; documentEdit++; }
  return documentEdit;
}

// 保存与冲突快照共用取值规则。未编辑的文档保留磁盘原文，避免仅解析规范化就改盘。
export function captureDocumentSession() {
  const doc = proseView?.state.doc ?? null;
  const body = sourceMode && sourceView
    ? getSourceDoc(sourceView) === sourcePresentationBody && doc === lastSnapshotDoc ? lastSnapshotBody
      : originalSessionDoc && doc?.eq(originalSessionDoc) && getSourceDoc(sourceView) === sourcePresentationBody
        ? originalSessionBody : getSourceDoc(sourceView)
    : doc && lastSnapshotDoc === doc ? lastSnapshotBody
    : doc && originalSessionDoc && doc.eq(originalSessionDoc) ? originalSessionBody
    : doc && editorInstance
      ? editorInstance.action((ctx) => serializedDocument(doc, ctx.get(serializerCtx)))
      : originalSessionBody;
  lastSnapshotDoc = doc; lastSnapshotBody = body;
  cacheParsedDocument(currentRelPath, body, doc);
  return { relPath: currentRelPath, body, session: documentSession, edit: trackSessionBody(body) };
}
// WebView 失焦时可能缺少 compositionend。只在输入目标确实失焦后等待浏览器提交，
// 不能用超时强行结束仍在编辑器内进行的组合输入。
export async function settleDocumentInput(): Promise<boolean> {
  const owner = compositionOwner;
  const epoch = compositionEpoch;
  if (!composing) return true;
  if (owner?.isConnected && document.hasFocus() && owner.contains(document.activeElement)) return false;
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  if (!composing) return true;
  if (epoch !== compositionEpoch || owner !== compositionOwner) return false;
  if (owner?.isConnected && document.hasFocus() && owner.contains(document.activeElement)) return false;
  // PM 的 blur 仅处理焦点样式，不提交其 DOM observer。复用当前 PM 版本导出的收尾入口，
  // 避免伪造 compositionend，也不直接改内部 composing 字段。
  if (proseView?.composing) {
    (proseViewModule as unknown as { __endComposition: (view: ProseEditorView) => void }).__endComposition(proseView);
    endInlineSourceComposition(proseView);
  }
  if (sourceView) flushSourceComposition(sourceView);
  onCompositionEnd();
  return true;
}

export function beginDocumentSession(session: string, body: string, paused = false) {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
  if (renderDerivationTimer) clearTimeout(renderDerivationTimer);
  renderDerivationTimer = null;
  composing = false;
  compositionOwner = null;
  compositionEpoch++;
  documentSession = session;
  documentSavePaused = paused;
  originalSessionBody = body;
  lastSessionBody = body;
  documentEdit = 0;
  originalSessionDoc = null;
  lastSnapshotDoc = null;
}

export function finishDocumentSession() {
  originalSessionDoc = proseView?.state.doc ?? null;
}

function pageScroller(): Element {
  return document.scrollingElement ?? document.documentElement;
}
// 当前 ProseMirror view（create 后缓存）。供代码块 CM 扩展跨层拿到 PM view 用（见 codeSetup）。
let proseView: ProseEditorView | null = null;
let lastSelection: { from: number; to: number } | null = null;
let editorFocused = false;
// Mutable so the host can retune the auto-save debounce from the settings page
// (editor.config IPC). Defaults to 500ms.
let debounceMs = 500;
// 代码块是否显示行号（来自设置，editor.config 推送）。改动需重建编辑器才作用于已有代码块。
let showLineNumbers = true;
let sourceLineNumberMode: SourceLineNumberMode = 'sparse';
// 图片删除二次确认（来自设置 editor.config）。开：光标在图前/后按 Backspace/Del 先标红框、再按才删；关：直接删（默认）。
let imageDeleteConfirm = false;
let galleryDeleteConfirm = false;

// Source-code mode: the outer #editor element holds two children — a div that
// Milkdown mounts into (WYSIWYG) and a container (.mica-source) that hosts a
// CodeMirror 6 instance showing the raw markdown (行号 + 语法高亮，见 sourceMode.ts)。
// We toggle their visibility instead of tearing the editor down each time。
let rootEl: HTMLElement | null = null;
let wysiwygEl: HTMLDivElement | null = null;
// 表格 reorder 管理器句柄（单例、跨文件复用）：随光标跟表、文档变化刷新把手、zoom 后重定位（浮条已下线，仅 reorder）。
let tableToolbar: { onDocChanged: () => void; onSelectionChanged: (sel?: Selection) => void; reposition: () => void } | null = null;
let sourceEl: HTMLDivElement | null = null;       // .mica-source 容器（CodeMirror 挂载点）
let sourceView: CmEditorView | null = null;       // 源码模式 CodeMirror 实例（按需创建）
let sourceMode = false;
interface SourceModeBookmark {
  markdown: string;
  offset: number;
  selection: ReturnType<Selection['toJSON']>;
}
let sourceModeBookmark: SourceModeBookmark | null = null;
interface SourceViewportSession {
  proseScrollTop: number;
  /** CodeMirror 完成首次布局后的页面滚动位置；原生滚动条拖动不一定派发网页指针事件。 */
  sourceScrollTop: number | null;
  bookmark: ViewportBookmark;
  markdown: string;
  dirty: boolean;
  /** 最近一次真实源码编辑结束后的 CodeMirror 偏移；仅当它仍在视口内时优先于阅读关注线。 */
  lastEditOffset: number | null;
}
let sourceViewportSession: SourceViewportSession | null = null;
const editorScrollPolicy = createEditorScrollPolicy(() => [wysiwygEl, sourceEl]);

const SOURCE_VIEWPORT_KEYS = new Set([
  'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Spacebar',
]);
const markSourceViewportDirty = () => {
  if (sourceMode && sourceViewportSession) sourceViewportSession.dirty = true;
};
window.addEventListener('wheel', event => {
  if (!event.ctrlKey && !event.metaKey) markSourceViewportDirty();
}, { passive: true });
window.addEventListener('touchmove', markSourceViewportDirty, { passive: true });
window.addEventListener('keydown', (event) => {
  if (SOURCE_VIEWPORT_KEYS.has(event.key)) markSourceViewportDirty();
}, true);
// 浏览器滚动条通常不把 scroll 事件标成“用户产生”。按下右侧滚动条区域时提前令旧锚点失效。
window.addEventListener('pointerdown', (event) => {
  if (event.clientX >= document.documentElement.clientWidth - 20) markSourceViewportDirty();
}, true);

// Milkdown $command plugins get .run() set after editor.create()
type CmdPlugin = { run?: (payload?: unknown) => boolean };

const commandRegistry: Record<string, { cmd: CmdPlugin; payload?: unknown }> = {
  // inlineCode 不走 registry：executeCommand 直接插入/包裹真实反引号文本。
  heading1: { cmd: wrapInHeadingCommand as unknown as CmdPlugin, payload: 1 },
  heading2: { cmd: wrapInHeadingCommand as unknown as CmdPlugin, payload: 2 },
  heading3: { cmd: wrapInHeadingCommand as unknown as CmdPlugin, payload: 3 },
  heading4: { cmd: wrapInHeadingCommand as unknown as CmdPlugin, payload: 4 },
  heading5: { cmd: wrapInHeadingCommand as unknown as CmdPlugin, payload: 5 },
  heading6: { cmd: wrapInHeadingCommand as unknown as CmdPlugin, payload: 6 },
  paragraph: { cmd: turnIntoTextCommand as unknown as CmdPlugin },
  blockquote: { cmd: wrapInBlockquoteCommand as unknown as CmdPlugin },
  codeBlock: { cmd: createCodeBlockCommand as unknown as CmdPlugin },
  bulletList: { cmd: wrapInBulletListCommand as unknown as CmdPlugin },
  orderedList: { cmd: wrapInOrderedListCommand as unknown as CmdPlugin },
  // 表格不走 registry：改用 HTML 表格节点，由 insertTable() 直接建节点插入（见下）。
  undo: { cmd: undoCommand as unknown as CmdPlugin },
  redo: { cmd: redoCommand as unknown as CmdPlugin },
};

// 从 commonmark 插件数组里剔除「inlineCode 标记」那组插件（按引用过滤）。
// 注意：$markSchema/$useKeymap 的返回值是 [ctx, schema] 这种「元组」，而 commonmark 数组是 .flat()
// 过的——里面装的是元组里的**内部元素**、不是元组本身。故这里把数组型导出展开后再加入排除集，
// 否则 schema/keymap 删不掉、官方 inlineCode 标记会先吞掉真实反引号文本。
// 同时剔除 inlineCode 标记组 + image 组。元组型导出展开后排除（见上注释）。
const commonmarkExclusions = new Set<unknown>();
for (const e of [
  inlineCodeAttr, inlineCodeSchema, inlineCodeInputRule, inlineCodeKeymap, toggleInlineCodeCommand,
  emphasisAttr, emphasisSchema, emphasisStarInputRule, emphasisUnderscoreInputRule, emphasisKeymap, toggleEmphasisCommand,
  strongAttr, strongSchema, strongInputRule, strongKeymap, toggleStrongCommand,
  linkAttr, linkSchema, toggleLinkCommand, updateLinkCommand,
  imageAttr, imageSchema, insertImageCommand, insertImageInputRule, updateImageCommand,
  bulletListSchema, orderedListSchema, hardbreakSchema,
  syncHeadingIdPlugin, // DOM 锚点改用 decoration，禁止 view.update 改写语义文档。
  // 三者由下方 Mica schema 替代：列表强制紧凑；源码单换行显示为同段换行。
  remarkPreserveEmptyLinePlugin, // 空行保真：剔除自带 <br /> 空行机制，改用真·空行（见上方导入注释 / blankLine.ts）
]) {
  if (Array.isArray(e)) e.forEach((x) => commonmarkExclusions.add(x));
  else commonmarkExclusions.add(e);
}
const commonmarkFiltered = (commonmark as unknown as unknown[]).filter(
  (p) => !commonmarkExclusions.has(p),
) as typeof commonmark;

// 行内公式使用 Mica 的真实文本 mark。保留 plugin-math 的 remark-math、块级 schema/输入规则和配置，
// 只剔除官方 math_inline 原子节点及其输入规则。
const mathInlineExclusions = new Set<unknown>();
for (const e of [mathInlineSchema, mathInlineInputRule]) {
  if (Array.isArray(e)) e.forEach((x) => mathInlineExclusions.add(x));
  else mathInlineExclusions.add(e);
}
const mathNoInline = (math as unknown as unknown[]).filter(
  (p) => !mathInlineExclusions.has(p),
) as typeof math;

// 同理从 gfm 数组里剔除「表格」那组插件（schema/plugin/输入规则/键位/命令均按引用排除，元组型展开）。
// 保留 remarkGFM（删除线 mdast、任务列表、autolink 仍需），剔除官方删除线 mark/命令与表格扩展。
const gfmTableExclusions = new Set<unknown>();
for (const e of [
  strikethroughAttr, strikethroughSchema, strikethroughInputRule, strikethroughKeymap, toggleStrikethroughCommand,
  gfmTableSchema, gfmTableHeaderRowSchema, gfmTableRowSchema, gfmTableHeaderSchema, gfmTableCellSchema,
  keepTableAlignPlugin, autoInsertSpanPlugin, gfmTableEditingPlugin,
  insertTableInputRule, gfmTableKeymap,
  goToNextTableCellCommand, goToPrevTableCellCommand, exitTable, insertTableCommand,
  moveRowCommand, moveColCommand, selectRowCommand, selectColCommand, selectTableCommand,
  deleteSelectedCellsCommand, addRowBeforeCommand, addRowAfterCommand,
  addColBeforeCommand, addColAfterCommand, setAlignCommand,
]) {
  if (Array.isArray(e)) e.forEach((x) => gfmTableExclusions.add(x));
  else gfmTableExclusions.add(e);
}
const gfmNoTable = (gfm as unknown as unknown[]).filter((p) => !gfmTableExclusions.has(p)) as typeof gfm;

// 列表统一采用紧凑形式。Milkdown 7.21.1 会把 spread 字符串化，因此两类列表都替换同名 schema，
// 从 PM 节点开始固定为 boolean false；listPolicy 再在 mdast 层覆盖列表项和嵌套列表，形成双重约束。
const micaBulletListSchema = bulletListSchema.extendSchema((prev) => (ctx) => {
  const base = prev(ctx);
  return {
    ...base,
    parseMarkdown: {
      ...base.parseMarkdown,
      runner: (state, node, type) => {
        state.openNode(type, { spread: false }).next(node.children).closeNode();
      },
    },
    toMarkdown: {
      ...base.toMarkdown,
      runner: (state, node) => {
        state.openNode('list', undefined, { ordered: false, spread: false }).next(node.content).closeNode();
      },
    },
  };
});

const micaOrderedListSchema = orderedListSchema.extendSchema((prev) => (ctx) => {
  const base = prev(ctx);
  return {
    ...base,
    parseMarkdown: {
      ...base.parseMarkdown,
      runner: (state, node, type) => {
        state.openNode(type, { spread: false, order: node.start ?? 1 }).next(node.children).closeNode();
      },
    },
    toMarkdown: {
      ...base.toMarkdown,
      runner: (state, node) => {
        state.openNode('list', undefined, {
          ordered: true,
          start: node.attrs.order ?? 1,
          spread: false,
        }).next(node.content).closeNode();
      },
    },
  };
});

// CommonMark 的单换行已被 remarkLineBreak 标成 isInline hardbreak，但官方 DOM 用一个空格显示。
// 改成真正的 <br> 后，同一段内视觉换行、第二行不重复首行缩进，序列化仍由原 schema 写回单个 `\n`。
const micaHardbreakSchema = hardbreakSchema.extendSchema((prev) => (ctx) => {
  const base = prev(ctx);
  return {
    ...base,
    parseDOM: [
      { tag: 'br[data-is-inline="true"]', getAttrs: () => ({ isInline: true }) },
      ...(base.parseDOM ?? []),
    ],
    toDOM: (node) => node.attrs.isInline
      ? ['br', { 'data-type': 'hardbreak', 'data-is-inline': 'true' }]
      : base.toDOM!(node),
  };
});

// 去掉多行文本的「公共前导缩进」：取所有非空行里最小的前导空白长度，逐行切掉。
// 用于粘贴代码——从 VS Code 等编辑器复制的片段会带着它在源文件里的缩进，整体右移很难看。
function dedentCommonIndent(text: string): string {
  const lines = text.split('\n');
  let min = Infinity;
  for (const line of lines) {
    if (!line.trim()) continue; // 空行/纯空白行不参与计算
    const m = /^[ \t]*/.exec(line);
    const n = m ? m[0].length : 0;
    if (n < min) min = n;
  }
  if (!Number.isFinite(min) || min === 0) return text;
  return lines.map((l) => (l.trim() ? l.slice(min) : l)).join('\n');
}

// 粘贴拦截：从 VS Code（及任何写 `vscode-editor-data` 剪贴板格式的编辑器）复制代码时，milkdown 的
// clipboard 插件会据此自动建代码块、并把文本**原样**插入——于是源文件里的缩进被一并带进来，整段右移
// （用户反馈「偏移太严重」）。这里以「直接 view prop」抢在 clipboard 插件之前接管该情形：去掉公共
// 前导缩进后再建块插入，代码块就贴左对齐。其它粘贴一律 return false，交回 clipboard 插件默认处理。
function pastePlainTextIntoTableCaret(view: ProseEditorView, event: ClipboardEvent): boolean {
  const { selection } = view.state;
  if (!isInTable(view.state) || !(selection instanceof TextSelection) || !selection.empty) return false;
  const text = event.clipboardData?.getData('text/plain') ?? '';
  // 单行纯文本在单元格光标处必须是字符插入，不能让 tableEditing 把它解释成整格替换。
  // 多行和结构化表格仍交给原有 Slice/table paste 管道。
  if (!text || /[\r\n]/.test(text)) return false;
  event.preventDefault();
  view.dispatch(view.state.tr.insertText(text).scrollIntoView());
  return true;
}
function handleCodePaste(view: ProseEditorView, event: ClipboardEvent): boolean {
  const cd = event.clipboardData;
  if (!cd) return false;
  const vscodeData = cd.getData('vscode-editor-data');
  if (!vscodeData) return false;
  let language: string | undefined;
  try { language = JSON.parse(vscodeData)?.mode; } catch { return false; }
  const text = cd.getData('text/plain');
  if (!text || !language) return false;
  // 已经在代码节点（CodeMirror 代码块）里粘贴 → 交回默认，避免代码块套代码块
  if (view.state.selection.$from.node().type.spec.code) return false;
  const codeType = view.state.schema.nodes.code_block;
  if (!codeType) return false;
  const dedented = dedentCommonIndent(text.replace(/\r\n?/g, '\n'));
  // 直接「带内容」建代码块（文本作为子节点一次创建），替换选区——而非「先插空块→挪光标→insertText」那套：
  // 后者的挪光标用 `selection.from - 2` 估算块内位置，遇到块在文档边界等情况会落到块外，于是文本被插到
  // 别处、只剩一个空代码块（用户反馈「跑到上方 / 空代码块」的根因）。带内容直接建则插哪儿都在光标处、内容必在块内。
  const codeNode = codeType.create({ language }, dedented ? view.state.schema.text(dedented) : null);
  view.dispatch(view.state.tr.replaceSelectionWith(codeNode).setMeta('uiEvent', 'paste').scrollIntoView());
  view.focus();
  return true;
}

/**
 * list_item 的首个子节点必须是 paragraph，不能直接用 setBlockType 把它改成 code_block。
 * 在列表里保留一个空标记段，再把原段内容放进同一列表项内的代码块；顶层调用者仍走原生命令。
 */
function replaceCurrentTextblockWithCodeBlock(view: ProseEditorView): boolean {
  const { state } = view;
  const { selection } = state;
  if (!(selection instanceof TextSelection) || selection.$from.parent.type.name !== 'paragraph') {
    return false;
  }

  const context = listItemContextAt(selection.$from);
  if (!context) return false;
  const paragraph = selection.$from.parent;
  const paragraphPos = selection.$from.before();
  const codeType = state.schema.nodes.code_block;
  const paragraphType = state.schema.nodes.paragraph;
  if (!codeType || !paragraphType) return false;

  const block = codeType.create(
    { language: '' },
    paragraph.textContent ? state.schema.text(paragraph.textContent) : null,
  );
  const firstParagraph = context.node.firstChild === paragraph;
  const replacement = firstParagraph
    ? Fragment.fromArray([paragraphType.create(), block])
    : Fragment.from(block);
  let tr = state.tr.replaceWith(paragraphPos, paragraphPos + paragraph.nodeSize, replacement);
  const blockPos = firstParagraph ? paragraphPos + 2 : paragraphPos;
  const sourceOffset = Math.min(selection.$from.parentOffset, block.content.size);
  tr = tr.setSelection(TextSelection.create(tr.doc, blockPos + 1 + sourceOffset));
  view.dispatch(tr.scrollIntoView());
  return true;
}

interface BoundaryNodeInsertion {
  tr: Transaction;
  nodePos: number;
}

/**
 * 插入代码、公式、表格、图片或图册等块节点时，空列表项不能被 replaceSelectionWith 直接替换。
 * list_item 的首段落是 Markdown 标记（含任务项 checked）的结构载体；保留它并把块插在后面，
 * 圆点/复选框才不会被块“顶掉”。其它位置仍使用 ProseMirror 的标准替换行为。
 */
function insertBoundaryNode(state: EditorState, node: ProseNode): BoundaryNodeInsertion {
  const { selection } = state;
  if (selection instanceof TextSelection && selection.empty) {
    const context = listItemContextAt(selection.$from);
    const paragraph = selection.$from.parent;
    if (
      context &&
      paragraph.type.name === 'paragraph' &&
      paragraph.content.size === 0 &&
      context.node.childCount === 1 &&
      context.node.firstChild === paragraph
    ) {
      const nodePos = selection.$from.after();
      return { tr: state.tr.insert(nodePos, node), nodePos };
    }
  }

  const origin = selection.from;
  const tr = state.tr.replaceSelectionWith(node);
  let nodePos = -1;
  tr.doc.descendants((candidate, pos) => {
    if (candidate === node) {
      nodePos = pos;
      return false;
    }
    return nodePos < 0;
  });
  // 极端 schema 归一化可能重建节点对象；保留原插入点作为安全回退。
  return { tr, nodePos: nodePos >= 0 ? nodePos : Math.min(origin, tr.doc.content.size) };
}

// ===== 粘贴图片 → 落盘 → 插入图片节点 =====
// 编辑器无法写磁盘，故把图片字节（base64）经 IPC image.save 交给宿主按存储模式落盘，宿主回传要写进 .md
// 的 src（相对/绝对路径或 data URI），web 再插入图片节点。落盘是异步的，故 handlePaste 返回 true
// 表示「已接管」后用 editorInstance.action 取最新 view 异步插入（原 view 可能已过期）。（拖入暂未实现，见下）
function extFromImageType(type: string): string | null {
  switch (type) {
    case 'image/png': return 'png';
    case 'image/jpeg': return 'jpg';
    case 'image/gif': return 'gif';
    case 'image/webp': return 'webp';
    case 'image/svg+xml': return 'svg';
    case 'image/bmp': return 'bmp';
    case 'image/avif': return 'avif';
    case 'image/tiff': return 'tiff';
    default: return null;
  }
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result);
      const i = s.indexOf(','); // 去掉 "data:<type>;base64," 前缀，只留 base64 主体
      resolve(i >= 0 ? s.slice(i + 1) : s);
    };
    r.onerror = () => reject(r.error ?? new Error('read failed'));
    r.readAsDataURL(file);
  });
}

interface ImagePlacementSession {
  noteAbsPath: string;
  editor: Editor;
  view: ProseEditorView;
  targetGalleryPos: number | null;
  indices: number[];
  doc: ProseNode;
  selection: ProseEditorView['state']['selection'];
}

function captureImagePlacementSession(view: ProseEditorView): ImagePlacementSession | null {
  if (editorLoadPending || !currentRelPath || !editorInstance || proseView !== view || !view.dom.isConnected) {
    return null;
  }
  const { doc, selection } = view.state;
  const selected = singleSelectedBoundaryBlock(view.state);
  const targetGalleryPos = selected?.node.type.name === 'imageGroup' ? selected.pos : null;
  return { noteAbsPath: currentRelPath, editor: editorInstance, view, targetGalleryPos,
    indices: [...(getGroupSelection(view)?.indices ?? [])], doc, selection };
}

function isImagePlacementSessionCurrent(session: ImagePlacementSession): boolean {
  return !sourceMode && !editorLoadPending && currentRelPath === session.noteAbsPath &&
    editorInstance === session.editor && proseView === session.view && session.view.dom.isConnected &&
    session.view.state.doc === session.doc && session.view.state.selection.eq(session.selection) &&
    JSON.stringify(getGroupSelection(session.view)?.indices ?? []) === JSON.stringify(session.indices);
}

let nativePlacementId = 0;
let nativePlacement: { id: number; session: ImagePlacementSession } | null = null;

// 宿主开始选文件/处理拖入图片时先固定文档和落点，完成后只提交到这一会话。
export function captureNativeImagePlacement(options: { targetGalleryPos?: number; x?: number; y?: number }) {
  if (sourceMode) return null;
  const view = proseView;
  if (!view || (sourceMode && options.x != null)) return null;
  if (options.x != null && options.y != null) selectDropTarget(view, options.x, options.y);
  else if (options.targetGalleryPos != null) {
    if (view.state.doc.nodeAt(options.targetGalleryPos)?.type.name !== 'imageGroup') return null;
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, options.targetGalleryPos)).setMeta(imageGroupActiveKey, null));
  }
  const session = captureImagePlacementSession(view);
  if (!session) return null;
  nativePlacement = { id: ++nativePlacementId, session };
  return { id: nativePlacement.id, noteAbsPath: session.noteAbsPath };
}

export function completeNativeImagePlacement(id: number, srcs: string[]): boolean {
  const pending = nativePlacement;
  if (!pending || pending.id !== id) return false;
  nativePlacement = null;
  if (!isImagePlacementSessionCurrent(pending.session) || !srcs.length) return false;
  // “插入/拖入”追加；“替换”另走明确的图片菜单上下文，不混用命令意图。
  placeImageSrcs(srcs, pending.session.targetGalleryPos ?? undefined);
  return true;
}

export function pasteImagesFromHost(targetGalleryPos?: number) {
  const view = proseView;
  if (!view) return;
  if (targetGalleryPos != null) {
    if (view.state.doc.nodeAt(targetGalleryPos)?.type.name !== 'imageGroup') return;
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, targetGalleryPos)).setMeta(imageGroupActiveKey, null));
  }
  void pasteEditorClipboard(view, true);
}

// 把若干图片 File 落盘后放进文档（保序：Promise.all 后按原序取 src）。笔记路径与编辑器实例在
// 粘贴事件发生时一次性捕获，绝不能在 FileReader/IPC await 之后再读取可变的 currentRelPath。
async function saveAndPlaceImages(files: File[], view: ProseEditorView) {
  const session = captureImagePlacementSession(view);
  if (!session) return;
  try {
    const srcs = (await Promise.all(files.map((file) => saveImageFile(file, session.noteAbsPath))))
      .filter((s): s is string => !!s);
    // 标签已切走时不把旧会话返回的相对 src 插入新文档。文件已经按原笔记落盘，最多留下一个
    // 可清理的未引用资源，不会再污染另一篇笔记或生成错误路径。
    if (!isImagePlacementSessionCurrent(session)) return;
    if (srcs.length !== files.length) throw new Error('图片未全部保存，保留原选区');
    if (session.targetGalleryPos != null) placeImagesInGallery(view, session.targetGalleryPos, srcs.map(defaultImage), session.indices);
    else placeImageSrcs(srcs);
  } catch (e) {
    reportClipboardIssue(`图片粘贴未完成：${String(e)}`);
  }
}

// 把一个图片 File 落盘，返回要写进 .md 的 src（失败返回 null）。供单图/多图共用。
async function saveImageFile(file: File, noteAbsPath: string): Promise<string | null> {
  const dataBase64 = await fileToBase64(file);
  const ext = extFromImageType(file.type)
    ?? (file.name.match(/\.([a-zA-Z0-9]+)$/)?.[1]?.toLowerCase() ?? 'png');
  const res = await request<{ src?: string }>('image.save', {
    noteAbsPath, dataBase64, ext, sourceName: file.name ?? '',
  });
  return res?.src ?? null;
}

const MICA_IMAGE_CLIPBOARD = 'application/x-mica-image-structure+json';

interface MicaImageClipboardPayload {
  version: 1;
  sourceNote: string;
  kind: 'image' | 'group';
  rows: number[];
  frameless: boolean;
  caption: string;
  images: ImageAttrs[];
}

function sameWindowsPath(a: string, b: string): boolean {
  const normalize = (value: string) => value.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  return normalize(a) === normalize(b);
}

function isLocalImageSrc(src: string): boolean {
  return !!src && !/^(?:https?:|data:)/i.test(src);
}

function isAbsoluteImagePath(src: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(src) || /^\\\\/.test(src) || src.startsWith('/');
}

function resolveImageSrcFromNote(src: string, noteAbsPath: string): string {
  if (!isLocalImageSrc(src) || isAbsoluteImagePath(src)) return src;
  const noteDir = noteAbsPath.replace(/[\\/][^\\/]*$/, '');
  return noteDir ? `${noteDir}/${src}` : src;
}

// 标准 HTML 剪贴板是结构化格式被系统剪贴板历史剥掉时的兜底。把本地图转成
// 来源笔记下的绝对路径，至少不会在目标笔记目录里误解析成另一条裂图路径。
function clipboardImageAttrs(attrs: ImageAttrs): ImageAttrs {
  if (!isLocalImageSrc(attrs.src)) return { ...attrs };
  const abs = imageAbsPath(attrs.src);
  return { ...attrs, src: (abs || attrs.src).replace(/\\/g, '/') };
}

function mapCopiedNode(node: ProseNode): ProseNode {
  if (node.isText) return node;

  let attrs = node.attrs;
  let attrsChanged = false;
  if (node.type.name === 'image') {
    attrs = clipboardImageAttrs(node.attrs as unknown as ImageAttrs);
    attrsChanged = attrs.src !== node.attrs.src;
  } else if (node.type.name === 'imageGroup') {
    const current = (node.attrs.images as ImageAttrs[]) || [];
    const images = current.map(clipboardImageAttrs);
    attrs = { ...node.attrs, images };
    attrsChanged = images.some((image, index) => image.src !== current[index]?.src);
  }

  let content = node.content;
  let contentChanged = false;
  if (node.childCount > 0) {
    const children: ProseNode[] = [];
    node.forEach((child) => {
      const next = mapCopiedNode(child);
      children.push(next);
      if (next !== child) contentChanged = true;
    });
    if (contentChanged) content = Fragment.fromArray(children);
  }

  return attrsChanged || contentChanged ? node.type.create(attrs, content, node.marks) : node;
}

function absolutizeCopiedSlice(slice: Slice): Slice {
  const children: ProseNode[] = [];
  let changed = false;
  slice.content.forEach((node) => {
    const next = mapCopiedNode(node);
    children.push(next);
    if (next !== node) changed = true;
  });
  return changed ? new Slice(Fragment.fromArray(children), slice.openStart, slice.openEnd) : slice;
}

function imageClipboardPayload(view: ProseEditorView): MicaImageClipboardPayload | null {
  if (!currentRelPath) return null;

  const groupSelection = getGroupSelection(view);
  if (groupSelection) {
    const node = view.state.doc.nodeAt(groupSelection.pos);
    if (!node || node.type.name !== 'imageGroup') return null;
    const all = (node.attrs.images as ImageAttrs[]) || [];
    const images = groupSelection.indices.map((index) => all[index]).filter((a): a is ImageAttrs => !!a);
    if (images.length === 0) return null;
    return {
      version: 1,
      sourceNote: currentRelPath,
      kind: images.length === 1 ? 'image' : 'group',
      rows: images.length === 1 ? [] : [images.length],
      frameless: Boolean(node.attrs.frameless),
      caption: '',
      images: images.map((a) => ({ ...a })),
    };
  }

  const selected = singleSelectedBoundaryBlock(view.state);
  if (!selected) {
    // 连续选中多张独立图片（可夹结构所需的空段）也属于图片集合；混合正文不降级。
    const images: ImageAttrs[] = [];
    let valid = true;
    view.state.selection.content().content.forEach(node => {
      if (node.type.name === 'image') images.push({ ...node.attrs } as ImageAttrs);
      else if (node.type.name === 'imageGroup') images.push(...node.attrs.images);
      else if (node.type.name !== 'paragraph' || node.content.size) valid = false;
    });
    return valid && images.length ? { version: 1, sourceNote: currentRelPath, kind: 'group',
      images, rows: [images.length], frameless: false, caption: '' } : null;
  }
  const selection = { node: selected.node };
  if (selection.node.type.name === 'image') {
    return {
      version: 1,
      sourceNote: currentRelPath,
      kind: 'image',
      rows: [],
      frameless: false,
      caption: String(selection.node.attrs.caption ?? ''),
      images: [{ ...(selection.node.attrs as unknown as ImageAttrs) }],
    };
  }
  if (selection.node.type.name !== 'imageGroup') return null;
  const images = ((selection.node.attrs.images as ImageAttrs[]) || []).map((a) => ({ ...a }));
  return {
    version: 1,
    sourceNote: currentRelPath,
    kind: 'group',
    rows: normalizeRows(images, selection.node.attrs.rows),
    frameless: Boolean(selection.node.attrs.frameless),
    caption: String(selection.node.attrs.caption ?? ''),
    images,
  };
}

// 键盘与原生菜单共用系统剪贴板；自定义格式补充结构，HTML 提供历史记录兜底。
export async function copyImageSelection(view: ProseEditorView, cut: boolean): Promise<boolean> {
  const payload = imageClipboardPayload(view);
  if (!payload) return false;
  const { doc, selection } = view.state;
  const group = getGroupSelection(view);
  const copied = view.serializeForClipboard(selection.content());
  const dom = copied.dom;
  dom.setAttribute('data-mica-images', JSON.stringify(payload));
  await writeEditorClipboard(copied.text, dom.outerHTML, JSON.stringify(payload),
    payload.images.map(a => imageAbsPath(a.src)).filter((p): p is string => !!p));
  if (cut && view.dom.isConnected && view.state.doc === doc && view.state.selection.eq(selection) &&
      JSON.stringify(getGroupSelection(view)?.indices ?? []) === JSON.stringify(group?.indices ?? [])) {
    if (group) deleteGroupImages(view, group.pos, group.indices);
    else if (!deleteBlockRangeSelection(view)) {
      const block = singleSelectedBoundaryBlock(view.state);
      if (block) deleteContextBlock(view, block.pos);
      else view.dispatch(view.state.tr.deleteSelection().scrollIntoView());
    }
    view.focus();
  }
  return true;
}

function parseImageClipboard(event: ClipboardEvent): MicaImageClipboardPayload | null {
  let raw = event.clipboardData?.getData(MICA_IMAGE_CLIPBOARD) ?? '';
  if (!raw) {
    const template = document.createElement('template');
    template.innerHTML = event.clipboardData?.getData('text/html') ?? '';
    raw = template.content.querySelector('[data-mica-images]')?.getAttribute('data-mica-images') ?? '';
  }
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<MicaImageClipboardPayload>;
    if (value.version !== 1 || (value.kind !== 'image' && value.kind !== 'group') ||
      typeof value.sourceNote !== 'string' || !Array.isArray(value.images)) return null;
    const images = value.images.filter((item): item is ImageAttrs => !!item && typeof item.src === 'string')
      .map((item) => ({ ...item }));
    if (value.kind === 'image' && images.length === 0) return null;
    return {
      version: 1,
      sourceNote: value.sourceNote,
      kind: value.kind,
      rows: value.kind === 'group' ? normalizeRows(images, value.rows) : [],
      frameless: Boolean(value.frameless),
      caption: typeof value.caption === 'string' ? value.caption : '',
      images: value.kind === 'image' ? images.slice(0, 1) : images,
    };
  } catch {
    return null;
  }
}

async function importClipboardImage(attrs: ImageAttrs, sourceNote: string, targetNote: string): Promise<ImageAttrs> {
  if (!isLocalImageSrc(attrs.src) || sameWindowsPath(sourceNote, targetNote)) return { ...attrs };

  const sourceAbs = resolveImageSrcFromNote(attrs.src, sourceNote);
  try {
    const result = await request<{ src?: string }>('image.save', {
      noteAbsPath: targetNote, sourcePath: sourceAbs,
    });
    const src = result?.src;
    if (!src) throw new Error('图片资产未保存');
    return { ...attrs, src };
  } catch (error) {
    throw new Error(`无法导入图片 ${sourceAbs}：${String(error)}`);
  }
}

// 混合富文本的资产先全部复制，成功后只提交一次插入事务。异步期间的目标不可漂移。
function handleRichAssetPaste(view: ProseEditorView, event: ClipboardEvent, parsed: Slice): boolean {
  const data = event.clipboardData;
  const html = data?.getData('text/html');
  const documentSlice = data?.getData(DOCUMENT_SLICE_FORMAT);
  if (!html && !documentSlice) return false;
  let slice = parsed;
  let encoded = documentSlice;
  if (!encoded && html) {
    const template = document.createElement('template');
    template.innerHTML = html;
    encoded = template.content.querySelector('[data-mica-slice]')?.getAttribute('data-mica-slice') ?? undefined;
  }
  if (encoded) {
    try { slice = Slice.fromJSON(view.state.schema, JSON.parse(encoded)); }
    catch { /* 来自不同版本的载荷仍用标准 HTML 导入。 */ }
  }
  let hasAssets = false;
  slice.content.descendants(node => {
    if (node.type.name === 'image' || node.type.name === 'imageGroup') hasAssets = true;
  });
  // 纯图片继续使用图册追加/子图替换语义。
  let onlyImages = true;
  slice.content.forEach(node => {
    if (node.type.name !== 'image' && node.type.name !== 'imageGroup') onlyImages = false;
  });
  if (!hasAssets || (onlyImages && !documentSlice)) return false;
  const session = captureImagePlacementSession(view);
  if (!session) return false;
  event.preventDefault();
  const cache = new Map<string, Promise<string>>();
  async function importAttrs(attrs: ImageAttrs): Promise<ImageAttrs> {
    let saved = cache.get(attrs.src);
    if (!saved) {
      saved = importClipboardImage(attrs, '', session!.noteAbsPath).then(image => image.src);
      cache.set(attrs.src, saved);
    }
    return { ...attrs, src: await saved };
  }
  async function mapNode(node: ProseNode): Promise<ProseNode> {
    if (node.isText) return node;
    let attrs = node.attrs;
    if (node.type.name === 'image') attrs = await importAttrs(attrs as ImageAttrs);
    if (node.type.name === 'imageGroup') attrs = { ...attrs,
      images: await Promise.all((attrs.images as ImageAttrs[]).map(importAttrs)) };
    const children: Promise<ProseNode>[] = [];
    node.forEach(child => children.push(mapNode(child)));
    return node.type.create(attrs, Fragment.fromArray(await Promise.all(children)), node.marks);
  }
  void (async () => {
    const children: Promise<ProseNode>[] = [];
    slice.content.forEach(node => children.push(mapNode(node)));
    const imported = new Slice(Fragment.fromArray(await Promise.all(children)), slice.openStart, slice.openEnd);
    if (!isImagePlacementSessionCurrent(session)) {
      reportClipboardIssue('粘贴已取消：目标文档或选区已变化。'); return;
    }
    if (!pasteStructuredContentIntoEmptyList(view, imported))
      view.dispatch(view.state.tr.replaceSelection(imported).setMeta('uiEvent', 'paste').scrollIntoView());
    view.focus();
  })().catch(error => reportClipboardIssue(`粘贴未完成，原选区已保留。${String(error)}`));
  return true;
}

function handleHtmlImagePaste(view: ProseEditorView, event: ClipboardEvent): boolean {
  const html = event.clipboardData?.getData('text/html');
  if (!html || !editorInstance) return false;
  const template = document.createElement('template');
  template.innerHTML = html;
  // 只接管纯图片片段，含正文的混合选区继续走正常富文本粘贴。
  if (template.content.textContent?.trim() || !template.content.querySelector('img')) return false;
  let images: ImageAttrs[] = [];
  editorInstance.action(ctx => {
    const parsed = ctx.get(parserCtx)(html);
    parsed?.descendants(node => {
      if (node.type.name === 'image') images.push({ ...node.attrs } as ImageAttrs);
      if (node.type.name === 'imageGroup') { images.push(...node.attrs.images); return false; }
      return true;
    });
  });
  if (!images.length) return false;
  const data = new DataTransfer();
  data.setData(MICA_IMAGE_CLIPBOARD, JSON.stringify({ version: 1, sourceNote: '',
    kind: images.length === 1 ? 'image' : 'group', images, rows: [images.length] }));
  return handleMicaImagePaste(view, new ClipboardEvent('paste', { clipboardData: data }));
}

function handleMicaImagePaste(view: ProseEditorView, event: ClipboardEvent): boolean {
  const payload = parseImageClipboard(event);
  if (!payload) return false;
  const session = captureImagePlacementSession(view);
  if (!session) return false;

  event.preventDefault();
  void (async () => {
    const images = await Promise.all(payload.images.map((attrs) =>
      importClipboardImage(attrs, payload.sourceNote, session.noteAbsPath)));
    if (!isImagePlacementSessionCurrent(session)) {
      reportClipboardIssue('图片粘贴已取消：目标文档或选区已变化。'); return;
    }

    // 粘贴开始时若选中的是现有图册，目标身份优先于剪贴板载荷形态：一张也追加为册内图，
    // 多张也追加到同一册，绝不能用新单图/新图册替换空图册。
    if (session.targetGalleryPos != null) {
      placeImagesInGallery(session.view, session.targetGalleryPos, images, session.indices);
      return;
    }

    const type = payload.kind === 'image'
      ? session.view.state.schema.nodes.image
      : session.view.state.schema.nodes.imageGroup;
    if (!type) return;
    const node = payload.kind === 'image'
      ? type.create({ ...images[0] })
      : type.create({
        images,
        rows: normalizeRows(images, payload.rows),
        frameless: payload.frameless,
        caption: payload.caption,
      });
    prepareDedicatedImageListItem(session.view);
    const inserted = insertBoundaryNode(session.view.state, node);
    const edge = createBlockEdgeSelection(inserted.tr.doc, inserted.nodePos, 1);
    session.view.dispatch((edge ? inserted.tr.setSelection(edge) : inserted.tr).scrollIntoView());
    session.view.focus();
  })().catch((error) => reportClipboardIssue(`图片粘贴未完成，原选区已保留。${String(error)}`));
  return true;
}

// 把若干已落盘的图 src 放进文档：
//   ① 当前选中的是图片组容器（NodeSelection 落在 imageGroup 上）→ 追加进该组（用户直觉：往组里加图，而非替换整组）；
//   ② 否则按数量插入——1 张→普通行内图，≥2 张→新建图片组（第四期入口①：多选粘贴自动成组）。
// 由经过目标会话核对的宿主插入操作复用，不能直接把异步回传落到当前选区。
export function placeImageSrcs(srcs: string[], targetGalleryPos?: number) {
  if (srcs.length === 0 || !editorInstance) return;
  editorInstance.action((ctx) => {
    const v = ctx.get(editorViewCtx);
    const add = srcs.map(defaultImage);
    // 占位按钮/异步粘贴显式携带目标图册时，不依赖完成时仍可能变化的当前选区。
    if (targetGalleryPos != null) {
      placeImagesInGallery(v, targetGalleryPos, add);
      return;
    }
    const sel = v.state.selection;
    // ① 选中容器 → 追加到组尾（保持容器选中，便于连续追加）。
    if (sel instanceof NodeSelection && sel.node.type.name === 'imageGroup') {
      placeImagesInGallery(v, sel.from, add);
      return;
    }
    // ② 否则按数量插入。
    const node = srcs.length === 1
      ? buildImageNode(v.state.schema, srcs[0], '')
      : buildImageGroupNode(v.state.schema, srcs);
    if (!node) return;
    prepareDedicatedImageListItem(v);
    const inserted = insertBoundaryNode(v.state, node);
    const edge = createBlockEdgeSelection(inserted.tr.doc, inserted.nodePos, 1);
    v.dispatch((edge ? inserted.tr.setSelection(edge) : inserted.tr).scrollIntoView());
    v.focus();
  });
}

// 新建空图册（宿主「新建图册」/ Ctrl+Shift+G → editor.newGallery）：在选区插入一个空 imageGroup（占位态）。
// 空图册不再被 cleanup 删除（已下线该插件），可后续点占位/粘贴/拖图加图。
export function insertEmptyGallery() {
  if (sourceMode) return;
  if (!editorInstance) return;
  editorInstance.action((ctx) => {
    const v = ctx.get(editorViewCtx);
    const type = v.state.schema.nodes.imageGroup;
    if (!type) return;
    const grp = type.create({ rows: [], images: [], frameless: false });
    prepareDedicatedImageListItem(v);
    const inserted = insertBoundaryNode(v.state, grp);
    const tr = inserted.tr;
    // 选中刚插入的空图册，让占位按钮立即可见。
    tr.setSelection(NodeSelection.create(tr.doc, inserted.nodePos)).scrollIntoView();
    v.dispatch(tr);
    v.focus();
  });
}

// 复制组内图：PM 选区是 NodeSelection(整个容器)，默认复制会吐出整个容器 div（用户反馈「复制一张却粘出整组」）。
// 改写复制内容以贴合直觉「选一张就是普通图片，选两张以上才是创建容器」：选 1 张 → 单图节点（粘贴成 ![]() 普通图）；
// 选 ≥2 张 → 仅含这些图的新容器（粘贴=新建组）。无组内选中（独立图/文本）则原样返回交回默认。
function transformGroupCopied(slice: Slice, view: ProseEditorView): Slice {
  const sel = getGroupSelection(view);
  if (!sel) return absolutizeCopiedSlice(slice);
  const node = view.state.doc.nodeAt(sel.pos);
  if (!node || node.type.name !== 'imageGroup') return absolutizeCopiedSlice(slice);
  const imgs = (node.attrs.images as ImageAttrs[]) || [];
  const picked = sel.indices.map((i) => imgs[i]).filter((a): a is ImageAttrs => !!a);
  if (picked.length === 0) return absolutizeCopiedSlice(slice);
  const schema = view.state.schema;
  if (picked.length === 1) {
    const img = schema.nodes.image?.create({ ...picked[0] }); // 带完整属性（裁剪/翻转/边框圆角一并复制）
    return absolutizeCopiedSlice(img ? new Slice(Fragment.from(img), 0, 0) : slice);
  }
  const grp = schema.nodes.imageGroup?.create({
    rows: [picked.length], frameless: node.attrs.frameless, images: picked.map((a) => ({ ...a })), // 复制出的新册默认单行
  });
  return absolutizeCopiedSlice(grp ? new Slice(Fragment.from(grp), 0, 0) : slice);
}

function copyWholeDocument(view: ProseEditorView): Promise<unknown> {
  const { body } = captureDocumentSession();
  let hasImages = false;
  view.state.doc.descendants(node => {
    if (node.type.name === 'image' || node.type.name === 'imageGroup') hasImages = true;
    return !hasImages;
  });
  const slice = hasImages ? absolutizeCopiedSlice(view.state.selection.content()) : null;
  return writeDocumentClipboard(body, slice ? JSON.stringify(slice.toJSON()) : undefined);
}

// 粘贴里有图片文件 → 接管（落盘+放置），返回 true 阻止默认粘贴。getAsFile 必须在事件内同步取。
// 放置规则见 placeImageSrcs：选中容器→追加进组；否则单张→普通图、多张→自动成组。
function handleImagePaste(view: ProseEditorView, event: ClipboardEvent): boolean {
  const items = event.clipboardData?.items;
  if (!items) return false;
  const files: File[] = [];
  for (const it of items) {
    if (it.kind === 'file' && it.type.startsWith('image/')) {
      const f = it.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length === 0) return false;
  void saveAndPlaceImages(files, view);
  return true;
}
// ===== 原生拖放（直接挂 wysiwygEl 的 DOM 事件，见 createEditor 接线处注释）=====
// dragstart：禁掉编辑器内原生 HTML5 drag，避免浏览器把图片或图册内容转成原生选区。
// 当前只保留图册内部的自绘重排；单图与图册之间、图片与正文之间不提供拖动。
function onEditorDragStart(e: DragEvent) {
  e.preventDefault();
}
// dragenter/dragover：preventDefault 才能接收外部文件拖放（否则 WebView2 显示 ⊘）。挂在 document、覆盖全视口，故须
// **只接管「含文件」的拖放**——否则会把源码模式 textarea 里的文本拖放也 preventDefault 掉。若某些情况下 WebView2
// dragover 期 types 不含 'Files'（历史疑虑），web 路这里不接管也无妨：宿主 RootGrid 路会兜底收下（两路互斥）。
function onEditorDragOver(e: DragEvent) {
  if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
}
// 把选区落到落点（命中某图册→选中它，使 placeImageSrcs 追加进册；否则光标落到文档落点）。供 web 原生 drop 与
// 宿主捕获图片落点时也复用此命中逻辑。
function selectDropTarget(view: ProseEditorView, x: number, y: number) {
  const gdom = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest('.mica-image-group') as HTMLElement | null;
  const gpos = gdom ? galleryRegistry.get(gdom)?.() : undefined;
  if (gpos != null) {
    try { view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, gpos))); } catch { /* 忽略 */ }
  } else {
    const coords = view.posAtCoords({ left: x, top: y });
    if (coords) {
      try { view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(coords.pos)))); } catch { /* 忽略非法落点 */ }
    }
  }
}

// drop：取图片文件，落盘 + 插入。落到某图册上 → 选中它（placeImageSrcs 见 NodeSelection(imageGroup) 会**追加进册**）；
// 否则把光标落到落点 → placeImageSrcs 在此插入，单图经独占逻辑自动独占一行。
// 外部文件拖入有两条可能路径，互斥（OLE 单一落点）：① WebView2 把外部拖放转发进 DOM → 走这里；② WebView2 不转发、
// 拖放落到宿主 XAML（EditorHostView 的 RootGrid）→ 走宿主捕获/完成图片落点会话。两条都接上，谁收到谁处理。
function onEditorDrop(e: DragEvent) {
  const dt = e.dataTransfer;
  if (!dt || !dt.files || dt.files.length === 0) return;
  const files = Array.from(dt.files).filter((f) => f.type.startsWith('image/'));
  if (files.length === 0) return;
  e.preventDefault();
  const view = proseView;
  if (!view) return;
  selectDropTarget(view, e.clientX, e.clientY);
  void saveAndPlaceImages(files, view);
}

// 外部文件拖入的放置区：挂 document（覆盖全视口 → 任何位置都 preventDefault，去掉 ⊘）。只挂一次——document 跨编辑器
// 重建持续存在，避免每次 createEditor 叠加重复监听。处理器在事件触发时读 proseView 取最新编辑器实例。
let documentDropWired = false;
function wireDocumentExternalDrop() {
  if (documentDropWired) return;
  documentDropWired = true;
  document.addEventListener('dragenter', onEditorDragOver);
  document.addEventListener('dragover', onEditorDragOver);
  document.addEventListener('drop', onEditorDrop);
}

// 按住 Ctrl/Cmd 时给 body 挂 `mica-mod-held` 类 → CSS 把链接的鼠标指针换成手型（提示「可点击跳转/打开」，
// 对标 VS Code/Typora，用户 #11）。松开/失焦即移除。挂 document 一次（跨编辑器重建持续有效）。
let modKeyCursorWired = false;
function wireModKeyCursor() {
  if (modKeyCursorWired) return;
  modKeyCursorWired = true;
  const sync = (on: boolean) => document.body.classList.toggle('mica-mod-held', on);
  document.addEventListener('keydown', (e) => { if (e.key === 'Control' || e.key === 'Meta' || e.ctrlKey || e.metaKey) sync(true); });
  document.addEventListener('keyup', (e) => { if (e.key === 'Control' || e.key === 'Meta') sync(false); if (!e.ctrlKey && !e.metaKey) sync(false); });
  window.addEventListener('blur', () => sync(false)); // 切走窗口时清掉，避免卡在手型
}

function warmCurrentSourceBlocks(): void {
  if (sourceMode || !editorInstance || !proseView) return;
  editorInstance.action(ctx => warmSourceBlocks(proseView!.state.doc, ctx.get(serializerCtx)));
}

export async function createEditor(root: HTMLElement, initialMarkdown: string, relPath: string,
  initialViewportPos: number | null = null) {
  pendingSourceEdit = null;

  initialMarkdown = normalizeDetailsMarkdownForParsing(initialMarkdown);
  document.body.classList.toggle('mica-long-document', initialMarkdown.length >= 100_000);
  outlineDoc = null;
  outlineHeadings = [];
  outlineSourceMap = null;
  outlineFollowCaret = false;
  currentRelPath = relPath;
  setImageBaseDir(relPath); // 图片显示 URL 的基准目录（relPath = 笔记绝对路径）
  lastSelection = null;
  editorFocused = false;
  sourceModeBookmark = null;
  sourceViewportSession = null;
  sourceTextAnchor = null;
  cancelViewportRestore();
  editorScrollPolicy.reset();
  rootEl = root;

  // 标签切换复用同一个 Milkdown/ProseMirror 实例，只替换不可变文档状态。这样插件、事件路由、
  // 主编辑器 DOM 外壳和源码 CodeMirror 都不会先销毁成空白再重建；历史随新 EditorState 清空。
  if (editorInstance && proseView && wysiwygEl && sourceEl && wysiwygEl.isConnected && sourceEl.isConnected) {
    const cached = relPath ? parsedDocumentCache.get(relPath) : undefined;

    const cacheHit = cached?.body === initialMarkdown;
    const parsed = cacheHit
      ? cached!.doc
      : editorInstance.action((ctx) => ctx.get(parserCtx)(initialMarkdown)) as ProseNode;

    // 缓存命中的不可变节点若已有同几何高度，可在 updateState 前建立离屏占位。
    // 未量高的新文档仍走真实 DOM，不能靠猜测块高破坏滚动位置。
    prepareWindowedState(parsed, cacheHit && !sourceMode ? initialViewportPos : null, proseView.dom);
    prepareInlineViewport(parsed, sourceMode ? null : initialViewportPos);
    let nextState: ProseEditorState;

    try {
      nextState = ProseEditorState.create({
        schema: proseView.state.schema,
        doc: parsed,
        plugins: proseView.state.plugins,
      });
    } finally { clearWindowedStateHint(); clearInlineViewportHint();  }

    proseView.updateState(nextState);

    window.dispatchEvent(new Event('mica:block-window-reset'));

    tableToolbar?.onDocChanged();
    // 源码视图隐藏时仍同步整篇 CM 文档，会让切回长文档在 PM 更新之外再付一次
    // 30 万字符的 diff/虚拟行重建。只在当前确实显示源码时保留并同步它。
    if (sourceView && !sourceMode) {
      sourceView.destroy();
      sourceView = null;
    }
    if (sourceView) {
      setSourceDoc(sourceView, initialMarkdown);
      resetSourceHistory(sourceView);
    }
    sourcePresentationBody = initialMarkdown;
    if (sourceMode) {
      wysiwygEl.style.display = 'none';
      sourceEl.style.display = 'block';
      sourceView?.requestMeasure();
    } else {
      sourceEl.style.display = 'none';
      wysiwygEl.style.display = '';
    }
    setupDocumentTools({
      view: () => proseView,
      source: () => sourceMode ? sourceView : null,
      document: () => currentRelPath ?? '',
    });
    const fix = enforceHeaderCoverage(proseView.state);
    if (fix) proseView.dispatch(fix);
    cacheParsedDocument(relPath, initialMarkdown, proseView.state.doc);
    computeAndSendStats(initialMarkdown);
    warmCurrentSourceBlocks();
    requestAnimationFrame(() => window.dispatchEvent(new Event('mica:inline-source-viewport')));
    return editorInstance;
  }

  // Tear down any previous editor (switching files reuses #editor).
  if (editorInstance) {
    // 走到这里表示原编辑器外壳已经失效，随后会创建新的 Schema。旧 ProseNode 不能跨
    // Schema 复用，否则节点类型身份不一致；正常标签切换不会进入此分支，缓存仍然有效。
    parsedDocumentCache.clear();
    try { await editorInstance.destroy(); } catch { /* ignore */ }
    editorInstance = null;
    proseView = null;
  }
  // 销毁上一文件的源码模式 CodeMirror（root.innerHTML 清空只移 DOM、不释放 CM 监听）。
  if (sourceView) {
    try { sourceView.destroy(); } catch { /* ignore */ }
    sourceView = null;
  }
  root.innerHTML = '';

  wysiwygEl = document.createElement('div');
  wysiwygEl.className = 'mica-wysiwyg';
  root.appendChild(wysiwygEl);

  // 源码模式容器：CodeMirror 实例首次进入源码模式时才创建（见 showSourceView）。
  sourceEl = document.createElement('div');
  sourceEl.className = 'mica-source';
  sourceEl.style.display = 'none';
  root.appendChild(sourceEl);

  // IME composition tracking (see computeAndSendStats). WYSIWYG 的监听挂在每文件新建的
  // wysiwygEl 上（不叠加）；源码模式的监听在 createSourceView 内挂到 CM 的 contentDOM。
  wysiwygEl.addEventListener('compositionstart', onCompositionStart, true);
  wysiwygEl.addEventListener('compositionend', onCompositionEnd, true);
  wysiwygEl.addEventListener('focusout', () => { void settleDocumentInput(); });
  // 点击正文最后一块「下方」的空白区 → 自动到文末（末块不是空段落就补一个空段落），对标 Typora。
  wysiwygEl.addEventListener('mousedown', onClickBelowContent);
  // dragstart 一律 preventDefault；图册内部重排由 imageDrag 接管，其余编辑器内拖动暂不开放。
  // 这是根治「松手不落、⊘ 禁止图标、图册变灰」的关键：原生 drag 会劫持指针让 mouseup 不触发。挂 wysiwygEl（每文件新建、不叠加）。
  wysiwygEl.addEventListener('dragstart', onEditorDragStart);
  // 外部文件拖入的放置区挂 document（见 wireDocumentExternalDrop）：全视口覆盖，避免只在编辑器小块上才不显示 ⊘。
  wireDocumentExternalDrop();
  // 按住 Ctrl/Cmd 时链接显示手型指针（提示可点击跳转/打开，用户 #11）。
  wireModKeyCursor();
  // 图片右键菜单：右键点在图片上时弹出（复制/路径/资源管理器/对齐/删除）。先于表格菜单注册 → 图片优先。
  setupImageContextMenu(wysiwygEl, () => proseView);
  // 表格右键菜单：右键点在表格单元格内时弹出（增删行列/对齐/删表）。getView 取实时 PM view。
  setupTableContextMenu(wysiwygEl, () => proseView);
  // 普通文本右键菜单最后注册；组件选择器会排除表格、图片和内嵌编辑器，避免与专用菜单竞争。
  setImageClipboardHandlers({ copy: copyImageSelection, paste: pasteEditorClipboard });
  const clipboardDocument = { copyAll: copyWholeDocument, path: () => currentRelPath ?? '' };
  setupTextContextMenu(wysiwygEl, () => proseView, (command) => executeCommand(command, true), clipboardDocument);
  setupTextContextMenu(sourceEl, () => proseView, (command) => executeCommand(command, true), clipboardDocument);
  // 表格 reorder 管理器：维护非缩放浮层 + 行/列拖动重排把手（开关在右键菜单「排序」）。
  tableToolbar = setupTableToolbar(wysiwygEl, () => proseView);

   await buildMilkdown(initialMarkdown);

  cacheParsedDocument(relPath, initialMarkdown, proseView?.state.doc ?? null);

  // Preserve the source/WYSIWYG preference across file switches.
  if (sourceMode) {
    wysiwygEl.style.display = 'none';
    showSourceView(initialMarkdown);
  }

  computeAndSendStats(initialMarkdown);
  warmCurrentSourceBlocks();
  return editorInstance;

}

// 字符、词与选区统计统一由 documentTools 的正文投影负责；IME 未提交时保留上次结果。
let composing = false;
let compositionOwner: HTMLElement | null = null;
let compositionEpoch = 0;
window.addEventListener('blur', () => { void settleDocumentInput(); });

function computeAndSendStats(md: string) {
  if (composing) return; // ignore intermediate composition transactions
  refreshDocumentTools();
  computeAndSendOutline(md ?? '');
}

// 渲染模式的每个输入事务只更新 PM 与屏幕。Markdown 序列化、源码镜像、统计、大纲和保存
// 在用户短暂停顿后合并执行；切标签/保存等显式入口仍通过 captureDocumentSession 同步取得最新版。
// 长文档若逐键全文序列化，即使 DOM 更新很快也会让 IME 候选框和下一次按键排队。
function scheduleRenderDerivations(): void {
  if (renderDerivationTimer) clearTimeout(renderDerivationTimer);
  const run = () => {
    renderDerivationTimer = null;
    if (sourceMode || editorLoadPending || !proseView || !editorInstance) return;
    if (composing) {
      renderDerivationTimer = setTimeout(run, 80);
      return;
    }
    if (deletingWithHeldKey) {
      // 连按退格时，即使两次 PM 事务碰巧间隔超过 2.5 秒，也不能让全文序列化
      // 插到仍在进行的键盘手势中。松键后重新计算安静窗口。
      renderDerivationTimer = setTimeout(run, 250);
      return;
    }

      // 与显式保存共用原文保真规则，失焦/组合结束不能把未修改文件序列化成另一份内容。
      const markdown = captureDocumentSession().body;
      (computeAndSendStats(markdown));
      if (sourceView) (setSourceDoc(sourceView!, markdown));
      scheduleMarkdownSave(markdown);

  };
  // 长文档全文序列化当前仍约 150ms。它必须彻底离开连续输入窗口，而不是每个中文词组
  // 之间 400ms 的自然停顿都跑一次；显式保存、切标签和模式切换仍会同步抓取最新版。
  const delay = (proseView?.state.doc.content.size ?? 0) >= 100_000 ? 2500 : 400;
  renderDerivationTimer = setTimeout(run, delay);
}

// 去掉标题文本里的内联 markdown 标记，让大纲显示「效果后」的纯文本而非字面量
// （如 `**重要**` → `重要`、`[链接](url)` → `链接`）。顺序要紧：先处理图片/链接，
// 再处理强调/代码/删除线/行内公式的成对定界符。
function stripInlineMarkdown(s: string): string {
  return s
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')   // 图片 ![alt](url) → alt
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')     // 链接 [text](url) → text
    .replace(/(\*\*|__)(.*?)\1/g, '$2')           // 加粗 **x** / __x__
    .replace(/(\*|_)(.*?)\1/g, '$2')              // 斜体 *x* / _x_
    .replace(/~~(.*?)~~/g, '$1')                   // 删除线 ~~x~~
    .replace(/`([^`]*)`/g, '$1')                   // 行内代码 `x`
    .replace(/\$([^$]*)\$/g, '$1')                 // 行内公式 $x$
    .trim();
}

// 每次文档变化只重建位置数据；滚动时不重新解析或序列化文档。
let outlineHeadings: HeadingTarget[] = [];
let outlineDoc: ProseNode | null = null;
let outlineSourceMap: ReturnType<typeof headingSourceMap> | null = null;
let activeOutlineIndex = -2;
let outlineFrame = 0;
let outlineRefreshTimer = 0;
let outlineJumpIndex: number | null = null;
let outlinePinnedIndex: number | null = null;
let outlinePinnedScrollTop: number | null = null;
let outlineJumpRevision = 0;
let outlineFollowCaret = false;
let outlineScrollTop = pageScroller().scrollTop;
let outlineViewportTransitions = 0;
let outlineResumeWithoutFollow = false;
let finishModeOutlineTransition: (() => void) | null = null;

// 缩放、窗口拖拽及模式切换的中间几何不是阅读意图。过渡完成后只更新高亮，
// 不让这些临时章节驱动 WinUI 大纲列表滚动；真正的用户滚动继续正常跟随。
export function beginOutlineViewportTransition(): () => void {
  if (outlineViewportTransitions === 0 && activeOutlineIndex >= -1)
    notifyActiveHeading(activeOutlineIndex, false);
  outlineViewportTransitions++;
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    outlineViewportTransitions--;
    if (outlineViewportTransitions === 0) {
      outlineResumeWithoutFollow = true;
      scheduleOutlineTracking();
    }
  };
}

function beginModeOutlineTransition(): () => void {
  finishModeOutlineTransition?.();
  const finish = beginOutlineViewportTransition();
  const release = () => {
    if (finishModeOutlineTransition === release) finishModeOutlineTransition = null;
    finish();
  };
  finishModeOutlineTransition = release;
  return release;
}

function releaseOutlinePin() {
  if (outlinePinnedIndex == null) return;
  outlineJumpRevision++;
  cancelViewportRestore();
  outlineJumpIndex = null;
  editorScrollPolicy.setSuspended(false);
  outlinePinnedIndex = null;
  outlinePinnedScrollTop = null;
  scheduleOutlineTracking();
}
window.addEventListener('wheel', event => { if (!event.ctrlKey && !event.metaKey) releaseOutlinePin(); }, { passive: true });
window.addEventListener('touchstart', releaseOutlinePin, { passive: true });
window.addEventListener('pointerdown', releaseOutlinePin, { passive: true });
window.addEventListener('keydown', event => {
  if (['PageDown', 'PageUp', 'ArrowDown', 'ArrowUp', 'Home', 'End', ' '].includes(event.key)) releaseOutlinePin();
}, true);

function computeAndSendOutline(_md: string) {
  const doc = proseView?.state.doc;
  if (!doc) return;
  if (outlineDoc === doc) return;
  const previous = outlineHeadings;
  const next = collectHeadings(doc);
  const changed = outlineDoc == null || next.length !== previous.length || next.some((heading, index) =>
    heading.level !== previous[index].level || heading.text !== previous[index].text);
  if (changed) {
    if (outlineJumpIndex != null) cancelViewportRestore();
    outlinePinnedIndex = null;
    outlinePinnedScrollTop = null;
  }
  outlineDoc = doc;
  outlineSourceMap = null;
  outlineHeadings = next;
  if (changed) {
    notify('editor.outline', { document: currentRelPath, items: outlineHeadings.map(h => ({ level: h.level, text: stripInlineMarkdown(h.text) })) });
    activeOutlineIndex = -2;
  }
  scheduleOutlineTracking();
}

// 标题变化须及时更新侧栏，但不能为普通正文的每一键同步遍历整篇 PM 树。
// 每 80ms 至多扫描一次；保存/统计所需的全文 Markdown 仍走独立的安静窗口。
function scheduleOutlineRefresh() {
  if (outlineRefreshTimer) return;
  outlineRefreshTimer = window.setTimeout(() => {
    outlineRefreshTimer = 0;
    if (!sourceMode && !editorLoadPending && !composing) computeAndSendOutline('');
  }, 80);
}

function sourceOutlineMap() {
  if (!outlineSourceMap && proseView && editorInstance) {
    outlineSourceMap = editorInstance.action(ctx => headingSourceMap(proseView!, outlineHeadings, ctx.get(serializerCtx)));
  }
  return outlineSourceMap;
}

function setActiveOutline(index: number, follow = true) {
  if (activeOutlineIndex === index) return;
  activeOutlineIndex = index;
  notifyActiveHeading(index, follow);
}

function headingIndexAtPosition(pos: number): number {
  let low = 0, high = outlineHeadings.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (outlineHeadings[middle].pos <= pos) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

function editingHeadingIndex(): number {
  if (sourceMode && sourceView?.hasFocus && isSourceOutlineReady()) {
    const line = sourceView.state.doc.lineAt(sourceView.state.selection.main.head);
    const index = sourceHeadingIndexAt(line.to);
    const heading = sourceHeadingOffset(index);
    if (heading != null && heading >= line.from && heading <= line.to) {
      const rect = sourceRectAtOffset(sourceView, heading);
      if (rect && rect.top >= 0 && rect.top < window.innerHeight) return index;
    }
    return -1;
  }
  if (!sourceMode && editorFocused && proseView?.state.selection.empty) {
    const $head = proseView.state.selection.$from;
    if ($head.parent.type.name === 'heading') {
      const index = headingIndexAtPosition($head.before());
      if (outlineHeadings[index]?.pos === $head.before()) {
        const rect = headingElement(proseView, outlineHeadings[index])?.getBoundingClientRect();
        if (rect && rect.top >= 0 && rect.top < window.innerHeight) return index;
      }
    }
  }
  return -1;
}

// 大纲与阅读位置共用 PM/CM 文档坐标。缓存标题 DOM 后按其屏幕 top 二分，
// 在长文档占位或源码检查点改变 DOM 时会把旧坐标当成新标题，甚至选到远处章节。
function outlineIndexAtReadingLine(): number {
  const readingLine = Math.max(32, window.innerHeight * 0.3);
  if (sourceMode && sourceView) {
    if (!isSourceOutlineReady()) return activeOutlineIndex;
    const rect = sourceView.contentDOM.getBoundingClientRect();
    const offset = sourceView.posAtCoords({
      x: Math.max(rect.left + 8, Math.min(rect.right - 2, window.innerWidth / 2)),
      y: readingLine,
    }, false);
    return offset == null ? -1 : sourceHeadingIndexAt(offset);
  }
  if (!proseView || !outlineHeadings.length) return -1;
  const rect = proseView.dom.getBoundingClientRect();
  const hit = proseView.posAtCoords({
    left: Math.max(rect.left + 2, Math.min(rect.right - 2, window.innerWidth / 2)),
    top: Math.max(rect.top + 1, Math.min(rect.bottom - 1, readingLine)),
  });
  if (!hit) return -1;
  return headingIndexAtPosition(hit.pos);
}

function scheduleOutlineTracking() {
  if (outlineFrame) return;
  outlineFrame = requestAnimationFrame(() => {
    outlineFrame = 0;
    if (!proseView || editorLoadPending || outlineViewportTransitions > 0) return;
    const follow = !outlineResumeWithoutFollow;
    outlineResumeWithoutFollow = false;
    if (outlineJumpIndex != null) { setActiveOutline(outlineJumpIndex, follow); return; }
    if (sourceMode && !isSourceOutlineReady()) return;
    const editing = outlineFollowCaret ? editingHeadingIndex() : -1;
    if (editing >= 0) {
      outlinePinnedIndex = null;
      outlinePinnedScrollTop = null;
      setActiveOutline(editing, follow);
      return;
    }
    if (outlinePinnedIndex != null) { setActiveOutline(outlinePinnedIndex, follow); return; }
    setActiveOutline(outlineIndexAtReadingLine(), follow);
  });
}
window.addEventListener('scroll', () => {
  const top = pageScroller().scrollTop;
  if (Math.abs(top - outlineScrollTop) > 1) outlineFollowCaret = false;
  outlineScrollTop = top;
  // 原生滚动条拖拽不一定把 pointerdown 交给网页。跳转后只要阅读位置真的变化，
  // 就释放点击标题的临时高亮，让大纲继续跟随当前章节。
  if (outlineViewportTransitions === 0 && outlinePinnedIndex != null &&
      outlineJumpIndex == null && outlinePinnedScrollTop != null &&
      Math.abs(pageScroller().scrollTop - outlinePinnedScrollTop) > 2) releaseOutlinePin();
  scheduleOutlineTracking();
}, { passive: true });
window.addEventListener('resize', scheduleOutlineTracking, { passive: true });
window.addEventListener('mica:source-outline-ready', () => {
  // 宿主刚替换源码标题列表；即使章节序号未变，也要为新列表重发一次选中项。
  activeOutlineIndex = -2;
  scheduleOutlineTracking();
});

// 主动定位以当前阅读视口为准，不依赖可能仍在等待 rAF 的宿主高亮序号。
export function currentOutlineHeading(): number {
  if (!proseView || editorLoadPending || (sourceMode && isSourceOutlineReady() ? sourceHeadingCount() === 0 : outlineHeadings.length === 0)) return -1;
  const editing = outlineFollowCaret ? editingHeadingIndex() : -1;
  if (editing >= 0) return editing;
  return outlineIndexAtReadingLine();
}

export function scrollToHeading(index: number) {
  if (!sourceMode) commitPendingSource();
  const view = proseView;
  const heading = outlineHeadings[index];
  if (!view || (!sourceMode && !heading) || editorLoadPending) return;
  const revision = ++outlineJumpRevision;
  cancelViewportRestore();
  let rect: () => DOMRect | null;
  let flash: () => void;
  let releaseTarget = () => {};
  if (sourceMode && sourceView) {
    const source = sourceView;
    const offset = sourceHeadingOffset(index);
    if (offset == null) return;
    markSourceViewportDirty();
    if (sourceViewportSession) sourceViewportSession.lastEditOffset = null;
    rect = () => sourceRectAtOffset(source, offset);
    flash = () => {
      if (!sourceMode || sourceView !== source || !source.dom.isConnected) return;
      source.requestMeasure();
      const dom = source.domAtPos(offset).node;
      const el = (dom instanceof HTMLElement ? dom : dom.parentElement)?.closest('.cm-line');
      if (el instanceof HTMLElement) flashHeading(el);
    };
  } else {
    // 展开标题所在的语义折叠块；只打开祖先，不改变编辑选区。
    const resolved = view.state.doc.resolve(heading.pos);
    let tr = view.state.tr;
    for (let depth = 1; depth <= resolved.depth; depth++) {
      const node = resolved.node(depth);
      if (node.type.name === 'mica_details' && !node.attrs.open)
        tr = tr.setNodeMarkup(resolved.before(depth), undefined, { ...node.attrs, open: true });
    }
    if (tr.docChanged) view.dispatch(tr);
    releaseTarget = pinWindowedPosition(view, heading.pos);
    const el = headingElement(view, heading);
    if (!el) { releaseTarget(); return; }
    rect = () => el.isConnected && el.getClientRects().length ? el.getBoundingClientRect() : null;
    flash = () => { if (el.isConnected) flashHeading(el); };
  }
  editorScrollPolicy.setSuspended(true);
  outlineJumpIndex = index;
  outlinePinnedIndex = index;
  outlinePinnedScrollTop = null;
  setActiveOutline(index);
  // 宿主可能在跳转稳定前就切换全屏。提前持久化目标语义位置，避免 resize 读取
  // 上一章节的旧视口记录，把尚未完成的跳转覆盖掉。
  const requestedReading: ReadingPosition = sourceMode && sourceView
    ? { mode: 'source', pos: sourceHeadingOffset(index) ?? 0, size: sourceView.state.doc.length, top: 24 }
    : { mode: 'prose', pos: heading.pos, size: view.state.doc.content.size, top: 24 };
  window.dispatchEvent(new CustomEvent<ReadingPosition>('mica:reading-position-requested', { detail: requestedReading }));
  if (sourceMode && sourceView) {
    // CM 自己负责远处软换行的测量和视口滚动。外部用估算行高先写 scrollTop，
    // 再在下一帧校正会让用户看见两次跳动，且容易与 CM 的内部滚动竞争。
    const source = sourceView;
    source.dispatch({ effects: CmEditorView.scrollIntoView(requestedReading.pos, { y: 'start', yMargin: 24 }) });
    source.requestMeasure({
      read: () => null,
      write: () => {
        requestAnimationFrame(() => {
          if (revision !== outlineJumpRevision || sourceView !== source || !sourceMode) return;
          outlineJumpIndex = null;
          editorScrollPolicy.setSuspended(false);
          flash();
          outlinePinnedScrollTop = pageScroller().scrollTop;
          window.dispatchEvent(new Event('mica:reading-position-changed'));
        });
      },
    });
    return;
  }
  // 渲染模式的真实标题 DOM 已存在，按它的屏幕几何做一次定位。
  restoreViewportBookmark({ offset: 0, top: 24 }, rect, (settled) => {
    releaseTarget();
    if (revision !== outlineJumpRevision) return;
    if (!settled) {
      outlineJumpIndex = null;
      outlinePinnedIndex = null;
      outlinePinnedScrollTop = null;
      editorScrollPolicy.setSuspended(false);
      scheduleOutlineTracking();
      return;
    }
    outlineJumpIndex = null;
    editorScrollPolicy.setSuspended(false);
    flash();
    outlinePinnedScrollTop = pageScroller().scrollTop;
    window.dispatchEvent(new Event('mica:reading-position-changed'));
  }, wysiwygEl);
}

// 「笔记本维护」定位：把第 index 个某类节点滚入视野并闪烁高亮。kind 与宿主扫描器对齐：
//   image=断链图片(img) / code=代码块(.milkdown-code-block 外壳) / math=公式块(.mica-math-block) / table / gallery。
// DOM querySelectorAll 返回文档序 == 宿主按 .md 源码序数出的同类序号，故直接用下标命中（对标 scrollToHeading）。
// 笔记可能刚 editor.load 还在渲染，故用 rAF 轮询几帧等元素出现（main.ts 已保证 reveal 在 load 完成后才执行）。
export function revealNode(kind: string, index: number) {
  commitPendingSource();
  if (sourceMode) return;
  // 清理页“定位”必须拥有滚动控制权，不能被普通视口书签在下一帧拉回去。
  cancelViewportRestore();
  const sel =
    kind === 'image' ? '.ProseMirror img'
    // 代码块用 NodeView 外壳 `.milkdown-code-block`，**不要用 `.cm-editor`**——后者是 CodeMirror 自己的
    // DOM、由 milkdown code-block 组件懒挂载（屏幕外的块可能一直不创建），会造成「找不到元素→不滚动→
    // 块永不进视口→CM 永不挂载」的死锁（日志实测 found:0/tries:91）。外壳随文档渲染即在、与可见性无关。
    : kind === 'code' ? '.ProseMirror .milkdown-code-block'
    : kind === 'math' ? '.ProseMirror .mica-math-block'
    : kind === 'table' ? '.ProseMirror table'
    : kind === 'gallery' ? '.ProseMirror .mica-image-group'
    : '';
  if (!sel) return;

  let tries = 0;
  const run = () => {
    const el = document.querySelectorAll(sel)[index] as HTMLElement | undefined;
    if (!el) {
      if (tries++ < 90) requestAnimationFrame(run); // 笔记可能刚 load 还在渲染
      return;
    }
    slowScrollToCenter(el, () => flashReveal(el));
  };
  requestAnimationFrame(run);
}

// 把元素平滑地滚到视口中央，并在停稳后回调（画高亮）。**速度模型＝加速→匀速巡航→临近减速**（越滚越快、
// 长文档不拖沓），每帧重新读元素位置——故笔记里大图经 host 管道异步加载、边滚边把元素往下推也没关系，
// 目标位置每帧重算、平滑跟上，不会像 smooth scrollIntoView 那样被布局变化半路打断停在中途。
// **关键坑**：动画期间必须把滚动容器的 `overflow-anchor` 关掉——否则异步图片在视口内/上方撑开高度时，
// 浏览器的「滚动锚定」会**自动改 scrollTop** 保持视觉位置，这会被下面的「用户手动滚动」守卫误判成用户在滚、
// 直接停掉（这正是「滚一半/停在开头」的真凶）。关掉锚定后 scrollTop 只在我们手动设时变，守卫才可靠。
function slowScrollToCenter(el: HTMLElement, onSettled: () => void) {
  const sc = (document.scrollingElement ?? document.documentElement) as HTMLElement;
  const prevAnchor = sc.style.overflowAnchor;
  sc.style.overflowAnchor = 'none'; // 动画期间禁用滚动锚定（异步图片/布局位移不再自动改 scrollTop）

  // **只认真·用户输入才让位**（滚轮 / 触摸 / 翻页键）。绝不再用「scrollTop 变了」来推断用户滚动——
  // 程序性的 scrollTop 变化太多了：load 后的滚动位置恢复、ProseMirror/CodeMirror 聚焦时把文首光标
  // scrollIntoView、浏览器滚动锚定……任何一个都会让旧版守卫误判成「用户在滚」而中断，定位停在开头。
  let userInterrupted = false;
  const onUser = () => { userInterrupted = true; };
  // 只把「明确的滚动意图」当中断：滚轮 / 触摸 / 翻页&方向&Home/End/空格 等真·滚动键。**别把所有 keydown 都算**
  // ——否则用 Enter/空格 激活「定位」按钮的那次按键、或快捷键，会被误当成「用户在滚」而中断。
  const onKey = (e: KeyboardEvent) => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Spacebar'].includes(e.key)) userInterrupted = true;
  };
  window.addEventListener('wheel', onUser, { passive: true });
  window.addEventListener('touchmove', onUser, { passive: true });
  // 原生滚动条拖动不产生 wheel；用户开始新手势时立即放弃维护页旧定位。
  window.addEventListener('pointerdown', onUser, true);
  window.addEventListener('keydown', onKey, true);
  const finish = () => {
    sc.style.overflowAnchor = prevAnchor;
    window.removeEventListener('wheel', onUser);
    window.removeEventListener('touchmove', onUser);
    window.removeEventListener('pointerdown', onUser, true);
    window.removeEventListener('keydown', onKey, true);
    onSettled();
  };

  let vel = 0;            // 当前速度（px/帧）
  const accel = 9;        // 加速度（px/帧²）——从 0 起步快速拉到巡航速（越滚越快）
  const maxSpeed = 150;   // 巡航速上限（≈ 9000px/s）：长文档也能 1~2s 到位
  let frames = 0;
  let alignedFrames = 0;  // 连续「已对齐到中央」的帧数
  const minFrames = 30;   // 至少持续追约 0.5s：跨过首屏异步渲染（CodeMirror 测量/表格挂载/图片撑高）的
                          //   多帧间隙——杜绝「渲染到一半文档临时变矮、元素恰好居中就早早收尾」的误停。
  // **不要用「跑够 N 帧就兜底停」**——那会变成「最多只能滚 N×maxSpeed 像素」的隐形距离上限，长文档没滚到
  // 就被掐停（实测 180 帧×90 ≈ 16000px，超长文档停在半路）。改为「只要还在朝目标推进就不停」：用 bestDist
  // 记录历史最近距离，连续 stallLimit 帧都没再拉近（真卡死/振荡）才兜底，外加一个很宽松的绝对帧上限保命。
  let bestDist = Infinity;
  let stall = 0;
  let lastWrittenTop: number | null = null;
  const stallLimit = 150;   // 连续 ~2.5s 毫无进展才判卡死
  const hardCapFrames = 1800; // ~30s 绝对保命上限

  const step = () => {
    if (userInterrupted) { finish(); return; } // 用户真的滚了 → 让位
    // 原生滚动条可能吞掉 pointer 事件；只要位置脱离上一帧由本动画写下的值，
    // 就把控制权交给新滚动。动画期间已关闭浏览器滚动锚定，避免将其误判为手势。
    if (lastWrittenTop != null && Math.abs(sc.scrollTop - lastWrittenTop) > 1) { finish(); return; }

    // 每帧重算目标并**夹在 [0, maxScroll] 内**：底部元素够不到正中时夹到底，不会卡在算出的越界值。
    const r = el.getBoundingClientRect();
    const maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight);
    let target = sc.scrollTop + r.top + r.height / 2 - sc.clientHeight / 2;
    if (target < 0) target = 0; else if (target > maxScroll) target = maxScroll;
    const delta = target - sc.scrollTop;
    const dist = Math.abs(delta);

    // 进展检测：只要还在拉近就重置 stall；长时间毫无进展才算卡死（防真死循环，但不限制滚动距离）。
    if (dist < bestDist - 1) { bestDist = dist; stall = 0; } else stall++;

    if (dist < 1) {

      sc.scrollTop = target;
      alignedFrames++;
    } else {
      alignedFrames = 0;
      // 速度 = min(加速后, 巡航上限, 还能及时刹停的速度)：起步加速、中段巡航、临近平滑减速。
      // 任何程序性位移把元素挪走 → 下一帧 dist 变大、自动重新追上（不中断，这才是真正抗布局抖动的关键）。
      const decelSpeed = Math.sqrt(2 * accel * dist);
      vel = Math.min(vel + accel, maxSpeed, decelSpeed);

      sc.scrollTop += Math.sign(delta) * Math.min(vel, dist);
    }
    lastWrittenTop = sc.scrollTop;

    frames++;
    if (stall >= stallLimit || frames >= hardCapFrames) { finish(); return; } // 卡死兜底（非距离上限）
    // 收尾：跑够最短时长（跨过渲染间隙）后，连续对齐稳定若干帧才停。
    if (frames >= minFrames && alignedFrames >= 8) { finish(); return; }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// 在元素当前视口位置画一个会渐隐的高亮框（position:fixed → 不受编辑器内任何滚动/overflow 裁剪，
// 对代码块/公式/表格/图/图册一视同仁；表格的 box-shadow 曾被 .mica-table-scroll 的 overflow 裁掉，故弃用元素自身描边）。
function flashReveal(el: HTMLElement) {
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return;
  const ov = document.createElement('div');
  ov.className = 'mica-reveal-overlay';
  ov.style.left = `${r.left}px`;
  ov.style.top = `${r.top}px`;
  ov.style.width = `${r.width}px`;
  ov.style.height = `${r.height}px`;
  document.body.appendChild(ov);
  setTimeout(() => ov.remove(), 1500);
}

// 点击正文最后一块下方的空白 → 光标到文末；若末块不是空段落，先补一个空段落（对标 Typora，便于在
// 表格/代码块/公式块等结尾后继续写）。只处理「点在最后一块底部以下」，点在内容上交回 ProseMirror 默认。
function onClickBelowContent(e: MouseEvent) {
  if (sourceMode || !proseView) return;
  if (e.button !== 0) return;
  const pmDom = proseView.dom as HTMLElement;
  const last = pmDom.lastElementChild as HTMLElement | null;
  if (!last) return;
  if (e.clientY <= last.getBoundingClientRect().bottom) return; // 点在内容上/中间，正常处理

  e.preventDefault();
  const { state } = proseView;
  const lastNode = state.doc.lastChild;
  let tr = state.tr;
  if (!(lastNode && lastNode.type.name === 'paragraph' && lastNode.content.size === 0)) {
    const para = state.schema.nodes.paragraph?.createAndFill();
    if (para) tr = tr.insert(state.doc.content.size, para);
  }
  tr = tr.setSelection(Selection.atEnd(tr.doc));
  proseView.dispatch(tr.scrollIntoView());
  proseView.focus();
}

function onCompositionStart(event?: Event) {
  compositionOwner = event?.target instanceof HTMLElement
    ? event.target.closest<HTMLElement>('[contenteditable="true"],textarea,input') ?? event.target
    : sourceMode ? sourceView?.contentDOM ?? null : proseView?.dom ?? null;
  compositionEpoch++;
  composing = true;
  // 组合输入未提交时保留已提交统计，不猜测候选最终有几个字符。
}

function onCompositionEnd(event?: Event) {
  if (event?.target instanceof Node && compositionOwner && !compositionOwner.contains(event.target)) return;
  composing = false;
  compositionOwner = null;
  scheduleOutlineRefresh();
  scheduleRenderDerivations();
}

// 段落类快捷键（Ctrl+1~6 标题 / Ctrl+0 正文 / Ctrl+Shift+Q 引用 / Ctrl+Shift+K 代码块）。
// 必须在 web 端绑定：WebView2 持有编辑器焦点时，顶部菜单栏的 XAML 快捷键收不到这些键，
// 所以这里用 ProseMirror keymap 直接调用对应命令（与 Ctrl+B/I 走 Milkdown 原生键位同理）。
// 想加/改段落快捷键就改这里的键位映射；'Mod' 在 Windows 上 = Ctrl。
function runCmd(command: string) {
  return (): boolean => {
    executeCommand(command);
    return true;
  };
}

const paragraphKeymap = $prose(() =>
  keymap({
    'Mod-1': runCmd('heading1'),
    'Mod-2': runCmd('heading2'),
    'Mod-3': runCmd('heading3'),
    'Mod-4': runCmd('heading4'),
    'Mod-5': runCmd('heading5'),
    'Mod-6': runCmd('heading6'),
    'Mod-0': runCmd('paragraph'),
    'Mod-Shift-q': runCmd('blockquote'),
    'Mod-Shift-k': runCmd('codeBlock'),
    'Mod-Shift-m': runCmd('mathBlock'),    // 公式块（对标 Typora 的 Ctrl+Shift+M）
    'Mod-Shift-[': runCmd('orderedList'),  // 有序列表（对标 Typora）
    'Mod-Shift-{': runCmd('orderedList'),  // 真机 Shift+[ 的 event.key 是 {
    'Mod-Shift-]': runCmd('bulletList'),   // 无序列表（对标 Typora）
    'Mod-Shift-}': runCmd('bulletList'),   // 真机 Shift+] 的 event.key 是 }
    'Mod-Shift-x': runCmd('taskList'),     // 任务列表（对标 Typora）
    'Mod-Shift-d': (state, dispatch) => insertDetailsBlock(state, dispatch),  // 插入折叠块（details）
    'Mod-Shift-h': runCmd('hr'),           // 分隔线（Horizontal rule）
    // 插入表格（Ctrl+Shift+T）：打开宿主的 WinUI 插入对话框（行/列/对齐），而非直接插默认表格。
    // 编辑器持有焦点时菜单的 XAML 快捷键收不到键，故经 host.shortcut 转发给宿主弹窗。
    // **光标在表格里则不嵌套**：直接吞掉按键、什么都不做（对标 Typora，无任何提示）。
    'Mod-Shift-t': (state) => {
      if (!isInTable(state)) notify('host.shortcut', { action: 'insertTable' });
      return true;
    },
    // 行内代码（对标 Typora 的 Ctrl+Shift+`）。真实键盘按下时 Shift+反引号的 event.key 是 `~`，
    // prosemirror-keymap 按 key 匹配，故必须同时绑 `~`，只绑反引号在真机不命中。
    'Mod-Shift-`': runCmd('inlineCode'),
    'Mod-Shift-~': runCmd('inlineCode'),
    // 行内公式（自定 Ctrl+Shift+$，正好对应 $…$ 语法）。$ = Shift+4，故 event.key 是 `$`；
    // 同理同时绑基础键 `4`（prosemirror-keymap 的 baseName 回退路径），保证真机命中。
    'Mod-Shift-$': runCmd('mathInline'),
    'Mod-Shift-4': runCmd('mathInline'),
    'Mod-b': runCmd('bold'),
    'Mod-i': runCmd('italic'),
    'Mod-k': runCmd('link'),
    // Ctrl+A 渐进选择（对标 Typora）：表格内第1次选单元格、第2次整表、第3次整文档；
    // 第三次直接构造 AllSelection，避免复用第一次 dispatch 前的旧 state 导致整表 CellSelection 没有真正升级。
    'Mod-a': (state, dispatch, view) => {
      if (view && tableSelectAll(view)) return true;
      const current = view?.state ?? state;
      const targetDispatch = view?.dispatch ?? dispatch;
      if (targetDispatch) targetDispatch(current.tr.setSelection(new AllSelection(current.doc)));
      return true;
    },
  }),
);

// 标题行首退格 → 直接变正文（对标 Typora）。
// Milkdown 默认在标题行首退格会 join 到上一块/逐级降，不符合 Typora「一下到正文」习惯。
// 用 setNodeMarkup 把整个 heading 节点原地改成 paragraph（保留文字）。
// 注意：这个命令通过 editorViewOptionsCtx 的 handleKeyDown「直接 prop」挂载——
// ProseMirror 的 someProp 会先于所有 state 插件（含 commonmark 的 keymap）查直接 prop，
// 故能稳定抢先处理，不必跟 commonmark 的默认 Backspace 拼插件顺序。
const headingBackspaceToParagraph: Command = (state, dispatch) => {
  const { selection } = state;
  if (!selection.empty) return false;
  const { $from } = selection;
  if ($from.parent.type.name !== 'heading') return false;
  if ($from.parentOffset !== 0) return false; // 仅在标题最前面触发

  const paragraph = state.schema.nodes.paragraph;
  if (!paragraph) return false;
  if (dispatch) dispatch(state.tr.setNodeMarkup($from.before(), paragraph));
  return true;
};

// Mica 把源码中的普通单换行作为“同一段内换行”显示，因此 Shift+Enter 应直接
// 创建 isInline hardbreak。Milkdown 默认 hardbreak 会按 CommonMark 写成 `\` + 换行，
// 虽然语法合法，却会在源码模式暴露一个用户没有输入的反斜杠。
function insertInlineHardbreak(view: ProseEditorView): boolean {
  const { state } = view;
  // 块边缘本身不是行内容器。直接 replaceSelectionWith(hardbreak) 会让 transform 先补一个
  // paragraph 再插入 br，一次 Shift+Enter 因而显示成两条空行。边缘只需物化为一条
  // 可编辑空段；之后用户若在该段内再次 Shift+Enter，才是真正的段内换行。
  if (state.selection instanceof BlockEdgeSelection) return materializeBlockEdge(view);
  // 直接点击选中的原子块也按“块后新行”处理，不能让 hardbreak 替换并删除整块。
  if (state.selection instanceof NodeSelection) {
    const edge = createBlockEdgeSelection(state.doc, state.selection.from, 1);
    if (edge) {
      view.dispatch(state.tr.setSelection(edge).setMeta('addToHistory', false));
      return materializeBlockEdge(view);
    }
  }
  const hardbreak = state.schema.nodes.hardbreak;
  if (!hardbreak || state.selection.$from.parent.type.spec.code) return false;
  try {
    const node = hardbreak.create({ isInline: true });
    view.dispatch(state.tr.replaceSelectionWith(node).scrollIntoView());
    return true;
  } catch {
    return false;
  }
}

// 插入折叠块（mica_details = 空标题 summary + 一个空正文段），光标落进 summary 直接打标题。
// 用 function 声明保证被上方 paragraphKeymap（懒求值）引用时已提升。
function insertDetailsBlock(state: EditorState, dispatch?: (tr: Transaction) => void): boolean {
  const detailsType = state.schema.nodes.mica_details;
  const summaryType = state.schema.nodes.details_summary;
  const para = state.schema.nodes.paragraph;
  if (!detailsType || !summaryType || !para) return false;
  const node = detailsType.create({ open: true }, [summaryType.create(), para.create()]);
  if (dispatch) {
    let tr = state.tr.replaceSelectionWith(node);
    // node 之后 = tr.selection.from；回退 nodeSize 得 node 起点，+2（进 details、进 summary）= summary 空内容位。
    const start = tr.selection.from - node.nodeSize + 2;
    try { tr = tr.setSelection(TextSelection.create(tr.doc, Math.max(1, Math.min(start, tr.doc.content.size)))); } catch { /* ignore */ }
    dispatch(tr.scrollIntoView());
  }
  return true;
}

// 折叠标题的 Enter / Shift+Enter：在光标处拆开标题，右半部分成为正文首段。
// summary 必须保持唯一且单行，不能在内部插 hardbreak。
function splitDetailsSummary(view: ProseEditorView): boolean {
  const { state } = view;
  const { selection } = state;
  if (!(selection instanceof TextSelection)) return false;
  const { $from, $to } = selection;
  if ($from.parent.type.name !== 'details_summary' || $to.parent !== $from.parent) return false;
  const summary = $from.parent;
  const summaryPos = $from.before();

  const paragraph = state.schema.nodes.paragraph;
  if (!paragraph) return false;

  const fromOffset = selection.from - summaryPos - 1;
  const toOffset = selection.to - summaryPos - 1;
  const left = summary.content.cut(0, fromOffset);
  const right = summary.content.cut(toOffset, summary.content.size);
  const nextSummary = summary.type.create(summary.attrs, left, summary.marks);
  const nextParagraph = paragraph.create(null, right);
  let tr = state.tr.replaceWith(
    summaryPos,
    summaryPos + summary.nodeSize,
    Fragment.fromArray([nextSummary, nextParagraph]),
  );
  const paragraphPos = summaryPos + nextSummary.nodeSize;
  tr = tr.setSelection(TextSelection.create(tr.doc, paragraphPos + 1));
  view.dispatch(tr.scrollIntoView());
  return true;
}

function runBaseEnter(view: ProseEditorView): boolean {
  return baseKeymap.Enter(view.state, view.dispatch, view);
}

/** 列表首段承载标记；把当前视觉行移入后续引用，不能直接用引用替换首段。 */
function wrapListLineInBlockquote(view: ProseEditorView): boolean {
  const { state } = view;
  const { selection } = state;
  if (!(selection instanceof TextSelection) || !selection.$from.sameParent(selection.$to)) return false;
  const $from = selection.$from;
  if ($from.parent.type.name !== 'paragraph' || $from.node($from.depth - 1).type.name !== 'list_item') return false;
  const paragraph = $from.parent;
  let lineStart = 0;
  paragraph.forEach((node, offset) => {
    if (node.type.name === 'hardbreak' && offset < $from.parentOffset) lineStart = offset + node.nodeSize;
  });
  const quote = state.schema.nodes.blockquote;
  if (!quote) return false;
  const leading = paragraph.copy(paragraph.content.cut(0, Math.max(0, lineStart - 1)));
  const quoted = paragraph.copy(paragraph.content.cut(lineStart));
  const keepLeading = lineStart > 0 || $from.index($from.depth - 1) === 0;
  const replacement = Fragment.fromArray([...(keepLeading ? [leading] : []), quote.create(null, quoted)]);
  const pos = $from.before();
  const tr = state.tr.replaceWith(pos, $from.after(), replacement);
  tr.setSelection(TextSelection.create(tr.doc, pos + (keepLeading ? leading.nodeSize : 0) + 2
    + $from.parentOffset - lineStart));
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** 引用内部先分段；空引用段只退出引用，下一次 Enter 才轮到外层列表。 */
function handleBlockquoteEnter(view: ProseEditorView): boolean {
  const { selection } = view.state;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const $from = selection.$from;
  if ($from.depth < 2 || $from.node($from.depth - 1).type.name !== 'blockquote') return false;
  return $from.parent.content.size === 0
    ? lift(view.state, view.dispatch)
    : splitBlock(view.state, view.dispatch);
}

/**
 * 非空文本选区的 Enter / Ctrl+Enter 都先删除选区再执行标准分行；列表由 ProseMirror
 * 自己生成同级项。通用块拖选则用一个空正文替换整段范围，避免退出逻辑把光标送进后继块。
 */
function handleSelectionEnter(view: ProseEditorView): boolean {
  const { selection } = view.state;
  if (selection.empty) return false;
  if (selection instanceof TextSelection) {
    const item = listItemContextAt(selection.$from);
    if (!item) return runBaseEnter(view);

    // 同一项内让官方 splitListItem 一笔完成；跨项时先在临时 state 删除范围，再把“分项”步骤
    // 合并回原事务，确保尾部文本成为新的同级列表项，同时撤销仍只有一步。
    const split = splitListItem(item.node.type);
    if (selection.$from.sameParent(selection.$to)) {
      if (split(view.state, view.dispatch)) return true;
      return runBaseEnter(view);
    }
    let tr = view.state.tr.deleteSelection();
    const intermediate = view.state.apply(tr);
    let splitTransaction: Transaction | null = null;
    if (!split(intermediate, (next) => { splitTransaction = next; }) || !splitTransaction) {
      return runBaseEnter(view);
    }
    for (const step of (splitTransaction as Transaction).steps) tr = tr.step(step);
    try {
      tr = tr.setSelection(Selection.fromJSON(
        tr.doc,
        (splitTransaction as Transaction).selection.toJSON(),
      ));
    } catch { /* 保留组合事务的映射选区 */ }
    view.dispatch(tr.scrollIntoView());
    return true;
  }
  if (!(selection instanceof BlockRangeSelection) && !(selection instanceof AllSelection)) return false;

  const paragraph = view.state.schema.nodes.paragraph?.createAndFill();
  if (!paragraph) return false;
  const insertion = selection.from;
  let tr = view.state.tr.replaceSelectionWith(paragraph);
  try {
    tr = tr.setSelection(TextSelection.create(
      tr.doc,
      Math.max(1, Math.min(insertion + 1, tr.doc.content.size)),
    ));
  } catch { /* replaceSelectionWith 已提供合法回退选区 */ }
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** 标题的 Shift+Enter 与普通 Enter 完全一致。 */
function handleHeadingEnter(view: ProseEditorView): boolean {
  return view.state.selection.$from.parent.type.name === 'heading' && runBaseEnter(view);
}

/** Ctrl+Enter 从任意层级列表直接落到最外层列表之后的普通段落。 */
function exitOutermostList(view: ProseEditorView): boolean {
  const $from = view.state.selection.$from;
  let listDepth = -1;
  for (let depth = 1; depth <= $from.depth; depth++) {
    const name = $from.node(depth).type.name;
    if (name === 'bullet_list' || name === 'ordered_list') {
      listDepth = depth;
      break;
    }
  }
  if (listDepth < 0) return false;

  const paragraph = view.state.schema.nodes.paragraph;
  if (!paragraph) return false;
  const after = $from.after(listDepth);
  const next = view.state.doc.resolve(after).nodeAfter;
  let tr = view.state.tr;
  if (!(next?.type.name === 'paragraph' && next.content.size === 0)) {
    const inserted = paragraph.createAndFill();
    if (!inserted) return false;
    tr = tr.insert(after, inserted);
  }
  tr = tr.setSelection(TextSelection.create(tr.doc, after + 1));
  view.dispatch(tr.scrollIntoView());
  return true;
}

function enclosingBlockAt(
  view: ProseEditorView,
  names: ReadonlySet<string>,
): { node: ProseNode; pos: number } | null {
  const $from = view.state.selection.$from;
  for (let depth = $from.depth; depth > 0; depth--) {
    const node = $from.node(depth);
    if (names.has(node.type.name)) return { node, pos: $from.before(depth) };
  }
  return null;
}

const ctrlExitContainerNames = new Set(['mica_details', 'blockquote']);
const escapeContainerNames = new Set(['table', 'mica_details']);

/** Ctrl+Enter 退出当前容器，落到容器后的真实正文行。 */
function exitEnclosingCtrlBlock(view: ProseEditorView): boolean {
  const block = enclosingBlockAt(view, ctrlExitContainerNames);
  return !!block && exitBlockBelow(view, block.pos);
}

/** 空引用行首退格先解除引用，不允许块边界搜索越过引用跳到上一语义块。 */
function liftEmptyBlockquoteOnBackspace(view: ProseEditorView): boolean {
  const { selection } = view.state;
  if (
    !(selection instanceof TextSelection) ||
    !selection.empty ||
    selection.$from.parent.type.name !== 'paragraph' ||
    selection.$from.parent.content.size !== 0 ||
    selection.$from.parentOffset !== 0
  ) return false;
  const quote = enclosingBlockAt(view, new Set(['blockquote']));
  if (!quote || quote.node.childCount !== 1) return false;
  return lift(view.state, view.dispatch);
}

/**
 * Ctrl+Enter 的通用回退：列表先退出，块选区/边缘及折叠块、引用进入下一行；
 * 普通正文与 Enter 相同。引用若要保留在内部换行，统一使用 Shift+Enter。
 */
function handleCtrlEnter(view: ProseEditorView): boolean {
  if (exitOutermostList(view)) return true;
  if (handleBlockBoundaryEnter(view)) return true;
  if (exitEnclosingCtrlBlock(view)) return true;
  return runBaseEnter(view);
}

/** Esc 只退出当前选择层，不让 ProseMirror 默认把普通光标升级成父节点选择。 */
function handleEscape(view: ProseEditorView): boolean {
  const { selection } = view.state;
  // 逐层退出：表格嵌在折叠块中时，第一次 Esc 先离开表格，第二次再离开折叠块。
  const container = enclosingBlockAt(view, escapeContainerNames);
  if (container) {
    const edge = createBlockEdgeSelection(view.state.doc, container.pos, 1);
    if (!edge) return true;
    view.dispatch(
      view.state.tr
        .setSelection(edge)
        .setMeta('addToHistory', false)
        .scrollIntoView(),
    );
    return true;
  }
  if (selection instanceof BlockEdgeSelection || selection.empty) return true;
  if (selection instanceof NodeSelection) {
    const edge = createBlockEdgeSelection(view.state.doc, selection.from, 1);
    if (edge) {
      view.dispatch(view.state.tr.setSelection(edge).setMeta('addToHistory', false));
      return true;
    }
  }
  const collapsed = Selection.near(view.state.doc.resolve(selection.head), 1);
  view.dispatch(view.state.tr.setSelection(collapsed).setMeta('addToHistory', false));
  return true;
}

// `$$ ` / `$$`+Enter 经官方 mathBlockInputRule（正则 /^\$\$\s$/）把段落转成**空**公式块，但它只改
// blockType、不选中新块，于是 nodeView 停在「点击编辑公式」渲染态、不自动进编辑框（用户反馈 item 5）。
// 这里在该事务之后补一个 NodeSelection 把空公式块选中 → 触发 nodeView.selectNode 自动打开编辑框。
// **触发极窄**：要求事务确实改了文档(docChanged) + 光标「落在空 math_block 内部」或「紧贴其前」——
// 正常只有刚被 input rule 转换的瞬间才会出现这种位置，故不影响其它编辑（纯导航无 docChanged、被排除）。
const isEmptyMathBlock = (n: import('@milkdown/prose/model').Node | null | undefined) =>
  !!n && n.type.name === 'math_block' && !(((n.attrs.value as string) ?? '').trim());

const mathBlockAutoEditPlugin = $prose(() =>
  new Plugin({
    appendTransaction: (trs, _old, newState) => {
      if (!trs.some((tr) => tr.docChanged)) return null;
      const sel = newState.selection;
      if (sel instanceof NodeSelection || !sel.empty) return null;
      const $from = sel.$from;
      let blockPos: number | null = null;
      if (isEmptyMathBlock($from.parent)) blockPos = $from.before();
      else if (isEmptyMathBlock($from.nodeAfter)) blockPos = $from.pos;
      if (blockPos == null) return null;
      requestMathBlockAutoEdit(blockPos);
      return newState.tr.setSelection(NodeSelection.create(newState.doc, blockPos));
    },
  }),
);

// 块公式仍是 atom；菜单插入后选中节点，由原有 NodeView 进入编辑态。
function insertMathBlockNode(): Command {
  return (state, dispatch) => {
    const type = state.schema.nodes.math_block;
    if (!type) return false;
    if (dispatch) {
      const inserted = insertBoundaryNode(state, type.create());
      let tr = inserted.tr;
      if (tr.doc.nodeAt(inserted.nodePos)?.type === type) {
        requestMathBlockAutoEdit(inserted.nodePos);
        tr = tr.setSelection(NodeSelection.create(tr.doc, inserted.nodePos));
      }
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
}
const insertMathBlock = insertMathBlockNode();

// ===== 图片/图册：块级原子节点 =====
// 节点内部保留裁剪、翻转、组内选择和拖拽；外侧边界、删除、导航与列表容器交给 blockBoundary。
/**
 * 在列表里插图时保证图片/图册拥有独立列表项。
 * 当前项已经是刚由 Enter 创建的空项时直接复用；若仍无条件创建兄弟项，会把原空项遗留成
 * “只有圆点的空行”，随后粘贴的图片则落在下一项。
 */
function prepareDedicatedImageListItem(view: ProseEditorView): void {
  const { selection } = view.state;
  if (!(selection instanceof TextSelection) || !selection.empty) return;
  const context = listItemContextAt(selection.$from);
  if (!context) return;
  const currentIsReusableEmptyItem =
    context.node.childCount === 1 &&
    context.node.firstChild === selection.$from.parent &&
    selection.$from.parent.type.name === 'paragraph' &&
    selection.$from.parent.content.size === 0;
  if (currentIsReusableEmptyItem) return;
  insertEmptyListItemBeside(view, selection.$from, 1);
}

// 「待删图片位置」插件状态（二次确认删除用）。pos = 节点位置（独立图 / 图片组容器）；
// indices 仅图片组用：标某些子图待删（子图不是 PM 节点 → 经 NodeView 标红，见 imageDeletePlugin / imageGroup NodeView）；
// 无 indices = 整容器待删。
interface PendingDelete { pos: number | null; indices?: number[] | null }
const imageDeleteKey = new PluginKey<PendingDelete>('mica-image-delete');

// 组内子图的二次确认状态；整个单图/图册的确认已由 blockBoundary 统一管理。
// 文档/选区一变就撤销待删（移开光标即取消）。
const imageDeletePlugin = $prose(() =>
  new Plugin<PendingDelete>({
    key: imageDeleteKey,
    state: {
      init: () => ({ pos: null }),
      apply(tr, value) {
        const meta = tr.getMeta(imageDeleteKey) as PendingDelete | undefined;
        if (meta !== undefined) return meta;            // 显式设/清（第一次标红、第二次删时）
        if (value.pos == null) return value;
        if (tr.docChanged || tr.selectionSet) return { pos: null };  // 移开光标/切图/改文档即取消待删
        return value;
      },
    },
    props: {
      decorations(state) {
        const s = imageDeleteKey.getState(state);
        if (!s || s.pos == null) return null;
        const node = state.doc.nodeAt(s.pos);
        if (!node) return null;
        if (node.type.name === 'image') {                 // 独立图：红框装饰直接挂节点
          return DecorationSet.create(state.doc, [
            Decoration.node(s.pos, s.pos + node.nodeSize, { class: 'mica-pending-delete' }),
          ]);
        }
        if (node.type.name === 'imageGroup') {
          if (!s.indices || s.indices.length === 0) {     // 整个容器待删：class 由 PM 应用到 NodeView dom（见 editor.css）
            return DecorationSet.create(state.doc, [
              Decoration.node(s.pos, s.pos + node.nodeSize, { class: 'mica-pending-delete' }),
            ]);
          }
          // 容器内某些子图待删：子图非 PM 节点，经 spec.micaPendingDeleteIndices 传给 NodeView 标红那几张
          // （attrs 里塞会变的 data-pdel 确保 decoration 集合判不等 → NodeView.update 必触发、刷新红框）。
          return DecorationSet.create(state.doc, [
            Decoration.node(s.pos, s.pos + node.nodeSize, { 'data-pdel': s.indices.join(',') }, { micaPendingDeleteIndices: s.indices }),
          ]);
        }
        return null;
      },
    },
  }),
);

// 删「组内当前激活的那张图」：图片组是原子节点、子图存 attrs.images，删单图 = 从数组里抠掉该 index。
// 删完**仍停在同级**：默认激活「顶上来的那张」（= 原位置 index，删的是末张则选新末张），让用户清楚删到哪了——
// 而不是跳到「选中整个容器」（容器是更高一级、组内还有图却选容器不合理，用户反馈 2）。删光最后一张 → 整组由 cleanup 删。
// 仅当有「激活的组内图」时生效；否则交给 blockBoundary 删整个图册。
function sameIndexSet(a: number[] | null | undefined, b: number[]): boolean {
  const sa = a ?? [];
  if (sa.length !== b.length) return false;
  const set = new Set(sa);
  return b.every((i) => set.has(i));
}

function deleteActiveGroupImage(view: ProseEditorView, event: KeyboardEvent): boolean {
  if (event.key !== 'Backspace' && event.key !== 'Delete') return false;
  const sel = getGroupSelection(view); // 锚点 + 全部选中下标（多选时含多张）
  if (!sel) return false;
  // 二次确认（设置开启）：第一次只把选中的子图们标红待删（不动选区，故 selectionSet=false、待删不被自身清掉），
  // 第二次（同一组仍待删）才真删；切图/移光标会令 imageDeleteKey 因 selectionSet 清空 → 自动取消。
  if (galleryDeleteConfirm) {
    const pending = imageDeleteKey.getState(view.state);
    if (!(pending && pending.pos === sel.pos && sameIndexSet(pending.indices, sel.indices))) {
      view.dispatch(view.state.tr.setMeta(imageDeleteKey, { pos: sel.pos, indices: sel.indices }));
      return true;
    }
  }
  // 删除（删光由 deleteGroupImages 内连带删容器）；其 tr docChanged → imageDeletePlugin 自动清待删态。
  deleteGroupImages(view, sel.pos, sel.indices, { scroll: true });
  view.focus();
  return true;
}

// 组内激活某图时按 ←/→：选同级的上/下一张（同级才合理，对标方向键在兄弟间移动）。到边界（第一张再←/最后一张再→）
// → 退出容器、落文本光标到容器前/后（offset 0 / offset 1，与单图一致），让用户能继续往外走。
function arrowWithinGroup(view: ProseEditorView, dir: 1 | -1): boolean {
  const a = getActiveGroupImage(view);
  if (!a) return false;
  const grp = view.state.doc.nodeAt(a.pos);
  if (!grp || grp.type.name !== 'imageGroup') return false;
  const len = ((grp.attrs.images as unknown[]) || []).length;
  const ni = a.index + dir;
  if (ni >= 0 && ni < len) {
    const tr = view.state.tr
      .setSelection(NodeSelection.create(view.state.doc, a.pos)) // 仍选中容器
      .setMeta(imageGroupActiveKey, { pos: a.pos, index: ni });  // 激活态移到同级相邻图
    view.dispatch(tr.scrollIntoView());
    return true;
  }
  // 边界 → 退出到容器前/后的统一块边界选区。
  const edge = createBlockEdgeSelection(view.state.doc, a.pos, dir < 0 ? -1 : 1);
  if (!edge) return false;
  view.dispatch(view.state.tr.setSelection(edge).scrollIntoView());
  return true;
}

// 任务列表（GFM）：gfm 只扩展了 list_item 的 `checked` 属性 + 输入规则，没有现成命令。
// 这里自写：① 已在 list_item 内 → 切换 task ↔ 普通项（checked: false ↔ null）；
// ② 不在列表 → 先包成无序列表，再把新 list_item 的 checked 设为 false（变成任务项）。
const toggleTaskListCommand: Command = (state, dispatch) => {
  const bulletList = state.schema.nodes.bullet_list;
  const listItem = state.schema.nodes.list_item;
  if (!bulletList || !listItem) return false;

  const { $from, $to } = state.selection;
  // 找最近的 list_item 祖先
  let liDepth = -1;
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type.name === 'list_item') { liDepth = d; break; }
  }

  if (liDepth > 0) {
    if (!dispatch) return true;
    const cur = $from.node(liDepth).attrs.checked;
    const target = cur == null ? false : null; // task ↔ 普通
    const tr = state.tr;
    if (state.selection.empty) {
      // 折叠选区：只切当前所在项
      const liPos = $from.before(liDepth);
      const n = state.doc.nodeAt(liPos);
      if (n) tr.setNodeMarkup(liPos, undefined, { ...n.attrs, checked: target });
    } else {
      // 跨多项选区：切选区内的所有 list_item（attr-only 改动，位置稳定）
      state.doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
        if (node.type === listItem) tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: target });
      });
    }
    dispatch(tr.scrollIntoView());
    return true;
  }

  // 不在列表里：先包无序列表，再把 list_item 标成任务项
  const taskListAttrs = { spread: false };
  if (!dispatch) return wrapInList(bulletList, taskListAttrs)(state);
  return wrapInList(bulletList, taskListAttrs)(state, (tr) => {
    const sel = tr.selection;
    tr.doc.nodesBetween(sel.from, sel.to, (node, pos) => {
      if (node.type === listItem) tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: false });
    });
    dispatch(tr.scrollIntoView());
  });
};

// 任务框按「行首的一个字符」处理：光标位于正文开头时，退格只移除任务列表标记，
// 当前段落、正文与换行都原地保留。直接 lift，避免先暴露成普通圆点列表。
function backspaceRemoveTaskMarker(view: ProseEditorView): boolean {
  const { selection } = view.state;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const $from = selection.$from;
  if ($from.parent.type.name !== 'paragraph' || $from.parentOffset !== 0) return false;

  for (let depth = $from.depth - 1; depth > 0; depth--) {
    const item = $from.node(depth);
    if (item.type.name !== 'list_item') continue;
    if (item.attrs.checked == null) return false;
    return liftListItem(item.type)(view.state, view.dispatch);
  }
  return false;
}

// 在 pointer down 阶段切换任务框：浏览器尚未进入双击选词流程，因此连续快速点击会被视为两次切换。
// 复选框是 CSS 伪元素（见 editor.css）；命中范围与伪元素真实矩形一致，其余左侧留白交给块边缘光标。
const taskCheckboxClickPlugin = $prose(() =>
  new Plugin({
    props: {
      handleDOMEvents: {
        mousedown: (view, event) => {
          if (event.button !== 0) return false;
          const liEl = (event.target as HTMLElement)?.closest?.('li[data-item-type="task"]') as HTMLElement | null;
          if (!liEl) return false;
          if (!isTaskCheckboxHit(event, liEl)) return false;
          const pos = view.posAtDOM(liEl, 0);
          const $pos = view.state.doc.resolve(pos);
          for (let d = $pos.depth; d > 0; d--) {
            const n = $pos.node(d);
            if (n.type.name === 'list_item' && n.attrs.checked != null) {
              const liPos = $pos.before(d);
              event.preventDefault();
              view.dispatch(view.state.tr.setNodeMarkup(liPos, undefined, { ...n.attrs, checked: !n.attrs.checked }));
              return true;
            }
          }
          return false;
        },
      },
    },
  }),
);

// 标题行提示（对标 Typora）：光标落在某标题行时，在其左侧空白处用灰字标 H1~H6。
// 实现：node decoration 给该标题节点挂 data-mica-hlevel="Hn"，CSS（editor.css）用 ::before 在
// 左 padding 区画出灰字；不在标题内则无装饰。仅一个标题被标（光标所在的那个）。
const headingHintPlugin = $prose(() =>
  new Plugin({
    props: {
      decorations(state) {
        const $head = state.selection.$head;
        for (let d = $head.depth; d > 0; d--) {
          const node = $head.node(d);
          if (node.type.name === 'heading') {
            const pos = $head.before(d);
            const level = (node.attrs.level as number) || 1;
            return DecorationSet.create(state.doc, [
              Decoration.node(pos, pos + node.nodeSize, { 'data-mica-hlevel': `H${level}` }),
            ]);
          }
        }
        return DecorationSet.empty;
      },
    },
  }),
);

// 标题 → 锚点 slug（GitHub 风：小写、去标点、空白转连字符；保留字母/数字/CJK）。
function headingSlug(text: string): string {
  return text.trim().toLowerCase()
    .replace(/[^\p{L}\p{N} \-_]/gu, '')
    .replace(/\s+/g, '-');
}

// 点击页内锚点链接（href 以 # 开头）→ 滚到目标。供 anchorLinkPlugin 用。
// 匹配优先级：① HTML 锚点（渲染后 HTML 块/行内里的 [id] 或 <a name>，id 大小写敏感）；
//            ② 标题 slug（GitHub 风，小写）；③ 标题纯文本去空格兜底。
function scrollToAnchor(rawHref: string): boolean {
  const raw = decodeURIComponent(rawHref.replace(/^#/, ''));
  if (!raw) return false;
  // ① HTML 锚点：id 大小写敏感（先精确、再小写兜底）。CSS.escape 防特殊字符破坏选择器。
  const escId = (s: string) => `.ProseMirror [id="${CSS.escape(s)}"], .ProseMirror [name="${CSS.escape(s)}"]`;
  const htmlEl =
    (document.querySelector(escId(raw)) as HTMLElement | null) ??
    (raw !== raw.toLowerCase() ? (document.querySelector(escId(raw.toLowerCase())) as HTMLElement | null) : null);
  if (htmlEl) {
    htmlEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return true;
  }
  // ②③ 标题 slug。
  const target = raw.toLowerCase();
  const headings = Array.from(
    document.querySelectorAll('.ProseMirror :is(h1,h2,h3,h4,h5,h6)'),
  ) as HTMLElement[];
  const el =
    headings.find((h) => headingSlug(h.textContent || '') === target) ??
    headings.find((h) => (h.textContent || '').trim().toLowerCase().replace(/\s+/g, '') === target.replace(/-/g, ''));
  if (!el) return false;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  return true;
}

// 链接点击（对标 Typora / VS Code，用户 #11）：**单击 = 编辑**（不劫持，光标落进链接文本去改）；
// **Ctrl/Cmd+单击 = 跳转/打开**——`#锚点` 在 web 内滚动，外链交系统默认程序，相对 `.md` 交宿主
// 按当前标签目录解析并新开标签。这样既能改链接、又能跟随链接，互不打架。
const linkClickPlugin = $prose(() =>
  new Plugin({
    props: {
      handleClick: (_view, _pos, event) => {
        const a = (event.target as HTMLElement)?.closest?.('a') as HTMLAnchorElement | null;
        const href = a?.getAttribute('href') || '';
        if (!href) return false;
        // 无修饰键：交回默认 → 光标落进链接文本，可直接编辑。
        if (!(event.ctrlKey || event.metaKey)) return false;
        // Ctrl/Cmd+点击：页内锚点滚动，外链交宿主开浏览器，其余相对目标交宿主按当前笔记解析。
        return followEditorLink(href);
      },
    },
  }),
);

function followEditorLink(href: string): boolean {
  if (href.startsWith('#')) return scrollToAnchor(href);
  if (/^(?:https?|mailto):/i.test(href)) notify('host.openExternal', { url: href });
  else notify('host.openLocalLink', { href });
  return true;
}

// 粘贴含 HTML 标签 / markdown 链接·图片/块公式语法的纯文本 → 走 markdown 解析管道后插入，
// 即时渲染，不再变成转义原码（对标 Typora）。否则放行给默认/clipboard（普通文本仍按字面插入）。
// markdown 链接：`[文字](url)`（含 `[去章节](#锚点)`）/ 图片 `![](url)`——否则字面粘贴会被序列化加 `\[ \]( \)` 转义、不渲染（用户 #1）。
const htmlPastePlugin = $prose((ctx) =>
  new Plugin({
    props: {
      handlePaste: (view, event) => {
        const text = event.clipboardData?.getData('text/plain') ?? '';
        if (!text) return false;
        const hasTag = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/.test(text);
        const hasMdLink = /!?\[[^\]\n]*\]\([^)\s]+\)/.test(text);
        const hasMathBlock = /^\s*\$\$\s*\r?\n[\s\S]*\r?\n\s*\$\$\s*$/.test(text);
        if (!hasTag && !hasMdLink && !hasMathBlock) return false;
        let parsed: ProseNode | null = null;
        try {
          parsed = ctx.get(parserCtx)(normalizeDetailsMarkdownForParsing(text)) as ProseNode;
        } catch { return false; }
        if (!parsed || !parsed.content.size) return false;
        // “复制整个公式块”写入标准 $$ Markdown。粘贴时直接恢复 math_block；若目标是空任务项，
        // insertBoundaryNode 会保留承载复选框的首段落，再把公式作为同一项的块内容。
        const onlyMath = hasMathBlock && parsed.childCount === 1 && parsed.firstChild?.type.name === 'math_block';
        if (onlyMath) {
          const inserted = insertBoundaryNode(view.state, parsed.firstChild!);
          let tr = inserted.tr;
          const edge = createBlockEdgeSelection(tr.doc, inserted.nodePos, 1);
          if (edge) {
            tr = tr.setSelection(edge);
          }
          view.dispatch(tr.scrollIntoView());
          return true;
        }
        // 解析结果若是**单个段落**（如粘贴 `<sup>a</sup>`/`<u>x</u>` 这类纯行内 HTML）→ 取其行内内容
        // 按**行内**插入（Slice openStart/openEnd=1 → 并进当前段落），否则会多出一个块边界＝空行（用户 #3）。
        // 多块内容（多段/含块级）则保持整块 slice。
        const onlyPara = parsed.childCount === 1 && parsed.firstChild?.type.name === 'paragraph';
        const slice = onlyPara
          ? new Slice(Fragment.from(parsed.firstChild!), 1, 1) // 包住段落、两端各开 1 层＝正常行内复制的 slice，并进当前段落
          : parsed.slice(0, parsed.content.size);
        view.dispatch(view.state.tr.replaceSelection(slice).setMeta('uiEvent', 'paste').scrollIntoView());
        return true;
      },
    },
  }),
);

function copyCodeBlockMarkdown(text: string): void {
  const runs = text.match(/`+/g) ?? [];
  const fence = '`'.repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
  let language = '';
  const state = proseView?.state;
  if (state) {
    for (let depth = state.selection.$from.depth; depth >= 0; depth--) {
      const node = state.selection.$from.node(depth);
      if (node.type.name === 'code_block') {
        language = String(node.attrs.language ?? node.attrs.lang ?? '').trim();
        break;
      }
    }
  }
  const body = text.endsWith('\n') ? text : `${text}\n`;
  void writeEditorClipboard(`${fence}${language}\n${body}${fence}`).catch(error => console.warn('Code copy failed:', error));
}
async function buildMilkdown(initialMarkdown: string) {
  if (!wysiwygEl) return;
  const inputRouter = createEditorInputRouter({
    deleteActiveGroupImage,
    splitDetailsSummary,
    handleSelectionEnter,
    handleCtrlEnter,
    handleTableEnter: (view) => createPipeTableOnEnter(view) || (isInTable(view.state) && insertInlineHardbreak(view)),
    exitTableBelow,
    addTableRowBelow,
    handleHeadingEnter,
    liftEmptyListItemOnEnter,
    handleBlockquoteEnter,
    enterBeforeBoundaryListItem,
    insertInlineHardbreak,
    handleBlockBoundaryEnter,
    backspaceRemoveTaskMarker,
    liftEmptyListItemOnBackspace,
    liftEmptyBlockquoteOnBackspace,
    backspaceInCellToPrev,
    handleBlockBoundaryBackspace,
    headingBackspaceToParagraph: (view) => headingBackspaceToParagraph(view.state, view.dispatch),
    handleBlockBoundaryDelete,
    handleEscape,
    handleTab: (view, shift) => {
      if (isInTable(view.state)) return handleTableTab(view, shift);
      // Tab 只保留结构语义：表格在上方导航单元格，列表在这里升降层级。
      // 普通正文、标题、引用与块边缘统一只消费按键，不再写入任何 Tab 文本或节点。
      if (listItemContextAt(view.state.selection.$from)) {
        shift
          ? outdentCurrentListItem(view)
          : indentCurrentListItem(view);
        return true;
      }
      return true;
    },
    arrowWithinGroup,
    handleBlockBoundaryArrow,
  });

  editorInstance = await Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, wysiwygEl!);
      ctx.set(defaultValueCtx, initialMarkdown);
      // CommonMark/GFM 同时允许多种列表与分割线标记。列表统一写 `-`，分割线统一写 `---`；
      // 解析仍接受 `***` / `___`，这里只控制快捷键生成及后续序列化的规范形式。
      ctx.update(remarkStringifyOptionsCtx, (prev) => ({
        ...prev,
        bullet: '-' as const,
        rule: '-' as const,
      }));

      // 标题行首退格 → 正文：用 handleKeyDown 直接 prop 挂载（先于 state 插件，见命令注释）。
      ctx.update(editorViewOptionsCtx, (prev) => ({
        ...prev,
        // 使用 ProseMirror 官方滚动钩子，把默认“刚好可见”改成底部两行舒适区。
        handleScrollToSelection: (view) => sourceMode ? true : editorScrollPolicy.handleScrollToSelection(view),
        handleKeyDown: (view, event) => {
          editorScrollPolicy.noteKeyDown(event);
          return inputRouter(view, event);
        },
        // 粘贴：Mica 图册先按来源笔记导入目标资产；普通图片文件再落盘；随后处理 Windows 路径与代码。
        // 直接 view prop 的 handlePaste 先于所有插件执行，故能抢在 milkdown clipboard 之前接管。
        handlePaste: (view, event, preProcessedSlice) => {
          // 块左右竖光标是结构选区；粘贴前先物化成普通段落，后续所有既有粘贴管道即可保持单一语义。
          if (handleRichAssetPaste(view, event as ClipboardEvent, preProcessedSlice) ||
              handleMicaImagePaste(view, event as ClipboardEvent) ||
              handleHtmlImagePaste(view, event as ClipboardEvent) ||
              handleImagePaste(view, event as ClipboardEvent)) return true;
          materializeBlockEdge(view);
          return pasteWindowsPathLiterally(view, event as ClipboardEvent) ||
            pasteStandaloneLink(view, event as ClipboardEvent) ||
            pastePlainTextIntoTableCaret(view, event as ClipboardEvent) ||
            handleCodePaste(view, event as ClipboardEvent) ||
            (() => {
              // 浏览器预解析纯文本只得到逐行段落；先识别 Markdown 结构再交给列表适配。
              const data = event.clipboardData;
              let slice = preProcessedSlice;
              if (data && !data.getData('text/html')) {
                try {
                  const parsed = ctx.get(parserCtx)(normalizeDetailsMarkdownForParsing(data.getData('text/plain'))) as ProseNode | null;
                  if (parsed) slice = new Slice(parsed.content, 0, 0);
                } catch { /* 无法解析时保留浏览器提供的文本。 */ }
              }
              return pasteStructuredContentIntoEmptyList(view, slice);
            })();
        },
        // 复制：组内选中 1 张→单图、≥2 张→新容器（贴合「选一张就是普通图、选多张才成组」），见 transformGroupCopied。
        transformCopied: (slice, view) => transformGroupCopied(slice, view),
        transformPastedHTML: transformPastedLinkHTML,
        // 粘贴进表格时归一化 slice：把含 table 的剪贴板内容抽成裸 table，让 prosemirror-tables 稳定铺单元格、
        // 不再嵌套整表（见 normalizeTablePasteSlice）。不在表内时原样返回。
        transformPasted: (slice, view) => normalizeTablePasteSlice(view, slice),
        // 行内代码/公式保留为真实文本；块边界打字先物化成真正的文本段落。
        handleTextInput: handleBlockBoundaryTextInput,
        handleDOMEvents: {
          beforeinput: (_view, event) => {
            editorScrollPolicy.noteBeforeInput(event as InputEvent);
            return false;
          },
          // 剪切组内图：只剪选中的图（与复制一致），不剪整册。返回 true 时 PM 跳过内置 cut（不会再 deleteSelection 删整册）。
          cut: (view, event) => {
            if (view.state.selection.empty) return false;
            event.preventDefault();
            runContextClipboard(view, 'cut');
            return true;
          },
          // 单张本地图仍复制系统位图；整册/组内多选使用带来源笔记的结构化剪贴板，跨笔记时复制资产。
          copy: (view, event) => {
            if (view.state.selection.empty) return false;
            event.preventDefault();
            runContextClipboard(view, 'copy');
            return true;
          },
          paste: (view, event) => {
            if (!event.isTrusted) return false;
            const data = (event as ClipboardEvent).clipboardData;
            const selected = singleSelectedBoundaryBlock(view.state);
            const imageSelected = ['image', 'imageGroup'].includes(selected?.node.type.name ?? '');
            // WebView2 的浏览器剪贴板不会稳定公开 Windows 自定义格式。无 HTML 的文本粘贴先从宿主读取，
            // 这样全选复制无需附带富文本，仍能带回本地图片。外部富文本、文件和 VS Code 格式继续走原入口。
            const plainOnly = data?.types.length === 1 && data.types[0] === 'text/plain';
            if (!imageSelected && !plainOnly) return false;
            event.preventDefault();
            void pasteEditorClipboard(view);
            return true;
          },
          compositionstart: (view) => {
            materializeBlockEdge(view);
            beginInlineSourceComposition(view);
            return false;
          },
          compositionend: (view) => {
            endInlineSourceComposition(view);
            return false;
          },
        },
        // `$$ ` 行首仍由 plugin-math 的块级输入规则处理；行内定界符不再被输入规则吞掉。
      }));

      // 代码块（CodeMirror）配置：只覆盖 extensions/languages/图标文案，其余保留默认。
      // 此回调在所有插件注入完 ctx 默认值之后运行，故 codeBlockConfig.key 已存在。
      ctx.update(codeBlockConfig.key, (prev) => ({
        ...prev,
        ...codeBlockIcons,
        extensions: buildCodeMirrorExtensions(showLineNumbers, () => proseView),
        languages: codeLanguages,
        copyText: '复制',
        onCopy: copyCodeBlockMarkdown,
        searchPlaceholder: '搜索语言',
        noResultText: '无匹配语言',
      }));
    })
    .use(commonmarkFiltered)     // commonmark 去掉真实源码 mark、image 与被替换的结构节点
    .use($prose(ctx => createHeadingIdPlugin(ctx.get(headingIdGenerator.key))))
    .use(micaBulletListSchema)
    .use(micaOrderedListSchema)
    .use($view(paragraphSchema.node, () => createWindowedBlockView))
    .use($view(headingSchema.node, () => createWindowedBlockView))
    .use($view(blockquoteSchema.node, () => createWindowedBlockView))
    .use($view(micaBulletListSchema.node, () => createWindowedBlockView))
    .use($view(micaOrderedListSchema.node, () => createWindowedBlockView))
    .use(micaHardbreakSchema)
    .use(gfmNoTable)             // gfm 去掉表格（改用下面的 HTML 表格节点）
    .use(micaTaskListItemSchema) // 覆盖 GFM list_item：空任务与任务中的代码/公式/图册稳定写回
    .use(micaTightListRemark)    // 无序、有序、任务及嵌套列表统一不在列表项间插空行
    .use(micaWhitespaceSchema)
    .use(micaBlankLineRemark)    // 空行保真：须最早注册，读 remark-parse 原始行号补空段；并挂序列化侧 join 定制
    .use(inlineSourceRemark)     // 紧接原始解析树保存反斜杠转义；后续 remark 可能重建 text 节点并丢失源码位置

    .use(imageNode)              // 图片节点（混合序列化：普通图 ![]()、带样式图 <img>）
    .use($view(imageNode.node, () => createImageNodeView())) // 图片 NodeView：改样式原地更新、不重设 src（消除卡顿）
    .use(micaImageRemark)        // 把带样式 <img> HTML 还原成 image 节点
    .use(imageGroupNode)         // 图册块节点（子图存 attrs.images，内部按行排列）
    .use($view(imageGroupNode.node, () => createImageGroupNodeView())) // 图片组 NodeView：自掌内部 DOM、每张子图一个 renderer
    .use(micaImageGroupRemark)   // 把 <div data-mica-gallery> HTML（包进 paragraph）还原成 imageGroup 行内节点
    // GFM 管道表与扩展 HTML 共用表格节点、整格选择和 Tab 导航。
    .use(micaTableSchema)
    .use($view(micaTableSchema.node, () => createWindowedTableView))
    .use(micaTableRowSchema)
    .use(micaTableCellSchema)
    .use(micaTableHeaderSchema)
    .use(micaTableRemark)
    .use(tableProsePlugins)
    // 通用 HTML：块级保留 NodeView；行内转为真实源码 mark。须在图片/表格/图册 remark 之后接管剩余 html。
    .use(htmlBlockNode)
    .use($view(htmlBlockNode.node, () => createHtmlBlockView()))
    // 折叠块（<details>/<summary> 原生可编辑节点）：schema 须在 micaHtmlRemark 之前注册（remark 解析时要用到这俩节点类型）。
    .use(detailsSummaryNode)
    .use(detailsNode)
    .use($view(detailsNode.node, () => createDetailsView()))
    .use(micaHtmlRemark)
    .use(mathNoInline)           // 保留 remark-math、块公式及 `$$ ` 输入规则，剔除官方行内 atom
    // link 必须先注册，使它在 ProseMirror mark rank 中成为标签内容的外层；否则粗体/斜体/代码
    // 会把同一个 <a> 拆成多段可点击 DOM，视觉上就像一个标签被切成几个链接。
    .use(inlineLinkSourceMark)   // [label](url)：标签与目标边界均为真实文本，语义 mark 只负责链接外观与跳转
    .use(inlineCodeSourceMark)   // `code`：区分符与内容均为真实文本
    .use(inlineMathSourceMark)   // $math$：区分符与内容均为真实文本
    .use(inlineHtmlSourceMark)   // <u>x</u>：完整标签源码均为真实文本，离开时仅由 decoration 渲染
    .use(inlineFormatMarkerMark) // 粗体/斜体的真实定界符：受控 raw mdast 原样输出，避免嵌套 mark 栈改写边界
    .use(inlineEscapeSourceMark) // CommonMark 反斜杠转义：反斜杠与字符均保留为真实文本，保存时原样写回
    .use(inlineRawPunctuationMark) // 未参与格式边界的 * / _ 也按用户源码原样保存，不让通用 serializer 自动补转义
    .use(inlineEmphasisSourceMark) // *emphasis* / _emphasis_：区分符与内容均为真实文本
    .use(inlineStrongSourceMark) // **strong** / __strong__：区分符与内容均为真实文本
    .use(inlineStrikethroughSourceMark) // ~~strikethrough~~：真实波浪号文本，删除任一边界即退回普通文本
    .use(inlineSourcePlugin)     // 识别/规范 mark + 区分符显隐 + KaTeX 预览
    .use($prose(() => createBlockWindowingPlugin())) // 长文档普通顶层块保留等高 NodeView，占位外的语义仍在 PM
    .use(linkTitlePlugin)
    .use($prose(() => inputRules({ rules: [imageInputRule, htmlOpenBlockInputRule, htmlBlockInputRule, htmlCloseTagInputRule] }))) // ![]()→图片；<p>→块并补 </p>；</→补全最近未闭合标签
    .use(htmlBlockAutoConvertPlugin) // 标签补全一次写完 </tag> 时也立即把完整块 HTML 提升为语义块
    .use($view(mathBlockSchema.node, () => createMathBlockView())) // 块级公式 nodeView
    .use(codeBlockComponent)
    .use($view(codeBlockSchema.node, () => windowCodeBlockView(
      (...args) => codeBlockView.view(...args))))
    .use(codeLanguagePicker)
    .use($prose(() => createBlockBoundaryPlugin())) // 语义块统一为左右竖光标；旧 GapCursor 会在事务后迁移到该选区
    .use($prose(() => createDocumentToolsPlugin()))
    .use($prose(() => gapCursor())) // 块（代码/公式）上下空隙可落光标、可在首行块前另起一行
    .use(taskCheckboxClickPlugin)   // 点击任务项复选框切换勾选
    .use(headingHintPlugin)         // 光标在标题行时左侧标 H1~H6（对标 Typora）
    .use(linkClickPlugin)           // 单击=编辑链接、Ctrl/Cmd+单击=跳锚点/系统浏览器开外链
    .use(imageDeletePlugin)         // 图片：二次确认删除的红框待删状态
    .use(imageGroupActivePlugin)    // 图片组：激活子图状态（node decoration 携 index，供 NodeView 高亮 + 方向键/删除/右键菜单定位）
    .use(mathBlockAutoEditPlugin)   // `$$ ` 建出的空公式块自动打开编辑框
    .use(history)
    .use($prose(() => createDocumentEventsPlugin({
      activity: () => { if (!sourceMode) recordNotebookActivity(); },
      changed: () => {
        if (sourceMode) return;
        if (editorFocused && proseView?.state.selection.$from.parent.type.name === 'heading')
          outlineFollowCaret = true;
        tableToolbar?.onDocChanged();
        scheduleOutlineRefresh();
        scheduleRenderDerivations();
      },
      focus: focused => { editorFocused = focused; },
      selection: selection => {
        if (editorFocused) lastSelection = { from: selection.from, to: selection.to };
        tableToolbar?.onSelectionChanged(selection);
        if (editorFocused) outlineFollowCaret = true;
        scheduleOutlineTracking();
      },
    })))
    .use(htmlPastePlugin)        // 粘贴含 HTML 标签的纯文本 → 解析渲染（须在 clipboard 前，先接管）
    .use(clipboard)
    .use(trailing)
    .use(paragraphKeymap)
    .create();

  // 缓存 ProseMirror view，供代码块 CM 扩展跨层使用（首行块退出新建行，见 codeSetup）
  try { proseView = editorInstance.ctx.get(editorViewCtx); } catch { proseView = null; }
  setupDocumentTools({
    view: () => proseView,
    source: () => sourceMode ? sourceView : null,
    document: () => currentRelPath ?? '',
  });

  // 载入兜底：appendTransaction 插件不在「初始文档」上跑，故已有表格（从 .md 载入、含被表头 rowspan 盖住
  // 的二级表头行）需在此显式提升一次表头，三线表才会立刻正确（合并/插入等后续改动由插件维护）。
  if (proseView) {
    const fix = enforceHeaderCoverage(proseView.state);
    if (fix) proseView.dispatch(fix);
  }

  return editorInstance;
}

export function setActiveNote(relPath: string) {
  currentRelPath = relPath;
  setImageBaseDir(relPath);
}

export function setEditorLoadPending(pending: boolean) {
  editorLoadPending = pending;
  setContextLoadPending(pending);
  if (!pending) scheduleOutlineTracking();
}

let lastNotebookActivity = '';
function recordNotebookActivity() {
  if (!currentRelPath || !documentSession || editorLoadPending) return;
  // 前沿通知避免“输入后立即撤销”丢记录；同一会话每秒最多一条，不携带正文。
  const stamp = `${documentSession}:${Math.floor(Date.now() / 1000)}`;
  if (lastNotebookActivity === stamp) return;
  lastNotebookActivity = stamp;
  notify('notebook.activity', { path: currentRelPath, session: documentSession });
}

function scheduleMarkdownSave(md: string) {
  if (!currentRelPath || !documentSession || editorLoadPending) return;
  const targetPath = currentRelPath;
  const session = documentSession;
  const edit = trackSessionBody(md);
  notify('note.changed', { relPath: targetPath, body: md, session, edit });
  if (debounceTimer) clearTimeout(debounceTimer);
  if (documentSavePaused) { debounceTimer = null; return; }
  debounceTimer = setTimeout(() => notifyContentChange(targetPath, md, session, edit), debounceMs);
}

// 普通正文输入直接更新同一 PM 文档和历史；仅缓存当前段的精确源码对应关系。
let sourceTextAnchor: { doc: ProseNode; sourceStart: number; proseStart: number } | null = null;
type SourceTextChange = { from: number; to: number; insert: string };
function applyPlainSourceChange(view: ProseEditorView, serializer: (doc: ProseNode) => string,
  previous: string, change: SourceTextChange | undefined, editOffset: number): boolean {
  if (!change) return false;
  // 结构/定界符改动继续由完整 parser 处理；不猜测它是否改变相邻块的语法。
  const plain = /^[\p{L}\p{N}\p{M} \u3000，。！？、；：“”‘’.,!?;:'"()]*$/u;
  if (!plain.test(change.insert) || !plain.test(previous.slice(change.from, change.to))) return false;
  let pos: number;
  const anchoredNode = sourceTextAnchor?.doc === view.state.doc
    ? view.state.doc.nodeAt(sourceTextAnchor.proseStart - 1) : null;
  if (sourceTextAnchor && anchoredNode && change.from >= sourceTextAnchor.sourceStart &&
      change.to <= sourceTextAnchor.sourceStart + anchoredNode.content.size) {
    pos = sourceTextAnchor.proseStart + change.from - sourceTextAnchor.sourceStart;
    if (pos < 0 || pos > view.state.doc.content.size) return false;
  } else {
    const normalized = serializedDocument(view.state.doc, serializer);
    const offset = mapOffsetToNormalizedMarkdown(previous, normalized, change.from);
    const selection = selectionFromSourceOffset(view.state, serializer, offset, normalized.length);
    const exact = sourceOffsetForProsePosition(view.state, serializer, selection.head);
    if (!exact || exact.offset !== offset) return false;
    pos = selection.head;
  }
  const $pos = view.state.doc.resolve(pos);
  const parent = $pos.parent;
  if (!['paragraph', 'heading'].includes(parent.type.name) || /\r/.test(parent.textContent) ||
      parent.content.size !== parent.textContent.length) return false;
  let nonText = false;
  parent.forEach(child => { if (!child.isText) nonText = true; });
  if (nonText) return false;
  const sourceStart = change.from - $pos.parentOffset;
  const proseStart = $pos.start();
  const end = pos + change.to - change.from;
  if (sourceStart < 0 || end > $pos.end() ||
      previous.slice(sourceStart, sourceStart + parent.content.size) !== parent.textContent) return false;
  const newText = parent.textContent.slice(0, $pos.parentOffset) + change.insert +
    parent.textContent.slice($pos.parentOffset + change.to - change.from);
  // 空白段会参与空行保真，交回完整解析，不能直接假设为空正文。
  if (!newText.trim()) return false;
  // 删除正文前缀可能暴露新的块语法（例如 a# 标题 -> # 标题），不能走行内更新。
  if (newText.split('\n').some(line =>
    /^\s*(?:#{1,6}\s|>|[-+*]\s|\d+[.)]\s|`|~|<|\$|\[)/.test(line) ||
    /^ {4}/.test(line) || / {2}$/.test(line))) return false;
  const previousDoc = view.state.doc;
  const canonical = serializedDocument(previousDoc, serializer);
  const canonicalChange = mapUnchangedSourceRange(previous, canonical, change.from, change.to);
  const tr = view.state.tr.insertText(change.insert, pos, end)
    .setMeta('mica.source.edit', true).setMeta('mica.source.plain', true);
  if (!plain.test(newText)) {
    const changed = tr.doc.nodeAt(proseStart - 1)!;
    const normalized = normalizeSourceTextblock(changed);
    if (!normalized.eq(changed)) tr.replaceWith(proseStart - 1, proseStart - 1 + changed.nodeSize, normalized);
  }
  const head = proseStart + editOffset - sourceStart;
  if (head < proseStart || head > proseStart + newText.length) return false;
  tr.setSelection(TextSelection.create(tr.doc, head));
  (view.dispatch(tr));
  if (canonicalChange) rememberSourceTextChange(previousDoc, view.state.doc, canonical,
    canonical.slice(0, canonicalChange.from) + change.insert + canonical.slice(canonicalChange.to),
    { ...canonicalChange, insert: change.insert }, serializer);
  sourceTextAnchor = { doc: view.state.doc, sourceStart, proseStart };
  return true;
}

// 源码阶段可能只改了一个含粗体/链接/公式的普通块（可含视觉换行）。先精确验证
// 原块和边界，再只解析该块（普通段落可拆段，围栏代码须仍是单块）；跨块/无法往返仍完整解析。
function applyLocalSourceBlockChange(
  view: ProseEditorView,
  parser: (markdown: string) => ProseNode,
  serializer: (doc: ProseNode) => string,
  previous: string,
  markdown: string,
  change?: SourceTextChange,
): boolean {
  if (!change ||
      markdown !== previous.slice(0, change.from) + change.insert + previous.slice(change.to)) return false;
  const canonical = serializedDocument(view.state.doc, serializer);
  const mapped = mapUnchangedSourceRange(previous, canonical, change.from, change.to);
  if (!mapped) return false;
  const block = blockAtSource(view.state.doc, serializer, mapped.from);
  if (!block || mapped.from < block.from || mapped.to > block.to) return false;
  if (block.state.doc.childCount !== 1) {
    let ordinary = true;
    block.state.doc.forEach(child => {
      if (!['paragraph', 'heading'].includes(child.type.name)) ordinary = false;
    });
    if (!ordinary) return false;
  }
  const node = view.state.doc.nodeAt(block.pos);
  if (!node || !['paragraph', 'heading', 'code_block', 'table'].includes(node.type.name) ||
      node !== block.state.doc.firstChild) return false;
  const code = node.type.name === 'code_block';
  const table = node.type.name === 'table';
  // 会话保留原始 Markdown，图片等其他块的规范写法可能不同；不再要求全文相等。
  // 但目标整个块必须位于顺序 diff 的同一未变区间，重复段落不能凭搜索命中。
  const rawFrom = change.from - (mapped.from - block.from);
  const rawTo = rawFrom + block.to - block.from;
  const verified = mapUnchangedSourceRange(previous, canonical, rawFrom, rawTo);
  if (!verified || verified.from !== block.from || verified.to !== block.to) return false;
  const oldText = previous.slice(rawFrom, rawTo);
  // 索引范围排除了首尾空白，单块 serializer 则带末尾换行，不能直接比较两者。
  if (oldText !== block.text.trim() || (table ? !/^<table[\s>]/i.test(oldText) : code ? !/^(`{3,}|~{3,})/.test(oldText)
    : /<|\[[^\]]+\](?!\()/u.test(oldText))) return false;
  const nextText = oldText.slice(0, change.from - rawFrom) + change.insert +
    oldText.slice(change.to - rawFrom);
  if (!nextText.trim() || nextText !== nextText.trim() || /\r/.test(nextText) ||
      (!code && !table && /<|\[[^\]]+\](?!\()/u.test(nextText))) return false;
  let parsed: ProseNode;
  try { parsed = parser(nextText); } catch { return false; }
  const parsedNode = parsed.firstChild;
  let ordinary = code || table ? parsed.childCount === 1 : true;
  if (!code && !table) parsed.forEach(child => { if (!['paragraph', 'heading'].includes(child.type.name)) ordinary = false; });
  if (!ordinary || !parsedNode || parsedNode.type !== node.type ||
      serializedDocument(parsed, serializer).trim() !== nextText) return false;
  // 局部 parser 看不到前一个块，必须保留原块与前文的空白边界。
  const first = parsedNode.type.create({ ...parsedNode.attrs, micaWhitespace: node.attrs.micaWhitespace },
    parsedNode.content, parsedNode.marks);
  const replacement = parsed.content.replaceChild(0, first);
  const previousDoc = view.state.doc;
  const tr = view.state.tr.replaceWith(block.pos, block.end, replacement)
    .setMeta('mica.source.edit', true);
  view.dispatch(tr);
  rememberSourceTextChange(previousDoc, view.state.doc, canonical,
    canonical.slice(0, mapped.from) + change.insert + canonical.slice(mapped.to),
    { ...mapped, insert: change.insert }, serializer, block);
  return true;
}

// 输入热路径只保存原文；语义投影在显式需要时提交，禁止用空闲计时器再次阻塞下一次输入。
let pendingSourceEdit: { previous: string; markdown: string; offset: number } | null = null;
function handleSourceChange(md: string, editOffset: number, previous: string, change?: SourceTextChange) {
    if (md !== previous) recordNotebookActivity();

    if (sourceView?.hasFocus) outlineFollowCaret = true;
    pendingSourceEdit = { previous: pendingSourceEdit?.previous ?? previous, markdown: md, offset: editOffset };
    if (sourceViewportSession) {
      sourceViewportSession.dirty = true;
      sourceViewportSession.lastEditOffset = editOffset;
    }
    scheduleMarkdownSave(md);
    refreshDocumentTools();

}

function commitPendingSource() {
  if (sourceView) flushSourceComposition(sourceView);
  const pending = pendingSourceEdit;
  if (!pending) return;
  if (pending.previous !== pending.markdown) {
    if (proseView) proseView.dispatch(closeHistory(proseView.state.tr).setMeta('addToHistory', false));
    let from = 0, to = pending.previous.length, end = pending.markdown.length;
    while (from < to && from < end && pending.previous[from] === pending.markdown[from]) from++;
    while (to > from && end > from && pending.previous[to - 1] === pending.markdown[end - 1]) { to--; end--; }
    applySourceCheckpoint(pending.markdown, sourceView?.state.selection.main.head ?? pending.offset,
      pending.previous, { from, to, insert: pending.markdown.slice(from, end) });
  }
  pendingSourceEdit = null;
  if (proseView) proseView.dispatch(closeHistory(proseView.state.tr).setMeta('addToHistory', false));
}

function applySourceCheckpoint(md: string, editOffset: number, previous: string, change?: SourceTextChange) {

  if (sourceMode && sourceViewportSession) {
    sourceViewportSession.dirty = true;
    sourceViewportSession.lastEditOffset = editOffset;
  }
  scheduleMarkdownSave(md);
  if (!editorInstance) return;

  editorInstance.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const parser = ctx.get(parserCtx);
    const serializer = ctx.get(serializerCtx);
    if ((applyPlainSourceChange(view, serializer, previous, change, editOffset))) {

      return;
    }
    if ((applyLocalSourceBlockChange(view, parser, serializer,
      previous, md, change))) {

      return;
    }

    sourceTextAnchor = null;
    let parsed: ProseNode;
    try {
      parsed = (parser(normalizeDetailsMarkdownForParsing(md)))  as ProseNode;
    } catch (error) {
      console.warn('Failed to parse source edit:', error);
      throw error; // 原文仍留在源码缓冲区；失败不能显示旧 PM 正文冒充最新文档。
    }
    if (view.state.doc.eq(parsed)) { computeAndSendStats(md); return; }

    // 仍用完整语法解析保证跨块正确性，但只提交实际差异，保留未变化节点、NodeView 与历史片段。
    // 选区映射必须等 appendTransaction 完成后再基于真实 state 创建。
    const previousDoc = view.state.doc;
    const replaceTr = view.state.tr;
    const start = view.state.doc.content.findDiffStart(parsed.content);
    if (start != null) {
      const end = view.state.doc.content.findDiffEnd(parsed.content)!;
      const overlap = Math.max(0, start - Math.min(end.a, end.b));

      replaceTr.replace(start, end.a + overlap, parsed.slice(start, end.b + overlap));
    }
    replaceTr.setDocAttribute('micaWhitespace', parsed.attrs.micaWhitespace)
      .setMeta('mica.source.edit', true).setMeta('mica.source.full', true);
    (view.dispatch(replaceTr));

    reuseSourceBlockTexts(previousDoc, view.state.doc);
    (reuseCheckpointSerialization(previousDoc, view.state.doc, serializer));
    // 源码检查点不恢复隐藏 PM 光标；切回渲染时统一映射一次。

  });
  computeAndSendStats(md);

}

function runSourceHistory(command: typeof undo): boolean {
  if (!sourceView || !proseView) return true;
  flushSourceComposition(sourceView);
  if (runLocalSourceHistory(sourceView, command === redo)) return true;
  // 本阶段仍有另一方向的本地历史时，不越过阶段边界混用 PM 的撤销/重做。
  if (hasLocalSourceHistory(sourceView)) return true;
  commitPendingSource();
  const before = getSourceDoc(sourceView);
  const beforeOffset = sourceView.state.selection.main.head;
  if (!command(proseView.state, proseView.dispatch)) return true;

  let markdown = before;
  editorInstance?.action((ctx) => {
    markdown = ctx.get(serializerCtx)(proseView!.state.doc);
  });
  const offset = mapOffsetToNormalizedMarkdown(before, markdown, beforeOffset);
  // 最小内容差异与光标恢复合并为一笔 CM 事务，避免整篇重建产生滚动跳跃。
  setSourceDoc(sourceView, markdown, offset);
  computeAndSendStats(markdown);
  scheduleMarkdownSave(captureDocumentSession().body);
  return true;
}

// Apply editor appearance + auto-save settings pushed from the host (editor.config).
// Font/size/width are CSS variables read by editor.css; the debounce is plain state.
export interface EditorConfig {
  autoSelectionMenu?: boolean;
  fontFamily?: string;
  fontSize?: number;   // px
  lineWidth?: number;  // px (writing-canvas max-width)
  autoSaveMs?: number;
  showLineNumbers?: boolean; // 代码块行号
  sourceLineNumberMode?: SourceLineNumberMode; // 源码行号，与代码块开关独立
  firstLineIndent?: boolean; // 段落首行缩进 2 字符
  imageDeleteConfirm?: boolean; // 删除图片是否二次确认（红框提醒）
  galleryDeleteConfirm?: boolean;
  blockDeleteConfirm?: {
    codeBlock?: boolean;
    mathBlock?: boolean;
    table?: boolean;
    htmlBlock?: boolean;
    detailsBlock?: boolean;
    horizontalRule?: boolean;
  };
}

export function setEditorConfig(cfg: EditorConfig) {
  if (typeof cfg.autoSelectionMenu === 'boolean') setAutomaticSelectionMenu(cfg.autoSelectionMenu);
  const root = document.documentElement;
  const fontSize = typeof cfg.fontSize === 'number' ? `${cfg.fontSize}px` : null;
  const lineWidth = typeof cfg.lineWidth === 'number' ? `${cfg.lineWidth}px` : null;
  if ((cfg.fontFamily && root.style.getPropertyValue('--mica-font-body') !== cfg.fontFamily) ||
      (fontSize && root.style.getPropertyValue('--mica-font-size') !== fontSize) ||
      (lineWidth && root.style.getPropertyValue('--mica-editor-width') !== lineWidth) ||
      (typeof cfg.firstLineIndent === 'boolean' &&
        document.body.classList.contains('first-line-indent') !== cfg.firstLineIndent)) {
    window.dispatchEvent(new Event('mica:block-window-disable'));
  }
  if (cfg.fontFamily) root.style.setProperty('--mica-font-body', cfg.fontFamily);
  if (typeof cfg.fontSize === 'number') root.style.setProperty('--mica-font-size', `${cfg.fontSize}px`);
  if (typeof cfg.lineWidth === 'number') root.style.setProperty('--mica-editor-width', `${cfg.lineWidth}px`);
  if (typeof cfg.autoSaveMs === 'number' && cfg.autoSaveMs >= 0) debounceMs = cfg.autoSaveMs;
  // 首行缩进：纯 CSS（body 上挂类，editor.css 给段落 text-indent），无需重建编辑器。
  if (typeof cfg.firstLineIndent === 'boolean') document.body.classList.toggle('first-line-indent', cfg.firstLineIndent);
  // 单图/图册整体的删除确认由 blockBoundary 读取，组内子图仍读取 galleryDeleteConfirm。
  if (typeof cfg.imageDeleteConfirm === 'boolean') imageDeleteConfirm = cfg.imageDeleteConfirm;
  if (typeof cfg.galleryDeleteConfirm === 'boolean') galleryDeleteConfirm = cfg.galleryDeleteConfirm;
  if (cfg.blockDeleteConfirm) {
    const names: string[] = [];
    if (imageDeleteConfirm) names.push('image');
    if (galleryDeleteConfirm) names.push('imageGroup');
    if (cfg.blockDeleteConfirm.codeBlock !== false) names.push('code_block');
    if (cfg.blockDeleteConfirm.mathBlock !== false) names.push('math_block');
    if (cfg.blockDeleteConfirm.table !== false) names.push('table');
    if (cfg.blockDeleteConfirm.htmlBlock !== false) names.push('mica_html_block');
    if (cfg.blockDeleteConfirm.detailsBlock !== false) names.push('mica_details');
    if (cfg.blockDeleteConfirm.horizontalRule !== false) names.push('hr');
    setBlockDeleteConfirmTypes(names);
  }
  if ((cfg.sourceLineNumberMode === 'sparse' || cfg.sourceLineNumberMode === 'all') &&
      cfg.sourceLineNumberMode !== sourceLineNumberMode) {
    sourceLineNumberMode = cfg.sourceLineNumberMode;
    if (sourceView) setSourceLineNumberMode(sourceView, sourceLineNumberMode);
  }
  // 行号开关变了：CodeMirror 实例不随配置热重建，故重建编辑器（用当前文档）让代码块按新设置重渲染。
  if (typeof cfg.showLineNumbers === 'boolean' && cfg.showLineNumbers !== showLineNumbers) {
    showLineNumbers = cfg.showLineNumbers;
    if (editorInstance && !sourceMode) {
      const md = editorInstance.action(getMarkdown());
      void rebuildWysiwyg(md);
    }
  }
}

// 缩放（CSS zoom）变化后重新摆放 reorder 把手：把手在 zoom 外的浮层上，锚点随 zoom 变须重算。由 main.ts applyZoom 调。
export function repositionTableToolbar() {
  tableToolbar?.reposition();
  refreshBlockBoundaryVisuals();
}

export function isSourceMode() {
  return sourceMode;
}

// Switch between WYSIWYG and raw-markdown source editing. Driven by the host
// (which owns the menu checkbox), so this just makes the view match `enabled`.
// 整篇文档的滚动容器（与 main.ts 一致）：源码 CodeMirror 与 WYSIWYG 一样不自带内部滚动、
// 统一由页面(body)滚动，故两模式共用这一个滚动容器。
// ===== 两模式光标与视口同步 =====
// 选区书签只负责编辑位置；视口书签记录“视口顶边对应的源码偏移 + 它的屏幕 Y”。二者分离后，
// 图册/表格等大块在源码与渲染模式高度差很多时，也不会拿光标 Y 或滚动比例硬套整页。
const CURSOR_SENTINEL = ''; // 私有区单字符：几乎不会出现在正文、也不易破坏 markdown 标记

/**
 * 临时插入哨兵可能改变空段落、列表续行等节点的 Markdown 排版。哨兵删除后的临时文本
 * 若与干净序列化结果不同，就按共同前后缀把临时位置压回干净文本的差异区，而不是把
 * 临时绝对下标误用到下一列表项。普通文本中两份结果相同，直接保持原偏移。
 */
function mapTemporaryMarkerOffset(marked: string, clean: string, markerOffset: number): number {
  const withoutMarker = marked.slice(0, markerOffset) + marked.slice(markerOffset + CURSOR_SENTINEL.length);
  if (withoutMarker === clean) return Math.max(0, Math.min(markerOffset, clean.length));

  let prefix = 0;
  while (
    prefix < withoutMarker.length &&
    prefix < clean.length &&
    withoutMarker[prefix] === clean[prefix]
  ) prefix++;

  let suffix = 0;
  while (
    suffix < withoutMarker.length - prefix &&
    suffix < clean.length - prefix &&
    withoutMarker[withoutMarker.length - 1 - suffix] === clean[clean.length - 1 - suffix]
  ) suffix++;

  if (markerOffset <= prefix) return markerOffset;
  if (markerOffset >= withoutMarker.length - suffix) {
    return clean.length - (withoutMarker.length - markerOffset);
  }

  const temporaryMiddle = Math.max(1, withoutMarker.length - prefix - suffix);
  const cleanMiddle = Math.max(0, clean.length - prefix - suffix);
  const ratio = (markerOffset - prefix) / temporaryMiddle;
  return prefix + Math.round(ratio * cleanMiddle);
}

function sourceOffsetForProsePosition(
  state: EditorState,
  serializer: (doc: ProseNode) => string,
  pos: number,
  localOnly = false,
): { offset: number; prosePos: number } | null {
  if (!localOnly) {
    const block = blockAtProse(state.doc, serializer, pos);
    if (block && pos === block.pos) return { offset: block.from, prosePos: pos };
    if (block && pos === block.end) return { offset: block.to, prosePos: pos };
    if (block && block.state.doc.content.size < state.doc.content.size) {
      const local = sourceOffsetForProsePosition(block.state, serializer, pos - block.pos, true);
      if (local) return { offset: block.from + local.offset - block.leading, prosePos: block.pos + local.prosePos };
    }
  }
  const clean = (serializedDocument(state.doc, serializer)) ;
  const bounded = Math.max(0, Math.min(pos, state.doc.content.size));
  const positions: number[] = [bounded];
  for (const bias of [1, -1] as const) {
    try {
      const found = Selection.findFrom(state.doc.resolve(bounded), bias, true);
      if (found) positions.push(found.head);
    } catch { /* 尝试下一个候选 */ }
  }
  for (const prosePos of [...new Set(positions)]) {
    try {
      const marked = (serializer(state.tr.insertText(CURSOR_SENTINEL, prosePos).doc)) ;
      const offset = marked.indexOf(CURSOR_SENTINEL);
      if (offset >= 0) return {
        offset: mapTemporaryMarkerOffset(marked, clean, offset),
        prosePos,
      };
    } catch { /* 原子边界不可插文本时尝试相邻文本位 */ }
  }
  return null;
}

function sourceOffsetForBlockEdge(
  state: EditorState,
  serializer: (doc: ProseNode) => string,
  selection: BlockEdgeSelection,
): { offset: number; prosePos: number } | null {
  // 顶层语义块边缘已有逐字验证的源码边界，无需向整篇插入临时标记。
  const blocks = sourceBlocks(state.doc, serializer);
  const block = blocks?.find(item => selection.side < 0
    ? item.pos === selection.head : item.end === selection.head);
  if (block) return { offset: selection.side < 0 ? block.from : block.to, prosePos: selection.head };
  const paragraph = state.schema.nodes.paragraph;
  if (!paragraph) return null;
  try {
    const clean = (serializedDocument(state.doc, serializer)) ;
    const marker = paragraph.create(null, state.schema.text(CURSOR_SENTINEL));
    const marked = (serializer(state.tr.insert(selection.head, marker).doc)) ;
    const offset = marked.indexOf(CURSOR_SENTINEL);
    if (offset < 0) return null;
    let edgeOffset = mapTemporaryMarkerOffset(marked, clean, offset);
    // 块边缘是“块代码本身”的边缘，不是 Markdown 为相邻块插入的空行或下一列表项。
    // 块前跳过分隔空白到首个源码字符；块后反向越过分隔空白，停在末个源码字符之后。
    if (selection.side < 0) {
      while (edgeOffset < clean.length && /\s/.test(clean[edgeOffset])) edgeOffset++;
    } else {
      while (edgeOffset > 0 && /\s/.test(clean[edgeOffset - 1])) edgeOffset--;
    }
    return { offset: edgeOffset, prosePos: selection.head };
  } catch {
    return null;
  }
}

// WYSIWYG → Markdown：只采集光标书签，不采集视口位置。
function serializeWithCursor(): { md: string; offset: number; ok: boolean } {

  const result = { md: '', offset: 0, ok: false };
  if (!editorInstance) return result;
  editorInstance.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const serializer = ctx.get(serializerCtx);
    const knownBody = view.state.doc === lastSnapshotDoc
      ? lastSnapshotBody
      : originalSessionDoc && view.state.doc.eq(originalSessionDoc)
        ? originalSessionBody
        : null;
    if (view.state.doc.content.size >= 100_000 && knownBody != null) {
      // 直接复用会话正文，光标仍用逐块验证的映射。PM 节点长度和 Markdown 长度
      // 不成比例，按全文比例猜偏移会让源码光标落到别的章节，后续编辑也会写错位置。
      result.md = knownBody;
      const selection = view.state.selection;
      const cursor = selection instanceof BlockEdgeSelection
        ? sourceOffsetForBlockEdge(view.state, serializer, selection)
        : sourceOffsetForProsePosition(view.state, serializer, selection.head);
      if (cursor) {
        const normalized = serializedDocument(view.state.doc, serializer);
        result.offset = normalized === knownBody
          ? cursor.offset : mapSourceOffset(normalized, knownBody, cursor.offset);
        result.ok = true;
        return;
      }
    }
    const blockEdge = view.state.selection instanceof BlockEdgeSelection
      ? view.state.selection
      : null;
    if (blockEdge) {
      result.md = (serializedDocument(view.state.doc, serializer)) ;
      const cursor = sourceOffsetForBlockEdge(view.state, serializer, blockEdge);
      if (cursor) {
        result.offset = cursor.offset;
        result.ok = true;
      }
      if (result.ok) return;
    }
    const mathCursor = getActiveMathBlockCursor(view);
    if (mathCursor) {
      const node = view.state.doc.nodeAt(mathCursor.pos);
      if (node?.type.name === 'math_block') {
        const value = mathCursor.value;
        const offset = Math.max(0, Math.min(mathCursor.offset, value.length));
        const cleanDoc = view.state.tr.setNodeMarkup(mathCursor.pos, undefined, {
          ...node.attrs,
          value,
        }).doc;
        const markedDoc = view.state.tr.setNodeMarkup(mathCursor.pos, undefined, {
          ...node.attrs,
          value: `${value.slice(0, offset)}${CURSOR_SENTINEL}${value.slice(offset)}`,
        }).doc;
        result.md = (serializer(cleanDoc)) ;
        const sourceOffset = (serializer(markedDoc)) .indexOf(CURSOR_SENTINEL);
        if (sourceOffset >= 0) {
          result.offset = sourceOffset;
          result.ok = true;
        }
        return;
      }
    }
    result.md = (serializedDocument(view.state.doc, serializer)) ; // 干净 md（不含哨兵）
    const cursor = sourceOffsetForProsePosition(view.state, serializer, view.state.selection.head);
    if (cursor) { result.offset = cursor.offset; result.ok = true; }
  });
  return result;

}

function rectFromCoordinates(coords: { left: number; right: number; top: number; bottom: number } | null): DOMRect | null {
  if (!coords) return null;
  return new DOMRect(
    coords.left,
    coords.top,
    Math.max(1, coords.right - coords.left),
    Math.max(1, coords.bottom - coords.top),
  );
}

/** 阅读锚点放在视口上部，而不是光标或容易被半行裁切影响的最顶部。 */
function viewportFocusY(): number {
  const edge = 12;
  return Math.max(edge + 1, Math.min(window.innerHeight - edge - 1, window.innerHeight * 0.3));
}

// 两种模式的行高和块高不同。切换时取视口上缘附近的内容，避免以 30% 阅读线
// 对齐后，把源码顶部标题挤到渲染视口之外。
function modeSwitchFocusY(): number {
  return Math.max(24, Math.min(96, window.innerHeight * 0.12));
}

function pointRectAtY(rect: DOMRect, y: number): DOMRect {
  return new DOMRect(rect.left, y, Math.max(1, rect.width), 1);
}

function topLevelNodePosAt(view: ProseEditorView, element: Element, fallbackPos: number): number | null {
  let pos = fallbackPos;
  try { pos = view.posAtDOM(element, 0, -1); } catch { /* 使用命中位置 */ }
  const bounded = Math.max(0, Math.min(pos, view.state.doc.content.size));
  try {
    const $pos = view.state.doc.resolve(bounded);
    if ($pos.depth > 0) return $pos.before(1);
    if ($pos.nodeAfter) return bounded;
    if ($pos.nodeBefore) return bounded - $pos.nodeBefore.nodeSize;
  } catch { /* 无顶层节点 */ }
  return null;
}

function proseSelectionRect(view: ProseEditorView, selection: Selection, alignTopLevel: boolean): DOMRect | null {
  if (selection instanceof BlockEdgeSelection) return blockEdgeAnchorRect(view, selection);
  if (selection instanceof NodeSelection) {
    const dom = view.nodeDOM(selection.from);
    if (dom instanceof HTMLElement) return dom.getBoundingClientRect();
  }
  // 普通文本锚点保留到具体软换行位置；NodeSelection/gap 边界（图册、表格等）才按整个顶层块对齐。
  if (alignTopLevel && !(selection instanceof TextSelection) && selection.$head.depth > 0) {
    try {
      const pos = selection.$head.before(1);
      const dom = view.nodeDOM(pos);
      if (dom instanceof HTMLElement) return dom.getBoundingClientRect();
    } catch { /* 退回精确选区坐标 */ }
  }
  try { return rectFromCoordinates(view.coordsAtPos(selection.head, 1)); } catch { return null; }
}

function captureProseViewport(
  view: ProseEditorView,
  serializer: (doc: ProseNode) => string,
  knownMarkdown?: string,
  focusY = viewportFocusY(),
): ViewportBookmark | null {

  const edge = 12;
  const viewportBottom = window.innerHeight - edge;
  const lineHeight = Number.parseFloat(getComputedStyle(view.dom).lineHeight) || 27;

  // 模式切换始终跟随用户正在看的视口；光标书签由另一条路径独立恢复，绝不能抢视口。
  if (view.state.doc.content.size >= 100_000 && knownMarkdown != null) {
    // 长文档用坐标直接命中视口，不量全部顶层 DOM。源码偏移必须通过已验证的
    // 顶层块索引映射；PM 位置与 Markdown 字节比例不同，按比例会跨过数个章节。
    const rect = view.dom.getBoundingClientRect();
    const left = Math.max(rect.left + 2, Math.min(rect.right - 2, window.innerWidth / 2));
    const hit = view.posAtCoords({ left, top: focusY });
    const pos = hit?.pos ?? view.state.selection.head;
    const cursor = sourceOffsetForProsePosition(view.state, serializer, pos);
    if (!cursor) return null;
    const normalized = serializedDocument(view.state.doc, serializer);
    const offset = normalized === knownMarkdown
      ? cursor.offset : mapSourceOffset(normalized, knownMarkdown, cursor.offset);
    const cursorRect = rectFromCoordinates(view.coordsAtPos(cursor.prosePos, 1));
    const $pos = view.state.doc.resolve(Math.max(0, Math.min(pos, view.state.doc.content.size)));
    if ($pos.depth > 0) {
      const topLevelPos = $pos.before(1);
      const topNode = view.state.doc.nodeAt(topLevelPos);
      const atomicMedia = topNode?.type.name === 'imageGroup' ||
        topNode?.type.name === 'math_block' || topNode?.type.name === 'code_block' ||
        topNode?.type.name === 'mica_html_block' || topNode?.type.name === 'mica_html_table' ||
        topNode?.firstChild?.type.name === 'image';
      const dom = view.nodeDOM(topLevelPos);
      if (atomicMedia && dom instanceof HTMLElement) {
        const blockRect = dom.getBoundingClientRect();
        if (blockRect.height > lineHeight * 2) return {
          offset,
          top: focusY,
          prosePos: topLevelPos,
          blockProgress: Math.max(0, Math.min(1, (focusY - blockRect.top) / blockRect.height)),
        };
      }
    }
    return { offset, top: cursorRect?.top ?? focusY, prosePos: cursor.prosePos };
  }
  const candidates = Array.from(view.dom.children)
    .map((element) => ({ element, rect: element.getBoundingClientRect() }))
    .filter(({ rect }) => rect.bottom > edge && rect.top < viewportBottom)
    .sort((a, b) => {
      const distance = (rect: DOMRect) => focusY < rect.top ? rect.top - focusY
        : focusY > rect.bottom ? focusY - rect.bottom : 0;
      return distance(a.rect) - distance(b.rect);
    });

  for (const { element, rect } of candidates) {
    try {
      const targetY = Math.max(rect.top + 1, Math.min(focusY, rect.bottom - 1));
      const hit = view.posAtCoords({
        left: Math.min(rect.right - 1, Math.max(rect.left + Math.min(24, Math.max(2, rect.width / 4)), 1)),
        top: targetY,
      });
      const pos = hit?.pos ?? view.posAtDOM(element, 0, -1);
      const cursor = sourceOffsetForProsePosition(view.state, serializer, pos);
      const cursorRect = cursor ? rectFromCoordinates(view.coordsAtPos(cursor.prosePos, 1)) : null;
      // 普通长段落保留关注线穿过的具体软换行，而不是回到段落开头。
      if (cursor && cursorRect && Math.abs(cursorRect.top - targetY) <= lineHeight * 2) {
        return { offset: cursor.offset, top: cursorRect.top, prosePos: cursor.prosePos };
      }

      // 图片、图册等原子块没有内部字符坐标：记住顶层 PM 位置和块内进度。源码没有改动时
      // 再切回来可直接恢复到同一张大图的同一高度，不经过第二次近似映射。
      const topLevelPos = topLevelNodePosAt(view, element, pos);
      if (topLevelPos != null && rect.height > 1) {
        const edgeSelection = createBlockEdgeSelection(view.state.doc, topLevelPos, -1);
        const blockCursor = edgeSelection
          ? sourceOffsetForBlockEdge(view.state, serializer, edgeSelection)
          : sourceOffsetForProsePosition(view.state, serializer, topLevelPos);
        if (blockCursor) return {
          offset: blockCursor.offset,
          top: targetY,
          prosePos: topLevelPos,
          blockProgress: Math.max(0, Math.min(1, (targetY - rect.top) / rect.height)),
        };
      }

      if (cursor) return { offset: cursor.offset, top: targetY };
    } catch { /* 尝试下一块可见内容 */ }
  }
  return null;

}

function captureSourceViewport(preferredEditOffset: number | null = null,
  focusY = viewportFocusY()): ViewportBookmark | null {

  if (!sourceView || !sourceEl) return null;
  const edge = 12;
  const viewportBottom = window.innerHeight - edge;

  // 源码刚被修改时，“我刚写的内容”比阅读关注线更符合切回预览后的查看意图。
  // 只有编辑点仍在当前屏幕内才提升优先级；用户已经把它滚走后仍按当前视口定位。
  if (preferredEditOffset != null) {
    const bounded = Math.max(0, Math.min(preferredEditOffset, sourceView.state.doc.length));
    const rect = sourceRectAtOffset(sourceView, bounded);
    if (rect && rect.bottom > edge && rect.top < viewportBottom) {
      return { offset: bounded, top: rect.top };
    }
  }

  // 与 WYSIWYG 使用同一关注线；源码光标仅恢复选区，不参与视口决策。
  const candidates = Array.from(sourceEl.querySelectorAll('.cm-line'))
    .map((element) => ({ element, rect: element.getBoundingClientRect() }))
    .filter(({ rect }) => rect.bottom > edge && rect.top < viewportBottom)
    .sort((a, b) => {
      const distance = (rect: DOMRect) => focusY < rect.top ? rect.top - focusY
        : focusY > rect.bottom ? focusY - rect.bottom : 0;
      return distance(a.rect) - distance(b.rect);
    });

  for (const { element, rect } of candidates) {
    try {
      const targetY = Math.max(rect.top + 1, Math.min(focusY, rect.bottom - 1));
      const offset = sourceView.posAtCoords({ x: rect.left + Math.min(24, Math.max(2, rect.width / 4)), y: targetY }, false)
        ?? sourceView.posAtDOM(element, 0);
      const coords = sourceView.coordsAtPos(offset);
      return { offset, top: coords?.top ?? targetY };
    } catch { /* 尝试下一行 */ }
  }
  return null;

}

// 标签和重启恢复只保存文档位置，不保存窗口像素坐标。缩放或窗口尺寸变化后，
// 旧 scrollTop 对应的章节已不同；PM 位置与块内进度仍指向同一阅读内容。
export interface ReadingPosition {
  mode: 'prose' | 'source';
  pos: number;
  size: number;
  top: number;
  blockPos?: number;
  blockProgress?: number;
}

export function activeReadingMode(): 'prose' | 'source' {
  return sourceMode ? 'source' : 'prose';
}

// CSS zoom 会改变页面 scrollTop，但没有改变阅读内容。保留进入源码前的语义锚点；
// 若缩放前已发生未被 pointer/wheel 捕获的滚动条拖动，仍标记为真实视口变化。
export function noteSourceZoomRestored(beforeScrollTop: number): void {
  if (!sourceMode || !sourceViewportSession) return;
  if (sourceViewportSession.sourceScrollTop != null &&
      Math.abs(beforeScrollTop - sourceViewportSession.sourceScrollTop) > 2)
    sourceViewportSession.dirty = true;
  sourceViewportSession.sourceScrollTop = pageScroller().scrollTop;
}

/** CSS zoom/宽度变化后，先让 CodeMirror 更新虚拟行几何，再读取源码阅读锚点。 */
export function afterSourceLayout(callback: () => void): void {
  if (sourceMode && sourceView) {
    sourceView.requestMeasure({ read: () => null, write: callback });
  } else {
    callback();
  }
}

export function captureReadingPosition(focusY = viewportFocusY()): ReadingPosition | null {
  if (sourceMode && sourceView) {
    const rect = sourceView.contentDOM.getBoundingClientRect();
    const pos = sourceView.posAtCoords({ x: Math.max(rect.left + 4, window.innerWidth / 2), y: focusY }, false);
    if (pos == null) return null;
    const coords = sourceRectAtOffset(sourceView, pos);
    if (!coords) return null;
    return { mode: 'source', pos, size: sourceView.state.doc.length, top: coords.top };
  }
  if (!proseView || !wysiwygEl || wysiwygEl.style.display === 'none') return null;
  const rect = proseView.dom.getBoundingClientRect();
  const hit = proseView.posAtCoords({ left: Math.max(rect.left + 4, Math.min(rect.right - 4, window.innerWidth / 2)), top: focusY });
  if (!hit) return null;
  const pos = hit.pos;
  const position: ReadingPosition = { mode: 'prose', pos, size: proseView.state.doc.content.size, top: focusY };
  const $pos = proseView.state.doc.resolve(pos);
  if ($pos.depth > 0) {
    const blockPos = $pos.before(1);
    const topNode = proseView.state.doc.nodeAt(blockPos);
    const dom = proseView.nodeDOM(blockPos);
    if (dom instanceof HTMLElement) {
      const block = dom.getBoundingClientRect();
      // 列表和长段落必须使用精确字符坐标；块内比例只适用于不可拆分的媒体盒。
      const atomicMedia = topNode?.type.name === 'imageGroup' ||
        topNode?.type.name === 'math_block' || topNode?.type.name === 'code_block' ||
        topNode?.type.name === 'mica_html_block' || topNode?.type.name === 'mica_html_table' ||
        topNode?.firstChild?.type.name === 'image';
      if (atomicMedia && block.height > 48) {
        position.blockPos = blockPos;
        position.blockProgress = Math.max(0, Math.min(1, (focusY - block.top) / block.height));
      }
    }
  }
  // 命中线只负责选字符。恢复读的是字符行顶，必须保存同一个几何量；
  // 把 focusY 当行顶会让每次缩放/重启都凭空移动半行到一行。
  const actual = readingPositionRect(position);
  if (!actual) return null;
  position.top = actual.top;
  return position;
}

function readingPositionRect(position: ReadingPosition): DOMRect | null {
  if (position.mode === 'source' && sourceMode && sourceView) {
    const offset = Math.max(0, Math.min(position.pos, sourceView.state.doc.length));
    return sourceRectAtOffset(sourceView, offset);
  }
  if (position.mode !== 'prose' || sourceMode || !proseView) return null;
  const view = proseView;
  if (position.blockPos != null && position.blockProgress != null) {
    const dom = view.nodeDOM(Math.max(0, Math.min(position.blockPos, view.state.doc.content.size)));
    if (dom instanceof HTMLElement) {
      const rect = dom.getBoundingClientRect();
      return pointRectAtY(rect, rect.top + rect.height * position.blockProgress);
    }
  }
  try {
    return rectFromCoordinates(view.coordsAtPos(Math.max(0, Math.min(position.pos, view.state.doc.content.size)), 1));
  } catch { return null; }
}

/** 窗口宽度连续变化时每帧只读一次固定文档位置的几何；调用方负责合并滚动写入。 */
export function readingPositionDelta(position: ReadingPosition): number | null {
  const rect = readingPositionRect(position);
  return rect ? rect.top - position.top : null;
}

/** 几何提交期间保留真正的阅读块，避免按临时 scrollTop 把锚点变成空壳。 */
export function pinReadingPosition(position: ReadingPosition | null): () => void {
  return position?.mode === 'prose' && !sourceMode && proseView
    ? pinWindowedPosition(proseView, Math.max(0, Math.min(
      position.blockPos ?? position.pos, proseView.state.doc.content.size))) : () => {};
}

export function restoreReadingPosition(position: ReadingPosition, onComplete?: (settled: boolean) => void): void {
  if (position.mode === 'source' && sourceMode && sourceView) {
    restoreViewportBookmark({ offset: position.pos, top: position.top }, () => readingPositionRect(position),
      settled => onComplete?.(settled), sourceEl);
    return;
  }
  if (position.mode === 'prose' && !sourceMode && proseView) {
    const release = pinReadingPosition(position);
    restoreViewportBookmark({ offset: 0, top: position.top }, () => readingPositionRect(position),
      settled => { release(); onComplete?.(settled); }, wysiwygEl);
    return;
  }
  onComplete?.(false);
}

function proseViewportBookmarkRect(
  view: ProseEditorView,
  selection: Selection | null,
  bookmark: ViewportBookmark,
): DOMRect | null {
  if (bookmark.prosePos != null && bookmark.blockProgress != null) {
    try {
      const dom = view.nodeDOM(Math.max(0, Math.min(bookmark.prosePos, view.state.doc.content.size)));
      if (dom instanceof HTMLElement) {
        const rect = dom.getBoundingClientRect();
        const y = rect.top + rect.height * Math.max(0, Math.min(1, bookmark.blockProgress));
        return pointRectAtY(rect, y);
      }
    } catch { /* 源码改变或节点消失后回退到语义偏移 */ }
  }
  return selection ? proseSelectionRect(view, selection, false) : null;
}

function sourceRectAtOffset(view: CmEditorView, offset: number): DOMRect | null {
  const bounded = Math.max(0, Math.min(offset, view.state.doc.length));
  try {
    const coords = rectFromCoordinates(view.coordsAtPos(bounded));
    if (coords) return coords;
  } catch { /* 虚拟视口外的位置改用行块几何 */ }
  try {
    const block = view.lineBlockAt(bounded);
    // lineBlockAt 的 top/height 已经是 CodeMirror 的屏幕像素坐标系（内部测量时已计入
    // scaleY）；这里只加 documentTop。再次乘 scaleY 会在 150% 时放大成 225%。
    const top = view.documentTop + block.top;
    return new DOMRect(0, top, 1, Math.max(1, block.height));
  } catch {
    return null;
  }
}

interface TextLineInfo {
  text: string;
  start: number;
}

function textLines(value: string): TextLineInfo[] {
  const lines: TextLineInfo[] = [];
  let start = 0;
  for (let i = 0; i <= value.length; i++) {
    if (i !== value.length && value.charCodeAt(i) !== 10) continue;
    const raw = value.slice(start, i);
    lines.push({ text: raw.endsWith('\r') ? raw.slice(0, -1) : raw, start });
    start = i + 1;
  }
  return lines;
}

function lineSignature(line: string): string {
  return line.trimEnd().replace(/^(\s*)[-+*](\s+(?:\[[ xX]\]\s+)?)/, '$1•$2');
}

// 使用单调差异映射，避免复制出的重复段落被按相似度误认成当前位置。
function mapOffsetToNormalizedMarkdown(source: string, normalized: string, offset: number): number {
  return (mapSourceOffset(source, normalized, offset));
}

interface SourceSelectionProbe {
  selection: Selection;
  offset: number;
}

const MATH_RANGE_START = 'MICA_MATH_CURSOR_RANGE_START_6E6905';
const MATH_RANGE_END = 'MICA_MATH_CURSOR_RANGE_END_6E6905';

interface MathBlockSourceCursor {
  pos: number;
  offset: number;
}

// 公式范围一次性批量标记并序列化，禁止逐公式重复序列化整篇文章。
const mathSourceRanges = new RecentCache<ProseNode, Array<{ pos: number; from: number; to: number }>>(8);
function mathBlockCursorFromSourceOffset(
  state: EditorState,
  serializer: (doc: ProseNode) => string,
  sourceOffset: number,
): MathBlockSourceCursor | null {

    const block = blockAtSource(state.doc, serializer, sourceOffset);
    const localState = block?.state ?? state;
    const target = block ? sourceOffset - block.from + block.leading : sourceOffset;
    const doc = localState.doc;
    let ranges = mathSourceRanges.get(doc);
    if (!ranges) {
      ranges = [];
      const nodes: Array<{ pos: number; value: string }> = [];
      doc.descendants((node, pos) => {
        if (node.type.name === 'math_block') nodes.push({ pos, value: String(node.attrs.value ?? '') });
      });
      if (nodes.length) {
        const clean = serializedDocument(doc, serializer);
        let prefix = MATH_RANGE_START;
        while (clean.includes(prefix)) prefix += 'X';
        const tr = localState.tr;
        nodes.forEach(({ pos, value }, index) => {
          tr.setNodeMarkup(pos, undefined, { ...doc.nodeAt(pos)!.attrs,
            value: `${prefix}${index}S${MATH_RANGE_END}${value}${prefix}${index}E${MATH_RANGE_END}` });
        });

        const marked = serializer(tr.doc);
        const pattern = new RegExp(`${prefix}(\\d+)([SE])${MATH_RANGE_END}`, 'g');
        const starts = new Map<number, number>();
        let removed = 0;
        const restored = marked.replace(pattern, (marker, rawIndex: string, side: string, offset: number) => {
          const index = Number(rawIndex);
          const originalOffset = offset - removed;
          removed += marker.length;
          if (side === 'S') starts.set(index, originalOffset);
          else if (starts.has(index)) ranges!.push({ pos: nodes[index].pos, from: starts.get(index)!, to: originalOffset });
          return '';
        });
        // 标记必须可无损移除；不采用改变了排版的探针坐标。
        if (restored !== clean) ranges = [];
      }
      mathSourceRanges.set(doc, ranges);
    }
    const range = ranges.find(item => target >= item.from && target <= item.to);
    return range ? { pos: (block?.pos ?? 0) + range.pos, offset: target - range.from } : null;

}

// 源码偏移 → PM 选区的反向映射：在“已解析的干净文档”候选位置临时插入哨兵，只序列化、不 dispatch，
// 哨兵在序列化结果中的下标就是该 PM 位置的源码偏移。这样哨兵永远不进入 Markdown 解析器，图册/表格/HTML
// 优先通过已验证的源码块索引缩小范围；无法分段时才回退到全文探针。
// 同一文档的光标与视口映射共享序列化探针，源码输入后的模式切换也可复用。
const sourceProbeCache = new RecentCache<ProseNode, { clean: string; probes: Map<string, SourceSelectionProbe | null> }>(8);
function selectionFromSourceOffset(
  state: EditorState,
  serializer: (doc: ProseNode) => string,
  sourceOffset: number,
  sourceLength: number,
  includeBlockEdges = false,
  localOnly = false,
): Selection {

  if (!localOnly) {
    const block = blockAtSource(state.doc, serializer, sourceOffset);
    if (block && block.state.doc.content.size < state.doc.content.size) {
      const localOffset = sourceOffset - block.from + block.leading;
      return liftSelection(selectionFromSourceOffset(block.state, serializer, localOffset,
        block.text.length, includeBlockEdges, true), state.doc, block.pos);
    }
  }
  const doc = state.doc;
  let cached = sourceProbeCache.get(doc);
  if (!cached) {
    cached = { clean: (serializedDocument(doc, serializer)) , probes: new RecentCache(128) };
    sourceProbeCache.set(doc, cached);
  }
  const clean = cached.clean;
  const target = Math.max(0, Math.min(sourceOffset, sourceLength));
  const cache = cached.probes;
  const best: { value: SourceSelectionProbe | null } = { value: null };

  const probe = (pos: number, bias: -1 | 1): SourceSelectionProbe | null => {
    const bounded = Math.max(0, Math.min(pos, doc.content.size));
    const found = Selection.findFrom(doc.resolve(bounded), bias, true) ?? Selection.near(doc.resolve(bounded), bias);
    const key = `${found.from}:${found.to}:${found.head}`;
    if (cache.has(key)) return cache.get(key) ?? null;
    try {
      const marked = (serializer(state.tr.insertText(CURSOR_SENTINEL, found.head).doc)) ;
      const offset = marked.indexOf(CURSOR_SENTINEL);
      const result = offset >= 0
        ? { selection: found, offset: mapTemporaryMarkerOffset(marked, clean, offset) }
        : null;
      cache.set(key, result);
      return result;
    } catch {
      cache.set(key, null);
      return null;
    }
  };

  const consider = (candidate: SourceSelectionProbe | null) => {
    if (!candidate) return;
    if (!best.value || Math.abs(candidate.offset - target) < Math.abs(best.value.offset - target)) {
      best.value = candidate;
    }
  };

  let low = 0;
  let high = doc.content.size;
  for (let i = 0; i < 24 && low <= high; i++) {
    const mid = Math.floor((low + high) / 2);
    const forward = probe(mid, 1);
    consider(forward);
    consider(probe(mid, -1));
    if (!forward) break;
    if (forward.offset === target) break;
    if (forward.offset < target) low = mid + 1;
    else high = mid - 1;
  }

  // 二分落点附近补少量候选，覆盖原子节点边界和 Selection.findFrom 的跳跃区间。
  for (const center of [low, high]) {
    for (let delta = -4; delta <= 4; delta++) {
      consider(probe(center + delta, 1));
      consider(probe(center + delta, -1));
    }
  }
  consider(probe(0, 1));
  consider(probe(doc.content.size, -1));

  if (includeBlockEdges) {
    // 普通 Selection.findFrom 无法表达原子块的左右边缘，会把 `</div>` 后的源码光标
    // 吸到下一段/下一列表项。只在模式切换时检查最靠近文本候选的少量语义块，避免
    // 源码每次击键都为全文所有块重复序列化。
    const estimatedPos = best.value?.selection.head
      ?? Math.round((sourceLength > 0 ? target / sourceLength : 0) * doc.content.size);
    const nearbyBlocks: Array<{ pos: number; distance: number }> = [];
    doc.descendants((node, pos) => {
      if (isBoundaryBlock(node)) nearbyBlocks.push({ pos, distance: Math.abs(pos - estimatedPos) });
      return true;
    });
    nearbyBlocks.sort((a, b) => a.distance - b.distance);

    let boundaryBest: SourceSelectionProbe | null = null;
    for (const { pos } of nearbyBlocks.slice(0, 6)) {
      for (const side of [-1, 1] as const) {
        const edge = createBlockEdgeSelection(doc, pos, side);
        if (!edge) continue;
        const mapped = sourceOffsetForBlockEdge(state, serializer, edge);
        if (!mapped) continue;
        const candidate = { selection: edge, offset: mapped.offset };
        if (!boundaryBest || Math.abs(candidate.offset - target) < Math.abs(boundaryBest.offset - target)) {
          boundaryBest = candidate;
        }
      }
    }
    const textDistance = best.value ? Math.abs(best.value.offset - target) : Number.POSITIVE_INFINITY;
    const boundaryDistance = boundaryBest ? Math.abs(boundaryBest.offset - target) : Number.POSITIVE_INFINITY;
    if (boundaryBest && boundaryDistance <= textDistance) return boundaryBest.selection;
  }

  if (best.value) return normalizeSourceMappedSelection(state, best.value.selection);
  const ratio = sourceLength > 0 ? target / sourceLength : 0;
  return Selection.near(doc.resolve(Math.round(ratio * doc.content.size)), 1);

}

// 列表语义块前的空 paragraph 只承载圆点/序号/任务框，不是可见编辑行。源码的列表标记
// 映射到这里时应恢复成同一块前边界；否则程序化 TextSelection 会画在 marker 盒左缘，
// 与用户鼠标点击得到的块边缘光标横向错开。
function normalizeSourceMappedSelection(state: EditorState, selection: Selection): Selection {
  if (
    !(selection instanceof TextSelection) ||
    !selection.empty ||
    selection.$from.parent.type.name !== 'paragraph' ||
    selection.$from.parent.content.size !== 0
  ) return selection;
  const context = listItemContextAt(selection.$from);
  if (!context || context.node.firstChild !== selection.$from.parent || context.node.childCount < 2) {
    return selection;
  }
  const blockPos = context.pos + 1 + context.node.firstChild.nodeSize;
  return createBlockEdgeSelection(state.doc, blockPos, -1) ?? selection;
}

// 显示源码模式：同一文件始终复用 CodeMirror 视图；文档和历史的唯一真相在 ProseMirror。
let sourcePresentationBody = '';
function showSourceView(doc: string) {

  sourcePresentationBody = doc;
  if (!sourceEl) return;
  sourceEl.style.display = 'block';
  if (!sourceView) {
    sourceView = createSourceView(sourceEl, doc, {
      onChange: handleSourceChange,
      onInsert: (view) => editorScrollPolicy.requestSourceComfortScroll(
        () => rectFromCoordinates(view.coordsAtPos(view.state.selection.main.head)),
        () => {
          const value = Number.parseFloat(getComputedStyle(view.contentDOM).lineHeight);
          return Number.isFinite(value) && value > 0 ? value : 27;
        },
        sourceEl,
      ),
      onUndo: () => runSourceHistory(undo),
      onRedo: () => runSourceHistory(redo),
      onCommand: command => { executeCommand(command, true); return true; },
      onCompositionStart,
      onCompositionEnd,
      onSelectionChange: () => {
        if (sourceView?.hasFocus) outlineFollowCaret = true;
        scheduleOutlineTracking();
      },
    }, sourceLineNumberMode);
  } else {
    setSourceDoc(sourceView, doc);
  }
  // 显示后量一次几何（防止此前 display:none 期间测量为 0）。
  sourceView.requestMeasure();
  resetSourceHistory(sourceView);

}

function hideSourceView() {
  if (sourceEl) {
    sourceEl.style.display = 'none';
    sourceEl.style.visibility = '';
  }
}

export function setSourceMode(enabled: boolean) {
  // 源码检查点可能在 WebView 仍忙于解析时就通知 WinUI 重建大纲；先截断旧的侧栏跟随。
  const switching = enabled !== sourceMode && !!rootEl && !!wysiwygEl && !!sourceEl;
  if (switching) window.dispatchEvent(new Event('mica:zoom-cancel-preview'));
  const finishOutline = switching ? beginModeOutlineTransition() : () => {};
  if (!enabled) commitPendingSource();

  refreshDocumentTools();
  if (enabled === sourceMode || !rootEl || !wysiwygEl || !sourceEl) return;
  releaseOutlinePin();
  outlineFollowCaret = false;
  // 快捷键切换时 WebView 仍有焦点，可以无滚动地把焦点交给新编辑器；XAML 开关触发时则保持宿主焦点。
  const retainEditorFocus = document.hasFocus();
  cancelViewportRestore();

  if (enabled) {
    // WYSIWYG -> source：分别采集选区与视口语义锚点。
    const cur = serializeWithCursor();
    const md = cur.md;
    let viewportBookmark: ViewportBookmark | null = null;
    sourceModeBookmark = null;
    if (editorInstance) {
      editorInstance.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        if (cur.ok) {
          sourceModeBookmark = {
            markdown: md,
            offset: cur.offset,
            selection: view.state.selection.toJSON(),
          };
        }
        viewportBookmark = captureProseViewport(view, ctx.get(serializerCtx), md, modeSwitchFocusY());
      });
    }
    sourceViewportSession = viewportBookmark
      ? { bookmark: viewportBookmark, markdown: md, dirty: false, lastEditOffset: null,
          proseScrollTop: pageScroller().scrollTop, sourceScrollTop: null }
      : null;
    // 先采集仍在屏幕上的旧视口，再暂停其余滚动写入者并切换布局。
    editorScrollPolicy.setSuspended(true);
    wysiwygEl.style.display = 'none';
    // 首次打开源码时，CodeMirror 对远处软换行的高度只有估计值。
    // 两次测量和定位完成之前不显示中间视口，避免章节先落到底部再跳到顶部。
    sourceEl.style.visibility = 'hidden';
    refreshBlockBoundaryVisuals();
    showSourceView(md);
    sourceMode = true;
    const off = cur.ok ? Math.min(cur.offset, sourceView!.state.doc.length) : 0;
    if (cur.ok && sourceView) sourceView.dispatch({ selection: { anchor: off } });
    const source = sourceView;
    const revealSource = () => {
      if (!sourceMode || !sourceEl || sourceView !== source) return;
      sourceEl.style.visibility = '';
      // visibility:hidden 的 contenteditable 不可聚焦；必须等最终呈现后交接焦点。
      // 恢复期间焦点已移到宿主时，不重新抢回。禁止浏览器因聚焦再滚到光标。
      if (retainEditorFocus && document.hasFocus()) source?.contentDOM.focus({ preventScroll: true });
    };
    const restoreBookmark = viewportBookmark as ViewportBookmark | null;
    restoreViewportBookmark(
      restoreBookmark,
      () => source && restoreBookmark
        ? sourceRectAtOffset(source, restoreBookmark.offset)
        : null,
      (settled) => {
        if (!settled || !source) {
          if (sourceMode && sourceEl) {
            revealSource();
            editorScrollPolicy.setSuspended(false);
          }
          finishOutline();
          return;
        }
        // 首次定位后 CodeMirror 才渲染目标附近的软换行。等它测出真实行高，
        // 在隐藏状态下按同一语义锚点校正一次，再呈现最终视口。
        source?.requestMeasure({
          read: () => null,
          write: () => {
            if (!sourceMode || !sourceEl) return;
            restoreViewportBookmark(
              restoreBookmark,
              () => source && restoreBookmark ? sourceRectAtOffset(source, restoreBookmark.offset) : null,
              () => {
                if (!sourceMode || !sourceEl) return;
                revealSource();
                source?.requestMeasure();
                if (sourceViewportSession) sourceViewportSession.sourceScrollTop = pageScroller().scrollTop;
                editorScrollPolicy.setSuspended(false);
                finishOutline();
              },
              sourceEl,
            );
          },
        });
      },
      sourceEl,
    );
  } else {
    // source -> WYSIWYG：文档已在源码输入时持续同步，这里只恢复选区和视口。
    captureDocumentSession(); // 同一 PM 文档保留源码原文，纯切换不生成额外磁盘修改。
    const md = sourceView ? getSourceDoc(sourceView) : '';
    // 什么都没看/没改就切回时复用进入源码前的同一语义锚点，阻断
    // “渲染→源码近似一次、源码→渲染再近似一次”的累计漂移。
    const roundTrip = sourceViewportSession;
    const sourceScrolled = roundTrip?.sourceScrollTop != null &&
      Math.abs(pageScroller().scrollTop - roundTrip.sourceScrollTop) > 2;
    const unchangedViewport = !!roundTrip && roundTrip.sourceScrollTop != null &&
      !roundTrip.dirty && !sourceScrolled &&
      roundTrip.markdown === md;
    const viewportBookmark = unchangedViewport
      ? roundTrip!.bookmark
      : captureSourceViewport(roundTrip?.lastEditOffset ?? null, modeSwitchFocusY());
    sourceViewportSession = null;
    let offset: number | null = null;
    if (sourceView) {
      offset = sourceView.state.selection.main.head;
    }
    const bookmarkUnchanged = !!sourceModeBookmark &&
      sourceModeBookmark.markdown === md && sourceModeBookmark.offset === offset;
    const semanticSelection = bookmarkUnchanged ? sourceModeBookmark!.selection : null;
    editorScrollPolicy.setSuspended(true);
    sourceMode = false;
    hideSourceView();
    // 先让渲染视图参与布局，再在不可见状态下完成占位、行内装饰及阅读锚点。
    // 否则首帧会显示旧窗口的装饰，下一帧再把章节标题推离视口。
    // opacity 不妨碍 posAtCoords/elementFromPoint 命中正在准备的真实块。
    wysiwygEl.style.opacity = '0';
    wysiwygEl.style.display = '';
    (window.dispatchEvent(new Event('mica:block-window-check-geometry')));
    restoreWysiwygFromSourceView(md, offset, semanticSelection, viewportBookmark, retainEditorFocus,
      unchangedViewport ? roundTrip!.proseScrollTop : undefined, finishOutline);
  }

}

// 源码→渲染：检查点已经提交，此处恢复坐标和渲染装饰。
function restoreWysiwygFromSourceView(
  markdown: string,
  offset: number | null,
  semanticSelection: ReturnType<Selection['toJSON']> | null,
  viewportBookmark: ViewportBookmark | null,
  retainEditorFocus: boolean,
  exactScrollTop?: number,
  finishOutline?: () => void,
) {
  if (!wysiwygEl || !editorInstance) {
    if (wysiwygEl) wysiwygEl.style.opacity = '';
    editorScrollPolicy.setSuspended(false);
    finishOutline?.();
    return;
  }
  editorInstance.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const serializer = ctx.get(serializerCtx);
    let tr = view.state.tr;
    const normalizedMarkdown = (serializedDocument(view.state.doc, serializer)) ;
    const normalizedOffset = offset == null
      ? null
      : mapOffsetToNormalizedMarkdown(markdown, normalizedMarkdown, offset);
    const normalizedViewportOffset = viewportBookmark == null
      ? null
      : mapOffsetToNormalizedMarkdown(markdown, normalizedMarkdown, viewportBookmark.offset);
    const nextState = view.state;
    const mathCursor = semanticSelection || normalizedOffset == null
      ? null
      : mathBlockCursorFromSourceOffset(nextState, serializer, normalizedOffset);
    let selection: Selection;
    try {
      selection = mathCursor
        ? NodeSelection.create(tr.doc, mathCursor.pos)
        : semanticSelection
        ? Selection.fromJSON(tr.doc, semanticSelection)
        : normalizedOffset == null
          ? Selection.near(tr.doc.resolve(0), 1)
          : selectionFromSourceOffset(nextState, serializer, normalizedOffset, normalizedMarkdown.length, true);
    } catch {
      selection = mathCursor
        ? NodeSelection.create(tr.doc, mathCursor.pos)
        : normalizedOffset == null
        ? Selection.near(tr.doc.resolve(0), 1)
        : selectionFromSourceOffset(nextState, serializer, normalizedOffset, normalizedMarkdown.length, true);
    }
    selection = normalizeSourceMappedSelection(nextState, selection);
    if (mathCursor) {
      requestMathBlockCursorRestore(view, mathCursor.pos, mathCursor.offset);
    }
    tr = tr.setSelection(selection);
    (view.dispatch(tr.setMeta(inlineSourceRefreshMeta(tr.doc), true).setMeta('addToHistory', false)));
    if (retainEditorFocus && !mathCursor) view.dom.focus({ preventScroll: true });
    const anchorSelection = normalizedViewportOffset == null
      ? null
      : viewportBookmark?.prosePos != null
        ? Selection.near(view.state.doc.resolve(viewportBookmark.prosePos))
      : selectionFromSourceOffset(view.state, serializer, normalizedViewportOffset, normalizedMarkdown.length, true);
    const releaseAnchor = exactScrollTop == null
      ? (pinWindowedPosition(view, anchorSelection?.head ?? null))
      : () => {};
    restoreViewportBookmark(
      viewportBookmark,
      () => viewportBookmark ? proseViewportBookmarkRect(view, anchorSelection, viewportBookmark) : null,
      (settled) => {
        if (!sourceMode && (settled || !viewportBookmark)) {
          const page = pageScroller() as HTMLElement;
          const previousOverflowAnchor = page.style.overflowAnchor;
          page.style.overflowAnchor = 'none';
          const finishGeometry = beginViewportGeometry();
          try {
            window.dispatchEvent(new Event('mica:inline-source-viewport-before-reveal'));
            window.dispatchEvent(new Event('mica:block-window-refresh-before-reveal'));
            const rect = viewportBookmark
              ? proseViewportBookmarkRect(view, anchorSelection, viewportBookmark) : null;
            if (rect && viewportBookmark) {
              const delta = rect.top - viewportBookmark.top;
              if (Math.abs(delta) >= 0.75) {

                page.scrollTop += delta;
              }
            }
          } finally {
            finishGeometry();
            page.style.overflowAnchor = previousOverflowAnchor;
          }
        }
        if (!sourceMode) wysiwygEl!.style.opacity = '';
        releaseAnchor();
        // 视口书签是阅读意图。恢复完成后，异步插件的旧 scrollIntoView 请求
        // 不能再把选区拉回旧位置；下一次真实编辑/点击才重新启用光标滚动。
        if (!sourceMode) editorScrollPolicy.setSuspended(false, true);
        finishOutline?.();
      },
      wysiwygEl,
      exactScrollTop,
    );
  });
}

async function rebuildWysiwyg(markdown: string, restoreScrollTop?: number) {
  if (!wysiwygEl) return;
  // 重建前若没传还原值，就保住当前滚动位置（如行号开关热重建时别跳顶）。
  const targetScroll = restoreScrollTop ?? pageScroller().scrollTop;
  if (editorInstance) {
    parsedDocumentCache.clear();
    try { await editorInstance.destroy(); } catch { /* ignore */ }
    editorInstance = null;
  }
  wysiwygEl.innerHTML = '';
  await buildMilkdown(markdown);
  computeAndSendStats(markdown);
  // The text may have changed while in source mode; persist it.
  scheduleMarkdownSave(markdown);
  // 还原滚动位置（双 rAF 等布局稳定）。
  requestAnimationFrame(() => requestAnimationFrame(() => {
    pageScroller().scrollTop = targetScroll;
  }));
}

// Restore the user's last selection and focus before running editor commands,
// because clicking a WinUI menu blurs the WebView2 and clears the selection.
function restoreSelectionAndFocus() {
  if (!editorInstance) return;
  editorInstance.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    if (lastSelection) {
      const { from, to } = lastSelection;
      const size = view.state.doc.content.size;
      // 仅当两端都落在「可放置文本的 inline 容器」内才用 TextSelection，否则会触发
      // "TextSelection endpoint not pointing into a node with inline content" 警告。
      if (from <= size && to <= size) {
        const $from = view.state.doc.resolve(from);
        const $to = view.state.doc.resolve(to);
        if ($from.parent.inlineContent && $to.parent.inlineContent) {
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
        }
      }
    }
    view.focus();
  });
}

// Commands that operate on the current selection/cursor; these need the
// user's selection restored after a menu click blurs the editor.
const SELECTION_DEPENDENT = new Set([
  'bold', 'italic', 'inlineCode', 'htmlSub', 'htmlSup', 'htmlMark', 'htmlUnderline', 'strikethrough', 'link',
  'heading1', 'heading2', 'heading3', 'heading4', 'heading5', 'heading6',
  'paragraph', 'blockquote', 'codeBlock', 'bulletList', 'orderedList', 'hr', 'table',
  'mathInline', 'mathBlock', 'taskList', 'selectAll', 'paste', 'pastePlain', 'pasteMarkdown',
]);

function pasteAsPlainText(view: ProseEditorView, text: string): void {
  materializeBlockEdge(view);
  const { state } = view;
  const { schema } = state;
  const escape = schema.marks.mica_inline_escape_source.create();
  const paragraphs = text.replace(/\r\n?/g, '\n').split('\n').map(line => {
    // 只给 Markdown 定界字符加源码转义，防止即时行内解析再次把纯文本变成格式。
    const nodes = line.split(/([\\`*_~$<>\[\]])/).filter(Boolean).map(part => {
      if (part.length === 1 && /[\\`*_~$<>\[\]]/.test(part)) return schema.text('\\' + part, [escape]);
      return schema.text(part);
    });
    return schema.nodes.paragraph.create(null, nodes);
  });
  const slice = new Slice(Fragment.fromArray(paragraphs), 1, 1);
  view.dispatch(state.tr.replaceSelection(slice).setMeta('uiEvent', 'paste').scrollIntoView());
}

export async function pasteEditorClipboard(view: ProseEditorView, imagesOnly = false, format?: 'pastePlain' | 'pasteMarkdown') {
  const editor = editorInstance;
  const path = currentRelPath;
  const { doc, selection } = view.state;
  const groupIndices = JSON.stringify(getGroupSelection(view)?.indices ?? []);
  try {
    const data = await readEditorClipboard();
    if (!data.types.length) { reportClipboardIssue('剪贴板中没有可粘贴的内容。'); return; }
    // 异步读取期间切笔记、编辑或移动选区后，不把旧菜单操作落到新位置。
    if (editorLoadPending || editorInstance !== editor || currentRelPath !== path ||
        proseView !== view || !view.dom.isConnected || view.state.doc !== doc ||
        !view.state.selection.eq(selection) || groupIndices !== JSON.stringify(getGroupSelection(view)?.indices ?? [])) return;
    if (format) {
      const text = data.getData('text/plain');
      if (!text) { reportClipboardIssue('剪贴板中没有文本。'); return; }
      if (format === 'pastePlain') pasteAsPlainText(view, text);
      else {
        const plain = new DataTransfer();
        plain.setData('text/plain', text);
        view.pasteText(text, new ClipboardEvent('paste', { clipboardData: plain }));
      }
      view.focus();
      return;
    }
    const event = new ClipboardEvent('paste', { clipboardData: data });
    if (!imagesOnly && data.getData(DOCUMENT_SLICE_FORMAT) && handleRichAssetPaste(view, event, Slice.empty)) return;
    // HTML 的正文优先于同一快照中的预览位图，不能把混合正文误当成纯图。
    if (!imagesOnly && !data.getData(MICA_IMAGE_CLIPBOARD) && data.getData('text/html')) {
      view.pasteHTML(data.getData('text/html'), event); return;
    }
    if (handleMicaImagePaste(view, event) || handleImagePaste(view, event) || handleHtmlImagePaste(view, event)) return;
    if (imagesOnly) { reportClipboardIssue('剪贴板中没有可替换的图片。'); return; }
    const html = data.getData('text/html');
    if (html) view.pasteHTML(html, event);
    else view.pasteText(data.getData('text/plain'), event);
    view.focus();
  } catch (error) {
    reportClipboardIssue(`粘贴未完成：${String(error)}`);
  }
}

const TEXT_CONTEXT_COMMANDS = new Set([
  'bold', 'italic', 'inlineCode', 'htmlSub', 'htmlSup', 'htmlMark', 'htmlUnderline', 'strikethrough', 'link', 'mathInline',
  'heading1', 'heading2', 'heading3', 'heading4', 'heading5', 'heading6',
  'paragraph', 'blockquote', 'codeBlock', 'bulletList', 'orderedList', 'taskList',
]);

// 插入 HTML 表格（由宿主 WinUI 启动器驱动，经 editor.insertTable IPC）。宿主直接生成 `<table>` HTML 串
// （含行列/表头/合并/对齐/预设/圆角/线宽），这里用 parseHtmlTable 还原成 PM 节点插到光标处。插入后样式/合并
// 都在节点属性里，序列化时落回 `<table>` 的 style/data-*（见 htmlTable.ts）。
export function insertTable(html: string) {
  if (!editorInstance || !html) return;
  if (sourceMode && sourceView) {
    flushSourceComposition(sourceView);
    insertSourceBlock(sourceView, html);
    return;
  }
  restoreSelectionAndFocus();
  editorInstance.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const node = parseHtmlTable(view.state.schema, html);
    if (!node) return;
    const inserted = insertBoundaryNode(view.state, node);
    let tr = inserted.tr;
    // 光标落到第一个单元格：nodePos+1 已进入表格节点边界，near(+1) 向前找到首格里的文本位。
    const $cell = tr.doc.resolve(Math.min(inserted.nodePos + 1, tr.doc.content.size));
    tr = tr.setSelection(Selection.near($cell, 1)).scrollIntoView();
    view.dispatch(tr);
    view.focus();
  });
  focusEditor();
}

export function executeCommand(command: string, preserveSelection = false) {
  if (sourceMode && sourceView) flushSourceComposition(sourceView);
  if (!editorInstance) return;
  if (command === 'openLink' && proseView) {
    const link = getContextLink(proseView.state);
    if (link) followEditorLink(link.href);
    return;
  }
  // 源码排版走 CM 文本事务，与键盘输入共用历史、保存和选区；不修改隐藏的 PM 文档。
  if (sourceMode) {
    if (command === 'undo') runSourceHistory(undo);
    else if (command === 'redo') runSourceHistory(redo);
    else if (command === 'insertTable') notify('host.shortcut', { action: 'insertTable' });
    else if (sourceView) runSourceFormat(sourceView, command);
    return;
  }

  // Copy/cut must read the *current* selection. ProseMirror keeps the selection in
  // its state even after the menu click blurs the editor, so we read it directly.
  // We deliberately do NOT restoreSelectionAndFocus() here: restoring the tracked
  // lastSelection could be stale/larger than what the user actually selected (it
  // grabbed extra lines), and refocusing first can make ProseMirror resync from a
  // collapsed DOM selection. Just read state.selection.
  if (command === 'copy' || command === 'cut') {
    handleClipboard(command);
    return;
  }

  if (SELECTION_DEPENDENT.has(command)) {
    // 仅当编辑器已失焦（菜单点击会 blur WebView 并清掉选区）才恢复上次选区；
    // 键盘快捷键触发时编辑器仍有焦点、选区是实时正确的，绝不能用（可能过期的）lastSelection 覆盖它
    // ——否则在代码块附近会把光标错误地拉回上一个代码块/导致命令落在错误位置（用户反馈 #7）。
    if (!editorFocused && !preserveSelection) restoreSelectionAndFocus();
    else focusEditor();
  } else {
    focusEditor();
  }

  // 格式化与“把当前行变成某结构”的命令需要 inline 上下文；块边缘先落成空文本行，
  // 再复用原命令，避免快捷键在顶层结构位置插入非法文本。
  // 块前与完整块选择应把块本身包入列表，不能先物化为块外空段。
  if (['bulletList', 'orderedList', 'taskList'].includes(command)) {
    let wrapped = false;
    editorInstance.action(ctx => {
      const view = ctx.get(editorViewCtx), state = view.state;
      const selection = state.selection;
      const kind = command === 'orderedList' ? 'ordered' : command === 'taskList' ? 'task' : 'bullet';
      if (convertCurrentListType(view, kind) || wrapSelectedBlocksInList(view, kind)) { wrapped = true; return; }
      const edge = selection instanceof BlockEdgeSelection ? selection : null;
      const selected = edge ? null : singleSelectedBoundaryBlock(state);
      const edgeNode = edge ? (edge.side < 0 ? edge.$from.nodeAfter : edge.$from.nodeBefore) : null;
      const target = selected ?? (edge && edgeNode && isBoundaryBlock(edgeNode)
        ? { pos: edge.head - (edge.side > 0 ? edgeNode.nodeSize : 0), node: edgeNode } : null);
      if (!target) return;
      const $pos = state.doc.resolve(target.pos);
      if (listItemContextAt($pos)) return;
      const listType = state.schema.nodes[command === 'orderedList' ? 'ordered_list' : 'bullet_list'];
      const paragraph = state.schema.nodes.paragraph.create();
      const item = state.schema.nodes.list_item.create({ checked: command === 'taskList' ? false : null }, [paragraph, target.node]);
      const list = listType.create({ spread: false }, item);
      if (!$pos.parent.canReplaceWith($pos.index(), $pos.index() + 1, listType)) return;
      const tr = state.tr.replaceWith(target.pos, target.pos + target.node.nodeSize, list);
      const blockPos = target.pos + 2 + paragraph.nodeSize;
      tr.setSelection(selected
        ? new BlockRangeSelection(tr.doc.resolve(blockPos), tr.doc.resolve(blockPos + target.node.nodeSize))
        : createBlockEdgeSelection(tr.doc, blockPos, edge?.side ?? -1)!);
      view.dispatch(tr.scrollIntoView()); wrapped = true;
    });
    if (wrapped) return;
  }

  if (TEXT_CONTEXT_COMMANDS.has(command)) {
    editorInstance.action((ctx) => { materializeBlockEdge(ctx.get(editorViewCtx)); });
  }

  if (command === 'blockquote' && proseView && wrapListLineInBlockquote(proseView)) return;

  if (command === 'link') {
    editorInstance.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      insertLinkSource()(view.state, view.dispatch);
      view.focus();
    });
    return;
  }

  if (['htmlSub', 'htmlSup', 'htmlMark', 'htmlUnderline'].includes(command)) {
    const tag = ({ htmlSub: 'sub', htmlSup: 'sup', htmlMark: 'mark', htmlUnderline: 'u' } as Record<string, string>)[command];
    editorInstance.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const { selection, doc } = view.state;
      if (!(selection instanceof TextSelection) || !selection.$from.sameParent(selection.$to)) return;
      const content = selection.empty ? '文本' : doc.textBetween(selection.from, selection.to, '', '');
      // 简单 mark 的正文已由 Markdown 文字协议处理，不能再 HTML 实体转义而显示出 &amp; 字面量。
      const escaped = tag === 'mark' ? content : content.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const tr = view.state.tr.insertText(`<${tag}>${escaped}</${tag}>`, selection.from, selection.to);
      tr.setSelection(TextSelection.create(tr.doc, selection.from + tag.length + 2, selection.from + tag.length + 2 + escaped.length));
      view.dispatch(tr.scrollIntoView());
      view.focus();
    });
    return;
  }

  if (command === 'hr') {
    editorInstance.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const inserted = insertBoundaryNode(view.state, view.state.schema.nodes.hr.create());
      const edge = createBlockEdgeSelection(inserted.tr.doc, inserted.nodePos, 1);
      if (edge) inserted.tr.setSelection(edge);
      view.dispatch(inserted.tr.scrollIntoView());
      view.focus();
    });
    return;
  }

  // 已迁移的行内源码元素直接插入/包裹真实定界符；mark 只负责 Markdown 往返和视觉渲染。
  if (command === 'inlineCode' || command === 'bold' || command === 'italic' || command === 'strikethrough') {
    editorInstance.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const kind = command === 'bold'
        ? 'strong'
        : command === 'italic'
          ? 'emphasis'
          : command === 'strikethrough'
            ? 'strikethrough'
            : 'code';
      insertInlineSource(kind)(view.state, view.dispatch);
      view.focus();
    });
    return;
  }

  // commonmark 的 codeBlock 命令本质是 setBlockType；列表项首段必须保持 paragraph，直接转换会失败。
  // 列表内改为“空标记段 + code_block”，仍属于同一个 list_item；顶层继续复用 Milkdown 原生命令。
  if (command === 'codeBlock') {
    let handled = false;
    editorInstance.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      handled = replaceCurrentTextblockWithCodeBlock(view);
    });
    if (handled) return;
  }

  // 已有列表原地转换类型；再次执行当前类型去掉当前层外壳并保留选区。
  // 新建有序列表由结构层续接前一列表序号，并处理“正文 + 子列表 + 正文”的重新包裹。
  if (command === 'bulletList' || command === 'orderedList' || command === 'taskList') {
    let converted = false;
    editorInstance.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const kind = command === 'orderedList'
        ? 'ordered'
        : command === 'taskList'
          ? 'task'
          : 'bullet';
      converted = convertCurrentListType(view, kind) ||
        (kind === 'ordered' && wrapSelectionInOrderedList(view));
    });
    if (converted) return;
  }

  // Milkdown command via .run() (set after editor.create())
  const entry = commandRegistry[command];
  if (entry?.cmd?.run) {
    try {
      entry.cmd.run(entry.payload);
    } catch (e) {
      console.warn(`Milkdown command '${command}' failed:`, e);
    }
    // 代码块 NodeView 会把 PM 选区映射进内部 CodeMirror 并自行聚焦；此处若再聚焦
    // 外层 ProseMirror，会立刻夺走第一行光标，并触发浏览器把视口滚回外层选区。
    if (command !== 'codeBlock') focusEditor();
    return;
  }

  // ProseMirror-level commands for clipboard/selection
  try {
    editorInstance.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const { state, dispatch } = view;

      switch (command) {
        case 'selectAll':
          dispatch(state.tr.setSelection(new AllSelection(state.doc)));
          break;
        case 'mathInline':
          insertInlineSource('math')(state, dispatch);
          break;
        case 'mathBlock':
          insertMathBlock(state, dispatch);
          break;
        case 'taskList':
          toggleTaskListCommand(state, dispatch);
          break;
        case 'insertDetails':
          insertDetailsBlock(state, dispatch);
          break;
        case 'paste':
          void pasteEditorClipboard(view);
          break;
        case 'pastePlain':
        case 'pasteMarkdown':
          void pasteEditorClipboard(view, false, command);
          break;
        default:
          console.warn(`Unknown command: ${command}`);
      }

      view.focus();
    });
  } catch (e) {
    console.warn(`Command '${command}' failed:`, e);
  }
}

// Copy/cut the live ProseMirror selection (preserved across the menu-click blur).
function handleClipboard(command: 'copy' | 'cut') {
  if (!editorInstance) return;
  try {
    editorInstance.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const { state } = view;
      const sel = state.selection;
      if (sel.empty) return;
      runContextClipboard(view, command);
    });
  } catch (e) {
    console.warn(`Clipboard '${command}' failed:`, e);
  }
}

// 演示只读取不可变文档，不刷新保存、不切源码模式，也不碰主编辑器选区。
// 仅供独立导出 WebView：复用语法配置，解析结果不进入编辑器事务或保存历史。
export function parseExportDocument(markdown: string): ProseNode {
  if (!editorInstance) throw new Error('导出解析器尚未就绪。');
  return editorInstance.action(ctx => ctx.get(parserCtx)(normalizeDetailsMarkdownForParsing(markdown))) as ProseNode;
}

export async function capturePresentation(expectedPath: string) {
  if (editorLoadPending || !proseView || !currentRelPath ||
    currentRelPath.replaceAll('\\', '/').toLowerCase() !== expectedPath.replaceAll('\\', '/').toLowerCase()) {
    throw new Error('笔记正在切换，请加载完成后再开始演示。');
  }
  if (!await settleDocumentInput()) throw new Error('请先完成当前输入法输入，再开始演示。');
  commitPendingSource();
  const doc = proseView.state.doc;
  const path = currentRelPath;
  const { buildPresentationSnapshot } = await import('../presentation/snapshot');
  return buildPresentationSnapshot(doc, path);
}

export async function saveNow(expectedPath?: string) {
  if (!await settleDocumentInput()) throw new Error('请先完成当前输入法输入，再保存。');
  // 文件搬运必须保存正在操作的那篇笔记，加载/切换中不能把另一个文档的保存当作成功。
  if (editorLoadPending || (expectedPath && (!currentRelPath ||
    currentRelPath.replaceAll('\\', '/').toLowerCase() !== expectedPath.replaceAll('\\', '/').toLowerCase()))) {
    throw new Error('笔记正在切换，请加载完成后再操作。');
  }
  if (!currentRelPath || !documentSession) throw new Error('当前没有可保存的文档会话。');

  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }

  try {
    const snapshot = captureDocumentSession();
    if (snapshot.relPath && snapshot.session) await request('note.save', snapshot);
  } catch (e) {
    console.warn('Save failed:', e);
    throw e;
  }
}

// 宿主新建笔记后聚焦当前可见的编辑器；不滚动、不重建选区或会话。
export function focusActiveEditor(): void {
  if (editorLoadPending) return;
  const dom = sourceMode ? sourceView?.contentDOM : proseView?.dom;
  dom?.focus({ preventScroll: true });
}

function focusEditor() {
  const el = document.querySelector('.ProseMirror') as HTMLElement | null;
  el?.focus();
}
