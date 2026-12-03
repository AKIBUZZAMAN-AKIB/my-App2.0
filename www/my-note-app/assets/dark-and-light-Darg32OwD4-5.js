const n="DARK & light",e="dark-and-light",i=1,o="GPL-3.0-or-later",a="Dark theme with light everything ⛔ONLY FOR WEB/DESKTOP APP. MAY HAVE SOME ISSUES IN SMARTPHONE APP⛔",r="dark",s=1,t=[{name:"MONARCH"}],f={base:{primary:{accent:"#ffffff",paragraph:"#ffffff",background:"#000000",border:"#2b2b2b",heading:"#ffffff",icon:"#ffffff",separator:"#383838",placeholder:"#808080",hover:"#2b2b2b",accentForeground:"#000000",backdrop:"#35353580"},secondary:{accent:"#808080",paragraph:"#808080",background:"#202020",border:"#2b2b2b",heading:"#808080",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#ffffff",backdrop:"#35353580"},disabled:{accent:"#008837",paragraph:"#505050",background:"#ffffff",border:"#383838",heading:"#212121",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#ffffff",backdrop:"#35353580"},selected:{accent:"#ffffff",paragraph:"#D3D3D3",background:"#303030",border:"#ffffff",heading:"#e3e3e3",icon:"#ffffff",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#ffffff",backdrop:"#35353580"},error:{accent:"#f54b42",paragraph:"#f54b42",background:"#250b0a",border:"#383838",heading:"#f54b42",icon:"#f54b42",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#ffffff",backdrop:"#35353580"},success:{accent:"#4F8A10",paragraph:"#4F8A10",background:"#132204",border:"#383838",heading:"#4F8A10",icon:"#4F8A10",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#ffffff",backdrop:"#35353580"}},statusBar:{primary:{paragraph:"#D3D3D3",icon:"#D3D3D3"}},list:{primary:{paragraph:"#D3D3D3"},selected:{paragraph:"#D3D3D3",background:"#202020"}},editor:{selected:{background:"#3b3b3b"}},editorSidebar:{primary:{accent:"#008837"}},dialog:{primary:{accent:"#008837",paragraph:"#D3D3D3"},selected:{background:"#5b5b5b"}},navigationMenu:{primary:{paragraph:"#D3D3D3",icon:"#D3D3D3"},selected:{paragraph:"#ffffff",icon:"#ffffff"}},contextMenu:{primary:{background:"#202020"}},sheet:{selected:{background:"#5b5b5b"}}},c=`code[class*="language-"],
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
  background: #282a36;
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
}`,d={name:n,id:e,version:1,license:o,description:a,colorScheme:r,compatibilityVersion:1,authors:t,scopes:f,codeBlockCSS:c};export{t as authors,c as codeBlockCSS,r as colorScheme,s as compatibilityVersion,d as default,a as description,e as id,o as license,n as name,f as scopes,i as version};
