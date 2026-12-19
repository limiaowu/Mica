const graphemes = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });
const words = new Intl.Segmenter('zh-CN', { granularity: 'word' });
export function countText(text: string) {
  // 流式计数，避免为长文档同时保留两整份 SegmentData 数组及 filter 副本。
  let charsWithSpaces = 0, chars = 0, han = 0, wordCount = 0;
  for (const part of graphemes.segment(text)) {
    if (!/^[\r\n]+$/u.test(part.segment)) charsWithSpaces++;
    if (!/^\s+$/u.test(part.segment)) chars++;
  }
  for (const _match of text.matchAll(/\p{Script=Han}/gu)) han++;
  for (const part of words.segment(text)) if (part.isWordLike) wordCount++;
  return { charsWithSpaces, chars, han, words: wordCount };
}
