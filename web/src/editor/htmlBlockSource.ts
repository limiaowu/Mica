interface SourceNode {
  type: string;
  value?: string;
  children?: SourceNode[];
  position?: {
    start?: { offset?: number; line?: number };
    end?: { offset?: number; line?: number };
  };
}

const containers = new Set(['div', 'section', 'article', 'aside', 'main', 'header', 'footer', 'nav', 'figure', 'fieldset', 'address', 'center']);
const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

// 只找第一个完整根元素，不能越过它继续吞并后面的 Markdown。
// 注释和属性引号中的尖括号不参与配对；不猜测错误 HTML 或 raw-text 元素的边界。
function containerEnd(source: string, from: number): number | null {
  const token = /<!--[^]*?-->|<\/?[A-Za-z][\w:-]*(?:[^<>"']|"[^"]*"|'[^']*')*>/gy;
  const stack: string[] = [];
  let cursor = from;
  while (cursor < source.length) {
    const start = source.indexOf('<', cursor);
    if (start < 0) return null;
    token.lastIndex = start;
    const match = token.exec(source);
    if (!match) return null;
    const text = match[0];
    cursor = token.lastIndex;
    if (text.startsWith('<!--')) continue;
    const name = /^<\/?([\w:-]+)/.exec(text)![1].toLowerCase();
    if (['script', 'style', 'textarea', 'title'].includes(name)) return null;
    if (text.startsWith('</')) {
      if (!/^<\/[\w:-]+\s*>$/.test(text) || stack.pop() !== name) return null;
      if (!stack.length) return cursor;
    } else if (!voidTags.has(name) && !/\/\s*>$/.test(text)) {
      stack.push(name);
    } else if (!stack.length) return null;
  }
  return null;
}

/**
 * CommonMark 的普通 HTML 块遇空行即结束，之后的四空格缩进还会变成代码块。
 * 在空行恢复和专用 HTML 转换之前，用原始位置恢复完整容器；内部空行只属于 HTML。
 * 仅处理文档顶层：列表/引用有 Markdown 前缀，不能直接把其源码切片当成 HTML。
 * details 和图册仍归各自的解析器，围栏/缩进代码永远不能作为合并起点。
 */
export function preserveHtmlContainers(tree: SourceNode, source: string): void {
  if (tree.type !== 'root' || !tree.children || !source) return;
  const children = tree.children;
  const result: SourceNode[] = [];
  for (let i = 0; i < children.length; i++) {
    const first = children[i];
    const opening = first.type === 'html' ? /^<([\w:-]+)\b/.exec(first.value ?? '') : null;
    const from = first.position?.start?.offset;
    const firstEnd = first.position?.end?.offset;
    if (opening && containers.has(opening[1].toLowerCase()) &&
        !/^<[^>]*\bdata-mica-gallery\b/i.test(first.value ?? '') &&
        from != null && firstEnd != null) {
      const end = containerEnd(source, from);
      if (end != null && end > firstEnd) {
        let j = i + 1;
        while (j < children.length && (children[j].position?.end?.offset ?? Infinity) < end) j++;
        const last = children[j];
        const lastEnd = last?.position?.end?.offset;
        // 闭合标签须结束整个 AST 节点，不能丢弃同节点后续文字。
        if (lastEnd != null && end <= lastEnd && !source.slice(end, lastEnd).trim()) {
          result.push({ type: 'mica_html_block', value: source.slice(from, lastEnd),
            position: { start: first.position?.start, end: last.position?.end } });
          i = j;
          continue;
        }
      }
    }
    result.push(first);
  }
  tree.children = result;
}
