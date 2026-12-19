import { $remark } from '@milkdown/utils';
import { extendListItemSchemaForTask } from '@milkdown/preset-gfm';

interface MdNode {
  type?: string;
  ordered?: boolean;
  start?: number;
  spread?: boolean;
  checked?: boolean | null;
  value?: string;
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
  children?: MdNode[];
  micaWhitespace?: { before?: number };
}

interface MarkdownState {
  bulletLastUsed?: string;
}

const TASK_SHELL_MARKER_MDAST = 'micaTaskShellMarker';

interface TaskShellMarkerNode {
  type: typeof TASK_SHELL_MARKER_MDAST;
  value?: string;
}

type TaskShellMarkerHandler = ((node: TaskShellMarkerNode) => string) & {
  peek?: (node: TaskShellMarkerNode) => string;
};

// 这个节点只在 PM -> Markdown 的短暂 mdast 中存在。它绕过普通 text 的方括号转义，
// 同时不会被通用 HTML 转换器误认成块 HTML。
const taskShellMarkerHandler: TaskShellMarkerHandler = (node) => String(node.value ?? '');
taskShellMarkerHandler.peek = taskShellMarkerHandler;

function makeListsTight(node: MdNode): void {
  if (node.type === 'list' || node.type === 'listItem') node.spread = false;
  node.children?.forEach(makeListsTight);
}

function taskMarker(node: MdNode | undefined): boolean | null {
  if (node?.type !== 'paragraph' || node.children?.length !== 1) return null;
  const child = node.children[0];
  if (child.type !== 'text') return null;
  if (child.value === '[ ]') return false;
  if (/^\[[xX]\]$/.test(child.value ?? '')) return true;
  return null;
}

function markerWasEscaped(node: MdNode | undefined, source: string): boolean {
  const marker = node?.children?.[0];
  const start = marker?.position?.start?.offset;
  const end = marker?.position?.end?.offset;
  if (start == null || end == null || !source) return false;
  return source.slice(start, end).includes('\\[');
}

function galleryValue(node: MdNode | undefined): string | undefined {
  if (node?.type === 'mica_image_group') return node.value;
  if (
    node?.type === 'html' &&
    /^\s*<div\b[^>]*\bdata-mica-gallery\b/i.test(node.value ?? '')
  ) return node.value;

  // remark transformer 的执行顺序不等同于 Milkdown 的 .use() 书写顺序。
  // imageGroup 先运行时 HTML 已成为 paragraph[mica_image_group]；列表策略先运行时仍是 html。
  const child = node?.type === 'paragraph' && node.children?.length === 1
    ? node.children[0]
    : undefined;
  return child?.type === 'mica_image_group' ? child.value : undefined;
}

/**
 * `list_item` 本身就是统一容器（paragraph block*）。但 GFM 无法无歧义地序列化
 * “空任务首段 + 代码/公式/表格”等结构，会写成根级 `[ ] ```，重开后围栏变普通文本。
 *
 * 读取时把专用的空任务标记行还原成 checked 属性 + 空结构段。反斜杠转义的
 * `\[ ]` 必须保持普通文本。写出逻辑在下方 micaTaskListItemSchema 中完成，因为 Milkdown
 * 保存时只 stringify 已生成的 mdast，不会执行 remark transformer。
 */
function restoreBlockTaskShell(node: MdNode, source: string): void {
  if (node.type === 'listItem' && (node.children?.length ?? 0) > 0) {
    const first = node.children![0];
    if (node.checked == null && !markerWasEscaped(first, source)) {
      const checked = taskMarker(first);
      if (checked != null) {
        node.checked = checked;
        first.children = [];
      }
    }
  }
  node.children?.forEach((child) => restoreBlockTaskShell(child, source));
}

/**
 * GFM 的 list-item serializer 依赖 checked 属性向首段注入 `[ ] `，但空首段会只写出 `-`，
 * 后接块时还会把任务标记和围栏提升到列表之外。这里在 PM -> mdast 的真实保存入口接管任务项：
 * 首段显式写 raw 任务标记，checked 置空避免 GFM 二次注入，其余块保持 listItem 子块。
 *
 * 图片/图册在 PM 中是任务标记段后的真实块节点；写出时保持该结构，
 * 避免 `<div>/<img>/</div>` 被拆开并在每次重开时增殖。
 */
export const micaTaskListItemSchema = extendListItemSchemaForTask.extendSchema((prev) => (ctx) => {
  const base = prev(ctx);
  return {
    ...base,
    toMarkdown: {
      ...base.toMarkdown,
      runner: (state, node) => {
        if (node.attrs.checked == null) {
          // PM 为了让列表中的公式、代码、表格、图片等块拥有稳定的块前光标，使用
          // `list_item = paragraph block*`，其中空首段只是一层交互外壳。Markdown 中
          // `-` 与块分处两行按 CommonMark/GFM 表示“空列表项 + 列表外普通块”；只有
          // `- <块源码>` 同行才属于该列表项。写出时移除这层空外壳，让标准 listItem
          // serializer 把真实首块放到标记同行，避免同一正文重载前后语义变化。
          const first = node.firstChild;
          if (first?.type.name === 'paragraph' && first.content.size === 0 && node.childCount > 1) {
            state.openNode('listItem', undefined, {
              label: node.attrs.label,
              listType: node.attrs.listType,
              spread: false,
              checked: null,
            });
            for (let index = 1; index < node.childCount; index++) state.next(node.child(index));
            state.closeNode();
            return;
          }
          base.toMarkdown.runner(state, node);
          return;
        }

        const first = node.firstChild;
        const marker = node.attrs.checked ? '[x]' : '[ ]';
        state.openNode('listItem', undefined, {
          label: node.attrs.label,
          listType: node.attrs.listType,
          spread: false,
          checked: null,
        });
        state.openNode('paragraph');
        state.addNode(
          TASK_SHELL_MARKER_MDAST,
          undefined,
          `${marker}${first && first.content.size > 0 ? ' ' : ''}`,
        );
        if (first) state.next(first.content);
        state.closeNode();

        for (let index = 1; index < node.childCount; index++) state.next(node.child(index));
        state.closeNode();
      },
    },
  };
});

