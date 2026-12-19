import { Plugin, PluginKey, type Selection } from '@milkdown/prose/state';
import type { Node } from '@milkdown/prose/model';

/** Mica 只订阅文档/选区变化；状态初始化不得为了事件通知序列化全文。 */
export function createDocumentEventsPlugin(events: {
  changed: () => void;
  activity?: () => void;
  selection: (selection: Selection) => void;
  focus: (focused: boolean) => void;
}): Plugin {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let notified: Node | null = null;
  let pending: Node | null = null;
  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    pending = null;
  };
  return new Plugin({
    key: new PluginKey('mica-document-events'),
    state: {
      init: (_, state) => { cancel(); notified = state.doc; },
      apply: (tr, _, oldState) => {
        if (!tr.selection.eq(oldState.selection)) events.selection(tr.selection);
        if (!tr.docChanged || tr.getMeta('addToHistory') === false) return;
        events.activity?.();
        if (timer) clearTimeout(timer);
        pending = tr.doc;
        timer = setTimeout(() => {
          timer = null;
          const doc = pending;
          pending = null;
          if (doc && notified && !doc.eq(notified)) events.changed();
          notified = doc ?? notified;
        }, 200);
      },
    },
    props: {
      handleDOMEvents: {
        focus: () => { events.focus(true); return false; },
        blur: () => { events.focus(false); return false; },
      },
    },
    view: () => ({ destroy: cancel }),
  });
}
