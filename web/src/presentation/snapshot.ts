import { codeLanguages } from '../editor/codeLanguages';
import { TableMap } from '@milkdown/prose/tables';
import { DOMSerializer, type Node as ProseNode } from '@milkdown/prose/model';
import { tokensInDoc } from '../editor/inlineSource';
import { sanitizeHtml } from '../editor/htmlNode';
import { createImageRenderer, imageDisplayUrl, type ImageAttrs } from '../editor/imageNode';
import { normalizeRows } from '../editor/imageGroup';
import { renderMathInline, renderMathPreview } from '../editor/mathView';
import { colorRanges, colorOpening } from '../editor/inlineColors';

export interface PresentationSnapshot {
  path: string;
  html: string;
  dark: boolean;
  indent: boolean;
  variables: Record<string, string>;
}

// 从不可变文档生成专用静态视图：不访问编辑器 DOM，不派发事务，不改变选区。
export async function buildPresentationSnapshot(doc: ProseNode, path: string, forClipboard = false): Promise<PresentationSnapshot> {
  const tokens = (tokensInDoc(doc) ?? []).sort((a, b) => a.from - b.from || b.to - a.to);
  const container = document.createElement('div');
  let anchorId = 0;
  // 静态快照不运行编辑器 decoration，按相同网格边界补齐外沿标记。
  const cellEdges = new Map<number, string[]>();
  doc.descendants((node, pos) => {
    if (node.type.name !== 'table') return true;
    const map = TableMap.get(node);
    for (const rel of new Set(map.map)) {
      const rect = map.findCell(rel);
      const classes: string[] = [];
      if (rect.right === map.width) classes.push('mica-edge-right');
      if (rect.bottom === map.height) classes.push('mica-edge-bottom');
      cellEdges.set(pos + 1 + rel, classes);
    }
    return false;
  });
  const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const text = (s: string) => escape(s.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g, '$1')).replace(/\n/g, '<br>');

  function inline(node: ProseNode, start: number): string {
    const raw = node.textBetween(0, node.content.size, '', '\n');
    const end = start + node.content.size;
    // 二分查找，避免长文每段重新扫描全篇行内标记。
    let low = 0, high = tokens.length;
    while (low < high) { const mid = (low + high) >>> 1; if (tokens[mid].from < start) low = mid + 1; else high = mid; }
    const local: typeof tokens = [];
    for (let i = low; i < tokens.length && tokens[i].from < end; i++) if (tokens[i].to <= end) local.push(tokens[i]);
    // 颜色标签是独立源码边界；先成对拼入最终片段，再统一安全过滤，避免逐标签过滤吞掉样式。
    const colorBoundaries = new Set(colorRanges(local).flatMap(color => [color.from, color.closeFrom]));
    const slice = (from: number, to: number) => raw.slice(from - start, to - start);
    function range(from: number, to: number, candidates = local): string {
      let result = '', cursor = from;
      for (const token of candidates) {
        if (token.from < cursor || token.to > to) continue;
        result += text(slice(cursor, token.from));
        if (token.kind === 'math') {
          const el = document.createElement('span'); renderMathInline(el, token.content); result += el.outerHTML;
        } else if (token.kind === 'html') {
          const opening = colorBoundaries.has(token.from) ? colorOpening(token.content) : null;
          result += opening ? `<${opening.tag} style="color: inherit; ${opening.style}">`
            : colorBoundaries.has(token.from) ? token.content : sanitizeHtml(token.content);
        }
        else if (token.kind === 'code') result += `<code>${escape(token.content)}</code>`;
        else {
          const tag = { strong: 'strong', emphasis: 'em', strikethrough: 'del', link: 'a' }[token.kind];
          const attrs = token.kind === 'link' ? ` href="${escape(token.href ?? '')}"` : '';
          result += `<${tag}${attrs}>${range(token.from + token.delimiter.length, token.to - (token.closeDelimiter ?? token.delimiter).length, candidates.filter(child => child !== token))}</${tag}>`;
        }
        cursor = token.to;
      }
      return result + text(slice(cursor, to));
    }
    return sanitizeHtml(range(start, end));
  }

  function picture(attrs: ImageAttrs, group = false): HTMLElement {
    const renderer = createImageRenderer({ observeVisibility: false });
    const src = /^(?:https?:|data:|[a-z]:[\\/]|[\\/])/i.test(attrs.src)
      ? attrs.src : `${path.replace(/[\\/][^\\/]*$/, '')}/${attrs.src}`;
    renderer.render({ ...attrs, src }, group ? 'group' : 'standalone');
    if (forClipboard) {
      // 本地图仍指向原文件。编辑器内部的图片代理地址在其他应用里无法访问。
      if (/^[a-z]:[\\/]|^[\\/]/i.test(src)) {
        const normalized = src.replace(/\\/g, '/');
        const encoded = normalized.split('/').map((part, index) => index === 0 && /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part)).join('/');
        renderer.img.src = (encoded.startsWith('//') ? 'file:' : encoded.startsWith('/') ? 'file://' : 'file:///') + encoded;
      }
      renderer.destroy();
      return renderer.wrap;
    }
    renderer.img.dataset.presentationSrc = imageDisplayUrl(src);
    if (!attrs.width && !group) renderer.wrap.dataset.presentationAutoWidth = '';
    // 静态 HTML 不携带 load 回调，演示页面在加载时恢复图片尺寸计算。
    renderer.wrap.dataset.presentationImage = group ? 'group' : 'standalone';
    renderer.destroy();
    return renderer.wrap;
  }

  function render(node: ProseNode, pos: number): globalThis.Node {
    let dom: globalThis.Node;
    let contentDOM: HTMLElement | undefined;
    if (node.type.name === 'image') dom = picture(node.attrs as ImageAttrs);
    else if (node.type.name === 'imageGroup') {
      const gallery = document.createElement('div');
      gallery.className = 'mica-image-group';
      if (node.attrs.frameless) gallery.dataset.frameless = '';
      const images = node.attrs.images as ImageAttrs[];
      if (!images.length) gallery.textContent = '空图册';
      let index = 0;
      for (const count of normalizeRows(images, node.attrs.rows)) {
        const row = document.createElement('div'); row.className = 'mica-gallery-row';
        for (let i = 0; i < count; i++) row.append(picture(images[index++], true));
        gallery.append(row);
      }
      dom = gallery;
    } else if (node.type.name === 'math_block') {
      const el = document.createElement('div'); el.className = 'presentation-math';
      renderMathPreview(el, String(node.attrs.value ?? node.textContent)); dom = el;
    } else if (node.type.name === 'mica_html_block') {
      const el = document.createElement('div'); el.className = 'mica-html-block';
      el.innerHTML = sanitizeHtml(String(node.attrs.value ?? '')); dom = el;
    } else if (node.type.name === 'code_block') {
      const pre = document.createElement('pre'); const code = document.createElement('code');
      code.dataset.language = String(node.attrs.language ?? '');
      if (forClipboard) {
        if (code.dataset.language) code.className = `language-${code.dataset.language}`;
        delete code.dataset.language;
        code.textContent = node.textContent;
        pre.append(code);
        return pre;
      }
      const lines = node.textContent.split('\n');
      lines.forEach((text, index) => {
        const line = document.createElement('span'); line.className = 'presentation-code-line';
        line.textContent = text;
        if (index < lines.length - 1) {
          const newline = document.createElement('span'); newline.hidden = true; newline.textContent = '\n'; line.append(newline);
        }
        code.append(line);
      });
      const block = document.createElement('div'); block.className = 'milkdown-code-block presentation-code-block';
      const header = document.createElement('div'); header.className = 'tools presentation-code-header';
      const label = document.createElement('span'); label.className = 'language-button';
      label.textContent = codeLanguages.find(language => language.alias.includes(code.dataset.language!.toLowerCase()))?.name
        || code.dataset.language || 'Text';
      header.append(label);
      pre.className = 'presentation-code'; pre.append(code); block.append(header, pre); dom = block;
    } else if (node.isText) dom = document.createTextNode(node.text ?? '');
    else {
      const spec = node.type.spec.toDOM?.(node);
      if (!spec) throw new Error(`演示渲染暂不支持节点：${node.type.name}`);
      const rendered = DOMSerializer.renderSpec(document, spec);
      dom = rendered.dom; contentDOM = rendered.contentDOM;
      if (contentDOM) {
        if (node.isTextblock) contentDOM.innerHTML = inline(node, pos + 1) || (forClipboard ? '' : '<br class="ProseMirror-trailingBreak">');
        else node.forEach((child, offset) => contentDOM!.append(render(child, pos + 1 + offset)));
      }
    }
    if (dom instanceof HTMLElement) dom.classList.add(...(cellEdges.get(pos) ?? []));
    if (dom instanceof HTMLElement && node.isBlock && !forClipboard) {
      dom.dataset.presentationAnchor = String(anchorId++);
      if (node.type.name === 'heading') dom.dataset.presentationHeading = String(node.attrs.level);
      if (node.type.name === 'list_item' && node.childCount > 1 && node.firstChild?.type.name === 'paragraph' && !node.firstChild.content.size)
        dom.classList.add('mica-list-boundary-item');
    }
    return dom;
  }

  // 先固定主题快照，再分批构造，长文生成期间允许宿主继续响应。
  const style = getComputedStyle(document.body);
  const variables = Object.fromEntries(['--mica-font-body', '--mica-font-size', '--mica-editor-width', '--mica-accent'].map(key => [key, style.getPropertyValue(key)]));
  const dark = document.body.classList.contains('dark');
  const indent = document.body.classList.contains('first-line-indent');
  let offset = 0;
  for (let index = 0; index < doc.childCount; index++) {
    const child = doc.child(index); container.append(render(child, offset)); offset += child.nodeSize;
    if (index % 30 === 29) await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  // HTML 中的控件也只展示；脚本/样式等仍通过现有安全过滤。
  for (const el of container.querySelectorAll('input,textarea,select,button')) el.setAttribute('disabled', '');
  for (const el of container.querySelectorAll('[contenteditable]')) el.removeAttribute('contenteditable');
  return { path, html: container.innerHTML, dark, indent, variables };
}
