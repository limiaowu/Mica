import { on, notify } from '../ipc/bridge';
import type { PresentationSnapshot } from './snapshot';
import 'katex/dist/katex.min.css';
import '../styles/editor.css';
import './presentation.css';

const viewport = document.querySelector<HTMLDivElement>('#viewport')!;
const stage = document.querySelector<HTMLDivElement>('#stage')!;
const paper = document.querySelector<HTMLElement>('#paper')!;
const article = document.querySelector<HTMLElement>('#document')!;
const canvas = document.querySelector<HTMLCanvasElement>('#ink')!;
const context = canvas.getContext('2d')!;
const laser = document.querySelector<HTMLDivElement>('#laser')!;
const blackout = document.querySelector<HTMLDivElement>('#blackout')!;
type Tool = 'pointer' | 'pan' | 'laser' | 'pen' | 'highlight' | 'rect' | 'ellipse';
type Point = { x: number; y: number };
type Stroke = { anchor: HTMLElement; points: Point[]; tool: Tool; color: string; width: number };
let tool: Tool = 'pointer', color = '#e53935', width = 3, zoom = 1, paperWidth = 1000;
let strokes: Stroke[] = [], undo: Stroke[][] = [], redo: Stroke[][] = [];
let drawing: Stroke | null = null;
let gesture: { id: number; x: number; y: number; left: number; top: number; pan: boolean } | null = null;
let space = false, frame = 0, chromeTimer = 0, chromeVisible = true;
let targetHeading: HTMLElement | null = null;
let headings: HTMLElement[] = [];
let activeHeading = -1, outlineFrame = 0;
function trackHeading() {
  if (outlineFrame) return;
  outlineFrame = requestAnimationFrame(() => {
    outlineFrame = 0;
    let index = -1;
    for (let i = 0; i < headings.length; i++) {
      if (!headings[i].getClientRects().length) continue;
      if (index < 0 || headings[i].getBoundingClientRect().top <= 48) index = i;
      else break;
    }
    if (index !== activeHeading) {
      activeHeading = index; notify('presentation.activeHeading', { index });
    }
  });
}
let loaded = false;
let layoutFrame = 0;
let highlightQueue = Promise.resolve();
// 序列化只保留显示 URL，不带编辑器观察器；由演示视口触发加载。
const imageObserver = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const img = entry.target.querySelector<HTMLImageElement>('img[data-presentation-src]');
    if (img) img.src = img.dataset.presentationSrc!;
    imageObserver.unobserve(entry.target);
  }
}, { root: viewport, rootMargin: '1400px 0px' });
const codeObserver = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    codeObserver.unobserve(entry.target);
    highlightQueue = highlightQueue.then(async () => {
      const { highlight } = await import('./highlight');
      await highlight(entry.target as HTMLElement);
    }).catch(error => console.warn('演示代码高亮不可用，保留纯文本', error));
  }
}, { root: viewport, rootMargin: '400px' });

function requestLayout() {
  if (!layoutFrame) layoutFrame = requestAnimationFrame(() => { layoutFrame = 0; layout(); });
}

