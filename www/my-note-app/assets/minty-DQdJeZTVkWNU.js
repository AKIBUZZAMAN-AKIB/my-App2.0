const n="Minty",e="minty",f=1,o="GPL-3.0-or-later",a="Refresh your mind and work with a new scent",r="dark",b=1,c=[{name:"Kenneth V."}],t={base:{primary:{accent:"#75d7a6",paragraph:"#bababa",background:"#2b353b",border:"#5b7166",heading:"#afcbbe",icon:"#79968c",separator:"#383838",placeholder:"#48705c",hover:"#2b353b",accentForeground:"#ffffff",backdrop:"#35353580"},secondary:{accent:"#75d7a6",paragraph:"#818589",background:"#2b353b",border:"#1f1f1f",heading:"#808080",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#ffffff",backdrop:"#35353580"},disabled:{accent:"#75d7a6",paragraph:"#505050",background:"#ffffff",border:"#383838",heading:"#212121",icon:"#808080",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#ffffff",backdrop:"#35353580"},selected:{accent:"#75d7a6",paragraph:"#383838",background:"#75d7a6",border:"#202020",heading:"#75d7a6",icon:"#383838",separator:"#383838",placeholder:"#404040",hover:"#2b353b",accentForeground:"#ffffff",backdrop:"#35353580"},error:{accent:"#f54b42",paragraph:"#f54b42",background:"#250b0a",border:"#383838",heading:"#f54b42",icon:"#f54b42",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#ffffff",backdrop:"#35353580"},success:{accent:"#4F8A10",paragraph:"#4F8A10",background:"#132204",border:"#383838",heading:"#4F8A10",icon:"#4F8A10",separator:"#383838",placeholder:"#404040",hover:"#ffffff10",accentForeground:"#ffffff",backdrop:"#35353580"}},statusBar:{primary:{background:"#2b353b"}},list:{primary:{background:"#354148",hover:"#3a444b"},secondary:{hover:"#3e4a51"},selected:{accent:"#75d7a6",paragraph:"#cef3e0",background:"#3e4a51",hover:"#3e4a51"}},editor:{primary:{paragraph:"#d7e5df",background:"#354148",border:"#303030",hover:"#79ecb1"}},editorToolbar:{primary:{border:"#343f46"}},editorSidebar:{primary:{accent:"#75d7a6",separator:"#2b353b"},secondary:{icon:"#47574d"}},dialog:{primary:{accent:"#75d7a6",background:"#2b353b",icon:"#75d7a6"},secondary:{accent:"#75d7a6",background:"#354148",icon:"#47574d"}},navigationMenu:{primary:{paragraph:"#79968c",icon:"#79968c",separator:"#2b353b"},selected:{paragraph:"#75d7a6",background:"#2b353b",icon:"#75d7a6"}},contextMenu:{primary:{background:"#2b353b",border:"#1f1f1f",hover:"#2b353b"},secondary:{background:"#1a1a1a",border:"#202020"},selected:{hover:"#2b353b"}},sheet:{primary:{background:"#2b353b",border:"#1f1f1f"},secondary:{background:"#282f34",border:"#202020"},selected:{icon:"#75d7a6"}}},d=`code[class*="language-"],
 pre[class*="language-"] {
     color: #f8f8f2;
     background: none;
     text-shadow: 0 1px rgba(0, 0, 0, 0.3);
     font-family: Consolas, Monaco, 'Andale Mono', 'Ubuntu Mono', monospace;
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
     margin: .5em 0;
     overflow: auto;
     border-radius: 0.3em;
 }
 :not(pre) > code[class*="language-"],
 pre[class*="language-"] {
     background: #282a36;
 }
 :not(pre) > code[class*="language-"] {
     padding: .1em;
     border-radius: .3em;
     white-space: normal;
 }
 .token.comment,
 .token.prolog,
 .token.doctype,
 .token.cdata {
     color: #6272a4;
 }
 .token.punctuation {
     color: #f8f8f2;
 }
 .namespace {
     opacity: .7;
 }
 .token.property,
 .token.tag,
 .token.constant,
 .token.symbol,
 .token.deleted {
     color: #ff79c6;
 }
 .token.boolean,
 .token.number {
     color: #bd93f9;
 }
 .token.selector,
 .token.attr-name,
 .token.string,
 .token.char,
 .token.builtin,
 .token.inserted {
     color: #50fa7b;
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
 .token.function,
 .token.class-name {
     color: #f1fa8c;
 }
 .token.keyword {
     color: #8be9fd;
 }
 .token.regex,
 .token.important {
     color: #ffb86c;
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
 }`,s={name:n,id:e,version:1,license:o,description:a,colorScheme:r,compatibilityVersion:1,authors:c,scopes:t,codeBlockCSS:d};export{c as authors,d as codeBlockCSS,r as colorScheme,b as compatibilityVersion,s as default,a as description,e as id,o as license,n as name,t as scopes,f as version};