// mdast-util-to-markdown 会故意把两个相邻无序列表的第二个改成 `*`，用不同符号保留
// “这是两个列表”的结构。Mica 的交互语义正好相反：相邻无序列表应合并成一个紧凑列表。
// 在两个 list 之间只写一个换行，同时清掉 serializer 的上一符号记忆，第二段便继续用 `-`。
function joinAdjacentBulletLists(
  left: MdNode,
  right: MdNode,
  _parent: MdNode,
  state: MarkdownState,
): number | undefined {
  if (left.type !== 'list' || right.type !== 'list' || left.ordered || right.ordered) return undefined;
  state.bulletLastUsed = undefined;
  return right.micaWhitespace?.before != null ? right.micaWhitespace.before - 1 : 0;
}

// 连续编号的相邻片段属于同一视觉列表，禁止 stringify 为区分片段偷偷改成右括号。
function joinAdjacentOrderedLists(left: MdNode, right: MdNode, _parent: MdNode, state: MarkdownState): number | undefined {
  if (left.type !== 'list' || right.type !== 'list' || !left.ordered || !right.ordered) return undefined;
  state.bulletLastUsed = undefined;
  if (right.micaWhitespace?.before != null) return right.micaWhitespace.before - 1;
  return (right.start ?? 1) === (left.start ?? 1) + (left.children?.length ?? 0) ? 0 : 3;
}

function isTaskShellParagraph(node: MdNode): boolean {
  return node.type === 'paragraph' &&
    node.children?.length === 1 &&
    node.children[0].type === TASK_SHELL_MARKER_MDAST;
}

function isEmptyParagraph(node: MdNode): boolean {
  return node.type === 'paragraph' && (node.children?.length ?? 0) === 0;
}

function isImageParagraph(node: MdNode): boolean {
  return node.type === 'paragraph' && node.children?.length === 1 && node.children[0].type === 'image';
}

function detailsBoundary(node: MdNode): 'open' | 'close' | null {
  if (node.type !== 'html') return null;
  const value = String(node.value ?? '').trim();
  if (/^<details\b/i.test(value) && /<summary\b/i.test(value)) return 'open';
  return /^<\/details>\s*$/i.test(value) ? 'close' : null;
}

// details 正文依靠 HTML 块外的 Markdown 解析。紧凑 listItem 默认只写一个换行，
// 会让 summary 后的代码/公式/嵌套块全部被 HTML block 吞掉；只在 details 边界恢复空行。
function preserveDetailsBoundaries(left: MdNode, right: MdNode, parent: MdNode): number | undefined {
  if (parent.type !== 'listItem') return undefined;
  const leftBoundary = detailsBoundary(left);
  const rightBoundary = detailsBoundary(right);
  if (!leftBoundary && !rightBoundary) return undefined;
  // 空标记段后直接开始 details 本身可被 CommonMark 识别，无需把列表项整体变松散。
  if (isEmptyParagraph(left) && rightBoundary === 'open') return undefined;
  return 1;
}

// 列表项的首段只承载圆点/序号/复选框，图片/图册是真正的后续块。
// 对所有后续块只换行、不制造源码空白行，重新解析时恢复同一结构。
function joinListShellWithMedia(
  left: MdNode,
  right: MdNode,
  parent: MdNode,
): number | undefined {
  if (
    parent.type !== 'listItem' || parent.children?.[0] !== left ||
    (!isTaskShellParagraph(left) && !isEmptyParagraph(left)) ||
    isEmptyParagraph(right)
  ) {
    return undefined;
  }
  return 0;
}

/** 无序、有序、任务及嵌套列表统一序列化为紧凑列表。 */
export const micaTightListRemark = $remark('micaTightList', () => {
  return function (this: unknown) {
    const self = this as { data?: () => { toMarkdownExtensions?: unknown[] } };
    const data = self.data?.();
    if (data) {
      const extensions = data.toMarkdownExtensions || (data.toMarkdownExtensions = []);
      extensions.push({
        handlers: { [TASK_SHELL_MARKER_MDAST]: taskShellMarkerHandler },
        join: [joinAdjacentOrderedLists, joinAdjacentBulletLists, joinListShellWithMedia, preserveDetailsBoundaries],
      });
    }
    return (tree: unknown, file: { value?: unknown }) => {
      const root = tree as MdNode;
      restoreBlockTaskShell(root, typeof file?.value === 'string' ? file.value : '');
      makeListsTight(root);
    };
  };
});
