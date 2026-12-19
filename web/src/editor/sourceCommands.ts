// 源码排版直接编辑 CM 文本，沿用本地历史；不为格式命令解析整篇 Markdown 或旋转 PM 会话。
import { EditorSelection } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

function replaceSelection(view: EditorView, insert: string, anchor: number, head = anchor): void {
  const { from, to } = view.state.selection.main;
  view.dispatch({ changes: { from, to, insert }, selection: EditorSelection.single(from + anchor, from + head),
    userEvent: 'input.format', scrollIntoView: true });
  view.contentDOM.focus({ preventScroll: true });
}

function wrapInline(view: EditorView, left: string, right = left): void {
  const { state } = view, range = state.selection.main;
  const text = state.sliceDoc(range.from, range.to);
  if (text.includes('\n')) {
    const surrounded = range.from >= left.length && state.sliceDoc(range.from - left.length, range.from) === left &&
      state.sliceDoc(range.to, range.to + right.length) === right;
    const from = range.from - (surrounded ? left.length : 0), to = range.to + (surrounded ? right.length : 0);
    const lines = state.sliceDoc(from, to).split('\n');
    const remove = lines.filter(line => line.trim()).every(line => line.startsWith(left) && line.endsWith(right) && line.length >= left.length + right.length);
    const insert = lines.map(line => !line.trim() ? line : remove ? line.slice(left.length, -right.length) : `${left}${line}${right}`).join('\n');
    const start = remove || !lines[0].trim() ? 0 : left.length;
    const end = insert.length - (remove || !lines[lines.length - 1].trim() ? 0 : right.length);
    view.dispatch({ changes: { from, to, insert },
      selection: EditorSelection.single(from + (range.anchor > range.head ? end : start), from + (range.anchor > range.head ? start : end)),
      userEvent: 'input.format', scrollIntoView: true });
    view.contentDOM.focus({ preventScroll: true }); return;
  }
  let insert: string, start: number, end: number;
  // 单个 * 不能把 ** 加粗误认作斜体；*** 中则确实同时含两种格式。
  const hasItalicEdges = left !== '*' ||
    ((/^\*+/.exec(text)?.[0].length ?? 0) % 2 === 1 && (/\*+$/.exec(text)?.[0].length ?? 0) % 2 === 1);
  const beforeStars = left === '*' ? /\*+$/.exec(state.sliceDoc(state.doc.lineAt(range.from).from, range.from))?.[0].length ?? 0 : 1;
  const afterStars = left === '*' ? /^\*+/.exec(state.sliceDoc(range.to, state.doc.lineAt(range.to).to))?.[0].length ?? 0 : 1;
  if (hasItalicEdges && text.startsWith(left) && text.endsWith(right) && text.length >= left.length + right.length) {
    insert = text.slice(left.length, text.length - right.length); start = 0; end = insert.length;
  } else if (beforeStars % 2 === 1 && afterStars % 2 === 1 && range.from >= left.length && state.sliceDoc(range.from - left.length, range.from) === left &&
      state.sliceDoc(range.to, range.to + right.length) === right) {
    view.dispatch({ changes: [{ from: range.from - left.length, to: range.from, insert: '' },
      { from: range.to, to: range.to + right.length, insert: '' }],
      selection: EditorSelection.single(range.anchor - left.length, range.head - left.length),
      userEvent: 'input.format', scrollIntoView: true });
    view.contentDOM.focus({ preventScroll: true }); return;
  } else {
    insert = `${left}${text}${right}`;
    start = left.length; end = range.empty ? start : insert.length - right.length;
  }
  replaceSelection(view, insert, range.anchor > range.head ? end : start, range.anchor > range.head ? start : end);
}

function selectedLines(view: EditorView) {
  const { state } = view, { from, to } = state.selection.main;
  const first = state.doc.lineAt(from);
  const last = state.doc.lineAt(to > from && state.doc.lineAt(to).from === to ? to - 1 : to);
  const lines = [];
  for (let number = first.number; number <= last.number; number++) lines.push(state.doc.line(number));
  return lines;
}

