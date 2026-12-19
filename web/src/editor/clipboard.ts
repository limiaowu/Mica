/*
The MIT License (MIT)

Copyright (c) 2020-present Mirone

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
// 基于 Milkdown clipboard，保留原有解析/序列化；统一补全粘贴事务标记，供块边界光标规则处理。
import type { EditorView } from '@milkdown/prose/view'

import {
  editorViewOptionsCtx,
  parserCtx,
  schemaCtx,
  serializerCtx,
} from '@milkdown/core'
import { getNodeFromSchema, isTextOnlySlice } from '@milkdown/prose'
import {
  DOMParser,
  DOMSerializer,
  type Node as ProsemirrorNode,
  Slice,
} from '@milkdown/prose/model'
import { Plugin, PluginKey, TextSelection } from '@milkdown/prose/state'
import { $prose } from '@milkdown/utils'

type UnknownRecord = Record<string, unknown>
function isPureText(
  content: UnknownRecord | UnknownRecord[] | undefined | null
): boolean {
  if (!content) return false
  if (Array.isArray(content)) {
    if (content.length > 1) return false
    return isPureText(content[0])
  }

  const child = content.content
  if (child) return isPureText(child as UnknownRecord[])

  return content.type === 'text'
}



function dispatchPasteSlice(view: EditorView, slice: Slice): boolean {
  // 整表必须是闭合 slice；parseSlice 的开放深度会把表格内的段落误当作外围段落合并。
  if (slice.content.firstChild?.type.name === 'table' && slice.content.lastChild?.type.name === 'table') {
    const tr = view.state.tr;
    const { $from, empty } = tr.selection;
    const closed = new Slice(slice.content, 0, 0);
    if (empty && $from.parent.type.name === 'paragraph' && !$from.parent.content.size) {
      tr.replace($from.before(), $from.after(), closed);
    } else tr.replaceSelection(closed);
    view.dispatch(tr.setMeta('uiEvent', 'paste').scrollIntoView());
    return true;
  }
  const node = isTextOnlySlice(slice)
  if (node) {
    view.dispatch(view.state.tr.replaceSelectionWith(node, true).setMeta('uiEvent', 'paste').scrollIntoView())
    return true
  }

  try {
    view.dispatch(view.state.tr.replaceSelection(slice).setMeta('uiEvent', 'paste').scrollIntoView())
    return true
  } catch {
    return false
  }
}

/// The prosemirror plugin for clipboard.
export const clipboard = $prose((ctx) => {
  const schema = ctx.get(schemaCtx)

  // Set editable props for https://github.com/Milkdown/milkdown/issues/190
  ctx.update(editorViewOptionsCtx, (prev) => ({
    ...prev,
    editable: prev.editable ?? (() => true),
    transformPastedHTML: (html: string, view: EditorView) => {
      const prevTransform = prev.transformPastedHTML
      if (prevTransform) html = prevTransform(html, view)

      // Google Docs wraps pasted content in <b style="font-weight:normal;" id="docs-internal-guid-...">
      // This wrapper causes ProseMirror's parser to fail when parsing multiple tables.
      // Strip it so block content is at the top level.
      if (html.includes('docs-internal-guid')) {
        html = html.replace(
          /<b[^>]*id="docs-internal-guid[^"]*"[^>]*>([\s\S]*)<\/b>/,
          '$1'
        )
        // Also unwrap <div> elements that wrap tables.
        // Google Docs wraps each table in <div dir="ltr" ...><table>...</table></div>
        // These wrappers interfere with ProseMirror's parseSlice for multiple tables.
        html = html.replace(/<div[^>]*>(<table[\s\S]*?<\/table>)<\/div>/g, '$1')
      }
      return html
    },
  }))

  const key = new PluginKey('MILKDOWN_CLIPBOARD')
  const plugin = new Plugin({
    key,
    props: {
      handlePaste: (view, event, preProcessedSlice) => {
        const parser = ctx.get(parserCtx)
        const editable = view.props.editable?.(view.state)
        const { clipboardData } = event
        if (!editable || !clipboardData) return false

        const currentNode = view.state.selection.$from.node()
        if (currentNode.type.spec.code) return false

        const text = clipboardData.getData('text/plain')

        // if is copied from vscode, try to create a code block
        const vscodeData = clipboardData.getData('vscode-editor-data')
        if (vscodeData) {
          const data = JSON.parse(vscodeData)
          const language = data?.mode
          if (text && language) {
            const { tr } = view.state
            const codeBlock = getNodeFromSchema('code_block', schema)

            tr.replaceSelectionWith(codeBlock.create({ language }))
              .setSelection(
                TextSelection.near(
                  tr.doc.resolve(Math.max(0, tr.selection.from - 2))
                )
              )
              .insertText(text.replace(/\r\n?/g, '\n'))

            view.dispatch(tr.setMeta('uiEvent', 'paste').scrollIntoView())
            return true
          }
        }

        const html = clipboardData.getData('text/html')
        if (html.length === 0 && text.length === 0) return false

        // When HTML is present, use the pre-processed Slice from ProseMirror.
        // ProseMirror's parseFromClipboard already ran transformPastedHTML
        // (e.g. Google Docs wrapper stripping) and transformPasted (paste rules
        // like table header fix), producing a better Slice than re-parsing here.
        if (html.length > 0 && preProcessedSlice) {
          return dispatchPasteSlice(view, preProcessedSlice)
        }

        const domParser = DOMParser.fromSchema(schema)
        let dom: Node
        if (html.length === 0) {
          const slice = parser(text)
          if (!slice || typeof slice === 'string') return false

          dom = DOMSerializer.fromSchema(schema).serializeFragment(
            slice.content
          )
        } else {
          const template = document.createElement('template')
          template.innerHTML = html
          dom = template.content.cloneNode(true)
          template.remove()
        }

        const slice = domParser.parseSlice(dom)
        return dispatchPasteSlice(view, slice)
      },
      clipboardTextSerializer: (slice) => {
        const serializer = ctx.get(serializerCtx)
        const isText = isPureText(slice.content.toJSON())
        if (isText)
          return (slice.content as unknown as ProsemirrorNode).textBetween(
            0,
            slice.content.size,
            '\n\n'
          )

        const doc = schema.topNodeType.createAndFill(undefined, slice.content)
        if (!doc) return ''
        const value = serializer(doc)
        return value
      },
    },
  })

  return plugin
})
