import { unified, type Plugin } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { request } from '../ipc/bridge';
import { parseImgHtml, parseCropAttr, serializeImg, type ImageAttrs } from '../editor/imageNode';

interface Ast { type: string; url?: string; alt?: string; title?: string; identifier?: string; value?: string; children?: Ast[]; position?: { start: { offset: number }; end: { offset: number } } }
export interface AssetResult { body: string; images: number; references: number; warnings: string[] }
// Milkdown 和独立扫描器锁定了不同的 unified 11 补丁版本，插件运行协议相同，类型在此统一。
const parser = unified().use(remarkParse as unknown as Plugin).use(remarkGfm as unknown as Plugin).use(remarkMath as unknown as Plugin);
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

export async function rewriteLinks(body: string): Promise<string> {
  const nodes: Ast[] = [];
  const walk = (node: Ast) => { if ((node.type === 'link' || node.type === 'definition') && node.url) nodes.push(node); node.children?.forEach(walk); };
  walk(parser.parse(body) as unknown as Ast);
  const edits: { from: number; to: number; text: string }[] = [];
  for (const node of nodes) {
    const from = node.position!.start.offset, to = node.position!.end.offset;
    const url = await request<string>('export.link', { url: node.url });
    if (url === node.url) continue;
    const raw = body.slice(from, to);
    if (node.type === 'link') {
      const last = node.children?.at(-1)?.position?.end.offset;
      const close = raw.indexOf('](', last === undefined ? 0 : last - from);
      if (close >= 0) edits.push({ from, to, text: `${raw.slice(0, close + 1)}(<${url}>${node.title ? ` "${esc(node.title)}"` : ''})` });
    } else {
      const colon = raw.indexOf(']:');
      if (colon >= 0) edits.push({ from, to, text: `${raw.slice(0, colon + 2)} <${url}>${node.title ? ` "${esc(node.title)}"` : ''}` });
    }
  }
  for (const edit of edits.sort((a, b) => b.from - a.from)) body = body.slice(0, edit.from) + edit.text + body.slice(edit.to);
  return body;
}

export async function loadImage(src: string): Promise<HTMLImageElement> {
  const img = new Image(); img.src = src;
  await img.decode();
  return img;
}

// 烘焙视觉属性，避免普通 Markdown 阅读器忽略 data-crop。尺寸以导出正文宽度为基准。
async function bake(data: string, attrs: ImageAttrs): Promise<string> {
  const img = await loadImage(data), crop = parseCropAttr(attrs.crop);
  const x = (crop?.L ?? 0) * img.naturalWidth, y = (crop?.T ?? 0) * img.naturalHeight;
  const sw = (crop?.W ?? 1) * img.naturalWidth, sh = (crop?.H ?? 1) * img.naturalHeight;
  const width = attrs.width?.endsWith('%') ? 698 * parseFloat(attrs.width) / 100 : parseFloat(attrs.width ?? '') || Math.min(sw, 698);
  const w = Math.max(1, Math.min(4096, width)), h = Math.max(1, w * sh / sw);
  const scale = Math.min(2, 8192 / Math.max(w, h));
  const canvas = document.createElement('canvas'); canvas.width = Math.ceil(w * scale); canvas.height = Math.ceil(h * scale);
  const ctx = canvas.getContext('2d')!; ctx.scale(scale, scale);
  const b = Math.min(attrs.border ?? 0, w / 2, h / 2), r = Math.min(attrs.radius ?? 2, w / 2, h / 2);
  ctx.save(); ctx.beginPath(); ctx.roundRect(0, 0, w, h, r); ctx.clip();
  ctx.translate(attrs.flipH ? w : 0, attrs.flipV ? h : 0); ctx.scale(attrs.flipH ? -1 : 1, attrs.flipV ? -1 : 1);
  ctx.drawImage(img, x, y, sw, sh, b, b, Math.max(1, w - b * 2), Math.max(1, h - b * 2)); ctx.restore();
  if (b) { ctx.strokeStyle = '#202020'; ctx.lineWidth = b; ctx.beginPath(); ctx.roundRect(b / 2, b / 2, w - b, h - b, Math.max(0, r - b / 2)); ctx.stroke(); }
  return canvas.toDataURL('image/png');
}

