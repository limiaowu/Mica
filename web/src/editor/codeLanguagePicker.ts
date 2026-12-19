import { $prose } from '@milkdown/utils';
import { Plugin } from '@milkdown/prose/state';
import { notify, on } from '../ipc/bridge';

let nextContext = 0;
import { codeLanguages, canonicalId } from './codeLanguages';
export { codeLanguages } from './codeLanguages';
const choices = [
  { name: 'Text（纯文本）', value: '', aliases: ['text', 'plain', '纯文本'] },
  ...codeLanguages.map(language => ({ name: language.name, value: canonicalId(language.name), aliases: language.alias })),
];

/** 只保留代码块内的触发按钮，搜索与选项全部由宿主原生 Flyout 承载。 */
export const codeLanguagePicker = $prose(() => new Plugin({
  view: view => {
    const names = new Map<string, string>();
    for (const choice of choices) {
      const display = choice.value === '' ? 'Text' : choice.name;
      for (const raw of [choice.value, ...choice.aliases, display]) {
        const key = raw.toLowerCase();
        if (!names.has(key)) names.set(key, display);
      }
    }
    const buttonSelector = '.milkdown-code-block .language-button';
    const syncLabel = (button: Element) => {
      const label = Array.from(button.childNodes).find(node => node.nodeType === Node.TEXT_NODE);
      if (!label) return;
      const raw = label.textContent?.trim() ?? '';
      const name = names.get(raw.toLowerCase());
      if (name && raw !== name) label.textContent = name;
    };
    // 普通正文的每次输入也会触发整棵 PM DOM 的 MutationObserver。只检查真正变化的
    // 代码按钮与新挂载的代码块，不能逐键遍历长文档中的所有语言按钮。
    const observer = new MutationObserver(records => {
      if (view.isDestroyed) return;
      const changed = new Set<Element>();
      for (const record of records) {
        const target = record.target instanceof Element ? record.target : record.target.parentElement;
        const button = target?.closest(buttonSelector);
        if (button) changed.add(button);
        if (record.type !== 'childList') continue;
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches(buttonSelector)) changed.add(node);
          node.querySelectorAll(buttonSelector).forEach(item => changed.add(item));
        }
      }
      for (const button of changed) {
        if (view.dom.contains(button)) syncLabel(button);
      }
    });
    observer.observe(view.dom, { childList: true, subtree: true, characterData: true });
    view.dom.querySelectorAll(buttonSelector).forEach(syncLabel);
    let context: { id: number; pos: number; doc: typeof view.state.doc } | null = null;
    const buttonAt = (event: Event) => (event.target as Element | null)?.closest?.('.milkdown-code-block .language-button');
    const open = (button: Element) => {
      if (!view.editable) return;
      const block = button.closest('.milkdown-code-block');
      let pos: number | null = null;
      view.state.doc.descendants((node, at) => {
        if (node.type.name !== 'code_block') return true;
        if (view.nodeDOM(at) === block) pos = at;
        return false;
      });
      if (pos == null) return;
      const rect = button.getBoundingClientRect();
      context = { id: ++nextContext, pos, doc: view.state.doc };
      notify('host.codeLanguageMenu', { id: context.id, x: rect.left, y: rect.bottom,
        current: String(view.state.doc.nodeAt(pos)?.attrs.language ?? ''), languages: choices });
    };
    const down = (event: MouseEvent) => {
      if (event.button !== 0 || !buttonAt(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const click = (event: MouseEvent) => {
      const button = buttonAt(event);
      if (!button) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      open(button);
    };
    const key = (event: KeyboardEvent) => {
      const button = buttonAt(event);
      if (!button || !['Enter', ' '].includes(event.key)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      open(button);
    };
    const unsubscribe = on('editor.codeLanguage', params => {
      const saved = context;
      if (!saved || params.id !== saved.id) return;
      context = null;
      if (view.isDestroyed || !view.editable || view.state.doc !== saved.doc || typeof params.language !== 'string') return;
      if (!choices.some(choice => choice.value === params.language)) return;
      const node = view.state.doc.nodeAt(saved.pos);
      if (node?.type.name !== 'code_block') return;
      view.dispatch(view.state.tr.setNodeMarkup(saved.pos, undefined, { ...node.attrs, language: params.language }));
    });
    view.dom.addEventListener('mousedown', down, true);
    view.dom.addEventListener('click', click, true);
    view.dom.addEventListener('keydown', key, true);
    return { destroy: () => {
      context = null;
      unsubscribe();
      observer.disconnect();
      view.dom.removeEventListener('mousedown', down, true);
      view.dom.removeEventListener('click', click, true);
      view.dom.removeEventListener('keydown', key, true);
    } };
  },
}));
