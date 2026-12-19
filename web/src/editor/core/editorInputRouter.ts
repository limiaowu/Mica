import type { EditorView } from '@milkdown/prose/view';

type ViewAction = (view: EditorView) => boolean;
type KeyAction = (view: EditorView, event: KeyboardEvent) => boolean;

export interface EditorInputActions {
  deleteActiveGroupImage: KeyAction;
  splitDetailsSummary: ViewAction;
  handleSelectionEnter: ViewAction;
  handleCtrlEnter: ViewAction;
  handleTableEnter: ViewAction;
  exitTableBelow: ViewAction;
  addTableRowBelow: ViewAction;
  handleHeadingEnter: ViewAction;
  liftEmptyListItemOnEnter: ViewAction;
  handleBlockquoteEnter: ViewAction;
  enterBeforeBoundaryListItem: ViewAction;
  insertInlineHardbreak: ViewAction;
  handleBlockBoundaryEnter: ViewAction;
  backspaceRemoveTaskMarker: ViewAction;
  liftEmptyListItemOnBackspace: ViewAction;
  liftEmptyBlockquoteOnBackspace: ViewAction;
  backspaceInCellToPrev: ViewAction;
  handleBlockBoundaryBackspace: ViewAction;
  headingBackspaceToParagraph: ViewAction;
  handleBlockBoundaryDelete: ViewAction;
  handleEscape: ViewAction;
  handleTab: (view: EditorView, shift: boolean) => boolean;
  arrowWithinGroup: (view: EditorView, direction: -1 | 1) => boolean;
  handleBlockBoundaryArrow: (view: EditorView, direction: -1 | 1) => boolean;
}

/**
 * 编辑器键盘规则的唯一入口。这里固定优先级，具体节点行为仍由各功能模块负责。
 * 图片相关顺序是兼容边界：组内子图由图册处理，整个图片/图册交给通用块边界。
 */
export function createEditorInputRouter(actions: EditorInputActions): KeyAction {
  return (view, event) => {
    // 输入法确认候选词时的 Enter 必须完整交给浏览器/IME，不能变成结构操作。
    if (event.isComposing || event.keyCode === 229) return false;
    if (actions.deleteActiveGroupImage(view, event)) return true;

    if (event.key === 'Enter') {
      // Enter / Ctrl+Enter 对非空文本或拖选范围都先执行“删选区并换行”；
      // 结构退出规则只处理空光标，不能把拖选错误地带到下一块内部。
      if (!event.shiftKey && actions.handleSelectionEnter(view)) return true;
      const mod = event.ctrlKey || event.metaKey;
      if (mod) {
        if (actions.exitTableBelow(view)) return true;
        return actions.handleCtrlEnter(view);
      }
      if (event.shiftKey) {
        if (actions.addTableRowBelow(view)) return true;
        if (actions.splitDetailsSummary(view)) return true;
        // 标题不保存段内 hardbreak；Shift+Enter 与 Enter 一样拆成下一行。
        if (actions.handleHeadingEnter(view)) return true;
        return actions.insertInlineHardbreak(view);
      }
      if (actions.splitDetailsSummary(view)) return true;
      // 表格里的 Enter 是单元格内换行；Shift+Enter / Ctrl+Enter 分别由上面增行、退出。
      if (actions.handleTableEnter(view)) return true;
      if (actions.handleBlockquoteEnter(view)) return true;
      if (actions.liftEmptyListItemOnEnter(view)) return true;
      if (actions.enterBeforeBoundaryListItem(view)) return true;
      if (actions.handleBlockBoundaryEnter(view)) return true;
      return false;
    }

    if (event.key === 'Backspace') {
      return (
        actions.backspaceRemoveTaskMarker(view) ||
        actions.liftEmptyListItemOnBackspace(view) ||
        actions.liftEmptyBlockquoteOnBackspace(view) ||
        actions.backspaceInCellToPrev(view) ||
        actions.headingBackspaceToParagraph(view) ||
        actions.handleBlockBoundaryBackspace(view)
      );
    }

    if (event.key === 'Delete') {
      return actions.handleBlockBoundaryDelete(view);
    }

    if (event.key === 'Escape') {
      return actions.handleEscape(view);
    }

    if (event.key === 'Tab') {
      return actions.handleTab(view, event.shiftKey);
    }

    if (event.key === 'ArrowRight') {
      return actions.arrowWithinGroup(view, 1) || actions.handleBlockBoundaryArrow(view, 1);
    }
    if (event.key === 'ArrowLeft') {
      return actions.arrowWithinGroup(view, -1) || actions.handleBlockBoundaryArrow(view, -1);
    }
    if (event.key === 'ArrowDown') {
      return actions.handleBlockBoundaryArrow(view, 1);
    }
    if (event.key === 'ArrowUp') {
      return actions.handleBlockBoundaryArrow(view, -1);
    }

    return false;
  };
}
