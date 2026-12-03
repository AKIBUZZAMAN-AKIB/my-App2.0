const n="LIGHT & dark",e="light-and-dark",c=1.8,o="GPL-3.0-or-later",r="Light theme with dark everything.",t="light",s=1,a=[{name:"MONARCH"}],i={base:{primary:{accent:"#303030",paragraph:"#303030",background:"#ffffff",border:"#E8E8E8",heading:"#303030",icon:"#303030",separator:"#E8E8E8",placeholder:"#a9a9a9",hover:"#00000010",accentForeground:"#ffffff",backdrop:"#0000001a"},secondary:{accent:"#a9a9a9",paragraph:"#666",background:"#f7f7f7",border:"#E8E8E8",heading:"#808080",icon:"#666",separator:"#E8E8E8",placeholder:"#a9a9a9",hover:"#dbdbdb",accentForeground:"#ffffff",backdrop:"#0000001a"},disabled:{accent:"#303030",paragraph:"#505050",background:"#ffffff",border:"#E8E8E8",heading:"#212121",icon:"#808080",separator:"#E8E8E8",placeholder:"#a9a9a9",hover:"#00000010",accentForeground:"#ffffff",backdrop:"#0000001a"},selected:{accent:"#303030",paragraph:"#202020",background:"#ebebeb",border:"#a9a9a9",heading:"#212121",icon:"#303030",separator:"#E8E8E8",placeholder:"#a9a9a9",hover:"#00000010",accentForeground:"#ffffff",backdrop:"#0000001a"},error:{accent:"#f54b42",paragraph:"#f54b42",background:"#ffe2df",border:"#E8E8E8",heading:"#f54b42",icon:"#f54b42",separator:"#E8E8E8",placeholder:"#a9a9a9",hover:"#00000010",accentForeground:"#ffffff",backdrop:"#0000001a"},success:{accent:"#4F8A10",paragraph:"#4F8A10",background:"#85ce68",border:"#E8E8E8",heading:"#4F8A10",icon:"#4F8A10",separator:"#E8E8E8",placeholder:"#a9a9a9",hover:"#00000010",accentForeground:"#ffffff",backdrop:"#0000001a"}},statusBar:{primary:{paragraph:"#5E5E5E",icon:"#5E5E5E"}},list:{primary:{paragraph:"#5E5E5E",icon:"#5E5E5E"},selected:{paragraph:"#5E5E5E",background:"#f7f7f7"}},editor:{selected:{background:"#d1d1d1"}},dialog:{primary:{paragraph:"#5E5E5E",icon:"#5E5E5E"},selected:{background:"#d1d1d1"}},navigationMenu:{primary:{paragraph:"#5E5E5E",icon:"#5E5E5E"},secondary:{background:"#EEEEEE"},selected:{paragraph:"#303030",icon:"#303030"}},contextMenu:{primary:{background:"#f7f7f7"}},sheet:{selected:{background:"#d1d1d1"}}},l=`code[class*="language-"],
pre[class*="language-"] {
  background: var(--background-secondary);
  color: hsl(230, 8%, 24%);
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
.token.comment,
.token.prolog,
.token.cdata {
  color: hsl(230, 4%, 64%);
}
.token.doctype,
.token.punctuation,
.token.entity {
  color: hsl(230, 8%, 24%);
}
.token.attr-name,
.token.class-name,
.token.boolean,
.token.constant,
.token.number,
.token.atrule {
  color: hsl(35, 99%, 36%);
}
.token.keyword {
  color: hsl(301, 63%, 40%);
}
.token.property,
.token.tag,
.token.symbol,
.token.deleted,
.token.important {
  color: hsl(5, 74%, 59%);
}
.token.selector,
.token.string,
.token.char,
.token.builtin,
.token.inserted,
.token.regex,
.token.attr-value,
.token.attr-value > .token.punctuation {
  color: hsl(119, 34%, 47%);
}
.token.variable,
.token.operator,
.token.function {
  color: hsl(221, 87%, 60%);
}
.token.url {
  color: hsl(198, 99%, 37%);
} 
.token.attr-value > .token.punctuation.attr-equals,
.token.special-attr > .token.attr-value > .token.value.css {
  color: hsl(230, 8%, 24%);
} 
.language-css .token.selector {
  color: hsl(5, 74%, 59%);
}
.language-css .token.property {
  color: hsl(230, 8%, 24%);
}
.language-css .token.function,
.language-css .token.url > .token.function {
  color: hsl(198, 99%, 37%);
}
.language-css .token.url > .token.string.url {
  color: hsl(119, 34%, 47%);
}
.language-css .token.important,
.language-css .token.atrule .token.rule {
  color: hsl(301, 63%, 40%);
} 
.language-javascript .token.operator {
  color: hsl(301, 63%, 40%);
}
.language-javascript
  .token.template-string
  > .token.interpolation
  > .token.interpolation-punctuation.punctuation {
  color: hsl(344, 84%, 43%);
} 
.language-json .token.operator {
  color: hsl(230, 8%, 24%);
}
.language-json .token.null.keyword {
  color: hsl(35, 99%, 36%);
} 
.language-markdown .token.url,
.language-markdown .token.url > .token.operator,
.language-markdown .token.url-reference.url > .token.string {
  color: hsl(230, 8%, 24%);
}
.language-markdown .token.url > .token.content {
  color: hsl(221, 87%, 60%);
}
.language-markdown .token.url > .token.url,
.language-markdown .token.url-reference.url {
  color: hsl(198, 99%, 37%);
}
.language-markdown .token.blockquote.punctuation,
.language-markdown .token.hr.punctuation {
  color: hsl(230, 4%, 64%);
  font-style: italic;
}
.language-markdown .token.code-snippet {
  color: hsl(119, 34%, 47%);
}
.language-markdown .token.bold .token.content {
  color: hsl(35, 99%, 36%);
}
.language-markdown .token.italic .token.content {
  color: hsl(301, 63%, 40%);
}
.language-markdown .token.strike .token.content,
.language-markdown .token.strike .token.punctuation,
.language-markdown .token.list.punctuation,
.language-markdown .token.title.important > .token.punctuation {
  color: hsl(5, 74%, 59%);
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
  color: hsla(230, 8%, 24%, 0.2);
}  
div.code-toolbar > .toolbar.toolbar > .toolbar-item {
  margin-right: 0.4em;
} 
div.code-toolbar > .toolbar.toolbar > .toolbar-item > button,
div.code-toolbar > .toolbar.toolbar > .toolbar-item > a,
div.code-toolbar > .toolbar.toolbar > .toolbar-item > span {
  background: hsl(230, 1%, 90%);
  color: hsl(230, 6%, 44%);
  padding: 0.1em 0.4em;
  border-radius: 0.3em;
}
div.code-toolbar > .toolbar.toolbar > .toolbar-item > button:hover,
div.code-toolbar > .toolbar.toolbar > .toolbar-item > button:focus,
div.code-toolbar > .toolbar.toolbar > .toolbar-item > a:hover,
div.code-toolbar > .toolbar.toolbar > .toolbar-item > a:focus,
div.code-toolbar > .toolbar.toolbar > .toolbar-item > span:hover,
div.code-toolbar > .toolbar.toolbar > .toolbar-item > span:focus {
  background: hsl(230, 1%, 78%); 
  color: hsl(230, 8%, 24%);
}  
.line-highlight.line-highlight {
  background: hsla(230, 8%, 24%, 0.05);
} 
.line-highlight.line-highlight:before,
.line-highlight.line-highlight[data-end]:after {
  background: hsl(230, 1%, 90%);
  color: hsl(230, 8%, 24%);
  padding: 0.1em 0.6em;
  border-radius: 0.3em;
  box-shadow: 0 2px 0 0 rgba(0, 0, 0, 0.2); 
}  
pre[id].linkable-line-numbers.linkable-line-numbers
  span.line-numbers-rows
  > span:hover:before {
  background-color: hsla(230, 8%, 24%, 0.05);
}  
.line-numbers.line-numbers .line-numbers-rows,
.command-line .command-line-prompt {
  border-right-color: hsla(230, 8%, 24%, 0.2);
} 
.line-numbers .line-numbers-rows > span:before,
.command-line .command-line-prompt > span:before {
  color: hsl(230, 1%, 62%);
}  
.rainbow-braces .token.token.punctuation.brace-level-1,
.rainbow-braces .token.token.punctuation.brace-level-5,
.rainbow-braces .token.token.punctuation.brace-level-9 {
  color: hsl(5, 74%, 59%);
}
.rainbow-braces .token.token.punctuation.brace-level-2,
.rainbow-braces .token.token.punctuation.brace-level-6,
.rainbow-braces .token.token.punctuation.brace-level-10 {
  color: hsl(119, 34%, 47%);
}
.rainbow-braces .token.token.punctuation.brace-level-3,
.rainbow-braces .token.token.punctuation.brace-level-7,
.rainbow-braces .token.token.punctuation.brace-level-11 {
  color: hsl(221, 87%, 60%);
}
.rainbow-braces .token.token.punctuation.brace-level-4,
.rainbow-braces .token.token.punctuation.brace-level-8,
.rainbow-braces .token.token.punctuation.brace-level-12 {
  color: hsl(301, 63%, 40%);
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
  border-color: hsl(0, 0, 95%);
} 
.prism-previewer-color.prism-previewer-color:before,
.prism-previewer-gradient.prism-previewer-gradient div,
.prism-previewer-easing.prism-previewer-easing:before {
  border-radius: 0.3em;
} 
.prism-previewer.prism-previewer:after {
  border-top-color: hsl(0, 0, 95%);
}
.prism-previewer-flipped.prism-previewer-flipped.after {
  border-bottom-color: hsl(0, 0, 95%);
} 
.prism-previewer-angle.prism-previewer-angle:before,
.prism-previewer-time.prism-previewer-time:before,
.prism-previewer-easing.prism-previewer-easing {
  background: hsl(0, 0%, 100%);
}  
.prism-previewer-angle.prism-previewer-angle circle,
.prism-previewer-time.prism-previewer-time circle {
  stroke: hsl(230, 8%, 24%);
  stroke-opacity: 1;
} 
.prism-previewer-easing.prism-previewer-easing circle,
.prism-previewer-easing.prism-previewer-easing path,
.prism-previewer-easing.prism-previewer-easing line {
  stroke: hsl(230, 8%, 24%);
} 
.prism-previewer-easing.prism-previewer-easing circle {
  fill: transparent;
}`,d={name:n,id:e,version:1.8,license:o,description:r,colorScheme:t,compatibilityVersion:1,authors:a,scopes:i,codeBlockCSS:l};export{a as authors,l as codeBlockCSS,t as colorScheme,s as compatibilityVersion,d as default,r as description,e as id,o as license,n as name,i as scopes,c as version};
