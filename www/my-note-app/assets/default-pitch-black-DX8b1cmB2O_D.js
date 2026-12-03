const n="Notesnook Pitch Black",e="default-pitch-black",s=1.9,o="GPL-3.0-or-later",a="The default pitch black theme for Notesnook app.",r="dark",f=1,t=[{name:"Streetwriters"}],c={base:{primary:{accent:"#008837",accentForeground:"#ffffff",paragraph:"#D3D3D3",background:"#000000",border:"#161616",heading:"#e3e3e3",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#141414",backdrop:"#35353580"},secondary:{accent:"#008837",accentForeground:"#ffffff",paragraph:"#818589",background:"#141414",border:"#202020",heading:"#808080",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#141414",backdrop:"#35353580"},disabled:{accent:"#008837",accentForeground:"#ffffff",paragraph:"#505050",background:"#000000",border:"#202020",heading:"#212121",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",backdrop:"#35353580"},selected:{accent:"#008837",accentForeground:"#ffffff",paragraph:"#008837",background:"#1b1b1b",border:"#202020",heading:"#008837",icon:"#008837",separator:"#383838",placeholder:"#404040",hover:"#141414",backdrop:"#35353580"},error:{accent:"#dc2626",accentForeground:"#ffffff",paragraph:"#dc2626",background:"#140504",border:"#202020",heading:"#dc2626",icon:"#dc2626",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",backdrop:"#35353580"},success:{accent:"#4F8A10",accentForeground:"#ffffff",paragraph:"#4F8A10",background:"#00FF00",border:"#202020",heading:"#4F8A10",icon:"#4F8A10",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",backdrop:"#35353580"}},editor:{primary:{border:"#303030"}},contextMenu:{primary:{background:"#141414",border:"#1f1f1f"},secondary:{background:"#1a1a1a",border:"#202020"}},sheet:{primary:{background:"#141414",border:"#1f1f1f"},secondary:{background:"#1a1a1a",border:"#202020"},selected:{paragraph:"#008837"}}},d=`code[class*="language-"],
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
}`,l={name:n,id:e,version:1.9,license:o,description:a,colorScheme:r,compatibilityVersion:1,authors:t,scopes:c,codeBlockCSS:d};export{t as authors,d as codeBlockCSS,r as colorScheme,f as compatibilityVersion,l as default,a as description,e as id,o as license,n as name,c as scopes,s as version};
