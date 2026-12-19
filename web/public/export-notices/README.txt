Mica export dependencies

mathml2omml 0.5.0 (Johannes Wilm and contributors), LGPL-3.0-or-later:
https://github.com/fiduswriter/mathml2omml/tree/v0.5.0

mathml2omml.js is the unmodified npm distribution, loaded as a separate ES module.
The matching 0.5.0 preferred source is included in mathml2omml_source.zip.
To modify this library, unpack its source, install its development dependencies,
run npm run transpile, then replace mathml2omml.js with dist/index.js.
The ES module must continue to export mml2omml. No application rebuild is needed.
Modification and reverse engineering for debugging such modifications are permitted.
See mathml2omml-LICENSE.txt and GPL-3.0.txt. Source archive retains upstream notices.

docx 9.7.1: MIT, https://github.com/dolanmiu/docx
html-to-image 1.11.13: MIT, https://github.com/bubkoo/html-to-image
See the accompanying license files. No changes were made to these libraries.

Mica's Word adapter source is web/src/export/word.ts in the Mica project.
