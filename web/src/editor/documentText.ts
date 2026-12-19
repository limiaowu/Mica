import type { Node as ProseNode } from '@milkdown/prose/model';
import type { Selection } from '@milkdown/prose/state';
import { tokensInDoc, parseTextMarkdown } from './inlineSource';

// 同一份可读文本投影供查找与统计使用。每个 UTF-16 单元保留原文范围，替换不会吃掉格式定界符。
export interface TextPart {
  text: string;
  pos: number;
  attr?: string;
  htmlRanges?: Array<{ from: number; to: number }>;
  ranges: Array<{ from: number; to: number }>;
}

const entityDecoder = document.createElement('textarea');
function project(raw: string, pos: number, base: number, hidden: Uint8Array, attr?: string, literal?: Uint8Array): TextPart {
  let text = '';
  const ranges: TextPart['ranges'] = [];
  for (let i = 0; i < raw.length; i++) {
    if (hidden[i]) {
      if (hidden[i] === 2) { text += '\n'; ranges.push({ from: base + i, to: base + i + 1 }); }
      continue;
    }
    const entity = !literal?.[i] && raw[i] === '&' ? /^&(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]+);/i.exec(raw.slice(i))?.[0] : null;
    if (entity) {
      entityDecoder.innerHTML = entity;
      const decoded = entityDecoder.value;
      text += decoded;
      for (let j = 0; j < decoded.length; j++) ranges.push({ from: base + i, to: base + i + entity.length });
      i += entity.length - 1;
      continue;
    }
    text += raw[i];
    ranges.push({ from: base + i, to: base + i + 1 });
  }
  return { text, pos, attr, ranges };
}

