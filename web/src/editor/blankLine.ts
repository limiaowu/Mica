// 空白属于文档数据：可编辑的空段落表示视觉空行，节点属性保留源码分隔符的余数。
import { $remark } from '@milkdown/utils';
import { createTimer, type MilkdownPlugin } from '@milkdown/ctx';
import { nodesCtx, schemaTimerCtx, remarkPluginsCtx } from '@milkdown/core';
import { preserveHtmlContainers } from './htmlBlockSource';

interface Whitespace { before?: number; leading?: number; trailing?: number }
interface MdNode {
  type: string;
  children?: MdNode[];
  ordered?: boolean;
  start?: number;
  micaWhitespace?: Whitespace;
  position?: { start?: { line?: number }; end?: { line?: number } };
}
const empty = (node: MdNode) => node.type === 'paragraph' && !node.children?.length;

function restoreBlanks(node: MdNode, source: string, lines = source.split('\n')): void {
  let children = node.children;
  if (!children) return;
  // CommonMark 会把隔着多行空白的同类列表仍解析为一个 list。
  // 先按用户的视觉空行拆开，再由下方统一恢复空段和分隔换行。
  children = children.flatMap(child => {
    if (child.type !== 'list' || !child.children?.length) return [child];
    const groups: MdNode[][] = [[]];
    child.children.forEach((item, index) => {
      const previous = child.children![index - 1];
      const end = previous?.position?.end?.line;
      const start = item.position?.start?.line;
      if (end != null && start != null && start - end >= 4) groups.push([]);
      groups[groups.length - 1].push(item);
    });
    if (groups.length === 1) return [child];
    return groups.map(items => {
      const first = items[0], last = items[items.length - 1];
      const marker = lines[(first.position?.start?.line ?? 1) - 1].match(/^\s*(\d+)[.)](?:\s|$)/);
      return { ...child, children: items,
        start: child.ordered && marker ? Number(marker[1]) : child.start,
        position: { start: first.position?.start, end: last.position?.end } };
    });
  });
  node.children = children;
  // list 只能包含 listItem，不能用插入 paragraph 的方式保留项间空白。
  // 把实际换行数记在右侧项上，避免“紧凑列表”序列化吞掉用户的空行。
  if (node.type === 'list') {
    children.forEach((child, index) => {
      const end = children[index - 1]?.position?.end?.line;
      const start = child.position?.start?.line;
      if (end != null && start != null) child.micaWhitespace = { before: start - end };
    });
  }
  // 表格行、单元格和行内标记里的空白由各自语法负责，不制造结构空段。
  if (['root', 'listItem', 'blockquote'].includes(node.type)) {
    const result: MdNode[] = [];
    children.forEach((child, index) => {
      const prev = children[index - 1];
      const end = prev?.position?.end?.line;
      const start = child.position?.start?.line;
      if (end != null && start != null) {
        const newlines = start - end;
        // 3/4 个源码空行 -> 一个空段，5/6 个 -> 两个；余数随右节点保存。
        const count = Math.max(0, Math.floor((newlines - 2) / 2));
        for (let n = 0; n < count; n++) result.push({ type: 'paragraph', children: [] });
        child.micaWhitespace = { before: Math.max(1, newlines - count * 2) };
      }
      result.push(child);
    });
    if (node.type === 'root') {
      const leading = /^(?:[ \t]*\r?\n)*/.exec(source)?.[0].split('\n').length! - 1;
      const trailing = source.match(/\n[ \t\r\n]*$/)?.[0].split('\n').length! - 1;
      const lead = Number.isFinite(leading) ? leading : 0;
      const tail = Number.isFinite(trailing) ? trailing : 0;
      if (children.length) {
        const firstCount = Math.floor(lead / 2);
        const lastCount = Math.max(0, Math.floor((tail - 1) / 2));
        result.unshift(...Array.from({ length: firstCount }, () => ({ type: 'paragraph', children: [] })));
        result.push(...Array.from({ length: lastCount }, () => ({ type: 'paragraph', children: [] })));
        node.micaWhitespace = { leading: lead - firstCount * 2, trailing: tail - lastCount * 2 };
      } else {
        result.push(...Array.from({ length: Math.max(1, Math.ceil(tail / 2)) }, () => ({ type: 'paragraph', children: [] })));
        node.micaWhitespace = { leading: 0, trailing: Math.max(0, tail - (result.length - 1) * 2) };
      }
    }
    node.children = result;
  }
  children.forEach(child => restoreBlanks(child, source, lines));
}

