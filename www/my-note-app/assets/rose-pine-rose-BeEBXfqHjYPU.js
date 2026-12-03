const e="Rosé Pine (Rose Accent)",n="rose-pine-rose",s=1,o="GPL-3.0-or-later",a="Rosé Pine with a rose accent",r="dark",d=1,t=[{name:"revsuine"}],c={base:{primary:{accent:"#ebbcba",paragraph:"#e0def4",background:"#26233a",border:"#26233a",heading:"#e0def4",icon:"#ebbcba",separator:"#1f1d2e",placeholder:"#908caa",hover:"#26233a",accentForeground:"#191724",backdrop:"#19172499"},secondary:{accent:"#ebbcba",paragraph:"#e0def4",background:"#191724",border:"#6e6a86",heading:"#e0def4",icon:"#e0def4",separator:"#6e6a86",placeholder:"#6e6a86",hover:"#26233a",accentForeground:"#191724",backdrop:"#19172499"},disabled:{accent:"#ebbcba",paragraph:"#e0def4",background:"#6e6a86",border:"#908caa",heading:"#e0def4",icon:"#e0def4",separator:"#6e6a86",placeholder:"#e0def4",hover:"#6e6a86",accentForeground:"#191724",backdrop:"#19172499"},selected:{accent:"#ebbcba",paragraph:"#e0def4",background:"#403d52",border:"#ebbcba",heading:"#e0def4",icon:"#ebbcba",separator:"#6e6a86",placeholder:"#6e6a86",hover:"#26233a",accentForeground:"#191724",backdrop:"#19172499"},error:{accent:"#eb6f92",paragraph:"#eb6f92",background:"#191724",border:"#6e6a86",heading:"#eb6f92",icon:"#eb6f92",separator:"#6e6a86",placeholder:"#908caa",hover:"#6e6a86",accentForeground:"#191724",backdrop:"#19172499"},success:{accent:"#31748f",paragraph:"#31748f",background:"#191724",border:"#6e6a86",heading:"#31748f",icon:"#31748f",separator:"#6e6a86",placeholder:"#908caa",hover:"#6e6a86",accentForeground:"#191724",backdrop:"#19172499"}},statusBar:{primary:{paragraph:"#e0def4",background:"#26233a",separator:"#26233a"}},list:{primary:{paragraph:"#e0def4",background:"#1f1d2e",hover:"#26233a"},secondary:{paragraph:"#e0def4"}},editor:{primary:{background:"#26233a",border:"#6e6a86"},secondary:{paragraph:"#908caa",border:"#191724"}},editorToolbar:{primary:{background:"#1f1d2e",hover:"#6e6a8633"},secondary:{background:"#6e6a8633"}},navigationMenu:{primary:{background:"#191724"}},sheet:{selected:{paragraph:"#31748f"}}},l=`pre[class*="language-"] {
    --base: #191724;
    --surface: #1f1d2e;
    --overlay: #26233a;
    --muted: #6e6a86;
    --subtle: #908caa;
    --text: #e0def4;
    --love: #eb6f92;
    --gold: #f6c177;
    --rose: #ebbcba;
    --pine: #31748f;
    --foam: #9ccfd8;
    --iris: #c4a7e7;
    --highlight-low: #21202e;
    --highlight-med: #403d52;
    --highlight-high: #524f67;
}
code[class*="language-"],
pre[class*="language-"] {
	background: var(--base);
	color: var(--text);
	font-family: Consolas, Monaco, 'Andale Mono', 'Ubuntu Mono', monospace; 
	font-size: 1em;
	direction: ltr;
	text-align: left;
	white-space: pre;
	word-spacing: normal;
	word-break: normal;
	line-height: 1.5;
	-moz-tab-size: 4;
	-o-tab-size: 4;
	tab-size: 4;
	-webkit-hyphens: none;
	-moz-hyphens: none;
	-ms-hyphens: none;
	hyphens: none;
}
code[class*="language-"]::-moz-selection,
code[class*="language-"] ::-moz-selection,
pre[class*="language-"]::-moz-selection,
pre[class*="language-"] ::-moz-selection,
code[class*="language-"]::selection,
code[class*="language-"] ::selection,
pre[class*="language-"]::selection,
pre[class*="language-"] ::selection {
	background: var(--highlight-med);
}
pre[class*="language-"] {
	padding: 1em; 
	margin: 0.5em 0; 
	overflow: auto; 
	border-radius: unset;
}
:not(pre) > code[class*="language-"] {
	padding: 0.1em; 
	border-radius: unset;
	white-space: normal; 
}
.token.comment,
.token.prolog,
.token.cdata,
.token.doctype {
	color: var(--muted);
}
.token.punctuation {
	color: var(--subtle);
}
.token.entity  {
	color: var(--pine); 
}
.token.boolean {
    color: var(--rose);
}
.token.attr-name {
	color: var(--foam);
}
.token.class-name {
	color: var(--text);
}
.token.constant {
    color: var(--love); 
    font-style: italic;
}
.token.number {
	color: var(--foam); 
}
.token.atrule {
	color: var(--love);
}
.token.keyword {
	color: var(--pine);
}
.token.property {
	color: var(--foam);
}
.token.tag {
	color: var(--foam);
}
.token.symbol {
	color: unset;
}
.token.deleted {
	color: var(--love);
}
.token.important {
	color: var(--love);
}
.token.selector {
	color: var(--rose); 
}
.token.string {
	color: var(--gold);
}
.token.char {
	color: var(--gold);
}
.token.builtin {
	color: var(--love);
}
.token.inserted {
	color: var(--foam);
}
.token.regex {
	color: var(--gold);
}
.token.attr-value {
	color: var(--gold);
}
.token.variable {
	color: var(--text);
}
.token.operator {
	color: var(--subtle);
}
.token.function {
	color: var(--rose);
    font-style: italic;
}
.token.url {
	color: var(--iris);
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
}`,i={name:e,id:n,version:1,license:o,description:a,colorScheme:r,compatibilityVersion:1,authors:t,scopes:c,codeBlockCSS:l};export{t as authors,l as codeBlockCSS,r as colorScheme,d as compatibilityVersion,i as default,a as description,n as id,o as license,e as name,c as scopes,s as version};