function formatLines(view: EditorView, command: string): void {
  const lines = selectedLines(view);
  // 只改当前层标记，保留缩进、引用和列表上下文。
  const context = /^([ \t]*(?:>[ \t]?)*)(?:([-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?/;
  const listKind = (text: string): string | undefined => {
    const match = context.exec(text)!;
    if (!match[2]) return undefined;
    return /\[[ xX]\]/.test(match[0]) ? 'taskList' : /^\d/.test(match[2]) ? 'orderedList' : 'bulletList';
  };
  const isList = ['bulletList', 'orderedList', 'taskList'].includes(command);
  const nonempty = lines.filter(line => line.text.trim());
  const removeList = isList && nonempty.length > 0 && nonempty.every(line => listKind(line.text) === command);
  const removeQuote = command === 'blockquote' && nonempty.length > 0 && nonempty.every(line => /^[ \t]*>/.test(line.text));
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  let ordinal = 1;
  for (const line of lines) {
    if (lines.length > 1 && !line.text.trim()) continue;
    const match = context.exec(line.text)!;
    if (command === 'blockquote') {
      const indent = /^[ \t]*/.exec(line.text)![0].length;
      const quote = /^>[ \t]?/.exec(line.text.slice(indent));
      changes.push({ from: line.from + indent, to: line.from + indent + (removeQuote ? quote?.[0].length ?? 0 : 0),
        insert: removeQuote ? '' : '> ' });
    } else if (isList) {
      const from = line.from + match[1].length;
      const heading = /^#{1,6}(?:[ \t]+|$)/.exec(line.text.slice(match[0].length));
      const marker = removeList ? '' : command === 'orderedList' ? `${ordinal++}. ` : command === 'taskList' ? '- [ ] ' : '- ';
      changes.push({ from, to: line.from + match[0].length + (heading?.[0].length ?? 0), insert: marker });
    } else {
      const from = line.from + match[0].length;
      const heading = /^#{1,6}(?:[ \t]+|$)/.exec(line.text.slice(match[0].length));
      const marker = command === 'paragraph' ? '' : `${'#'.repeat(Number(command.slice(-1)))} `;
      changes.push({ from, to: from + (heading?.[0].length ?? 0), insert: marker });
    }
  }
  const changeSet = view.state.changes(changes);
  const current = view.state.selection.main;
  // 替换标记起点的空光标明确向右关联；默认范围映射会让它停在新插入的 # / > / - 前。
  const prefix = changes.find(change => current.head >= view.state.doc.lineAt(change.from).from && current.head <= change.to);
  const selection = current.empty
    ? EditorSelection.single(prefix ? changeSet.mapPos(prefix.from, -1) + prefix.insert.length : changeSet.mapPos(current.head, 1))
    : view.state.selection.map(changeSet);
  view.dispatch({ changes: changeSet, selection,
    userEvent: 'input.format', scrollIntoView: true });
  view.contentDOM.focus({ preventScroll: true });
}

function wrapBlock(view: EditorView, command: string): void {
  const lines = selectedLines(view), from = lines[0].from, to = lines[lines.length - 1].to;
  const text = view.state.sliceDoc(from, to), newline = view.state.lineBreak;
  const longestTickRun = Array.from(text.matchAll(/`+/g)).reduce((longest, match) => Math.max(longest, match[0].length), 0);
  const fence = command === 'codeBlock' ? '`'.repeat(Math.max(3, longestTickRun + 1)) : '$$';
  const left = command === 'details' ? `<details>${newline}<summary>标题</summary>${newline}${newline}` : `${fence}${newline}`;
  const right = command === 'details' ? `${newline}${newline}</details>` : `${newline}${fence}`;
  // 空行隔开外围段落，公式和 details 在切回渲染模式时也能成为独立块。
  const before = from > 0 && view.state.doc.lineAt(from - 1).text.trim() ? newline : '';
  const after = to < view.state.doc.length && view.state.doc.lineAt(to + 1).text.trim() ? newline : '';
  const insert = `${before}${left}${text}${right}${after}`;
  const current = view.state.selection.main, shift = before.length + left.length;
  view.dispatch({ changes: { from, to, insert },
    selection: EditorSelection.single(current.anchor + shift, current.head + shift),
    userEvent: 'input.format', scrollIntoView: true });
  view.contentDOM.focus({ preventScroll: true });
}

export function insertSourceBlock(view: EditorView, text: string): void {
  const { from } = view.state.selection.main, newline = view.state.lineBreak;
  const insert = `${from ? newline + newline : ''}${text}${newline}${newline}`;
  replaceSelection(view, insert, insert.length);
}

export function runSourceFormat(view: EditorView, command: string): boolean {
  if (command === 'insertDetails') command = 'details';
  const delimiters: Record<string, [string, string]> = {
    bold: ['**', '**'], italic: ['*', '*'], strikethrough: ['~~', '~~'],
    mathInline: ['$', '$'], htmlSub: ['<sub>', '</sub>'], htmlSup: ['<sup>', '</sup>'],
    htmlMark: ['<mark>', '</mark>'], htmlUnderline: ['<u>', '</u>'],
  };
  const delimiter = delimiters[command];
  if (delimiter) wrapInline(view, ...delimiter);
  else if (command === 'inlineCode') {
    const { from, to } = view.state.selection.main, text = view.state.sliceDoc(from, to);
    const ticks = Array.from(text.matchAll(/`+/g)).reduce((longest, match) => Math.max(longest, match[0].length), 0);
    // 已选中完整代码定界符时优先移除；正文含反引号时用更长的定界符。
    const current = /^(`+)([\s\S]*?)\1$/.exec(text);
    const before = /`+$/.exec(view.state.sliceDoc(view.state.doc.lineAt(from).from, from))?.[0];
    const after = /^`+/.exec(view.state.sliceDoc(to, view.state.doc.lineAt(to).to))?.[0];
    if (current && current[2] && !current[2].startsWith('`') && !current[2].endsWith('`')) wrapInline(view, current[1]);
    else if (before && before === after && ticks < before.length) wrapInline(view, before);
    else wrapInline(view, '`'.repeat(ticks + 1));
  } else if (command === 'link') {
    const { from, to, empty } = view.state.selection.main;
    const label = view.state.sliceDoc(from, to).replace(/[\\\[\]]/g, '\\$&');
    replaceSelection(view, `[${label}]()`, empty ? 1 : label.length + 3);
  } else if (/^heading[1-6]$/.test(command) || ['paragraph', 'blockquote', 'bulletList', 'orderedList', 'taskList'].includes(command)) {
    formatLines(view, command);
  } else if (['codeBlock', 'mathBlock', 'details'].includes(command)) wrapBlock(view, command);
  else if (command === 'hr') insertSourceBlock(view, '---');
  else return false;
  return true;
}
