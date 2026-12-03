const e="Sweetpink",n="sweetpink",b=1.3,a="MIT",o="Delicate and sweet to color your space",r="light",s=1,c=[{name:"Kenneth V."}],t={base:{primary:{accent:"#e65b62",paragraph:"#20154c",background:"#edbaba",border:"#d76064",heading:"#20154c",icon:"#9a6a6c",separator:"#e7c9c1",placeholder:"#d29393",hover:"#f6dfd9",accentForeground:"#eee2ec",backdrop:"#0000001a"},secondary:{accent:"#e65b62",paragraph:"#20154c",background:"#ffd1d1",border:"#deb9af",heading:"#20154c",icon:"#9a6a6c",separator:"#e7c9c1",placeholder:"#c07272",hover:"#00000012",accentForeground:"#eee2ec",backdrop:"#0000001a"},disabled:{accent:"#e65b62",paragraph:"#20154c",background:"#d18c8b",border:"#13131a",heading:"#20154c",icon:"#61424b",separator:"#e7c9c1",placeholder:"#c07272",hover:"#ffffff10",accentForeground:"#eee2ec",backdrop:"#35353580"},selected:{accent:"#e65b62",paragraph:"#20154c",background:"#e6b8b7",border:"#e65b62",heading:"#20154c",icon:"#e65b62",separator:"#e7c9c1",placeholder:"#030202",hover:"#e6b8b7",accentForeground:"#eee2ec",backdrop:"#0000001a"},error:{accent:"#f54b42",paragraph:"#f54b42",background:"#e6aaa9",border:"#E8E8E8",heading:"#f54b42",icon:"#eb1005",separator:"#E8E8E8",placeholder:"#a9a9a9",hover:"#00000010",accentForeground:"#eee2ec",backdrop:"#0000001a"},success:{accent:"#e65b62",paragraph:"#e65b62",background:"#e6aaa9",border:"#E8E8E8",heading:"#e65b62",icon:"#6dba8f",separator:"#E8E8E8",placeholder:"#a9a9a9",hover:"#00000010",accentForeground:"#eee2ec",backdrop:"#0000001a"}},statusBar:{primary:{accent:"#20154c",paragraph:"#20154c",background:"#eab3b3",icon:"#61424b",separator:"#deabaa"}},list:{primary:{paragraph:"#20154c",background:"#fadfd9",border:"#d76064",icon:"#e65b62",hover:"#fcd4ca"},secondary:{background:"#ffd1d1"},selected:{background:"#ffdad1",hover:"#ffdad1"}},editor:{primary:{background:"#fadfd9",border:"#f2a6a6",placeholder:"#edbaba",hover:"#ec6765"}},editorToolbar:{primary:{paragraph:"#61424b",background:"#edbaba",border:"#f6dfd9",icon:"#61424b",separator:"#d79d9d"},selected:{background:"#fcd4ca",icon:"#fd5353"}},editorSidebar:{primary:{background:"#edbaba",separator:"#e6aaa9"},secondary:{icon:"#e3abab"}},dialog:{primary:{accent:"#d76064",paragraph:"#61424b",background:"#f9dad2",icon:"#d76064",separator:"#f2baba",hover:"#f6dfd9"},secondary:{accent:"#d76064",background:"#e8c5c5",icon:"#f2c0c0",hover:"#f6dfd9"}},navigationMenu:{primary:{paragraph:"#292929",background:"#eab3b3",border:"#ca6465",separator:"#deabaa"},selected:{paragraph:"#20154c",background:"#fddbd3",icon:"#d76064",hover:"#fddbd3"}},contextMenu:{primary:{background:"#edbaba",icon:"#20154c",separator:"#fbccc1",hover:"#ffb8bf"},secondary:{icon:"#fadfd9"},selected:{hover:"#ffd8d6"}},sheet:{primary:{accent:"#e65b62",background:"#edbaba",border:"#b08082",placeholder:"#df9a9a",accentForeground:"#d76064"},secondary:{background:"#f2d4d4",border:"#d18c8b",icon:"#9a6a6c",accentForeground:"#d76064"},disabled:{accentForeground:"#d76064"},selected:{icon:"#d76064"}}},d=`code[class*="language-"],
pre[class*="language-"] {
	background: #27212e;
	color: #ffffff;
	font-family: Consolas, Monaco, "Andale Mono", "Ubuntu Mono", monospace; 
	font-size: 1em;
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
code[class*="language-"]::-moz-selection,
code[class*="language-"] ::-moz-selection,
pre[class*="language-"]::-moz-selection,
pre[class*="language-"] ::-moz-selection {
	background: #eb64b927;
	color: inherit;
}
code[class*="language-"]::selection,
code[class*="language-"] ::selection,
pre[class*="language-"]::selection,
pre[class*="language-"] ::selection {
	background: #eb64b927;
	color: inherit;
}
pre[class*="language-"] {
	padding: 1em; 
	margin: 0.5em 0; 
	overflow: auto; 
	border-radius: 0.5em;
}
:not(pre) > code[class*="language-"] {
	padding: 0.2em 0.3em;
	border-radius: 0.5rem;
	white-space: normal; 
}
.token.comment,
.token.prolog,
.token.cdata {
	color: #91889b;
}
.token.punctuation {
	color: #7b6995;
}
.token.builtin,
.token.constant,
.token.boolean {
	color: #ffe261;
}
.token.number {
	color: #b381c5;
}
.token.important,
.token.atrule,
.token.property,
.token.keyword {
	color: #40b4c4;
}
.token.doctype,
.token.operator,
.token.inserted,
.token.tag,
.token.class-name,
.token.symbol {
	color: #74dfc4;
}
.token.attr-name,
.token.function,
.token.deleted,
.token.selector {
	color: #eb64b9;
}
.token.attr-value,
.token.regex,
.token.char,
.token.string {
	color: #b4dce7;
}
.token.entity,
.token.url,
.token.variable {
	color: #ffffff;
}
.token.bold {
	font-weight: bold;
}
.token.italic {
	font-style: italic;
}
.token.entity {
	cursor: help;
}
.token.namespace {
	opacity: 0.7;
}`,i={name:e,id:n,version:1.3,license:a,description:o,colorScheme:r,compatibilityVersion:1,authors:c,scopes:t,codeBlockCSS:d};export{c as authors,d as codeBlockCSS,r as colorScheme,s as compatibilityVersion,i as default,o as description,n as id,a as license,e as name,t as scopes,b as version};
