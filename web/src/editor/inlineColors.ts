// 颜色是标准 HTML 源码，只有简单的 mark/span 进入文字颜色协议；其他 HTML 继续走通用预览。
export interface ColorOpening { tag: 'mark' | 'span'; color: string; background: string; style: string }
export interface ColorRange extends ColorOpening { from: number; openEnd: number; closeFrom: number; to: number; open: string }

export function colorOpening(raw: string): ColorOpening | null {
  const match = /^<(mark|span)\s*(?:style\s*=\s*(?:"([^"]*)"|'([^']*)'))?\s*>$/i.exec(raw);
  if (!match) return null;
  const tag = match[1].toLowerCase() as 'mark' | 'span';
  const css = document.createElement('span').style;
  css.cssText = match[2] ?? match[3] ?? '';
  // 不将含布局、字体或其他属性的任意 span 重解释为颜色标签。
  if (Array.from(css).some(name => name !== 'color' && name !== 'background-color')) return null;
  if (tag === 'span' && !css.color && !css.backgroundColor) return null;
  const declarations: string[] = [];
  // 嵌套装饰会合并到同一文本 span；未指定的属性不能用 inherit/transparent 覆盖外层颜色。
  if (css.color && css.color !== 'inherit') declarations.push(`color: ${css.color};`);
  if (css.backgroundColor) declarations.push(`background-color: ${css.backgroundColor};`);
  else if (tag === 'mark') declarations.push('background-color: var(--mica-highlight-bg, rgba(255,214,64,.3));');
  return { tag, color: css.color, background: css.backgroundColor, style: declarations.join(' ') };
}

export function colorRanges(tokens: readonly { kind: string; content: string; from: number; to: number }[]): ColorRange[] {
  const stack: Array<ColorOpening & { from: number; openEnd: number; open: string }> = [];
  const ranges: ColorRange[] = [];
  for (const token of [...tokens].sort((a, b) => a.from - b.from || a.to - b.to)) {
    if (token.kind !== 'html') continue;
    const opening = colorOpening(token.content);
    if (opening) stack.push({ ...opening, from: token.from, openEnd: token.to, open: token.content });
    else {
      const closing = /^<\/(mark|span)\s*>$/i.exec(token.content);
      if (!closing) continue;
      const top = stack.at(-1);
      if (!top || top.tag !== closing[1].toLowerCase()) continue;
      stack.pop(); ranges.push({ ...top, closeFrom: token.from, to: token.to });
    }
  }
  return ranges.sort((a, b) => a.from - b.from || b.to - a.to);
}

export function coloredOpening(range: ColorRange, kind: 'foreground' | 'background', value: string): string {
  const css = document.createElement('span').style;
  const style = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(range.open);
  css.cssText = style?.[1] ?? style?.[2] ?? '';
  if (value) css.setProperty(kind === 'foreground' ? 'color' : 'background-color', value);
  else css.removeProperty(kind === 'foreground' ? 'color' : 'background-color');
  // 无自定义字色的 span 保留一个合法默认值，仍可通过同一入口再次改色。
  if (range.tag === 'span' && !css.length) css.color = 'inherit';
  return `<${range.tag}${css.length ? ` style="${css.cssText}"` : ''}>`;
}