function sendChrome(visible: boolean) {
  if (visible === chromeVisible) return;
  chromeVisible = visible; notify('presentation.chrome', { visible });
}
function wakeChrome() {
  sendChrome(true); clearTimeout(chromeTimer);
  chromeTimer = window.setTimeout(() => sendChrome(false), 3500);
}
function layout() {
  const scaledWidth = paperWidth * zoom;
  stage.style.width = `${Math.max(viewport.clientWidth, scaledWidth)}px`;
  stage.style.height = `${Math.max(viewport.clientHeight, paper.offsetHeight * zoom)}px`;
  paper.style.left = `${Math.max(0, (viewport.clientWidth - scaledWidth) / 2)}px`;
  paper.style.transform = `scale(${zoom})`;
  if (targetHeading) alignHeading(targetHeading);
  scheduleDraw(); trackHeading();
}
function scale(next: number, x = viewport.clientWidth / 2, y = viewport.clientHeight / 2) {
  if (gesture) return;
  targetHeading = null;
  const rect = paper.getBoundingClientRect();
  const anchor = { x: (x - rect.left) / zoom, y: (y - rect.top) / zoom };
  zoom = Math.max(.4, Math.min(4, next)); layout();
  const after = paper.getBoundingClientRect();
  viewport.scrollLeft += after.left + anchor.x * zoom - x;
  viewport.scrollTop += after.top + anchor.y * zoom - y;
  notify('presentation.zoom', { percent: Math.round(zoom * 100), factor: zoom });
}
function alignHeading(el: HTMLElement) {
  viewport.scrollTop += el.getBoundingClientRect().top - 36;
}
function jump(el: HTMLElement) {
  // 大纲可以命中折叠正文，先展开全部外层 details。
  for (let parent = el.parentElement; parent && parent !== article; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  targetHeading = el; layout();
}
function selectTool(next: Tool) {
  cancelGesture(); tool = next; document.body.dataset.tool = next;
  laser.hidden = true; notify('presentation.tool', { tool });
}
function saveUndo() { undo.push(strokes.slice()); redo = []; }
function hidden(el: HTMLElement) {
  for (let parent = el.parentElement; parent && parent !== article; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement && !parent.open && !parent.querySelector('summary')?.contains(el)) return true;
  }
  return false;
}
function scheduleDraw() { if (!frame) frame = requestAnimationFrame(draw); }
function draw() {
  frame = 0;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(innerWidth * dpr) || canvas.height !== Math.round(innerHeight * dpr)) {
    canvas.width = Math.round(innerWidth * dpr); canvas.height = Math.round(innerHeight * dpr);
    canvas.style.width = `${innerWidth}px`; canvas.style.height = `${innerHeight}px`;
  }
  context.setTransform(dpr, 0, 0, dpr, 0, 0); context.clearRect(0, 0, innerWidth, innerHeight);
  const geometry = new Map<HTMLElement, DOMRect>();
  for (const stroke of drawing ? [...strokes, drawing] : strokes) {
    if (hidden(stroke.anchor)) continue;
    let rect = geometry.get(stroke.anchor);
    if (!rect) { rect = stroke.anchor.getBoundingClientRect(); geometry.set(stroke.anchor, rect); }
    const points = stroke.points;
    if (!points.length) continue;
    context.save();
    // 代码块/宽表格内部也能横向滚动，批注随其内容移动而不是停在外框。
    for (let el: HTMLElement | null = stroke.anchor; el && el !== article; el = el.parentElement) {
      if (el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight) continue;
      const overflow = getComputedStyle(el);
      if (![overflow.overflowX, overflow.overflowY].some(value => ['auto', 'scroll', 'hidden'].includes(value))) continue;
      let clip = geometry.get(el);
      if (!clip) { clip = el.getBoundingClientRect(); geometry.set(el, clip); }
      context.beginPath(); context.rect(clip.left, clip.top, clip.width, clip.height); context.clip();
    }
    context.translate(rect.left - stroke.anchor.scrollLeft * zoom, rect.top - stroke.anchor.scrollTop * zoom); context.scale(zoom, zoom);
    context.strokeStyle = stroke.color; context.fillStyle = stroke.color;
    context.globalAlpha = stroke.tool === 'highlight' ? .3 : 1;
    context.lineWidth = stroke.width; context.lineCap = 'round'; context.lineJoin = 'round';
    const first = points[0], last = points[points.length - 1];
    context.beginPath();
    if (stroke.tool === 'rect') context.rect(Math.min(first.x, last.x), Math.min(first.y, last.y), Math.abs(last.x - first.x), Math.abs(last.y - first.y));
    else if (stroke.tool === 'ellipse') context.ellipse((first.x + last.x) / 2, (first.y + last.y) / 2, Math.abs(last.x - first.x) / 2, Math.abs(last.y - first.y) / 2, 0, 0, Math.PI * 2);
    else if (points.length === 1) { context.arc(first.x, first.y, stroke.width / 2, 0, Math.PI * 2); context.fill(); }
    else { context.moveTo(first.x, first.y); for (const point of points.slice(1)) context.lineTo(point.x, point.y); }
    context.stroke(); context.restore();
  }
}
function localPoint(e: PointerEvent, anchor: HTMLElement): Point {
  const rect = anchor.getBoundingClientRect();
  return { x: (e.clientX - rect.left) / zoom + anchor.scrollLeft, y: (e.clientY - rect.top) / zoom + anchor.scrollTop };
}
function cancelGesture() {
  drawing = null;
  if (gesture && viewport.hasPointerCapture(gesture.id)) viewport.releasePointerCapture(gesture.id);
  gesture = null; document.body.classList.remove('dragging'); scheduleDraw();
}

