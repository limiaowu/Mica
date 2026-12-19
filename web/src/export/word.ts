import { Document, Paragraph, TextRun, ImageRun, Table, TableRow, TableCell, Packer, HeadingLevel, ExternalHyperlink, ImportedXmlComponent, WidthType, AlignmentType, BorderStyle, type ParagraphChild, type IRunOptions, type IParagraphOptions } from 'docx';
import { toPng } from 'html-to-image';
import { loadImage } from './assets';

function xml(el: Element): ImportedXmlComponent {
  const component = new ImportedXmlComponent(el.tagName, Object.fromEntries([...el.attributes].map(a => [a.name, a.value])));
  for (const node of el.childNodes) {
    if (node instanceof Element) component.push(xml(node));
    else if (node.textContent) component.push(node.textContent);
  }
  return component;
}

export async function wordDocument(article: HTMLElement, warnings: string[]): Promise<string> {
  // 保留 LGPL 库为可替换的独立模块，连同对应源码和许可证随包分发。
  const converterUrl = '/export-notices/mathml2omml.js';
  const { mml2omml } = await import(/* @vite-ignore */ converterUrl) as typeof import('mathml2omml');
  // A4 两侧各 20mm：正文约 642px。图片既限宽也限高，小图不主动放大。
  const pageWidth = 642, imageMaxHeight = 520;
  const imageParagraph = (run: ImageRun) => new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 120, after: 120 }, children: [run] });
  async function image(el: HTMLElement): Promise<ImageRun> {
    // 位图保存透明圆角；复杂 HTML 使用实际渲染结果，普通文字仍由 Word 原生排版。
    if (!el.isConnected) throw new Error('导出图片节点未参与页面布局。');
    const bounds = el.getBoundingClientRect();
    const captureWidth = Math.ceil(Math.max(bounds.width, el.scrollWidth, 1));
    const captureHeight = Math.ceil(Math.max(bounds.height, el.scrollHeight, 1));
    const data = el instanceof HTMLImageElement ? el.src : await toPng(el, {
      width: captureWidth, height: captureHeight, pixelRatio: Math.min(2, 8192 / Math.max(captureWidth, captureHeight)),
      backgroundColor: '#ffffff', style: { margin: '0', overflow: 'visible', maxHeight: 'none', height: `${captureHeight}px` },
    });
    const img = await loadImage(data);
    const naturalWidth = el instanceof HTMLImageElement ? img.naturalWidth : captureWidth;
    const naturalHeight = el instanceof HTMLImageElement ? img.naturalHeight : captureHeight;
    const scale = Math.min(1, pageWidth / naturalWidth, imageMaxHeight / naturalHeight);
    const width = Math.max(1, naturalWidth * scale), height = Math.max(1, naturalHeight * scale);
    if (/^data:image\/gif[;,]/i.test(data)) return new ImageRun({ type: 'gif', data, transformation: { width, height } });
    const canvas = document.createElement('canvas'); canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    canvas.getContext('2d')!.drawImage(img, 0, 0);
    return new ImageRun({ type: 'png', data: canvas.toDataURL('image/png'), transformation: { width, height } });
  }
  async function inline(node: Node, style: IRunOptions = {}): Promise<ParagraphChild[]> {
    if (node.nodeType === Node.TEXT_NODE) return [new TextRun({ ...style, text: node.textContent ?? '' })];
    if (!(node instanceof HTMLElement)) return [];
    if (node.classList.contains('katex')) {
      try {
        const math = node.querySelector('math');
        if (!math) throw new Error('没有 MathML');
        const omml = mml2omml(math.outerHTML);
        const parsed = new DOMParser().parseFromString(omml, 'application/xml');
        if (parsed.querySelector('parsererror') || !parsed.documentElement.textContent?.trim()) throw new Error('公式转换为空');
        return [xml(parsed.documentElement) as unknown as ParagraphChild];
      } catch {
        warnings.push('一处公式已转为图片。'); return [await image(node)];
      }
    }
    if (node.tagName === 'IMG') return [await image(node)];
    if (node.tagName === 'BR') return [new TextRun({ break: 1 })];
    if (node.hidden) return [new TextRun({ break: 1 })];
    const next = { ...style };
    if (['STRONG', 'B'].includes(node.tagName)) next.bold = true;
    if (['EM', 'I'].includes(node.tagName)) next.italics = true;
    if (['DEL', 'S'].includes(node.tagName)) next.strike = true;
    if (node.tagName === 'CODE') next.font = 'Consolas';
    const children: ParagraphChild[] = [];
    for (const child of node.childNodes) children.push(...await inline(child, next));
    if (node.tagName === 'A') return [new ExternalHyperlink({ link: node.getAttribute('href') ?? '', children })];
    return children;
  }
  function paragraphStyle(node: HTMLElement): IParagraphOptions {
    const css = getComputedStyle(node);
    const rgb = (value: string) => {
      const channels = value.match(/[\d.]+/g);
      return channels && channels.length >= 3 ? channels.slice(0, 3).map(v => Math.round(Number(v)).toString(16).padStart(2, '0')).join('') : '202020';
    };
    const sides = ['top', 'bottom', 'left', 'right'] as const;
    const border: Record<string, { color: string; size: number; style: typeof BorderStyle.SINGLE; space: number }> = {};
    for (const side of sides) {
      const width = parseFloat(css.getPropertyValue(`border-${side}-width`));
      if (width > 0) border[side] = { color: rgb(css.getPropertyValue(`border-${side}-color`)), size: Math.max(1, Math.round(width * 6)), style: BorderStyle.SINGLE, space: 6 };
    }
    return { alignment: css.textAlign === 'right' ? AlignmentType.RIGHT : css.textAlign === 'center' ? AlignmentType.CENTER : AlignmentType.LEFT,
      ...(Object.keys(border).length ? { border } : {}),
      ...(css.backgroundColor !== 'rgba(0, 0, 0, 0)' && css.backgroundColor !== 'transparent' ? { shading: { fill: rgb(css.backgroundColor) } } : {}),
      spacing: { before: 100, after: 100 } };
  }
  const simpleHtml = (node: HTMLElement) => [...node.querySelectorAll('*')].every(el =>
    /^(P|DIV|SPAN|STRONG|B|EM|I|U|S|DEL|A|BR|CODE|BLOCKQUOTE|H[1-6]|UL|OL|LI|IMG)$/.test(el.tagName)
    && !['absolute', 'fixed'].includes(getComputedStyle(el).position)
    && !['flex', 'grid'].includes(getComputedStyle(el).display));
  async function blocks(parent: HTMLElement): Promise<(Paragraph | Table)[]> {
    const result: (Paragraph | Table)[] = [];
    for (const node of parent.childNodes) {
      if (!(node instanceof HTMLElement)) {
        if (node.textContent?.trim()) result.push(new Paragraph({ children: await inline(node) }));
        continue;
      }
      if (node.classList.contains('mica-html-block')) {
        if (simpleHtml(node)) result.push(...await blocks(node));
        else {
          try { result.push(imageParagraph(await image(node))); warnings.push('一处复杂 HTML 已转为图片。'); }
          catch (error) { throw new Error(`HTML 块转换失败（${node.textContent?.slice(0, 40)}）：${String(error)}`); }
        }
      } else if (node.tagName === 'TABLE') {
        const rows: TableRow[] = [];
        for (const row of (node as HTMLTableElement).rows) {
          const cells: TableCell[] = [];
          for (const cell of row.cells) {
            const children = await blocks(cell);
            if (!(children.at(-1) instanceof Paragraph)) children.push(new Paragraph({ children: children.length ? [] : await inline(cell) }));
            cells.push(new TableCell({ children, columnSpan: cell.colSpan, rowSpan: cell.rowSpan }));
          }
          if (cells.length) rows.push(new TableRow({ children: cells, tableHeader: row.parentElement?.tagName === 'THEAD' }));
        }
        if (rows.length) result.push(new Table({ rows, width: { size: 100, type: WidthType.PERCENTAGE } }));
      } else if (node.tagName === 'UL' || node.tagName === 'OL') {
        // 保留所有列表项的标记；从原 DOM 转换，保证块截图参与页面布局。
        let number = Number(node.getAttribute('start') ?? 1);
        for (const li of node.children) {
          if (!(li instanceof HTMLElement) || li.tagName !== 'LI') continue;
          if (li.hasAttribute('value')) number = Number(li.getAttribute('value'));
          const marker = li.dataset.itemType === 'task' ? (li.dataset.checked === 'true' ? '☑ ' : '☐ ')
            : node.tagName === 'OL' ? `${number++}. ` : '• ';
          const children = await blocks(li);
          const first = children[0];
          const firstElement = li.firstElementChild;
          if (first instanceof Paragraph && (li.firstChild?.nodeType === Node.TEXT_NODE && li.firstChild.textContent?.trim()
              || firstElement?.tagName === 'P' && firstElement.textContent?.trim())) {
            first.addRunToFront(new TextRun(marker));
          } else {
            // 空首段也保留标记，不能把父项标记附加到子列表上。
            children.unshift(new Paragraph({ children: [new TextRun(marker)] }));
          }
          result.push(...children);
        }
      } else if (node.tagName === 'PRE') {
        result.push(new Paragraph({ children: (node.textContent ?? '').split('\n').flatMap((line, index) => [new TextRun({ text: line, font: 'Consolas', size: 20, ...(index ? { break: 1 } : {}) })]) }));
      } else if (node.tagName === 'IMG') result.push(imageParagraph(await image(node)));
      else if (node.classList.contains('mica-image-wrap')) {
        for (const img of node.querySelectorAll<HTMLImageElement>('img')) result.push(imageParagraph(await image(img)));
      } else if (/^H[1-6]$/.test(node.tagName) || ['P', 'SUMMARY'].includes(node.tagName) || node.classList.contains('presentation-math')
        || (node.tagName === 'DIV' && !node.querySelector('p,div,table,ul,ol,pre,blockquote'))) {
        if (!node.textContent?.trim() && !node.querySelector('img,math')) continue;
        const level = Number(node.tagName[1]);
        result.push(new Paragraph({ ...paragraphStyle(node), heading: /^H/.test(node.tagName) ? [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6][level - 1] : undefined, children: await inline(node) }));
      } else if (node.tagName === 'HR') result.push(new Paragraph({ text: '────────────────────────' }));
      else result.push(...await blocks(node));
    }
    return result;
  }
  const children = await blocks(article);
  const doc = new Document({ creator: 'Mica', styles: { default: { document: { run: { font: 'Microsoft YaHei', size: 22 } } } },
    sections: [{ properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1134, bottom: 1134, left: 1134, right: 1134 } } }, children }] });
  return Packer.toBase64String(doc);
}
