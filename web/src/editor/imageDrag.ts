// 图册内部拖拽：只负责同一图册内的图片重排与分行。
//
// 单图、图册之间以及图册与正文之间不再支持跨边界拖动。以后若要做 Notion 式块拖拽，
// 应由统一块系统承担，而不是让图片组件独自维护正文、列表和图册三套落点语义。
import type { Node as ProseNode } from '@milkdown/prose/model';
import { NodeSelection } from '@milkdown/prose/state';
import type { EditorView } from '@milkdown/prose/view';
import type { ImageAttrs } from './imageNode';
import {
  flatToRowCol,
  flattenGrid,
  imageGroupActiveKey,
  normalizeRows,
  toGrid,
} from './imageGroup';

// 外部图片文件拖到现有图册时，createEditor 仍需由 DOM 反查图册节点位置。
// 该登记表不参与图册内部图片的跨容器移动。
export const galleryRegistry = new Map<HTMLElement, () => number | undefined>();

interface GroupDragSource {
  dom: HTMLElement;
  getPos: () => number | undefined;
  index: number;
}

type GalleryDrop =
  | { kind: 'gallery'; row: number; insertBefore: number }
  | { kind: 'gallery-newrow'; atRow: number };

const clamp = (value: number, min: number, max: number) =>
  Math.max(min, Math.min(max, value));

let galleryIndicator: HTMLElement | null = null;
let newRowIndicator: HTMLElement | null = null;

function clearIndicators(): void {
  galleryIndicator?.remove();
  newRowIndicator?.remove();
}

function showGalleryIndicator(groupDom: HTMLElement, rowEl: HTMLElement, col: number): void {
  newRowIndicator?.remove();
  const wraps = Array.from(
    rowEl.querySelectorAll(':scope > .mica-image-wrap'),
  ) as HTMLElement[];
  if (!galleryIndicator) {
    galleryIndicator = document.createElement('span');
    galleryIndicator.className = 'mica-group-drop-indicator';
  }
  if (galleryIndicator.parentElement !== groupDom) groupDom.appendChild(galleryIndicator);
  const ref = wraps.length === 0
    ? null
    : (col < wraps.length ? wraps[col] : wraps[wraps.length - 1]);
  const atEnd = col >= wraps.length;
  galleryIndicator.style.left = `${ref
    ? (atEnd ? ref.offsetLeft + ref.offsetWidth : ref.offsetLeft)
    : 8}px`;
  galleryIndicator.style.top = `${ref ? ref.offsetTop : 6}px`;
  galleryIndicator.style.height = `${ref ? ref.offsetHeight : 60}px`;
}

function showNewRowIndicator(groupDom: HTMLElement, atRow: number): void {
  galleryIndicator?.remove();
  const rows = Array.from(
    groupDom.querySelectorAll(':scope > .mica-gallery-row'),
  ) as HTMLElement[];
  if (!newRowIndicator) {
    newRowIndicator = document.createElement('span');
    newRowIndicator.className = 'mica-gallery-newrow-indicator';
  }
  if (newRowIndicator.parentElement !== groupDom) groupDom.appendChild(newRowIndicator);
  let top = 6;
  if (rows.length > 0) {
    if (atRow <= 0) top = rows[0].offsetTop - 3;
    else if (atRow >= rows.length) {
      const last = rows[rows.length - 1];
      top = last.offsetTop + last.offsetHeight + 3;
    } else {
      const previous = rows[atRow - 1];
      top = previous.offsetTop + previous.offsetHeight + 3;
    }
  }
  newRowIndicator.style.top = `${top}px`;
}

function insertBeforeInRow(rowEl: HTMLElement, clientX: number): number {
  const wraps = Array.from(
    rowEl.querySelectorAll(':scope > .mica-image-wrap'),
  ) as HTMLElement[];
  for (let index = 0; index < wraps.length; index += 1) {
    const rect = wraps[index].getBoundingClientRect();
    if (clientX < rect.left + rect.width / 2) return index;
  }
  return wraps.length;
}

