const n="Proton Carbon",o="proton-carbon",f=3.2,e="GPL-3.0-or-later",a="A dark theme inspired by Proton Mail's Carbon theme.",r="dark",d=1,t=[{name:"Anastasis M."}],c={base:{primary:{accent:"#7C5CFF",paragraph:"#D3D3D3",background:"#16141C",border:"#4A4658",heading:"#D3D3D3",icon:"#918F94",separator:"#4A4658",placeholder:"#404040",hover:"#24212B",accentForeground:"#ffffff",backdrop:"#35353580"},secondary:{accent:"#7C5CFF",paragraph:"#818589",background:"#24212B",border:"#4A4658",heading:"#808080",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#24212B",accentForeground:"#ffffff",backdrop:"#35353580"},disabled:{accent:"#7C5CFF",paragraph:"#505050",background:"#ffffff",border:"#383838",heading:"#212121",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#ffffff",backdrop:"#35353580"},selected:{accent:"#7C5CFF",paragraph:"#D3D3D3",background:"#24212B",border:"#7C5CFF",heading:"#e3e3e3",icon:"#7C5CFF",separator:"#4A4658",placeholder:"#404040",hover:"#24212B",accentForeground:"#ffffff",backdrop:"#35353580"},error:{accent:"#F64C6B",paragraph:"#F64C6B",background:"#250b0a",border:"#383838",heading:"#F64C6B",icon:"#F64C6B",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#ffffff",backdrop:"#35353580"},success:{accent:"#1EA885",paragraph:"#1EA885",background:"#132204",border:"#383838",heading:"#1EA885",icon:"#1EA885",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#ffffff",backdrop:"#35353580"}},editor:{selected:{background:"#4B3994"}},navigationMenu:{primary:{icon:"#D3D3D3"}},sheet:{selected:{paragraph:"#7C5CFF"}}},s=`code[class*="language-"],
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
  background: #24212b;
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
}`,i={name:n,id:o,version:3.2,license:e,description:a,colorScheme:r,compatibilityVersion:1,authors:t,scopes:c,codeBlockCSS:s};export{t as authors,s as codeBlockCSS,r as colorScheme,d as compatibilityVersion,i as default,a as description,o as id,e as license,n as name,c as scopes,f as version};
