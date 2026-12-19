import { createEditor, parseExportDocument } from '../editor/createEditor';
import { buildPresentationSnapshot } from '../presentation/snapshot';
import { highlight } from '../presentation/highlight';
import { onRequest, notify, request } from '../ipc/bridge';
import { collectAssets, rewriteLinks } from './assets';
import 'katex/dist/katex.min.css';
import '../styles/editor.css';
import './export.css';

const article = document.getElementById('document')!;
let busy = false;
onRequest('export.render', async params => {
  if (busy) throw new Error('导出任务正在处理上一篇笔记。');
  busy = true;
  try {
    const body = String(params.body), format = String(params.format);
    document.body.style.setProperty('--mica-font-body', String(params.fontFamily || "'Segoe UI Variable', system-ui, sans-serif"));
    document.body.style.setProperty('--mica-font-size', `${Number(params.fontSize) || 15}px`);
    document.body.classList.toggle('first-line-indent', !!params.indent);
    const result = await collectAssets(await rewriteLinks(body), !!params.extract, format);
    if (format === 'Markdown') return { ...result, changed: result.body !== body };
    const doc = parseExportDocument(result.body);
    const snapshot = await buildPresentationSnapshot(doc, String(params.outputPath));
    article.innerHTML = snapshot.html;
    for (const details of article.querySelectorAll('details')) details.open = true;
    for (const img of article.querySelectorAll('img')) {
      try {
        const displaySrc = img.dataset.presentationSrc ?? img.getAttribute('src') ?? '';
        if (!displaySrc.startsWith('data:')) {
          const src = displaySrc.includes('img.mica.local') ? new URL(displaySrc).searchParams.get('p')! : displaySrc;
          img.src = await request<string>('export.image', { src, output: true }, 30000);
        } else img.src = displaySrc;
        await img.decode();
        delete img.dataset.presentationSrc;
        const wrap = img.closest<HTMLElement>('.mica-image-wrap');
        if (wrap) {
          wrap.classList.remove('mica-image-deferred');
          wrap.style.flexGrow = String(img.naturalWidth / img.naturalHeight);
        }
      } catch {
        const message = `图片无法读取：${img.alt || '未命名图片'}`;
        result.warnings.push(message);
        // 已报告缺图后不能再把损坏图交给 Word 解码，保留可见占位文字。
        img.replaceWith(document.createTextNode(`[${message}]`));
      }
    }
    await document.fonts.ready;
    for (const code of article.querySelectorAll<HTMLElement>('pre code[data-language]')) await highlight(code);
    // 字体、图片、高亮全部完成后才交给 Chromium 分页。
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    if (format === 'Word') {
      const { wordDocument } = await import('./word');
      const data = await wordDocument(article, result.warnings);
      return { ...result, body: data, changed: result.body !== body };
    }
    // PDF 直接打印当前页面，不必再次收集 HTML 字体资源。
    if (format === 'PDF') return { ...result, body: '', changed: result.body !== body };
    let css = '';
    // 引号内的数据 URI 可包含另一个 url(...)，必须把整个字符串作为单个资源读取。
    const cssUrl = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]+))\s*\)/g;
    for (const sheet of [...document.styleSheets]) {
      try {
        css += [...sheet.cssRules].map(r => r.cssText).join('\n').replace(cssUrl,
          (match, doubleQuoted: string, singleQuoted: string, bare: string) => {
            const url = doubleQuoted ?? singleQuoted ?? bare;
            return url.startsWith('data:') || url.startsWith('#') ? match : `url("${new URL(url, sheet.href ?? location.href).href}")`;
          });
      } catch { /* 没有跨源样式依赖。 */ }
    }
    const urls = [...new Set([...css.matchAll(cssUrl)].map(m => m[1] ?? m[2] ?? m[3])
      .filter(u => !u.startsWith('data:') && !u.startsWith('#')))];
    for (const url of urls) {
      const absolute = new URL(url, [...document.styleSheets].find(s => s.href)?.href ?? location.href).href;
      try {
        const response = await fetch(absolute); if (!response.ok) throw new Error('字体缺失');
        const blob = await response.blob();
        const data = await new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = reject; reader.readAsDataURL(blob); });
        css = css.split(url).join(data);
      } catch { const name = decodeURIComponent(new URL(url, location.href).pathname.split('/').pop() || '字体资源');
        result.warnings.push(`资源未嵌入：${name}。离线打开时部分字体或装饰可能使用替代样式。`); }
    }
    const bodyShell = document.createElement('body'); bodyShell.className = document.body.className; bodyShell.style.cssText = document.body.style.cssText;
    bodyShell.append(article.cloneNode(true));
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css.replace(/<\/style/gi, '<\\/style')}</style></head>${bodyShell.outerHTML}</html>`;
    return { ...result, body: html, changed: result.body !== body };
  } finally { busy = false; }
});
createEditor(document.getElementById('parser')!, '', '').then(() => notify('export.ready')).catch(error => notify('export.failed', { message: String(error) }));
