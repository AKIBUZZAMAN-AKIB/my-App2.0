const o="Crimson Carbon",n="crimson-carbon",i=1,e="GPL-3.0-or-later",r="A dark mode theme inspired by the Carbon look.",a="dark",d=1,t=[{name:"MohLovesCode"}],c={base:{primary:{accent:"#FF5370",paragraph:"#D9D9D9",background:"#1E1E1E",border:"#3E3E3E",heading:"#FFFFFF",icon:"#D9D9D9",separator:"#3E3E3E",placeholder:"#8A8A8A",hover:"#2E2E2E",accentForeground:"#FFFFFF",backdrop:"#00000080"},secondary:{accent:"#82AAFF",paragraph:"#B0B0B0",background:"#252526",border:"#3E3E3E",heading:"#D9D9D9",icon:"#B0B0B0",separator:"#3E3E3E",placeholder:"#6A6A6A",hover:"#323232",accentForeground:"#FFFFFF",backdrop:"#00000080"},disabled:{accent:"#484848",paragraph:"#4A4A4A",background:"#2D2D2D",border:"#3E3E3E",heading:"#6A6A6A",icon:"#6A6A6A",separator:"#3E3E3E",placeholder:"#4A4A4A",hover:"#3A3A3A",accentForeground:"#4A4A4A",backdrop:"#00000080"},selected:{accent:"#FF5370",paragraph:"#FFFFFF",background:"#333333",border:"#FF5370",heading:"#FFFFFF",icon:"#FFFFFF",separator:"#FF5370",placeholder:"#FFFFFF",hover:"#444444",accentForeground:"#FFFFFF",backdrop:"#00000080"},error:{accent:"#FF5370",paragraph:"#FF5370",background:"#2D2D2D",border:"#FF5370",heading:"#FF5370",icon:"#FF5370",separator:"#FF5370",placeholder:"#FF5370",hover:"#FF5370",accentForeground:"#FFFFFF",backdrop:"#00000080"},success:{accent:"#C3E88D",paragraph:"#C3E88D",background:"#2D2D2D",border:"#C3E88D",heading:"#C3E88D",icon:"#C3E88D",separator:"#C3E88D",placeholder:"#C3E88D",hover:"#C3E88D",accentForeground:"#1E1E1E",backdrop:"#00000080"}},statusBar:{primary:{accent:"#FF5370",paragraph:"#D9D9D9",background:"#1E1E1E",border:"#3E3E3E",heading:"#FFFFFF",icon:"#D9D9D9",separator:"#3E3E3E",placeholder:"#8A8A8A",hover:"#2E2E2E",accentForeground:"#FFFFFF",backdrop:"#00000080"}}},l=`code[class*="language-"],
pre[class*="language-"] {
    background: #1E1E1E; 
    color: #D9D9D9; 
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
    hyphens: none;
}
pre[class*="language-"] {
    padding: 1em;
    margin: 0.5em 0;
    overflow: auto;
    border-radius: 0.3em;
    border: 1px solid #3E3E3E; 
}
:not(pre)>code[class*="language-"] {
    background: #2D2D2D; 
    padding: 0.2em 0.3em;
    border-radius: 0.3em;
    white-space: normal;
}
.token.comment,
.token.prolog,
.token.cdata {
    color: #6A6A6A; 
}
.token.doctype,
.token.punctuation,
.token.entity {
    color: #D9D9D9;
}
.token.attr-name,
.token.class-name,
.token.boolean,
.token.constant,
.token.number,
.token.atrule {
    color: #FF5370; 
}
.token.keyword {
    color: #C3E88D; 
}
.token.property,
.token.tag,
.token.symbol,
.token.deleted,
.token.important {
    color: #FF5370; 
}
.token.selector,
.token.string,
.token.char,
.token.builtin,
.token.inserted,
.token.regex,
.token.attr-value,
.token.attr-value>.token.punctuation {
    color: #C3E88D; 
}
.token.variable,
.token.operator,
.token.function {
    color: #82AAFF; 
}
.token.url {
    color: #82AAFF; 
}
.token.bold {
    font-weight: bold;
}
.token.comment,
.token.italic {
    font-style: italic;
}
.token.entity {
    cursor: help;
}
.token.namespace {
    opacity: 0.8;
}
.line-highlight.line-highlight {
    background: rgba(255, 83, 112, 0.15); 
}
.line-highlight.line-highlight:before,
.line-highlight.line-highlight[data-end]:after {
    background: #1E1E1E;
    color: #D9D9D9;
    padding: 0.1em 0.6em;
    border-radius: 0.3em;
    box-shadow: 0 2px 0 0 rgba(0, 0, 0, 0.2);
}
.line-numbers.line-numbers .line-numbers-rows,
.command-line .command-line-prompt {
    border-right-color: rgba(255, 83, 112, 0.2);
}
.line-numbers .line-numbers-rows>span:before,
.command-line .command-line-prompt>span:before {
    color: #8A8A8A; 
}
div.code-toolbar>.toolbar.toolbar>.toolbar-item>button,
div.code-toolbar>.toolbar.toolbar>.toolbar-item>a,
div.code-toolbar>.toolbar.toolbar>.toolbar-item>span {
    background: #2D2D2D;
    color: #D9D9D9;
    padding: 0.1em 0.4em;
    border-radius: 0.3em;
}
div.code-toolbar>.toolbar.toolbar>.toolbar-item>button:hover,
div.code-toolbar>.toolbar.toolbar>.toolbar-item>button:focus,
div.code-toolbar>.toolbar.toolbar>.toolbar-item>a:hover,
div.code-toolbar>.toolbar.toolbar>.toolbar-item>a:focus,
div.code-toolbar>.toolbar.toolbar>.toolbar-item>span:hover,
div.code-toolbar>.toolbar.toolbar>.toolbar-item>span:focus {
    background: #3A3A3A;
    color: #FFFFFF;
}`,F={name:o,id:n,version:1,license:e,description:r,colorScheme:a,compatibilityVersion:1,authors:t,scopes:c,codeBlockCSS:l};export{t as authors,l as codeBlockCSS,a as colorScheme,d as compatibilityVersion,F as default,r as description,n as id,e as license,o as name,c as scopes,i as version};
