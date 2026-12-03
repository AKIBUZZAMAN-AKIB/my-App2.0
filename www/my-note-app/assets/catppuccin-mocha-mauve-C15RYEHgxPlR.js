const n="Catppuccin Mocha Mauve",e="catppuccin-mocha-mauve",d=1.01,a="GPL-3.0-or-later",o="Catppuccin Mocha with a mauve accent",r="dark",s=1,c=[{name:"Gandalf-the-Blue"}],t={base:{primary:{accent:"#cba6f7",paragraph:"#cdd6f4",background:"#1e1e2e",border:"#313244",heading:"#cdd6f4",icon:"#bac2de",separator:"#181825",placeholder:"#7f849c",hover:"#45475a",accentForeground:"#11111b",backdrop:"#11111b99"},secondary:{accent:"#cba6f7",paragraph:"#cdd6f4",background:"#11111b",border:"#6c7086",heading:"#cdd6f4",icon:"#cdd6f4",separator:"#6c7086",placeholder:"#7f849c",hover:"#45475a",accentForeground:"#11111b",backdrop:"#11111b99"},disabled:{accent:"#cba6f7",paragraph:"#cdd6f4",background:"#7f849c",border:"#6c7086",heading:"#cdd6f4",icon:"#cdd6f4",separator:"#6c7086",placeholder:"#cdd6f4",hover:"#45475a",accentForeground:"#11111b",backdrop:"#11111b99"},selected:{accent:"#cba6f7",paragraph:"#cdd6f4",background:"#45475a",border:"#cba6f7",heading:"#cdd6f4",icon:"#cba6f7",separator:"#6c7086",placeholder:"#7f849c",hover:"#313244",accentForeground:"#11111b",backdrop:"#11111b99"},error:{accent:"#f38ba8",paragraph:"#f38ba8",background:"#1e1e2e",border:"#6c7086",heading:"#f38ba8",icon:"#f38ba8",separator:"#6c7086",placeholder:"#f38ba8",hover:"#45475a",accentForeground:"#11111b",backdrop:"#11111b99"},success:{accent:"#a6e3a1",paragraph:"#a6e3a1",background:"#1e1e2e",border:"#6c7086",heading:"#a6e3a1",icon:"#a6e3a1",separator:"#6c7086",placeholder:"#7f849c",hover:"#45475a",accentForeground:"#11111b",backdrop:"#11111b99"}},statusBar:{primary:{paragraph:"#bac2de",background:"#1e1e2e",separator:"#1e1e2e"}},list:{primary:{paragraph:"#a6adc8",background:"#181825",hover:"#313244"},secondary:{paragraph:"#bac2de"}},editor:{primary:{background:"#1e1e2e",border:"#313244"},secondary:{paragraph:"#a6adc8",border:"#11111b"}},editorToolbar:{primary:{background:"#181825",hover:"#45475a"},secondary:{background:"#313244"}},navigationMenu:{primary:{background:"#11111b"}}},l=`pre[class*="language-"] {
    --rosewater: #f5e0dc;
    --flamingo: #f2cdcd;
    --pink: #f5c2e7;
    --mauve: #cba6f7;
    --red: #f38ba8;
    --redrgba: 243, 139, 168;
    --maroon: #eba0ac;
    --peach: #fab387;
    --yellow: #f9e2af;
    --green: #a6e3a1;
    --greenrgba: 166, 227, 161;
    --teal: #94e2d5;
    --sky: #89dceb;
    --sapphire: #74c7ec;
    --blue: #89b4fa;
    --lavender: #b4befe;
    --text: #cdd6f4;
    --subtext1: #bac2de;
    --subtext0: #a6adc8;
    --overlay2: #9399b2;
    --overlay1: #7f849c;
    --overlay0: #6c7086;
    --surface2: #585b70;
    --surface2rgba: 88, 91, 112;
    --surface1: #45475a;
    --surface0: #313244;
    --base: #313244;
    --mantle: #181825;
    --crust: #11111b;
}
code[class*="language-"],
pre[class*="language-"] {
	background: var(--crust);
	color: var(--text);
	font-family: "JetBrainsMono Nerd Font", "JetBrainsMonoNL Nerd Font", "JetBrains Mono Regular", "JetBrains Mono NL Regular", monospace; 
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
	background: rgba(var(--surface2rgba), 0.6);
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
.token.comment {
	color: var(--overlay0);
}
.token.prolog {
	color: var(--overlay0);
}
.token.cdata {
	color: var(--overlay0);
}
.token.doctype {
	color: var(--overlay0);
}
.token.punctuation {
	color: var(--overlay2);
}
.token.entity {
	color: unset;
}
.token.attr-name {
	color: var(--maroon);
}
.token.class-name {
	color: var(--yellow);
}
.token.boolean {
	color: var(--mauve);
}
.token.constant,
.token.number {
	color: var(--peach);
}
.token.atrule {
	color: var(--yellow);
}
.token.keyword,
.token.tag {
	color: var(--mauve);
}
.token.property {
	color: var(--maroon);
}
.token.symbol {
	color: var(--pink);
}
.token.deleted {
    background: rgba(var(--redrgba), 0.2);
}
.token.important {
	color: var(--yellow);
}
.token.selector {
	color: var(--blue);
}
.token.string,
.token.char {
	color: var(--green);
}
.token.builtin {
	color: var(--red);
}
.token.inserted {
    background: rgba(var(--greenrgba), 0.2);
}
.token.regex {
	color: var(--pink);
}
.token.attr-value {
	color: var(--green);
}
.token.variable {
	color: var(--pink);
}
.token.operator {
	color: var(--sky);
}
.token.function {
	color: var(--blue);
    font-style: italic;
}
.token.url {
	color: var(--blue);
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
}`,b={name:n,id:e,version:1.01,license:a,description:o,colorScheme:r,compatibilityVersion:1,authors:c,scopes:t,codeBlockCSS:l};export{c as authors,l as codeBlockCSS,r as colorScheme,s as compatibilityVersion,b as default,o as description,e as id,a as license,n as name,t as scopes,d as version};
