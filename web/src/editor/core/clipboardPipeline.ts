import type { EditorView } from '@milkdown/prose/view';

function unwrapQuotedPath(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1);
  }
  return value;
}

export function isStandaloneWindowsPath(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return false;

  const path = unwrapQuotedPath(trimmed);
  return /^[a-zA-Z]:[\\/]/.test(path) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(path);
}

/**
 * Milkdown 默认会把 text/plain 也当 Markdown 解析，Windows 路径中的 `\.` 因而被当成转义。
 * 完整路径应按普通文本直接写入文档，其余剪贴板内容继续交给原有 Markdown 管道。
 */
export function pasteWindowsPathLiterally(view: EditorView, event: ClipboardEvent): boolean {
  const text = event.clipboardData?.getData('text/plain') ?? '';
  if (!isStandaloneWindowsPath(text)) return false;

  event.preventDefault();
  // CommonMark 允许用反斜杠转义 ASCII 标点，因此 `\.` 的源码含义是只显示 `.`。
  // 要在普通文本中保留 Windows 路径自身的反斜杠，源码必须写成 `\\.`；编辑态的
  // inline escape decoration 会隐藏前一个转义反斜杠，所以用户看到的仍是原始路径。
  const markdownSafePath = text.replace(/\\/g, '\\\\');
  view.dispatch(view.state.tr.insertText(markdownSafePath).scrollIntoView());
  return true;
}