export async function collectAssets(body: string, extract: boolean, format: string): Promise<AssetResult> {
  const formatted = format !== 'Markdown';
  const tree = parser.parse(body) as unknown as Ast;
  const patches: { from: number; to: number; text: string }[] = [];
  const definitions = new Map<string, Ast>();
  const walk = (node: Ast, fn: (n: Ast) => void) => { fn(node); node.children?.forEach(n => walk(n, fn)); };
  walk(tree, n => { if (n.type === 'definition') definitions.set(n.identifier!, n); });
  const refs: { from: number; to: number; attrs: ImageAttrs; html?: HTMLImageElement }[] = [];
  const literalHtml: string[] = [];
  walk(tree, n => {
    if (!n.position) return;
    if (n.type === 'image' || n.type === 'imageReference') {
      if (literalHtml.length) return;
      const image = n.type === 'image' ? n : definitions.get(n.identifier!);
      if (image?.url) refs.push({ from: n.position.start.offset, to: n.position.end.offset,
        attrs: { src: image.url, alt: n.alt ?? '', title: image.title ?? null, caption: '', width: null, align: null, crop: null, radius: null, border: null, flipH: false, flipV: false } });
    } else if (n.type === 'html') {
      const raw = body.slice(n.position.start.offset, n.position.end.offset);
      // 完整标签逐个走，避免匹配属性引号中的 <img>，并跨行内 HTML 节点维护 code/pre 范围。
      for (const m of raw.matchAll(/<!--[\s\S]*?-->|<\/?[a-z][\w:-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
        const literal = /^<(\/?)(pre|code|script|style)\b/i.exec(m[0]);
        if (literal) {
          if (literal[1]) { if (literalHtml.at(-1) === literal[2].toLowerCase()) literalHtml.pop(); }
          else literalHtml.push(literal[2].toLowerCase());
          continue;
        }
        if (literalHtml.length || !/^<img\b/i.test(m[0])) continue;
        const template = document.createElement('template'); template.innerHTML = m[0];
        const image = template.content.querySelector('img');
        const attrs = image ? parseImgHtml(image.outerHTML) : null;
        if (attrs && image) refs.push({ from: n.position.start.offset + m.index!, to: n.position.start.offset + m.index! + m[0].length, attrs, html: image });
      }
    }
  });
  const warnings: string[] = [], cache = new Map<string, { dest: string; gif: boolean }>();
  let images = 0;
  for (const ref of refs) {
    const a = ref.attrs;
    const styled = !!(a.crop || a.flipH || a.flipV || a.radius || a.border);
    if (/^https?:/i.test(a.src) && !styled && !formatted) { warnings.push(`保留网络图片：${a.src}`); continue; }
    if (/^data:/i.test(a.src) && !extract && !styled && !formatted) continue;
    try {
      const key = JSON.stringify([a.src, styled ? a : null]);
      let cached = cache.get(key);
      if (!cached) {
        const original = /^data:/i.test(a.src) ? a.src : await request<string>('export.image', { src: a.src }, 30000);
        const preserveGif = (format === 'HTML' || format === 'Word') && /^data:image\/gif[;,]/i.test(original);
        const data = styled && !preserveGif ? await bake(original, a) : original;
        const dest = await request<string>('export.asset', { data }, 30000);
        cached = { dest, gif: preserveGif }; cache.set(key, cached); images++;
      }
      const { dest, gif } = cached;
      if (gif && styled) warnings.push('GIF 已保留原始动画，忽略裁剪、翻转、圆角和边框。');
      const attrs = { ...a, src: dest };
      if (styled) {
        attrs.crop = null; attrs.flipH = false; attrs.flipV = false; attrs.radius = 0; attrs.border = 0;
        // 烘焙图以两倍像素输出；明确保留显示宽度，防止回到 Mica 时放大。
        if (!attrs.width && !gif) {
          const original = /^data:/i.test(a.src) ? a.src : await request<string>('export.image', { src: a.src }, 30000);
          const img = await loadImage(original);
          attrs.width = `${Math.min(698, img.naturalWidth * (parseCropAttr(a.crop)?.W ?? 1))}px`;
        }
      }
      let text: string;
      if (ref.html) {
        // 只更新与资产相关的属性，保留通用 HTML 的高度、类名、提示和其他样式。
        const image = ref.html; image.setAttribute('src', dest);
        if (image.hasAttribute('srcset')) { image.removeAttribute('srcset'); warnings.push('图片 srcset 已移除，使用打包后的主图。'); }
        if (styled) {
          image.removeAttribute('data-crop'); image.removeAttribute('data-flip');
          image.style.borderRadius = '0'; image.style.border = '0'; image.style.width = attrs.width ?? '';
        }
        text = image.outerHTML;
      } else text = styled ? serializeImg(attrs)
        : `![${a.alt.replace(/[\\\[\]]/g, '\\$&')}](<${dest}>${a.title ? ` "${esc(a.title)}"` : ''})`;
      patches.push({ from: ref.from, to: ref.to, text });
    } catch (error) {
      // 有样式的图片失败不能静默输出原图；其余缺图也让用户在预检中明确看到。
      if (styled) throw new Error(`无法保留图片外观：${a.src}。${String(error)}`);
      warnings.push(`图片未打包：${a.src}（${String(error)}）`);
    }
  }
  for (const p of patches.sort((a, b) => b.from - a.from)) body = body.slice(0, p.from) + p.text + body.slice(p.to);
  return { body, images, references: refs.length, warnings };
}
