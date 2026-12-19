import { EditorState, Selection } from '@milkdown/prose/state';
import type { Node as ProseNode } from '@milkdown/prose/model';

import { RecentCache } from './recentCache';

type Serializer = (doc: ProseNode) => string;
export interface SourceBlock {
  pos: number;
  end: number;
  from: number;
  to: number;
  leading: number;
  text: string;
  state: EditorState;
}
const indexes = new RecentCache<ProseNode, SourceBlock[] | null>(4);
const texts = new RecentCache<ProseNode, string>(32);
const localBlocks = new WeakMap<ProseNode, { text: string; state?: EditorState }>();
let warmupEpoch = 0;

/** 解析/事务可能生成内容相等的新节点；逐字语义相等才沿用单块序列化。 */
export function reuseSourceBlockTexts(previous: ProseNode, next: ProseNode): void {
  const old: ProseNode[] = [], fresh: ProseNode[] = [];
  previous.forEach(node => old.push(node));
  next.forEach(node => fresh.push(node));
  const reuse = (a: ProseNode, b: ProseNode) => {
    if (a === b) return true;
    const cached = localBlocks.get(a);
    if (!a.eq(b)) return false;
    if (cached && !localBlocks.has(b)) localBlocks.set(b, { text: cached.text });
    return true;
  };
  let start = 0;
  while (start < Math.min(old.length, fresh.length) && reuse(old[start], fresh[start])) start++;
  let a = old.length - 1, b = fresh.length - 1;
  while (a >= start && b >= start && reuse(old[a], fresh[b])) { a--; b--; }
  if (a === b) for (let i = start; i <= a; i++) reuse(old[i], fresh[i]);
}

/** 全量解析后的普通段落改动，复用经验证的两侧规范文本。
 * 两个未变邻块都包含在局部序列化内，避免猜测块间换行；结构边界不满足时回退全文。
 */
export function reuseCheckpointSerialization(previous: ProseNode, next: ProseNode, serializer: Serializer): boolean {
  const clean = texts.get(previous);
  const blocks = indexes.get(previous);
  if (clean == null || !blocks || JSON.stringify(previous.attrs) !== JSON.stringify(next.attrs)) return false;
  const old: ProseNode[] = [], fresh: ProseNode[] = [];
  previous.forEach(node => old.push(node));
  next.forEach(node => fresh.push(node));
  let start = 0;
  while (start < Math.min(old.length, fresh.length) && old[start].eq(fresh[start])) start++;
  if (start === old.length && start === fresh.length) { texts.set(next, clean); return true; }
  let endA = old.length, endB = fresh.length;
  while (endA > start && endB > start && old[endA - 1].eq(fresh[endB - 1])) { endA--; endB--; }
  // 必须各有一个不变的非空普通块作为边界，空白和文首文尾仍走原序列化。
  if (start === 0 || endA === old.length || endB === fresh.length) return false;
  start--; endA++; endB++;
  const before = old.slice(start, endA), after = fresh.slice(start, endB);
  if ([...before, ...after].some(node => !['paragraph', 'heading'].includes(node.type.name))) return false;
  if (!before[0].textContent.trim() || !before[before.length - 1].textContent.trim()) return false;
  let pos = 0;
  for (let i = 0; i < start; i++) pos += old[i].nodeSize;
  const lastPos = pos + before.slice(0, -1).reduce((sum, node) => sum + node.nodeSize, 0);
  const left = blocks.find(block => block.pos === pos);
  const right = blocks.find(block => block.pos === lastPos);
  if (!left || !right) return false;
  const localBefore = serializer(previous.type.create(null, before)).trim();
  if (clean.slice(left.from, right.to) !== localBefore) return false;
  const localAfter = serializer(next.type.create(null, after)).trim();
  texts.set(next, clean.slice(0, left.from) + localAfter + clean.slice(right.to));
  return true;
}