function computeDrop(source: GroupDragSource, x: number, y: number): GalleryDrop | null {
  const hovered = document.elementFromPoint(x, y) as HTMLElement | null;
  const gallery = hovered?.closest('.mica-image-group');
  if (gallery !== source.dom) return null;

  const rows = Array.from(
    source.dom.querySelectorAll(':scope > .mica-gallery-row'),
  ) as HTMLElement[];
  if (rows.length === 0) return null;
  const rects = rows.map((row) => row.getBoundingClientRect());
  if (y < rects[0].top) return { kind: 'gallery-newrow', atRow: 0 };
  if (y > rects[rects.length - 1].bottom) {
    return { kind: 'gallery-newrow', atRow: rows.length };
  }
  for (let row = 0; row < rects.length; row += 1) {
    if (y > rects[row].bottom) continue;
    if (y < rects[row].top) return { kind: 'gallery-newrow', atRow: row };
    return {
      kind: 'gallery',
      row,
      insertBefore: insertBeforeInRow(rows[row], x),
    };
  }
  return null;
}

function insertIntoGrid(grid: ImageAttrs[][], drop: GalleryDrop, image: ImageAttrs): void {
  if (drop.kind === 'gallery-newrow') {
    grid.splice(clamp(drop.atRow, 0, grid.length), 0, [image]);
    return;
  }
  const row = clamp(drop.row, 0, Math.max(0, grid.length - 1));
  if (!grid[row]) grid[row] = [];
  grid[row].splice(clamp(drop.insertBefore, 0, grid[row].length), 0, image);
}

function performDrop(view: EditorView, source: GroupDragSource, drop: GalleryDrop): void {
  const pos = source.getPos();
  if (pos == null) return;
  const node: ProseNode | null = view.state.doc.nodeAt(pos);
  if (!node || node.type.name !== 'imageGroup') return;

  const images = (node.attrs.images as ImageAttrs[]) || [];
  const rows = normalizeRows(images, node.attrs.rows);
  const grid = toGrid(images, rows);
  const sourceCell = flatToRowCol(rows, source.index);
  const [moved] = grid[sourceCell.row]?.splice(sourceCell.col, 1) ?? [];
  if (!moved) return;

  if (drop.kind === 'gallery') {
    const insertBefore = drop.row === sourceCell.row && drop.insertBefore > sourceCell.col
      ? drop.insertBefore - 1
      : drop.insertBefore;
    insertIntoGrid(grid, { ...drop, insertBefore }, moved);
  } else {
    insertIntoGrid(grid, drop, moved);
  }

  const flattened = flattenGrid(grid);
  const movedIndex = flattened.images.indexOf(moved);
  const tr = view.state.tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      images: flattened.images,
      rows: flattened.rows,
    });
  tr.setMeta(imageGroupActiveKey, { pos, index: movedIndex });
  tr.setSelection(NodeSelection.create(tr.doc, pos));
  view.dispatch(tr);
}

/** 无修饰键按住图册子图后，超过阈值才启动同册重排。 */
export function startImageGroupDrag(
  view: EditorView,
  event: MouseEvent,
  source: GroupDragSource,
): void {
  const startX = event.clientX;
  const startY = event.clientY;
  let dragging = false;
  let drop: GalleryDrop | null = null;
  const sourceWrap = source.dom.querySelector(
    `.mica-image-wrap[data-index="${source.index}"]`,
  ) as HTMLElement | null;

  const onMove = (moveEvent: MouseEvent) => {
    if (!dragging) {
      if (Math.abs(moveEvent.clientX - startX) + Math.abs(moveEvent.clientY - startY) < 5) return;
      dragging = true;
      document.body.classList.add('mica-image-dragging');
      sourceWrap?.classList.add('mica-img-dragging');
      window.getSelection()?.removeAllRanges();
    }

    drop = computeDrop(source, moveEvent.clientX, moveEvent.clientY);
    if (!drop) {
      clearIndicators();
      return;
    }
    if (drop.kind === 'gallery') {
      const row = source.dom.querySelectorAll(':scope > .mica-gallery-row')[drop.row] as HTMLElement;
      showGalleryIndicator(source.dom, row, drop.insertBefore);
    } else {
      showNewRowIndicator(source.dom, drop.atRow);
    }
  };

  const onUp = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    if (!dragging) return;
    document.body.classList.remove('mica-image-dragging');
    sourceWrap?.classList.remove('mica-img-dragging');
    clearIndicators();
    if (drop) performDrop(view, source, drop);
    view.focus();
  };

  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}