function hideHtmlTags(raw: string, hidden: Uint8Array, offset = 0) {
  // 引号内的 > 不是标签结束。这里只标记范围，不创建会加载图片的离屏 DOM。
  const tags = /<!--[\s\S]*?-->|<(?:[^>"']|"[^"]*"|'[^']*')*>/g;
  for (const match of raw.matchAll(tags)) {
    hidden.fill(1, offset + match.index!, offset + match.index! + match[0].length);
    if (/^<\/?(?:br|p|div|h[1-6]|li|tr|td|th|section|blockquote|pre|summary)\b/i.test(match[0]))
      hidden[offset + match.index!] = 2;
  }
  for (const match of raw.matchAll(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi))
    hidden.fill(1, offset + match.index!, offset + match.index! + match[0].length);
}

export function htmlText(raw: string): TextPart {
  const hidden = new Uint8Array(raw.length);
  hideHtmlTags(raw, hidden);
  return project(raw, 0, 0, hidden);
}

// 对整篇源码解析一次再按原始偏移裁剪选区，不能单独解析选中的片段（会丢失代码/公式上下文）。
export function sourceText(markdown: string): TextPart[] {
  const root = parseTextMarkdown(markdown);
  const parts: TextPart[] = [];
  const visit = (node: NonNullable<typeof root>) => {
    if (['image', 'imageReference', 'definition', 'thematicBreak'].includes(node.type)) return;
    if (node.children) { node.children.forEach(visit); return; }
    const from = node.position?.start?.offset, to = node.position?.end?.offset;
    if (from == null || to == null) return;
    const raw = markdown.slice(from, to);
    const hidden = new Uint8Array(raw.length);
    const literal = new Uint8Array(raw.length);
    if (node.type === 'html') hideHtmlTags(raw, hidden);
    else if (node.type === 'inlineCode' || node.type === 'inlineMath') {
      literal.fill(1);
      const open = /^(?:`+|\$+)/.exec(raw)?.[0].length ?? 0;
      hidden.fill(1, 0, open); hidden.fill(1, raw.length - open);
    } else if (node.type === 'code' || node.type === 'math') {
      literal.fill(1);
      const fence = /^(?:`{3,}|~{3,}|\${2,})[^\n]*(?:\n|$)/.exec(raw);
      if (fence) {
        hidden.fill(1, 0, fence[0].length);
        const closing = /\n[ \t]*(?:`{3,}|~{3,}|\${2,})[ \t]*$/.exec(raw);
        if (closing) hidden.fill(1, closing.index);
      }
    } else if (node.type === 'text') {
      for (const hit of raw.matchAll(/\\[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/g)) hidden[hit.index!] = 1;
    } else return;
    parts.push(project(raw, from, from, hidden, undefined, literal));
  };
  if (root) visit(root);
  // 相邻行内文本不能被人为分成多个词（例如 he**ll**o）；只保留源码中的实际换行边界。
  const joined: TextPart = { text: '', pos: 0, ranges: [] };
  let last = 0;
  for (const part of parts) {
    const start = part.ranges[0]?.from ?? part.pos;
    if (joined.text && markdown.slice(last, start).includes('\n')) {
      joined.text += '\n'; joined.ranges.push({ from: last, to: last });
    }
    joined.text += part.text; joined.ranges.push(...part.ranges);
    last = part.ranges.at(-1)?.to ?? start;
  }
  return [joined];
}

export function documentText(doc: ProseNode): TextPart[] {
  const tokens = tokensInDoc(doc) ?? [];
  const parts: TextPart[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === 'image' || node.type.name === 'imageGroup' || node.type.name === 'hr') return false;
    if (node.type.name === 'math_block' || node.type.name === 'mica_html_block') {
      const raw = String(node.attrs.value ?? '');
      const hidden = new Uint8Array(raw.length);
      if (node.type.name === 'mica_html_block') hideHtmlTags(raw, hidden);
      parts.push(project(raw, pos, 0, hidden, 'value', node.type.name === 'math_block' ? new Uint8Array(raw.length).fill(1) : undefined));
      return false;
    }
    if (!node.isTextblock) return true;
    const base = pos + 1;
    const raw = node.textBetween(0, node.content.size, '\n', '\n');
    const hidden = new Uint8Array(raw.length);
    const literal = new Uint8Array(raw.length).fill(node.type.spec.code ? 1 : 0);
    const htmlRanges: Array<{ from: number; to: number }> = [];
    if (!node.type.spec.code) {
      let low = 0, high = tokens.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (tokens[mid].from < base) low = mid + 1;
        else high = mid;
      }
      for (let index = low; index < tokens.length && tokens[index].from < base + raw.length; index++) {
        const token = tokens[index];
        if (token.from < base || token.to > base + raw.length) continue;
        const start = token.from - base, end = token.to - base;
        if (token.kind === 'html') {
          hideHtmlTags(raw.slice(start, end), hidden, start);
          htmlRanges.push({ from: token.from, to: token.to });
        }
        else {
          if (token.kind === 'code' || token.kind === 'math') literal.fill(1, start, end);
          hidden.fill(1, start, start + token.delimiter.length);
          hidden.fill(1, end - (token.closeDelimiter ?? token.delimiter).length, end);
        }
      }
      // 转义标记本身不作为可见字符计数。
      node.descendants((child, offset) => {
        if (child.isText && child.marks.some((mark) => mark.type.name === 'mica_inline_escape_source')) {
          for (const match of (child.text ?? '').matchAll(/\\[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/g)) hidden[offset + match.index!] = 1;
        }
      });
    }
    parts.push({ ...project(raw, pos, base, hidden, undefined, literal), htmlRanges });
    return false;
  });
  return parts;
}

export function selectedReadableText(doc: ProseNode, selection: Selection, parts = documentText(doc)): string {
  const { ranges } = selection;
  return parts.flatMap(part => {
    const from = part.attr ? part.pos : part.pos + 1;
    const to = part.attr ? part.pos + 1 : part.ranges.at(-1)?.to ?? from;
    if (!part.attr && from === to) {
      return ranges.some(range => range.$from.pos < from && range.$to.pos > from) ? [''] : [];
    }
    if (!ranges.some(range => range.$from.pos < to && range.$to.pos > from)) return [];
    if (part.attr) return ranges.some(range => range.$from.pos <= from && range.$to.pos >= to) ? [part.text] : [];
    return [part.ranges.map((mapped, i) =>
      ranges.some(range => mapped.from >= range.$from.pos && mapped.to <= range.$to.pos) ? part.text[i] : '',
    ).join('')];
  }).join('\n');
}

export { countText } from './core/textCount';
