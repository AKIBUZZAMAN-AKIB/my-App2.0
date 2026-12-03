const e="Kanagawa Dark",n="kanagawa-dark",c=2.2,o="GPL-3.0-or-later",r="Notesnook theme inspired by the colors of the famous painting by Katsushika Hokusai",a="dark",d=1,t=[{name:"ahbh"}],i={base:{primary:{accent:"#e6c384",paragraph:"#dcd7ba",background:"#1f1f28",border:"#2a2a37",heading:"#e6c384",icon:"#dcd7ba",separator:"#2a2a37",placeholder:"#54546d",hover:"#363646",accentForeground:"#1f1f28",backdrop:"#16161d99"},secondary:{accent:"#dcd7ba",paragraph:"#dcd7ba",background:"#16161d",border:"#2a2a37",heading:"#dcd7ba",icon:"#525255",separator:"#2a2a37",placeholder:"#54546d",hover:"#363646",accentForeground:"#16161d",backdrop:"#16161d99"},disabled:{accent:"#dcd7ba",paragraph:"#54546d",background:"#363646",border:"#2a2a37",heading:"#54546d",icon:"#54546d",separator:"#2a2a37",placeholder:"#54546d",hover:"#525255",accentForeground:"#16161d",backdrop:"#16161d99"},selected:{accent:"#e6c384",paragraph:"#dcd7ba",background:"#525255",border:"#34495e",heading:"#e6c384",icon:"#dcd7ba",separator:"#34495e",placeholder:"#dcd7ba",hover:"#525255",accentForeground:"#ffffff",backdrop:"#2c3e5099"},error:{accent:"#e82424",paragraph:"#e82424",background:"#1f1f28",border:"#2a2a37",heading:"#e82424",icon:"#e82424",separator:"#2a2a37",placeholder:"#54546d",hover:"#363646",accentForeground:"#16161d",backdrop:"#16161d99"},success:{accent:"#98bb6c",paragraph:"#98bb6c",background:"#1f1f28",border:"#2a2a37",heading:"#98bb6c",icon:"#98bb6c",separator:"#2a2a37",placeholder:"#54546d",hover:"#363646",accentForeground:"#16161d",backdrop:"#16161d99"}},statusBar:{primary:{paragraph:"#c4bd96",background:"#16161d",separator:"#16161d"}},list:{primary:{accent:"#dcd7ba",paragraph:"#dcd7ba",background:"#1f1f28",heading:"#c9bf96",icon:"#dcd7ba",hover:"#2a2a37"},secondary:{paragraph:"#e6e1d4",background:"#16161d"},selected:{paragraph:"#dcd7ba",background:"#16161d",border:"#2a2a37",heading:"#e6c384",hover:"#2a2a37"}},editor:{primary:{background:"#1f1f28",border:"#2a2a37"},secondary:{paragraph:"#dcd7ba",background:"#16161d",border:"#16161d"}},editorToolbar:{primary:{background:"#16161d",hover:"#363646"},secondary:{background:"#16161d"}},navigationMenu:{primary:{background:"#16161d",icon:"#dcd7ba"},selected:{paragraph:"#e6c384",background:"#2a2a37",icon:"#e6c384"}},contextMenu:{primary:{hover:"#16161d"}},sheet:{selected:{paragraph:"#dcd7ba"}}},l=`code[class*="language-"],
pre[class*="language-"] {
  background: var(--background-secondary);
  color: hsl(220, 14%, 71%);
  text-shadow: 0 1px rgba(0, 0, 0, 0.3);
  font-family: "Fira Code", "Fira Mono", Menlo, Consolas, "DejaVu Sans Mono",
    monospace;
  direction: ltr;
  text-align: left;
  white-space: pre;
  word-spacing: normal;
  word-break: normal;
  line-height: 1.5;
  -moz-tab-size: 2;
  -o-tab-size: 2;
  tab-size: 2;
  -webkit-hyphens: none;
  -moz-hyphens: none;
  -ms-hyphens: none;
  hyphens: none;
}
pre[class*="language-"] {
  padding: 1em;
  margin: 0.5em 0;
  overflow: auto;
  border-radius: 0.3em;
}
:not(pre) > code[class*="language-"] {
  padding: 0.2em 0.3em;
  border-radius: 0.3em;
  white-space: normal;
}
@media print {
  code[class*="language-"],
  pre[class*="language-"] {
    text-shadow: none;
  }
}
.token.comment,
.token.prolog,
.token.cdata {
  color: hsl(220, 10%, 40%);
}
.token.doctype,
.token.punctuation,
.token.entity {
  color: hsl(220, 14%, 71%);
}
.token.attr-name,
.token.class-name,
.token.boolean,
.token.constant,
.token.number,
.token.atrule {
  color: hsl(29, 54%, 61%);
}
.token.keyword {
  color: hsl(286, 60%, 67%);
}
.token.property,
.token.tag,
.token.symbol,
.token.deleted,
.token.important {
  color: hsl(355, 65%, 65%);
}
.token.selector,
.token.string,
.token.char,
.token.builtin,
.token.inserted,
.token.regex,
.token.attr-value,
.token.attr-value > .token.punctuation {
  color: hsl(95, 38%, 62%);
}
.token.variable,
.token.operator,
.token.function {
  color: hsl(207, 82%, 66%);
}
.token.url {
  color: hsl(187, 47%, 55%);
}
.token.attr-value > .token.punctuation.attr-equals,
.token.special-attr > .token.attr-value > .token.value.css {
  color: hsl(220, 14%, 71%);
}
.language-css .token.selector {
  color: hsl(355, 65%, 65%);
}
.language-css .token.property {
  color: hsl(220, 14%, 71%);
}
.language-css .token.function,
.language-css .token.url > .token.function {
  color: hsl(187, 47%, 55%);
}
.language-css .token.url > .token.string.url {
  color: hsl(95, 38%, 62%);
}
.language-css .token.important,
.language-css .token.atrule .token.rule {
  color: hsl(286, 60%, 67%);
}
.language-javascript .token.operator {
  color: hsl(286, 60%, 67%);
}
.language-javascript
  .token.template-string
  > .token.interpolation
  > .token.interpolation-punctuation.punctuation {
  color: hsl(5, 48%, 51%);
}
.language-json .token.operator {
  color: hsl(220, 14%, 71%);
}
.language-json .token.null.keyword {
  color: hsl(29, 54%, 61%);
}
.language-markdown .token.url,
.language-markdown .token.url > .token.operator,
.language-markdown .token.url-reference.url > .token.string {
  color: hsl(220, 14%, 71%);
}
.language-markdown .token.url > .token.content {
  color: hsl(207, 82%, 66%);
}
.language-markdown .token.url > .token.url,
.language-markdown .token.url-reference.url {
  color: hsl(187, 47%, 55%);
}
.language-markdown .token.blockquote.punctuation,
.language-markdown .token.hr.punctuation {
  color: hsl(220, 10%, 40%);
  font-style: italic;
}
.language-markdown .token.code-snippet {
  color: hsl(95, 38%, 62%);
}
.language-markdown .token.bold .token.content {
  color: hsl(29, 54%, 61%);
}
.language-markdown .token.italic .token.content {
  color: hsl(286, 60%, 67%);
}
.language-markdown .token.strike .token.content,
.language-markdown .token.strike .token.punctuation,
.language-markdown .token.list.punctuation,
.language-markdown .token.title.important > .token.punctuation {
  color: hsl(355, 65%, 65%);
}
.token.bold {
  font-weight: bold;
}
.token.comment,
.token.italic {
  font-style: italic;
}
.token.entity {
  cursor: help;
}
.token.namespace {
  opacity: 0.8;
}
.token.token.tab:not(:empty):before,
.token.token.cr:before,
.token.token.lf:before,
.token.token.space:before {
  color: hsla(220, 14%, 71%, 0.15);
  text-shadow: none;
}
div.code-toolbar > .toolbar.toolbar > .toolbar-item {
  margin-right: 0.4em;
}
div.code-toolbar > .toolbar.toolbar > .toolbar-item > button,
div.code-toolbar > .toolbar.toolbar > .toolbar-item > a,
div.code-toolbar > .toolbar.toolbar > .toolbar-item > span {
  background: hsl(220, 13%, 26%);
  color: hsl(220, 9%, 55%);
  padding: 0.1em 0.4em;
  border-radius: 0.3em;
}
div.code-toolbar > .toolbar.toolbar > .toolbar-item > button:hover,
div.code-toolbar > .toolbar.toolbar > .toolbar-item > button:focus,
div.code-toolbar > .toolbar.toolbar > .toolbar-item > a:hover,
div.code-toolbar > .toolbar.toolbar > .toolbar-item > a:focus,
div.code-toolbar > .toolbar.toolbar > .toolbar-item > span:hover,
div.code-toolbar > .toolbar.toolbar > .toolbar-item > span:focus {
  background: hsl(220, 13%, 28%);
  color: hsl(220, 14%, 71%);
}
.line-highlight.line-highlight {
  background: hsla(220, 100%, 80%, 0.04);
}
.line-highlight.line-highlight:before,
.line-highlight.line-highlight[data-end]:after {
  background: hsl(220, 13%, 26%);
  color: hsl(220, 14%, 71%);
  padding: 0.1em 0.6em;
  border-radius: 0.3em;
  box-shadow: 0 2px 0 0 rgba(0, 0, 0, 0.2); 
}
pre[id].linkable-line-numbers.linkable-line-numbers
  span.line-numbers-rows
  > span:hover:before {
  background-color: hsla(220, 100%, 80%, 0.04);
}
.line-numbers.line-numbers .line-numbers-rows,
.command-line .command-line-prompt {
  border-right-color: hsla(220, 14%, 71%, 0.15);
}
.line-numbers .line-numbers-rows > span:before,
.command-line .command-line-prompt > span:before {
  color: hsl(220, 14%, 45%);
}
.rainbow-braces .token.token.punctuation.brace-level-1,
.rainbow-braces .token.token.punctuation.brace-level-5,
.rainbow-braces .token.token.punctuation.brace-level-9 {
  color: hsl(355, 65%, 65%);
}
.rainbow-braces .token.token.punctuation.brace-level-2,
.rainbow-braces .token.token.punctuation.brace-level-6,
.rainbow-braces .token.token.punctuation.brace-level-10 {
  color: hsl(95, 38%, 62%);
}
.rainbow-braces .token.token.punctuation.brace-level-3,
.rainbow-braces .token.token.punctuation.brace-level-7,
.rainbow-braces .token.token.punctuation.brace-level-11 {
  color: hsl(207, 82%, 66%);
}
.rainbow-braces .token.token.punctuation.brace-level-4,
.rainbow-braces .token.token.punctuation.brace-level-8,
.rainbow-braces .token.token.punctuation.brace-level-12 {
  color: hsl(286, 60%, 67%);
}
pre.diff-highlight > code .token.token.deleted:not(.prefix),
pre > code.diff-highlight .token.token.deleted:not(.prefix) {
  background-color: hsla(353, 100%, 66%, 0.15);
}
pre.diff-highlight > code .token.token.deleted:not(.prefix)::-moz-selection,
pre.diff-highlight > code .token.token.deleted:not(.prefix) *::-moz-selection,
pre > code.diff-highlight .token.token.deleted:not(.prefix)::-moz-selection,
pre > code.diff-highlight .token.token.deleted:not(.prefix) *::-moz-selection {
  background-color: hsla(353, 95%, 66%, 0.25);
}
pre.diff-highlight > code .token.token.deleted:not(.prefix)::selection,
pre.diff-highlight > code .token.token.deleted:not(.prefix) *::selection,
pre > code.diff-highlight .token.token.deleted:not(.prefix)::selection,
pre > code.diff-highlight .token.token.deleted:not(.prefix) *::selection {
  background-color: hsla(353, 95%, 66%, 0.25);
}
pre.diff-highlight > code .token.token.inserted:not(.prefix),
pre > code.diff-highlight .token.token.inserted:not(.prefix) {
  background-color: hsla(137, 100%, 55%, 0.15);
}
pre.diff-highlight > code .token.token.inserted:not(.prefix)::-moz-selection,
pre.diff-highlight > code .token.token.inserted:not(.prefix) *::-moz-selection,
pre > code.diff-highlight .token.token.inserted:not(.prefix)::-moz-selection,
pre > code.diff-highlight .token.token.inserted:not(.prefix) *::-moz-selection {
  background-color: hsla(135, 73%, 55%, 0.25);
}
pre.diff-highlight > code .token.token.inserted:not(.prefix)::selection,
pre.diff-highlight > code .token.token.inserted:not(.prefix) *::selection,
pre > code.diff-highlight .token.token.inserted:not(.prefix)::selection,
pre > code.diff-highlight .token.token.inserted:not(.prefix) *::selection {
  background-color: hsla(135, 73%, 55%, 0.25);
}
.prism-previewer.prism-previewer:before,
.prism-previewer-gradient.prism-previewer-gradient div {
  border-color: hsl(224, 13%, 17%);
}
.prism-previewer-color.prism-previewer-color:before,
.prism-previewer-gradient.prism-previewer-gradient div,
.prism-previewer-easing.prism-previewer-easing:before {
  border-radius: 0.3em;
}
.prism-previewer.prism-previewer:after {
  border-top-color: hsl(224, 13%, 17%);
}
.prism-previewer-flipped.prism-previewer-flipped.after {
  border-bottom-color: hsl(224, 13%, 17%);
}
.prism-previewer-angle.prism-previewer-angle:before,
.prism-previewer-time.prism-previewer-time:before,
.prism-previewer-easing.prism-previewer-easing {
  background: hsl(219, 13%, 22%);
}
.prism-previewer-angle.prism-previewer-angle circle,
.prism-previewer-time.prism-previewer-time circle {
  stroke: hsl(220, 14%, 71%);
  stroke-opacity: 1;
}
.prism-previewer-easing.prism-previewer-easing circle,
.prism-previewer-easing.prism-previewer-easing path,
.prism-previewer-easing.prism-previewer-easing line {
  stroke: hsl(220, 14%, 71%);
}
.prism-previewer-easing.prism-previewer-easing circle {
  fill: transparent;
}`,s={name:e,id:n,version:2.2,license:o,description:r,colorScheme:a,compatibilityVersion:1,authors:t,scopes:i,codeBlockCSS:l};export{t as authors,l as codeBlockCSS,a as colorScheme,d as compatibilityVersion,s as default,r as description,n as id,o as license,e as name,i as scopes,c as version};
