import type { EditorView } from '@milkdown/prose/view';
import { request } from '../ipc/bridge';

export const DOCUMENT_SLICE_FORMAT = 'application/x-mica-document-slice+json';

interface ClipboardPayload {
  imageStructure?: string;
  documentSlice?: string;
  text?: string;
  html?: string;
  images?: Array<{ base64: string; ext: string; name: string }>;
}

export async function readEditorClipboard(): Promise<DataTransfer> {
  const payload = await request<ClipboardPayload>('host.editorClipboard', { action: 'read' });
  const data = new DataTransfer();
  if (payload.imageStructure) data.setData('application/x-mica-image-structure+json', payload.imageStructure);
  if (payload.documentSlice) data.setData(DOCUMENT_SLICE_FORMAT, payload.documentSlice);
  if (payload.text) data.setData('text/plain', payload.text);
  if (payload.html) data.setData('text/html', payload.html);
  for (const image of payload.images ?? []) {
    const bytes = Uint8Array.from(atob(image.base64), (c) => c.charCodeAt(0));
    data.items.add(new File([bytes], image.name, { type: `image/${image.ext === 'jpg' ? 'jpeg' : image.ext}` }));
  }
  return data;
}

export function writeEditorClipboard(text: string, html?: string, imageStructure?: string, paths?: string[]): Promise<unknown> {
  return request('host.editorClipboard', { action: 'write', text, html, imageStructure, paths });
}

export function writeDocumentClipboard(text: string, documentSlice?: string): Promise<unknown> {
  return request('host.editorClipboard', { action: 'write', text, documentSlice });
}

// 图片结构的编解码住在编辑器；菜单和 NodeView 通过同一入口调用，避免反向依赖 createEditor。
let imageHandlers: {
  copy(view: EditorView, cut: boolean): Promise<boolean>;
  paste(view: EditorView, imagesOnly: boolean): Promise<void>;
} | null = null;
export function setImageClipboardHandlers(handlers: NonNullable<typeof imageHandlers>) { imageHandlers = handlers; }
export function copyImageSelection(view: EditorView, cut: boolean): Promise<boolean> {
  return imageHandlers?.copy(view, cut) ?? Promise.resolve(false);
}
export function pasteImageClipboard(view: EditorView): Promise<void> {
  return imageHandlers?.paste(view, true) ?? Promise.resolve();
}

// 统一使用宿主顶部通知，失败不再只有控制台日志。
export function reportClipboardIssue(message: string): void {
  void request('host.editorClipboard', { action: 'feedback', message }).catch(console.warn);
}
