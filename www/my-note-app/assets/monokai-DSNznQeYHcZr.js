const n="Monokai",e="monokai",s=1.3,o="GPL-3.0-or-later",r="Monokai theme the Notesnook app",a="dark",i=1,c=[{name:"Streetwriters"}],t={base:{primary:{accent:"#ff6188",paragraph:"#f8f8f2",background:"#1e1f1c",border:"#34362e",heading:"#f8f8f2",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#3e3d32AA",accentForeground:"#000000",backdrop:"#35353580"},secondary:{accent:"#ff6188",paragraph:"#818589",background:"#2e2f28",border:"#414339",heading:"#808080",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#32332c",accentForeground:"#000000",backdrop:"#35353580"},disabled:{accent:"#ff6188",paragraph:"#505050",background:"#ffffff",border:"#383838",heading:"#212121",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#000000",backdrop:"#35353580"},selected:{accent:"#ff6188",paragraph:"#D3D3D3",background:"#2e2f28",border:"#ff6188",heading:"#e3e3e3",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#000000",backdrop:"#35353580"},error:{accent:"#dc2626",paragraph:"#dc2626",background:"#1d0505",border:"#383838",heading:"#dc2626",icon:"#dc2626",separator:"#383838",placeholder:"#404040",hover:"#320909",accentForeground:"#ffffff",backdrop:"#35353580"},success:{accent:"#4F8A10",paragraph:"#4F8A10",background:"#0f1a03",border:"#383838",heading:"#4F8A10",icon:"#4F8A10",separator:"#383838",placeholder:"#404040",hover:"#152404",accentForeground:"#000000",backdrop:"#35353580"}},statusBar:{primary:{paragraph:"#dcdcdc",background:"#414339",border:"#313437",icon:"#dcdcdc"}},list:{secondary:{background:"#181916"},selected:{background:"#2e2f28"}},editor:{primary:{paragraph:"#faf9f4",background:"#272822"},secondary:{background:"#1e1f1c"},selected:{background:"#3e3d32",icon:"#ff6188"}},editorToolbar:{primary:{paragraph:"#faf9f4",background:"#1e1f1c",border:"#272822"}},dialog:{primary:{accent:"#ff6188",background:"#181917"},secondary:{background:"#23241e"}},navigationMenu:{primary:{background:"#181916"},selected:{background:"#2e2f28",icon:"#ff6188"}},contextMenu:{primary:{background:"#181917"}},sheet:{primary:{background:"#181917"},selected:{paragraph:"#ff6188"}}},d=`code[class*="language-"],
pre[class*="language-"] {
  color: #f8f8f2;
  text-shadow: 0 1px rgba(0, 0, 0, 0.3);
  font-family: Consolas, Monaco, "Andale Mono", "Ubuntu Mono", monospace;
  direction: ltr;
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
  background: #1e1f1c;
}
:not(pre) > code[class*="language-"] {
  padding: 0.1em;
  border-radius: 0.3em;
}
.token.comment,
.token.prolog,
.token.doctype,
.token.cdata {
  color: #778090;
}
.token.punctuation {
  color: #f8f8f2;
}
.namespace {
  opacity: 0.7;
}
.token.property,
.token.tag,
.token.constant,
.token.symbol,
.token.deleted {
  color: #f92672;
}
.token.boolean,
.token.number {
  color: #ae81ff;
}
.token.selector,
.token.attr-name,
.token.string,
.token.char,
.token.builtin,
.token.inserted {
  color: #a6e22e;
}
.token.operator,
.token.entity,
.token.url,
.language-css .token.string,
.style .token.string,
.token.variable {
  color: #f8f8f2;
}
.token.atrule,
.token.attr-value,
.token.function {
  color: #e6db74;
}
.token.keyword {
  color: #f92672;
}
.token.regex,
.token.important {
  color: #fd971f;
}
.token.important,
.token.bold {
  font-weight: bold;
}
.token.italic {
  font-style: italic;
}
.token.entity {
  cursor: help;
}`,f={name:n,id:e,version:1.3,license:o,description:r,colorScheme:a,compatibilityVersion:1,authors:c,scopes:t,codeBlockCSS:d};export{c as authors,d as codeBlockCSS,a as colorScheme,i as compatibilityVersion,f as default,r as description,e as id,o as license,n as name,t as scopes,s as version};
