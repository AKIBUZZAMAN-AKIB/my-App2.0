const r="Cloud",n="cloud",d=1.5,e="GPL-3.0-or-later",o="A clear environment where focus remains",a="light",s=1,c=[{name:"Kenneth V."}],t={base:{primary:{accent:"#1c6978",paragraph:"#3b4c4e",background:"#f0f5ff",border:"#ccd2e1",heading:"#0b4651",icon:"#7d9497",separator:"#cbdce1",placeholder:"#adc0cc",hover:"#dde7f3",accentForeground:"#f0f5ff",backdrop:"#0000001a"},secondary:{accent:"#1c6978",paragraph:"#415558",background:"#f0f5ff",border:"#dee9f6",heading:"#415558",icon:"#7d9497",separator:"#13131a",placeholder:"#404040",hover:"#00000012",accentForeground:"#f0f5ff",backdrop:"#0000001a"},disabled:{accent:"#1c6978",paragraph:"#415558",background:"#f0f5ff",border:"#13131a",heading:"#444141",icon:"#808080",separator:"#2b2b36",placeholder:"#a9a9a9",hover:"#ffffff10",accentForeground:"#f0f5ff",backdrop:"#35353580"},selected:{accent:"#1c6978",paragraph:"#1c6978",background:"#f0f5ff",border:"#1c6978",heading:"#415558",icon:"#1c6978",separator:"#131311",placeholder:"#030202",hover:"#00000010",accentForeground:"#f0f5ff",backdrop:"#0000001a"},error:{accent:"#f54b42",paragraph:"#f54b42",background:"#ffe2df",border:"#E8E8E8",heading:"#f54b42",icon:"#ff817a",separator:"#E8E8E8",placeholder:"#a9a9a9",hover:"#00000010",accentForeground:"#f0f5ff",backdrop:"#0000001a"},success:{accent:"#1c6978",paragraph:"#1c6978",background:"#1d4249",border:"#E8E8E8",heading:"#1c6978",icon:"#6dba8f",separator:"#E8E8E8",placeholder:"#a9a9a9",hover:"#00000010",accentForeground:"#f0f5ff",backdrop:"#0000001a"}},statusBar:{primary:{accent:"#1c6978",paragraph:"#415558",background:"#f0f5ff",separator:"#f0f5ff"}},list:{primary:{paragraph:"#597173",background:"#dee9f6",icon:"#1c6978",hover:"#d8e7f3"},secondary:{background:"#ebf2ff"},selected:{background:"#d8e7f3",hover:"#d8e7f3"}},editor:{primary:{background:"#dee9f6",border:"#adc0cc",hover:"#759caa"},secondary:{background:"#e8effc"},selected:{background:"#82a9b0"}},editorToolbar:{primary:{background:"#f0f5ff",border:"#dee9f6",icon:"#7d9497",separator:"#dbe4f5"},selected:{background:"#c4dae9"}},editorSidebar:{primary:{background:"#f0f5ff",separator:"#f0f5ff"},secondary:{icon:"#cedee4"}},dialog:{primary:{accent:"#1c6978",background:"#f0f5ff",icon:"#1c6978",separator:"#cedee4"},secondary:{accent:"#1c6978",background:"#dee9f6",icon:"#cedee4"}},navigationMenu:{primary:{paragraph:"#728688",background:"#f0f5ff",border:"#f0f5ff",separator:"#f0f5ff",hover:"#dee9f6"},secondary:{paragraph:"#437784",background:"#dee9f6",icon:"#81a3a7"},selected:{paragraph:"#09424e",icon:"#1c6978",hover:"#dee9f6"}},contextMenu:{primary:{background:"#f0f5ff",icon:"#1c6978"},secondary:{icon:"#f0f5ff"}},sheet:{primary:{accent:"#1c6978"},secondary:{background:"#e8effc",border:"#e7f2fd",icon:"#83a2a5"},disabled:{icon:"#6a868a"},selected:{icon:"#1c6978"}}},f=`code[class*="language-"],\r
 pre[class*="language-"] {\r
     color: #f8f8f2;\r
     background: none;\r
     text-shadow: 0 1px rgba(0, 0, 0, 0.3);\r
     font-family: Consolas, Monaco, 'Andale Mono', 'Ubuntu Mono', monospace;\r
     text-align: left;\r
     white-space: pre;\r
     word-spacing: normal;\r
     word-break: normal;\r
     word-wrap: normal;\r
     line-height: 1.5;\r
     -moz-tab-size: 4;\r
     -o-tab-size: 4;\r
     tab-size: 4;\r
     -webkit-hyphens: none;\r
     -moz-hyphens: none;\r
     -ms-hyphens: none;\r
     hyphens: none;\r
 }\r
 pre[class*="language-"] {\r
     padding: 1em;\r
     margin: .5em 0;\r
     overflow: auto;\r
     border-radius: 0.3em;\r
 }\r
 :not(pre) > code[class*="language-"],\r
 pre[class*="language-"] {\r
     background: #282a36;\r
 }\r
 :not(pre) > code[class*="language-"] {\r
     padding: .1em;\r
     border-radius: .3em;\r
     white-space: normal;\r
 }\r
 .token.comment,\r
 .token.prolog,\r
 .token.doctype,\r
 .token.cdata {\r
     color: #6272a4;\r
 }\r
 .token.punctuation {\r
     color: #f8f8f2;\r
 }\r
 .namespace {\r
     opacity: .7;\r
 }\r
 .token.property,\r
 .token.tag,\r
 .token.constant,\r
 .token.symbol,\r
 .token.deleted {\r
     color: #ff79c6;\r
 }\r
 .token.boolean,\r
 .token.number {\r
     color: #bd93f9;\r
 }\r
 .token.selector,\r
 .token.attr-name,\r
 .token.string,\r
 .token.char,\r
 .token.builtin,\r
 .token.inserted {\r
     color: #50fa7b;\r
 }\r
 .token.operator,\r
 .token.entity,\r
 .token.url,\r
 .language-css .token.string,\r
 .style .token.string,\r
 .token.variable {\r
     color: #f8f8f2;\r
 }\r
 .token.atrule,\r
 .token.attr-value,\r
 .token.function,\r
 .token.class-name {\r
     color: #f1fa8c;\r
 }\r
 .token.keyword {\r
     color: #8be9fd;\r
 }\r
 .token.regex,\r
 .token.important {\r
     color: #ffb86c;\r
 }\r
 .token.important,\r
 .token.bold {\r
     font-weight: bold;\r
 }\r
 .token.italic {\r
     font-style: italic;\r
 }\r
 .token.entity {\r
     cursor: help;\r
 }`,i={name:r,id:n,version:1.5,license:e,description:o,colorScheme:a,compatibilityVersion:1,authors:c,scopes:t,codeBlockCSS:f};export{c as authors,f as codeBlockCSS,a as colorScheme,s as compatibilityVersion,i as default,o as description,n as id,e as license,r as name,t as scopes,d as version};