viewport.addEventListener('pointerdown', e => {
  if (!loaded || !blackout.hidden || gesture || (e.button !== 0 && e.button !== 1)) return;
  targetHeading = null;
  const pan = space || tool === 'pan' || e.button === 1;
  if (!pan && (tool === 'pointer' || tool === 'laser')) return;
  e.preventDefault();
  // 开始绘制/平移后收起原生浮层，不能在笔画跨到底部时再弹出并夺走捕获。
  clearTimeout(chromeTimer); sendChrome(false);
  gesture = { id: e.pointerId, x: e.clientX, y: e.clientY, left: viewport.scrollLeft, top: viewport.scrollTop, pan };
  viewport.setPointerCapture(e.pointerId);
  if (pan) document.body.classList.add('dragging');
  else {
    const anchor = (e.target as Element).closest<HTMLElement>('[data-presentation-anchor]') ?? article;
    drawing = { anchor, tool, color, width: tool === 'highlight' ? width * 6 : width, points: [localPoint(e, anchor)] };
    scheduleDraw();
  }
});
viewport.addEventListener('pointermove', e => {
  if (!gesture && e.clientY > innerHeight - 100) wakeChrome();
  laser.hidden = tool !== 'laser' || !blackout.hidden;
  laser.style.left = `${e.clientX}px`; laser.style.top = `${e.clientY}px`;
  if (!gesture || gesture.id !== e.pointerId) return;
  if (gesture.pan) {
    viewport.scrollLeft = gesture.left - (e.clientX - gesture.x);
    viewport.scrollTop = gesture.top - (e.clientY - gesture.y);
  } else if (drawing) {
    const p = localPoint(e, drawing.anchor), last = drawing.points[drawing.points.length - 1];
    if (drawing.tool === 'rect' || drawing.tool === 'ellipse') drawing.points[1] = p;
    else if (Math.hypot(p.x - last.x, p.y - last.y) * zoom >= 1.5) drawing.points.push(p);
    scheduleDraw();
  }
});
viewport.addEventListener('pointerup', e => {
  if (gesture?.id !== e.pointerId) return;
  if (drawing) {
    const end = localPoint(e, drawing.anchor);
    if (drawing.tool === 'rect' || drawing.tool === 'ellipse') drawing.points[1] = end;
    else drawing.points.push(end);
    saveUndo(); strokes.push(drawing);
  }
  cancelGesture();
});
viewport.addEventListener('pointercancel', cancelGesture);
viewport.addEventListener('lostpointercapture', cancelGesture);
viewport.addEventListener('pointerleave', () => { laser.hidden = true; });
viewport.addEventListener('scroll', () => { scheduleDraw(); trackHeading(); }, { passive: true });
article.addEventListener('scroll', scheduleDraw, { capture: true, passive: true });
viewport.addEventListener('wheel', e => {
  targetHeading = null;
  if (gesture) { e.preventDefault(); return; }
  if (e.ctrlKey) { e.preventDefault(); scale(zoom * Math.exp(-e.deltaY * .0015), e.clientX, e.clientY); }
}, { passive: false });
for (const event of ['dragstart', 'drop', 'contextmenu']) document.addEventListener(event, e => e.preventDefault());
article.addEventListener('click', e => {
  if (tool !== 'pointer') { e.preventDefault(); return; }
  const link = (e.target as Element).closest<HTMLAnchorElement>('a[href]');
  if (!link) return;
  e.preventDefault();
  if (link.getAttribute('href')?.startsWith('#')) {
    try {
      const id = decodeURIComponent(link.getAttribute('href')!.slice(1));
      const el = Array.from(article.querySelectorAll<HTMLElement>('[id],[name]')).find(el => el.id === id || el.getAttribute('name') === id);
      if (el) jump(el);
    } catch { /* 无效锚点不打断演示。 */ }
  }
});

