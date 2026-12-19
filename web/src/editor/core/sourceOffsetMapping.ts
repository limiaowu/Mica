import { diff, type Change } from '@codemirror/merge';

// 仅保留当前一组文本，避免把每次输入的整篇字符串积累在缓存中。
let previous: { source: string; target: string; changes: readonly Change[] } | null = null;
function sourceChanges(source: string, target: string): readonly Change[] {
  if (!previous || previous.source !== source || previous.target !== target) {
    previous = { source, target, changes: diff(source, target, { timeout: 40, scanLimit: 2000 }) };
  }
  return previous.changes;
}

/** 编辑只能复用顺序 diff 中完整未变的区间，不能用差异内部的近似光标映射。 */
export function mapUnchangedSourceRange(source: string, target: string, from: number, to: number):
  { from: number; to: number } | null {
  if (from < 0 || to < from || to > source.length) return null;
  if (source === target) return { from, to };
  let startA = 0, startB = 0;
  for (const change of sourceChanges(source, target)) {
    if (from >= startA && to <= change.fromA) {
      const mapped = startB + from - startA;
      return source.slice(from, to) === target.slice(mapped, mapped + to - from)
        ? { from: mapped, to: mapped + to - from } : null;
    }
    if (from < change.toA) return null;
    startA = change.toA;
    startB = change.toB;
  }
  const mapped = startB + from - startA;
  return from >= startA && source.slice(from, to) === target.slice(mapped, mapped + to - from)
    ? { from: mapped, to: mapped + to - from } : null;
}

export function mapSourceOffset(source: string, target: string, offset: number): number {
  const at = Math.max(0, Math.min(offset, source.length));
  if (source === target) return at;
  let delta = 0;
  for (const change of sourceChanges(source, target)) {
    if (at < change.fromA) return at + delta;
    if (at === change.toA) return change.toB;
    if (at <= change.toA) {
      // 只在当前差异区内部夹取；绝不跨全文搜索另一份相同段落。
      return change.fromB + Math.min(at - change.fromA, change.toB - change.fromB);
    }
    delta = change.toB - change.toA;
  }
  return Math.max(0, Math.min(target.length, at + delta));
}