/** 已验证的单块文本编辑可更新规范全文缓存，不再紧接着全文序列化。 */
export function rememberSourceTextChange(previous: ProseNode, next: ProseNode,
  before: string, after: string, change: { from: number; to: number; insert: string },
  serializer: Serializer, verifiedBlock?: SourceBlock): void {
  if (texts.get(previous) !== before ||
      after !== before.slice(0, change.from) + change.insert + before.slice(change.to)) return;
  const block = verifiedBlock ?? indexes.get(previous)?.find(item => change.from >= item.from && change.to <= item.to);
  if (!block) return;
  const oldNode = previous.nodeAt(block.pos);
  if (!oldNode || !['paragraph', 'heading', 'code_block', 'table'].includes(oldNode.type.name)) return;
  const index = previous.resolve(block.pos).index();
  const oldCount = previous.resolve(block.end).index() - index;
  const count = next.childCount - previous.childCount + oldCount;
  if (count < 1 || JSON.stringify(previous.attrs) !== JSON.stringify(next.attrs)) return;
  if (['code_block', 'table'].includes(oldNode.type.name) &&
      (count !== 1 || next.child(index).type !== oldNode.type)) return;
  for (let i = 0; i < index; i++) if (!previous.child(i).eq(next.child(i))) return;
  for (let i = index + oldCount; i < previous.childCount; i++)
    if (!previous.child(i).eq(next.child(i + count - oldCount))) return;
  const nodes: ProseNode[] = [];
  for (let i = index; i < index + count; i++) {
    const node = next.child(i);
    if (!['paragraph', 'heading', 'code_block', 'table'].includes(node.type.name)) return;
    nodes.push(node);
  }
  const local = serializer(next.type.create(null, nodes));
  const from = block.leading + change.from - block.from;
  const to = block.leading + change.to - block.from;
  if (local !== block.text.slice(0, from) + change.insert + block.text.slice(to)) return;
  if (count === 1) localBlocks.set(nodes[0], { text: local });
  reuseSourceBlockTexts(previous, next);
  texts.set(next, after);
}

/** 空闲时分批准备单块序列化；首次进入源码复用已经完成的片段。 */
export function warmSourceBlocks(doc: ProseNode, serializer: Serializer): void {
  const epoch = ++warmupEpoch;
  if (doc.content.size < 100_000) return;
  const nodes: ProseNode[] = [];
  doc.forEach(node => { if (node.textContent.trim()) nodes.push(node); });
  let index = 0;
  const step = (deadline: IdleDeadline) => {
    if (epoch !== warmupEpoch) return;
    const start = performance.now();
    let processed = 0;
    while (index < nodes.length && (processed === 0 ||
      (deadline.timeRemaining() > 1 && performance.now() - start < 5))) {
      const node = nodes[index++];
      processed++;
      if (!localBlocks.has(node)) {
        const localDoc = doc.type.create(null, node);
        localBlocks.set(node, { text: serializer(localDoc) });
      }
    }
    if (index < nodes.length) requestIdleCallback(step);
  };
  requestIdleCallback(step);
}

// 不可变文档按对象缓存；不会把临时标记文档写回编辑器或历史。
export function serializedDocument(doc: ProseNode, serializer: Serializer): string {
  let text = texts.get(doc);
  if (text === undefined) { text = serializer(doc); texts.set(doc, text); }
  return text;
}

// 仅在调用者已逐字验证“旧全文 + 单块新序列化 = 新全文”时复用原文。
// 这样源码检查点更新一个块后，无须为了位置索引再次序列化整个 PM 文档。
export function rememberSerializedDocument(doc: ProseNode, text: string): void {
  texts.set(doc, text);
}

/**
 * 一次建立顶层块索引。仅接受与完整序列化逐字一致、且块间只有空白的分段，
 * 保留列表/引用/表格的整个祖先结构；不能验证时返回 null，交回原有精确路径。
 * 定位探针随后只序列化目标块，不再为每个候选序列化整篇文章。
 */
