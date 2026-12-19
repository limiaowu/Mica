import type { Node } from '@milkdown/prose/model';
import { Plugin } from '@milkdown/prose/state';
import { Decoration, DecorationSet } from '@milkdown/prose/view';
import { collectHeadings } from '../outline';

/** 标题锚点是 DOM 派生属性，不写回 PM：否则同文解析的空 id 会造成全篇差异，
 * 还会在 view.update 中嵌套派发事务、使序列化和占位缓存失效。
 */
export function createHeadingIdPlugin(getId: (node: Node) => string): Plugin<DecorationSet> {
  const cache = new WeakMap<Node, DecorationSet>();
  const build = (doc: Node): DecorationSet => {
    const cached = cache.get(doc);
    if (cached) return cached;
    const counts = new Map<string, number>();
    const decorations: Decoration[] = [];
    for (const heading of collectHeadings(doc)) {
      if (!heading.text.trim()) continue;
      const node = doc.nodeAt(heading.pos)!;
      const base = getId(node);
      const count = (counts.get(base) ?? 0) + 1;
      counts.set(base, count);
      const id = count === 1 ? base : `${base}-#${count}`;
      decorations.push(Decoration.node(heading.pos, heading.pos + node.nodeSize, { id }));
    }
    const value = DecorationSet.create(doc, decorations);
    cache.set(doc, value);
    return value;
  };
  return new Plugin({
    state: {
      init: (_, state) => build(state.doc),
      apply: (tr, previous) => tr.docChanged ? build(tr.doc) : previous,
    },
    props: { decorations(state) { return this.getState(state); } },
  });
}
