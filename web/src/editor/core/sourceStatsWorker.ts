import { countText } from './textCount';
import { markdownLanguage } from '@codemirror/lang-markdown';

function stripInlineMarkdown(text: string) {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\$([^$]*)\$/g, '$1')
    .trim();
}

self.onmessage = (event: MessageEvent<{ id: number; text: string; from: number; to: number }>) => {
  const { id, text, from, to } = event.data;
  const total = countText(text);
  const selected = countText(text.slice(from, to));
  const headings: Array<{ level: number; text: string; offset: number }> = [];
  // 大纲必须服从编辑器源码模式已经使用的 GFM 语法树。逐行正则无法识别 HTML block、
  // 缩进代码和其它容器上下文，会把 HTML 表格/图册后的 `-` 或 `---` 当成 Setext 标题。
  // 解析仍在 Worker 中执行，不占用输入所在的 UI 线程。
  const tree = markdownLanguage.parser.parse(text);
  const cursor = tree.cursor();
  do {
    const atx = /^ATXHeading([1-6])$/.exec(cursor.name);
    const setext = /^SetextHeading([12])$/.exec(cursor.name);
    if (!atx && !setext) continue;
    const raw = text.slice(cursor.from, cursor.to);
    let title = raw;
    if (atx) {
      title = raw.replace(/^ {0,3}#{1,6}[ \t]+/, '').replace(/[ \t]+#*[ \t]*$/, '');
    } else {
      const lines = raw.split('\n');
      lines.pop();
      title = lines.join(' ').trim();
    }
    const clean = stripInlineMarkdown(title);
    if (clean) headings.push({ level: Number((atx ?? setext)![1]), text: clean, offset: cursor.from });
  } while (cursor.next());
  self.postMessage({ id, stats: { ...total, hasSelection: from !== to,
    selectedWords: selected.words, selectedChars: selected.chars,
    selectedCharsWithSpaces: selected.charsWithSpaces, selectedHan: selected.han }, headings });
};