export const micaBlankLineRemark = $remark('micaBlankLine', () => {
  return function micaWhitespace(this: unknown) {
    const data = (this as { data(): { toMarkdownExtensions?: unknown[] } }).data();
    (data.toMarkdownExtensions ??= []).push({
      join: [(left: MdNode, right: MdNode, parent: MdNode) => {
        // 空首段只承载列表标记，紧接后续块；插入空白行会使 CommonMark 结束空列表项。
        // 后续用户空段仍由下面的空白保真规则处理。
        if (parent.type === 'listItem' && parent.children?.[0] === left &&
            empty(left) && !empty(right)) return 0;
        if (empty(right)) return 1;
        if (empty(left)) return Math.max(2, right.micaWhitespace?.before ?? 2) - 1;
        if (right.micaWhitespace?.before != null) return right.micaWhitespace.before - 1;
        return undefined;
      }],
      handlers: {
        root: (node: MdNode, _parent: unknown, state: { containerFlow(node: MdNode, info: unknown): string }, info: unknown) =>
          '\n'.repeat(node.micaWhitespace?.leading ?? 0) + state.containerFlow(node, info) +
          '\n'.repeat(Math.max(1, node.micaWhitespace?.trailing ?? 1)),
      },
    });
    return (tree: unknown, file: { value?: unknown }) => {
      const source = String(file.value ?? '');
      preserveHtmlContainers(tree as MdNode, source);
      restoreBlanks(tree as MdNode, source);
    };
  };
});

const whitespaceReady = createTimer('MicaWhitespaceReady');
// 在所有节点注册完成、Schema 创建之前统一扩展块属性，不为每种块另写保存补丁。
export const micaWhitespaceSchema: MilkdownPlugin = ctx => {
  ctx.record(whitespaceReady);
  ctx.update(schemaTimerCtx, timers => [...timers, whitespaceReady]);
  return async () => {
    await Promise.all(ctx.get(schemaTimerCtx).filter(timer => timer !== whitespaceReady).map(timer => ctx.wait(timer)));
    ctx.update(nodesCtx, nodes => nodes.map(([name, spec]) => {
      if (spec.inline || name === 'text' || (!spec.group?.split(' ').includes('block') && !['doc', 'list_item'].includes(name))) return [name, spec];
      return [name, {
        ...spec,
        attrs: { ...spec.attrs, micaWhitespace: { default: null } },
        parseMarkdown: { ...spec.parseMarkdown, runner: (state, node, type) => {
          const whitespace = (node as unknown as MdNode).micaWhitespace ?? null;
          const open = state.openNode, add = state.addNode, push = state.push;
          let used = false;
          state.openNode = (target, attrs) => {
            if (!used && target === type) { used = true; attrs = { ...attrs, micaWhitespace: whitespace }; }
            return open(target, attrs);
          };
          state.addNode = (target, attrs, content) => {
            if (!used && target === type) { used = true; attrs = { ...attrs, micaWhitespace: whitespace }; }
            return add(target, attrs, content);
          };
          state.push = value => {
            if (!used && value.type === type) { used = true; value = value.type.create({ ...value.attrs, micaWhitespace: whitespace }, value.content, value.marks); }
            return push.call(state, value);
          };
          try { spec.parseMarkdown.runner(state, node, type); }
          finally { state.openNode = open; state.addNode = add; state.push = push; }
        } },
        toMarkdown: { ...spec.toMarkdown, runner: (state, node) => {
          const open = state.openNode, add = state.addNode;
          let used = false;
          const propsFor = (props: Parameters<typeof open>[2]) => {
            if (used) return props;
            used = true;
            return { ...props, micaWhitespace: node.attrs.micaWhitespace };
          };
          state.openNode = (type, value, props) => open(type, value, propsFor(props));
          state.addNode = (type, children, value, props) => add(type, children, value, propsFor(props));
          try { spec.toMarkdown.runner(state, node); }
          finally { state.openNode = open; state.addNode = add; }
        } },
      }];
    }));
    // 首先读取原始位置，再运行会转换 HTML/图片的插件。
    ctx.update(remarkPluginsCtx, plugins => [...plugins.filter(p => p.plugin.name === 'micaWhitespace'), ...plugins.filter(p => p.plugin.name !== 'micaWhitespace')]);
    ctx.done(whitespaceReady);
    return () => { ctx.update(schemaTimerCtx, timers => timers.filter(timer => timer !== whitespaceReady)); ctx.clearTimer(whitespaceReady); };
  };
};
