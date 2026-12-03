const n="Flexoki Light Blue",o="flexoki-light-blue",i=1.1,e="GPL-3.0-or-later",r="An inky color scheme for prose and code.",a="light",d=1,t=[{name:"possdog"},{name:"riiku"}],c={base:{primary:{accent:"#205EA6",paragraph:"#100F0F",background:"#FFFCF0",border:"#E6E4D9",heading:"#100F0F",icon:"#878580",separator:"#CECDC3",placeholder:"#878580",hover:"#F2F0E5",accentForeground:"#FFFCF0",backdrop:"#87858080"},secondary:{accent:"#205EA6",paragraph:"#878580",background:"#F2F0E5",border:"#E6E4D9",heading:"#878580",icon:"#878580",separator:"#CECDC3",placeholder:"#878580",hover:"#10100F10",accentForeground:"#FFFCF0",backdrop:"#87858080"},disabled:{accent:"#205EA6",paragraph:"#878580",background:"#F2F0E5",border:"#CECDC3",heading:"#878580",icon:"#878580",separator:"#CECDC3",placeholder:"#878580",hover:"#10100F10",accentForeground:"#FFFCF0",backdrop:"#87858080"},selected:{accent:"#205EA6",paragraph:"#100F0F",background:"#E6E4D9",border:"#205EA6",heading:"#100F0F",icon:"#205EA6",separator:"#CECDC3",placeholder:"#878580",hover:"#10100F10",accentForeground:"#FFFCF0",backdrop:"#87858080"},error:{accent:"#AF3029",paragraph:"#AF3029",background:"#FFE1D5",border:"#CECDC3",heading:"#AF3029",icon:"#AF3029",separator:"#CECDC3",placeholder:"#878580",hover:"#10100F10",accentForeground:"#FFFCF0",backdrop:"#87858080"},success:{accent:"#66800B",paragraph:"#66800B",background:"#EDEECF",border:"#CECDC3",heading:"#66800B",icon:"#66800B",separator:"#CECDC3",placeholder:"#878580",hover:"#10100F10",accentForeground:"#FFFCF0",backdrop:"#87858080"}},list:{selected:{background:"#F2F0E5"}},contextMenu:{primary:{background:"#F2F0E5"}},sheet:{selected:{paragraph:"#205EA6"}}},l=`code[class*="language-"],
pre[class*="language-"] {
    background: #F2F0ED;
    color: #100F0F;
    text-shadow: none;
    font-family: "Fira Code", "Fira Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace;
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
    hyphens: none
}
pre[class*="language-"] {
    padding: 1em;
    margin: .5em 0;
    overflow: auto;
    border-radius: .3em;
    border: 1px solid #E6E4E1
}
:not(pre)>code[class*="language-"] {
    padding: .2em .3em;
    border-radius: .3em;
    white-space: normal;
    background: #F2F0ED;
    border: 1px solid #E6E4E1
}
.token.comment,
.token.prolog,
.token.cdata {
    color: #878580
}
.token.doctype,
.token.punctuation,
.token.entity {
    color: #6C6B6B
}
.token["attr-name"],
.token["class-name"],
.token.boolean,
.token.constant,
.token.number,
.token.atrule {
    color: #BC5215
}
.token.keyword {
    color: #A02F6F
}
.token.property,
.token.tag,
.token.symbol,
.token.deleted,
.token.important {
    color: #AF3029
}
.token.selector,
.token.string,
.token.char,
.token.builtin,
.token.inserted,
.token.regex,
.token["attr-value"],
.token["attr-value"]>.token.punctuation {
    color: #66800B
}
.token.variable,
.token.operator,
.token.function {
    color: #205EA6
}
.token.url {
    color: #24837B
}
.line-highlight.line-highlight {
    background: rgba(16, 15, 15, .05)
}
.line-numbers .line-numbers-rows {
    border-right: 1px solid #E6E4E1
}
.line-numbers-rows>span:before {
    color: #878580
}
div.code-toolbar>.toolbar.toolbar>.toolbar-item>button,
div.code-toolbar>.toolbar.toolbar>.toolbar-item>a,
div.code-toolbar>.toolbar.toolbar>.toolbar-item>span {
    background: #E6E4E1;
    color: #878580;
    padding: .1em .4em;
    border-radius: .3em
}
div.code-toolbar>.toolbar.toolbar>.toolbar-item>button:hover,
div.code-toolbar>.toolbar.toolbar>.toolbar-item>a:hover,
div.code-toolbar>.toolbar.toolbar>.toolbar-item>span:hover {
    background: #CECDC9;
    color: #100F0F
}
pre[class*="language-"]::-moz-selection,
pre[class*="language-"] ::-moz-selection,
code[class*="language-"]::-moz-selection,
code[class*="language-"] ::-moz-selection {
    background: #CECDC9
}
pre[class*="language-"]::selection,
pre[class*="language-"] ::selection,
code[class*="language-"]::selection,
code[class*="language-"] ::selection {
    background: #CECDC9
}
pre.diff-highlight>code .token.token.deleted:not(.prefix),
pre>code.diff-highlight .token.token.deleted:not(.prefix) {
    background-color: rgba(175, 48, 41, .15)
}
pre.diff-highlight>code .token.token.inserted:not(.prefix),
pre>code.diff-highlight .token.token.inserted:not(.prefix) {
    background-color: rgba(102, 128, 11, .15)
}`,s={name:n,id:o,version:1.1,license:e,description:r,colorScheme:a,compatibilityVersion:1,authors:t,scopes:c,codeBlockCSS:l};export{t as authors,l as codeBlockCSS,a as colorScheme,d as compatibilityVersion,s as default,r as description,o as id,e as license,n as name,c as scopes,i as version};
