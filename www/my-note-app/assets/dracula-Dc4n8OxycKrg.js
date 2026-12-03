const n="Dracula",a="dracula",d=1.2,e="MIT",o="Dracula is a color scheme for code editors and terminal emulators such as Vim, Notepad++, iTerm, VSCode, Terminal.app, ZSH, and much more.",r="dark",s=1,c=[{name:"c4ssiopei4"}],t={base:{primary:{accent:"#ff79c6",accentForeground:"#ffffff",paragraph:"#f8f8f2",background:"#282a36",border:"#6272a4",heading:"#ff79c6",icon:"#f8f8f2",separator:"#6272a4",placeholder:"#6272a4",hover:"#44475a",backdrop:"#282a3680"},secondary:{accent:"#bd93f9",accentForeground:"#ffffff",paragraph:"#818589",background:"#44475a",border:"#6272a4",heading:"#ff79c6",icon:"#808080",separator:"#6272a4",placeholder:"#6272a4",hover:"#44475a",backdrop:"#282a3680"},disabled:{accent:"#bd93f9",accentForeground:"#ffffff",paragraph:"#505050",background:"#f8f8f2",border:"#6272a4",heading:"#ff79c6",icon:"#808080",separator:"#6272a4",placeholder:"#6272a4",hover:"#44475a",backdrop:"#282a3680"},selected:{accent:"#bd93f9",accentForeground:"#ffffff",paragraph:"#f8f8f2",background:"#44475a",border:"#6272a4",heading:"#ff79c6",icon:"#bd93f9",separator:"#6272a4",placeholder:"#6272a4",hover:"#44475a",backdrop:"#282a3680"},error:{accent:"#ff5555",accentForeground:"#ffffff",paragraph:"#ff5555",background:"#282a36",border:"#6272a4",heading:"#ff5555",icon:"#ff5555",separator:"#6272a4",placeholder:"#6272a4",hover:"#44475a",backdrop:"#282a3680"},success:{accent:"#50fa7b",accentForeground:"#ffffff",paragraph:"#50fa7b",background:"#282a36",border:"#6272a4",heading:"#50fa7b",icon:"#50fa7b",separator:"#6272a4",placeholder:"#6272a4",hover:"#44475a",backdrop:"#282a3680"}},editor:{primary:{icon:"#bd93f9",placeholder:"#bd93f9"},secondary:{heading:"#ff79c6",paragraph:"#989ea2"}},editorToolbar:{primary:{accent:"#bd93f9",paragraph:"#bd93f9",icon:"#bd93f9"}},navigationMenu:{primary:{icon:"#bd93f9"},selected:{icon:"#ff79c6"}},sheet:{selected:{paragraph:"#7C5CFF"}}},f=`code[class*="language-"],
pre[class*="language-"] {
  color: #f8f8f2;
  background: 0 0;
  text-shadow: 0 1px rgba(0, 0, 0, 0.3);
  font-family: Consolas, Monaco, "Andale Mono", "Ubuntu Mono", monospace;
  text-align: left;
  white-space: pre;
  word-spacing: normal;
  word-break: normal;
  word-wrap: normal;
  line-height: 1.5;
  -moz-tab-size: 4;
  -o-tab-size: 4;
  tab-size: 4;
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
:not(pre) > code[class*="language-"],
pre[class*="language-"] {
  background: #44475a;
}
:not(pre) > code[class*="language-"] {
  padding: 0.1em;
  border-radius: 0.3em;
  white-space: normal;
}
.token.cdata,
.token.comment,
.token.doctype,
.token.prolog {
  color: #6272a4;
}
.token.punctuation {
  color: #f8f8f2;
}
.namespace {
  opacity: 0.7;
}
.token.constant,
.token.deleted,
.token.property,
.token.symbol,
.token.tag {
  color: #ff79c6;
}
.token.boolean,
.token.number {
  color: #bd93f9;
}
.token.attr-name,
.token.builtin,
.token.char,
.token.inserted,
.token.selector,
.token.string {
  color: #50fa7b;
}
.language-css .token.string,
.style .token.string,
.token.entity,
.token.operator,
.token.url,
.token.variable {
  color: #f8f8f2;
}
.token.atrule,
.token.attr-value,
.token.class-name,
.token.function {
  color: #f1fa8c;
}
.token.keyword {
  color: #8be9fd;
}
.token.important,
.token.regex {
  color: #ffb86c;
}
.token.bold,
.token.important {
  font-weight: 700;
}
.token.italic {
  font-style: italic;
}
.token.entity {
  cursor: help;
}`,i={name:n,id:a,version:1.2,license:e,description:o,colorScheme:r,compatibilityVersion:1,authors:c,scopes:t,codeBlockCSS:f};export{c as authors,f as codeBlockCSS,r as colorScheme,s as compatibilityVersion,i as default,o as description,a as id,e as license,n as name,t as scopes,d as version};
