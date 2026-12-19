import { languages } from '@codemirror/language-data';
import { LanguageDescription } from '@codemirror/language';

export const canonicalId = (name: string) => ({ 'C++': 'cpp', 'C#': 'csharp', 'F#': 'fsharp' }[name]
  ?? name.toLowerCase().replace(/\s+/g, '-'));
// 显示名称、Markdown 标识与兼容别名各司其职；XAML 复用 XML 语法高亮。
export const codeLanguages = [
  ...languages.map(language => LanguageDescription.of({ name: language.name,
    alias: [...language.alias, canonicalId(language.name)], extensions: language.extensions,
    load: () => language.load() })),
  LanguageDescription.of({ name: 'XAML', alias: ['xaml'], extensions: ['xaml'],
    load: () => languages.find(language => language.name === 'XML')!.load() }),
];