export function sourceBlocks(doc: ProseNode, serializer: Serializer): SourceBlock[] | null {
  if (indexes.has(doc)) return indexes.get(doc)!;

  const clean = serializedDocument(doc, serializer);
  const blocks: SourceBlock[] = [];
  let cursor = 0;
  let valid = true;
  doc.forEach((node, pos) => {
    if (!valid) return;
    let local = localBlocks.get(node);
    if (!local) {
      const localDoc = doc.type.create(null, node);
      local = { text: serializedDocument(localDoc, serializer) };
      localBlocks.set(node, local);
    }
    const { text } = local;
    const trimmed = text.trim();
    // 空段属于块间空白；其精确光标位置仍由原来的书签/回退路径处理。
    if (!trimmed) return;
    const from = clean.indexOf(trimmed, cursor);
    if (from < 0 || clean.slice(cursor, from).trim()) { valid = false; return; }
    blocks.push({ pos, end: pos + node.nodeSize, from, to: from + trimmed.length,
      leading: text.length - text.trimStart().length, text,
      get state() {
        // 位置索引只需文本和边界；仅命中的块才需要带插件状态的局部 EditorState。
        return local!.state ??= EditorState.create({ doc: doc.type.create(null, node) });
      } });
    cursor = from + trimmed.length;
  });
  const result = valid && !clean.slice(cursor).trim() ? blocks : null;
  indexes.set(doc, result);
  texts.set(doc, clean);
  return result;

}

export function blockAtSource(doc: ProseNode, serializer: Serializer, offset: number): SourceBlock | null {
  const blocks = sourceBlocks(doc, serializer);
  if (!blocks?.length) return null;
  let low = 0, high = blocks.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const block = blocks[mid];
    if (offset < block.from) high = mid - 1;
    else if (offset > block.to) low = mid + 1;
    else return block;
  }
  // 空白中的光标使用相邻两块及中间真实空段作为局部文档，不能直接吸附到下一段。
  const left = blocks[high], right = blocks[low];
  if (!left || !right) return null;
  const localDoc = doc.type.create({ ...doc.attrs, micaWhitespace: null }, doc.content.cut(left.pos, right.end));
  const text = serializedDocument(localDoc, serializer);
  const leading = text.length - text.trimStart().length;
  const clean = serializedDocument(doc, serializer);
  if (clean.slice(left.from, right.to) !== text.trim()) return null;
  return { pos: left.pos, end: right.end, from: left.from, to: right.to, leading, text,
    state: EditorState.create({ doc: localDoc }) };
}

/** PM 空段没有非空源码索引；用左右语义块围住空段，在经过逐字验证的小文档里定位。 */
export function blockAtProse(doc: ProseNode, serializer: Serializer, pos: number): SourceBlock | null {
  const blocks = sourceBlocks(doc, serializer);
  if (!blocks?.length) return null;
  const direct = blocks.find(block => pos >= block.pos && pos <= block.end);
  if (direct) return direct;
  let left: SourceBlock | undefined;
  for (const block of blocks) { if (block.end >= pos) break; left = block; }
  const right = blocks.find(block => block.pos > pos);
  if (!left || !right) return null;
  const localDoc = doc.type.create({ ...doc.attrs, micaWhitespace: null }, doc.content.cut(left.pos, right.end));
  const text = serializedDocument(localDoc, serializer);
  if (serializedDocument(doc, serializer).slice(left.from, right.to) !== text.trim()) return null;
  return { pos: left.pos, end: right.end, from: left.from, to: right.to,
    leading: text.length - text.trimStart().length, text, state: EditorState.create({ doc: localDoc }) };
}

export function liftSelection(selection: Selection, doc: ProseNode, offset: number): Selection {
  const json = selection.toJSON();
  for (const key of ['anchor', 'head', 'pos']) {
    if (typeof json[key] === 'number') json[key] += offset;
  }
  return Selection.fromJSON(doc, json);
}
