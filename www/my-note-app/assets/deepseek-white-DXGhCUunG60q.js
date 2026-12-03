const n="White DeepSeek",e="deepseek-white",d=1,o="GPL-3.0-or-later",r="Material UI 3 light theme with DeepSeek blue.",a="light",i=1,t=[{name:"JAK"}],c={base:{primary:{accent:"#4D6BFE",accentForeground:"#FFFFFF",paragraph:"#1D1B20",background:"#FFFBFE",border:"#D2CFE0",heading:"#18151C",icon:"#4A4458",separator:"#D2CFE0",placeholder:"#7A7584",hover:"#F3EDF8",backdrop:"#00000040"},secondary:{accent:"#4D6BFE",accentForeground:"#FFFFFF",paragraph:"#4A4458",background:"#F7F2FA",border:"#D9D4E4",heading:"#352F3F",icon:"#655F74",separator:"#D9D4E4",placeholder:"#8A8592",hover:"#EEE8F3",backdrop:"#00000040"},disabled:{accent:"#A6A1B0",accentForeground:"#FFFFFF",paragraph:"#A6A1B0",background:"#FFFBFE",border:"#DDD9E8",heading:"#A6A1B0",icon:"#A6A1B0",separator:"#DDD9E8",placeholder:"#A6A1B0",hover:"#F3EDF8",backdrop:"#00000040"},selected:{accent:"#4D6BFE",accentForeground:"#FFFFFF",paragraph:"#102A8C",background:"#E3E9FF",border:"#4D6BFE",heading:"#102A8C",icon:"#4D6BFE",separator:"#D2CFE0",placeholder:"#7A7584",hover:"#D8E1FF",backdrop:"#00000040"},error:{accent:"#B3261E",accentForeground:"#FFFFFF",paragraph:"#B3261E",background:"#FDECEA",border:"#E8B4B0",heading:"#8C1D18",icon:"#B3261E",separator:"#E8B4B0",placeholder:"#8A8592",hover:"#F8DAD7",backdrop:"#00000040"},success:{accent:"#2E7D32",accentForeground:"#FFFFFF",paragraph:"#2E7D32",background:"#EAF6EC",border:"#B8DDBA",heading:"#1F5A24",icon:"#2E7D32",separator:"#B8DDBA",placeholder:"#8A8592",hover:"#DCF0DF",backdrop:"#00000040"}},statusBar:{primary:{paragraph:"#4A4458",background:"#F7F2FA"}},editor:{primary:{border:"#D2CFE0"},selected:{background:"#E3E9FF"}},navigationMenu:{primary:{paragraph:"#4A4458",background:"#F7F2FA",icon:"#4A4458",hover:"#EEE8F3"},secondary:{background:"#EEE8F3"},selected:{background:"#E3E9FF",hover:"#D8E1FF"}},contextMenu:{primary:{background:"#F7F2FA",border:"#D9D4E4"}},sheet:{primary:{background:"#F7F2FA",border:"#D9D4E4"},selected:{paragraph:"#4D6BFE"}}},s=`pre,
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
  background: #FFFBFE;
  color: #1D1B20;
  width: 100%;
  display: block;
  box-sizing: border-box;
  border-top: 0.5px solid #D2CFE0;
  border-left: 0.5px solid #D2CFE0;
  border-right: 0.5px solid #D2CFE0;
  border-bottom: none;
  border-radius: 16px 16px 0 0 !important;
}
pre[class*="language-"] {
  padding: 1rem !important;
  margin: 0;
  overflow: auto;
  background: #FFFBFE;
  box-shadow: none;
  width: 100%;
  box-sizing: border-box;
}
:not(pre) > code[class*="language-"] {
  display: inline;
  background: #FFFFFF;
  padding: 0.2rem 0.4rem;
  border-radius: 8px;
  white-space: normal;
  font-size: 0.9em;
  border: 1px solid #D2CFE0;
  box-shadow: none;
  color: #1D1B20;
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
  color: #3D3D3D;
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
  color: #9C5A2C;
}
.token.operator,
.token.entity,
.token.url,
.language-css .token.string,
.style .token.string {
  color: #3D3D3D;
}
.token.atrule,
.token.attr-value,
.token.keyword {
  color: #3D59E6;
  font-weight: 600;
}
.token.function,
.token.class-name {
  color: #007C9D;
}
.token.regex,
.token.important {
  color: #C67171;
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
  background: rgba(61, 89, 230, 0.12);
  border-radius: 12px;
}
pre[class*="language-"]::-webkit-scrollbar {
  height: 8px;
  width: 8px;
}
pre[class*="language-"]::-webkit-scrollbar-track {
  background: #EFEFEF;
  border-radius: 8px;
}
pre[class*="language-"]::-webkit-scrollbar-thumb {
  background: #3D59E6;
  border-radius: 8px;
}
pre[class*="language-"]::-webkit-scrollbar-thumb:hover {
  background: #5B72EE;
}`,l={name:n,id:e,version:1,license:o,description:r,colorScheme:a,compatibilityVersion:1,authors:t,scopes:c,codeBlockCSS:s};export{t as authors,s as codeBlockCSS,a as colorScheme,i as compatibilityVersion,l as default,r as description,e as id,o as license,n as name,c as scopes,d as version};