function command(action: string, value?: unknown) {
  if (action === 'exit') { notify('presentation.exit'); return; }
  if (action === 'blackout') {
    cancelGesture(); blackout.hidden = !blackout.hidden; laser.hidden = true;
    clearTimeout(chromeTimer); sendChrome(blackout.hidden); notify('presentation.blackout', { active: !blackout.hidden }); return;
  }
  if (!blackout.hidden) return;
  if (action === 'tool') selectTool(value as Tool);
  else if (action === 'color') color = String(value);
  else if (action === 'width') width = Number(value) || 3;
  else if (action === 'zoomIn') scale(zoom + .1);
  else if (action === 'zoomOut') scale(zoom - .1);
  else if (action === 'zoom') scale(Number(value));
  else if (action === 'reset') scale(1);
  else if (action === 'outline') notify('presentation.outlineToggle');
  else if (action === 'chrome') { if (chromeVisible) { clearTimeout(chromeTimer); sendChrome(false); } else wakeChrome(); }
  else if (action === 'heading') { const heading = headings[Number(value)]; if (heading) jump(heading); }
  else if (action === 'undo' || action === 'redo') {
    cancelGesture(); const from = action === 'undo' ? undo : redo, to = action === 'undo' ? redo : undo;
    if (from.length) { to.push(strokes.slice()); strokes = from.pop()!; scheduleDraw(); }
  } else if (action === 'clear') { cancelGesture(); if (strokes.length) { saveUndo(); strokes = []; scheduleDraw(); } }
}
on('presentation.command', params => command(String(params.action), params.value));
window.addEventListener('keydown', e => {
  if (e.key === 'Escape') { e.preventDefault(); command('exit'); return; }
  if (e.key.toLowerCase() === 'b' && !e.ctrlKey && !e.altKey) { if (!e.repeat) command('blackout'); e.preventDefault(); return; }
  if (!blackout.hidden) { e.preventDefault(); return; }
  const key = e.key.toLowerCase();
  if (e.ctrlKey && key === 'z') command(e.shiftKey ? 'redo' : 'undo');
  else if (e.ctrlKey && key === 'y') command('redo');
  else if (e.ctrlKey && (key === '+' || key === '=')) command('zoomIn');
  else if (e.ctrlKey && key === '-') command('zoomOut');
  else if (e.ctrlKey && key === '0') command('reset');
  else if (e.ctrlKey || e.altKey || e.metaKey) return;
  else if (key === ' ') { space = true; document.body.classList.add('panning'); }
  else if (['v', 'h', 'l', 'p', 'i', 'r', 'e'].includes(key)) command('tool', ({ v: 'pointer', h: 'pan', l: 'laser', p: 'pen', i: 'highlight', r: 'rect', e: 'ellipse' } as Record<string, Tool>)[key]);
  else if (key === 'o') command('outline');
  else if (key === 't') command('chrome');
  else if (key === 'delete') command('clear');
  else if (['pagedown', 'pageup', 'arrowdown', 'arrowup', 'home', 'end', 'arrowleft', 'arrowright'].includes(key)) {
    targetHeading = null;
    if (key === 'home' || key === 'end') viewport.scrollTop = key === 'home' ? 0 : viewport.scrollHeight;
    else if (key === 'arrowleft' || key === 'arrowright') viewport.scrollLeft += key === 'arrowleft' ? -80 : 80;
    else viewport.scrollTop += (key === 'pageup' || key === 'arrowup' ? -1 : 1) * (key.startsWith('page') ? viewport.clientHeight * .85 : 80);
  } else return;
  e.preventDefault();
});
window.addEventListener('keyup', e => { if (e.key === ' ') { space = false; document.body.classList.remove('panning'); } });
window.addEventListener('blur', () => { space = false; document.body.classList.remove('panning'); laser.hidden = true; cancelGesture(); });
window.addEventListener('resize', requestLayout);
new ResizeObserver(requestLayout).observe(paper);
article.addEventListener('toggle', requestLayout, true);

