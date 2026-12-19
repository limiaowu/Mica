import type { EditorView } from '@milkdown/prose/view';
import type { Node } from '@milkdown/prose/model';
import { notify } from '../ipc/bridge';

export interface HeadingTarget { level: number; text: string; pos: number }

// 不可变子树的标题位置相对其内容起点缓存；普通正文输入只重算变动分支。
// 弱键不会为了大纲而保留已关闭文档或旧撤销版本。
const headingSubtrees = new WeakMap<Node, HeadingTarget[]>();

// 大纲和跳转共享 PM 标题节点，不能把源码正则序号套到包含 HTML 预览的 DOM 查询结果上。
export function collectHeadings(doc: Node): HeadingTarget[] {
  const cached = headingSubtrees.get(doc);
  if (cached) return cached;
  const headings: HeadingTarget[] = [];
  doc.forEach((node, pos) => {
    if (node.type.name === 'heading') {
      headings.push({ level: node.attrs.level, text: node.textContent, pos });
    } else if (!node.isLeaf && !node.isTextblock) {
      for (const child of collectHeadings(node)) headings.push({ ...child, pos: pos + 1 + child.pos });
    }
  });
  headingSubtrees.set(doc, headings);
  return headings;
}

export function headingElement(view: EditorView, heading: HeadingTarget): HTMLElement | null {
  const dom = view.nodeDOM(heading.pos);
  return dom instanceof HTMLElement ? dom : null;
}

// 只修改离线事务副本：一次序列化建立全部标题的源码位置，不派发事务、不污染历史。
export function headingSourceMap(view: EditorView, headings: HeadingTarget[], serialize: (doc: Node) => string) {
  const clean = serialize(view.state.doc);
  let marker = 'MICAOUTLINEPOSITION';
  while (clean.includes(marker)) marker += 'X';
  const tr = view.state.tr;
  for (let i = headings.length - 1; i >= 0; i--) {
    const pos = headings[i].pos + 1;
    // 明确使用无 mark 文本，不能继承用户当前光标的粗体/代码等 storedMarks。
    tr.replaceWith(pos, pos, view.state.schema.text(marker));
  }
  const marked = serialize(tr.doc);
  const offsets: number[] = [];
  let removed = 0;
  const markdown = marked.replaceAll(marker, (_match, offset: number) => {
    offsets.push(offset - removed);
    removed += marker.length;
    return '';
  });
  return { markdown, offsets };
}

export function notifyActiveHeading(index: number, follow = true) {
  notify('editor.outline', { activeIndex: index, follow });
}

export function flashHeading(element: HTMLElement) {
  element.getAnimations().filter(animation => animation.id === 'mica-outline-reveal').forEach(animation => animation.cancel());
  const animation = element.animate([
    { backgroundColor: 'color-mix(in srgb, var(--mica-accent) 24%, transparent)' },
    { backgroundColor: 'transparent' },
  ], { duration: 1400, easing: 'ease-out' });
  animation.id = 'mica-outline-reveal';
}
