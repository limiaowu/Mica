import { LanguageDescription } from '@codemirror/language';
import { codeLanguages } from '../editor/codeLanguages';
import { highlightCode, tagHighlighter, tags as t } from '@lezer/highlight';

// 只加载接近视口的代码语言，输出静态 span，不创建 CodeMirror 编辑器。
const highlighter = tagHighlighter([
  { tag: [t.keyword, t.modifier], class: 'presentation-token-keyword' },
  { tag: [t.string, t.regexp], class: 'presentation-token-string' },
  { tag: t.comment, class: 'presentation-token-comment' },
  { tag: [t.number, t.bool, t.null], class: 'presentation-token-number' },
  { tag: [t.typeName, t.className], class: 'presentation-token-type' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], class: 'presentation-token-function' },
  { tag: [t.propertyName, t.attributeName], class: 'presentation-token-property' },
  { tag: t.tagName, class: 'presentation-token-tag' },
]);

export async function highlight(code: HTMLElement): Promise<void> {
  const source = code.textContent ?? '';
  // 超大单代码块保留完整纯文本，不让同步语法解析阻塞演示操作。
  if (!source || source.length > 100_000) return;
  const language = LanguageDescription.matchLanguageName(codeLanguages, code.dataset.language ?? '', true);
  if (!language) return;
  const support = await language.load();
  if (!code.isConnected) return;
  const fragment = document.createDocumentFragment();
  let line = document.createElement('span'); line.className = 'presentation-code-line'; fragment.append(line);
  highlightCode(source, support.language.parser.parse(source), highlighter, (value, classes) => {
    if (!classes) line.append(document.createTextNode(value));
    else { const span = document.createElement('span'); span.className = classes; span.textContent = value; line.append(span); }
  }, () => {
    const newline = document.createElement('span'); newline.hidden = true; newline.textContent = '\n'; line.append(newline);
    line = document.createElement('span'); line.className = 'presentation-code-line'; fragment.append(line);
  });
  code.replaceChildren(fragment);
}