on('presentation.load', params => {
  try {
  const snapshot = params as unknown as PresentationSnapshot;
  cancelGesture(); strokes = []; undo = []; redo = []; headings = []; activeHeading = -1; targetHeading = null; zoom = 1;
  document.body.classList.toggle('dark', snapshot.dark);
  document.body.classList.toggle('first-line-indent', snapshot.indent);
  for (const [key, value] of Object.entries(snapshot.variables)) document.body.style.setProperty(key, value);
  const configuredWidth = Number.parseFloat(snapshot.variables['--mica-editor-width']);
  paperWidth = Math.max(640, Math.min(1600, Number.isFinite(configuredWidth) ? configuredWidth + 140 : 1000));
  paper.style.width = `${paperWidth}px`;
  article.innerHTML = snapshot.html;
  imageObserver.disconnect();
  codeObserver.disconnect();
  for (const code of article.querySelectorAll<HTMLElement>('pre.presentation-code code[data-language]')) codeObserver.observe(code);
  // 每图恢复纯展示尺寸计算；无 NodeView、无编辑器、无保存回调。
  for (const img of article.querySelectorAll<HTMLImageElement>('img')) {
    img.decoding = 'async'; img.draggable = false;
    const wrap = img.closest<HTMLElement>('[data-presentation-image]');
    const metrics = () => {
      if (wrap && img.naturalWidth && img.naturalHeight) {
        const crop = wrap.dataset.crop?.split(',').map(Number);
        const valid = crop?.length === 4 && crop.every(Number.isFinite) && crop[2] > 0 && crop[3] > 0;
        const ratio = img.naturalWidth / img.naturalHeight * (valid ? crop![2] / crop![3] : 1);
        wrap.style.aspectRatio = String(ratio);
        wrap.style.setProperty('--mica-aspect', String(ratio));
        wrap.classList.remove('mica-image-deferred');
        if (wrap.hasAttribute('data-presentation-auto-width')) wrap.style.width = `${Math.round(img.naturalWidth * (valid ? crop![2] : 1))}px`;
        if (wrap.dataset.presentationImage === 'group') { wrap.style.flexGrow = String(ratio); wrap.style.setProperty('--mica-aspect', String(ratio)); }
      }
      requestLayout();
    };
    img.addEventListener('load', metrics, { once: true }); img.addEventListener('error', requestLayout, { once: true });
    if (img.complete) metrics();
    if (wrap && img.dataset.presentationSrc) imageObserver.observe(wrap);
  }
  headings = Array.from(article.querySelectorAll<HTMLElement>('[data-presentation-heading]'));
  notify('presentation.outline', { items: headings.map((el, index) => ({ index, level: Number(el.dataset.presentationHeading), text: el.textContent ?? '' })) });
  loaded = true; selectTool('pointer'); layout(); viewport.scrollTo(0, 0);
  wakeChrome(); notify('presentation.loaded');
  } catch (error) {
    notify('presentation.error', { message: error instanceof Error ? error.message : String(error) });
  }
});
notify('presentation.ready');
