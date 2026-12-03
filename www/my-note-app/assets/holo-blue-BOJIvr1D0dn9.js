const e="Holo Blue",n="holo-blue",c=1,o="GPL-3.0-or-later",r="The default pitch black theme for Notesnook app modified for some tasty Ice Cream Sandwich accent inspired by Android 4.0 by Google",t="dark",s=1,a=[{name:"Streetwriters"},{name:"xstefen"},{name:"Google Android"}],i={base:{primary:{accent:"#33b5e5",paragraph:"#D3D3D3",background:"#000000",border:"#161616",heading:"#e3e3e3",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#141414",accentForeground:"#ffffff",backdrop:"#35353580"},secondary:{accent:"#33b5e5",paragraph:"#818589",background:"#141414",border:"#202020",heading:"#808080",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#141414",accentForeground:"#ffffff",backdrop:"#35353580"},disabled:{accent:"#33b5e5",paragraph:"#505050",background:"#000000",border:"#202020",heading:"#212121",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#ffffff",backdrop:"#35353580"},selected:{accent:"#33b5e5",paragraph:"#33b5e5",background:"#1b1b1b",border:"#202020",heading:"#33b5e5",icon:"#33b5e5",separator:"#383838",placeholder:"#404040",hover:"#141414",accentForeground:"#ffffff",backdrop:"#35353580"},error:{accent:"#dc2626",paragraph:"#dc2626",background:"#140504",border:"#202020",heading:"#dc2626",icon:"#dc2626",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#ffffff",backdrop:"#35353580"},success:{accent:"#178ab4",paragraph:"#178ab4",background:"#77ceee",border:"#202020",heading:"#178ab4",icon:"#178ab4",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#ffffff",backdrop:"#35353580"}},editor:{primary:{border:"#303030"}},contextMenu:{primary:{background:"#141414",border:"#1f1f1f"},secondary:{background:"#1a1a1a",border:"#202020"}},sheet:{primary:{background:"#141414",border:"#1f1f1f"},secondary:{background:"#1a1a1a",border:"#202020"},selected:{paragraph:"#33b5e5"}}},l=`code[class*="language-"],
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
}`,d={name:e,id:n,version:1,license:o,description:r,colorScheme:t,compatibilityVersion:1,authors:a,scopes:i,codeBlockCSS:l};export{a as authors,l as codeBlockCSS,t as colorScheme,s as compatibilityVersion,d as default,r as description,n as id,o as license,e as name,i as scopes,c as version};
