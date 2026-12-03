const n="Dark DeepSeek",e="deepseek-dark",d=1,o="GPL-3.0-or-later",r="Material UI 3 dark theme with DeepSeek blue accent.",a="dark",l=1,t=[{name:"JAK"}],c={base:{primary:{accent:"#4D6BFE",paragraph:"#E3E3E3",background:"#121212",border:"#2E2E2E",heading:"#FFFFFF",icon:"#B0B0B0",separator:"#2E2E2E",placeholder:"#6B6B6B",hover:"#1E1E1E",accentForeground:"#FFFFFF",backdrop:"#00000080"},secondary:{accent:"#4D6BFE",paragraph:"#B0B0B0",background:"#1E1E1E",border:"#2E2E2E",heading:"#D3D3D3",icon:"#909090",separator:"#2E2E2E",placeholder:"#6B6B6B",hover:"#2A2A2A",accentForeground:"#FFFFFF",backdrop:"#00000080"},disabled:{accent:"#6B6B6B",paragraph:"#6B6B6B",background:"#121212",border:"#2E2E2E",heading:"#6B6B6B",icon:"#6B6B6B",separator:"#2E2E2E",placeholder:"#6B6B6B",hover:"#2A2A2A",accentForeground:"#FFFFFF",backdrop:"#00000080"},selected:{accent:"#4D6BFE",paragraph:"#FFFFFF",background:"#1E2A4A",border:"#4D6BFE",heading:"#FFFFFF",icon:"#4D6BFE",separator:"#2E2E2E",placeholder:"#6B6B6B",hover:"#1E2A4A",accentForeground:"#FFFFFF",backdrop:"#00000080"},error:{accent:"#F44336",paragraph:"#F44336",background:"#2C1515",border:"#2E2E2E",heading:"#F44336",icon:"#F44336",separator:"#2E2E2E",placeholder:"#6B6B6B",hover:"#2C1515",accentForeground:"#FFFFFF",backdrop:"#00000080"},success:{accent:"#4CAF50",paragraph:"#4CAF50",background:"#153015",border:"#2E2E2E",heading:"#4CAF50",icon:"#4CAF50",separator:"#2E2E2E",placeholder:"#6B6B6B",hover:"#153015",accentForeground:"#FFFFFF",backdrop:"#00000080"}},statusBar:{primary:{paragraph:"#B0B0B0",background:"#1E1E1E"}},editor:{primary:{border:"#3D3D3D"},selected:{background:"#1E2A4A"}},navigationMenu:{primary:{paragraph:"#B0B0B0",background:"#1E1E1E",icon:"#B0B0B0",hover:"#2A2A2A"},secondary:{background:"#252525"},selected:{background:"#1E2A4A",hover:"#1E2A4A"}},contextMenu:{primary:{background:"#1E1E1E"}},sheet:{selected:{paragraph:"#4D6BFE"}}},s=`pre,
code,
pre[class*="language-"],
code[class*="language-"],
pre[class*="language-"] *,
code[class*="language-"] * {
  all: revert;
}
code[class*="language-"],
pre[class*="language-"] {
  font-family: 'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, Monaco, 'Andale Mono', monospace;
  font-size: 14px;
  line-height: 1.6;
  text-align: left;
  white-space: pre;
  word-spacing: normal;
  word-break: normal;
  word-wrap: normal;
  tab-size: 2;
  hyphens: none;
  text-shadow: none;
  box-shadow: none;
  outline: none;
  background: #121212;
  color: #E3E3E3;
  width: 100%;
  display: block;
  box-sizing: border-box;
  border-top: 0.5px solid #2E2E2E;
  border-left: 0.5px solid #2E2E2E;
  border-right: 0.5px solid #2E2E2E;
  border-bottom: none;
  border-radius: 16px 16px 0 0 !important;
}
pre[class*="language-"] {
  padding: 1rem !important;
  margin: 0;
  overflow: auto;
  background: #121212;
  box-shadow: none;
  width: 100%;
  box-sizing: border-box;
}
:not(pre) > code[class*="language-"] {
  display: inline;
  background: #2A2A2A;
  padding: 0.2rem 0.4rem;
  border-radius: 8px;
  white-space: normal;
  font-size: 0.9em;
  border: 1px solid #3D3D3D;
  box-shadow: none;
  color: #E3E3E3;
}
pre[class*="language-"]:focus,
code[class*="language-"]:focus,
pre:focus,
code:focus {
  outline: none;
  box-shadow: none;
}
.token.comment,
.token.prolog,
.token.doctype,
.token.cdata {
  color: #6A9955;
  font-style: italic;
}
.token.punctuation {
  color: #D4D4D4;
}
.token.namespace {
  opacity: 0.7;
}
.token.property,
.token.tag,
.token.constant,
.token.symbol,
.token.deleted {
  color: #569CD6;
}
.token.boolean,
.token.number {
  color: #B5CEA8;
}
.token.selector,
.token.attr-name,
.token.string,
.token.char,
.token.builtin,
.token.inserted {
  color: #CE9178;
}
.token.operator,
.token.entity,
.token.url,
.language-css .token.string,
.style .token.string {
  color: #D4D4D4;
}
.token.atrule,
.token.attr-value,
.token.keyword {
  color: #4D6BFE;
  font-weight: 600;
}
.token.function,
.token.class-name {
  color: #DCDCAA;
}
.token.regex,
.token.important {
  color: #D16969;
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
}
pre[data-line] {
  position: relative;
}
.line-highlight {
  background: rgba(77, 107, 254, 0.15);
  border-radius: 12px;
}
pre[class*="language-"]::-webkit-scrollbar {
  height: 8px;
  width: 8px;
}
pre[class*="language-"]::-webkit-scrollbar-track {
  background: #2A2A2A;
  border-radius: 8px;
}
pre[class*="language-"]::-webkit-scrollbar-thumb {
  background: #4D6BFE;
  border-radius: 8px;
}
pre[class*="language-"]::-webkit-scrollbar-thumb:hover {
  background: #6B85FE;
}`,i={name:n,id:e,version:1,license:o,description:r,colorScheme:a,compatibilityVersion:1,authors:t,scopes:c,codeBlockCSS:s};export{t as authors,s as codeBlockCSS,a as colorScheme,l as compatibilityVersion,i as default,r as description,e as id,o as license,n as name,c as scopes,d as version};
