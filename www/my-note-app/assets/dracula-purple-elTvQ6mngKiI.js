const n="Dracula Purple",e="dracula-purple",s=1,o="MIT",a="Dracula is a color scheme for code editors and terminal emulators such as Vim, Notepad++, iTerm, VSCode, Terminal.app, ZSH, and much more.",r="dark",i=1,t=[{name:"CJ Sabijon"}],c={base:{primary:{accent:"#BD93F9",paragraph:"#F8F8F2",background:"#282A36",border:"#44475A",heading:"#BD93F9",icon:"#BD93F9",separator:"#44475A",placeholder:"#44475A",hover:"#44475A",accentForeground:"#F8F8F2",backdrop:"#282A36"},secondary:{accent:"#BD93F9",paragraph:"#F8F8F2",background:"#282A36",border:"#44475A",heading:"#BD93F9",icon:"#44475A",separator:"#44475A",placeholder:"#44475A",hover:"#44475A",accentForeground:"#F8F8F2",backdrop:"#282A36"},disabled:{accent:"#44475A",paragraph:"#F8F8F2",background:"#282A36",border:"#44475A",heading:"#BD93F9",icon:"#44475A",separator:"#44475A",placeholder:"#44475A",hover:"#44475A",accentForeground:"#F8F8F2",backdrop:"#282A36"},selected:{accent:"#BD93F9",paragraph:"#F8F8F2",background:"#282A36",border:"#44475A",heading:"#BD93F9",icon:"#F8F8F2",separator:"#44475A",placeholder:"#44475A",hover:"#44475A",accentForeground:"#F8F8F2",backdrop:"#282A36"},error:{accent:"#FF5555",paragraph:"#FF5555",background:"#282A36",border:"#44475A",heading:"#FF5555",icon:"#FF5555",separator:"#44475A",placeholder:"#FF5555",hover:"#44475A",accentForeground:"#F8F8F2",backdrop:"#282A36"},success:{accent:"#50FA7B",paragraph:"#50FA7B",background:"#282A36",border:"#44475A",heading:"#50FA7B",icon:"#50FA7B",separator:"#44475A",placeholder:"#44475A",hover:"#44475A",accentForeground:"#F8F8F2",backdrop:"#282A36"}},editor:{primary:{icon:"#BD93F9",placeholder:"#44475A"},secondary:{paragraph:"#F8F8F2",heading:"#BD93F9"}},editorToolbar:{primary:{accent:"#BD93F9",paragraph:"#F8F8F2",icon:"#BD93F9"}},navigationMenu:{primary:{icon:"#BD93F9"},selected:{icon:"#F8F8F2"}},sheet:{selected:{paragraph:"#F8F8F2"}}},F=`code[class*="language-"],
pre[class*="language-"] {
  color: #F8F8F2;
  background: 0 0;
  text-shadow: 0 1px rgba(0, 0, 0, 0.3);
  font-family: Consolas, Monaco, "Andale Mono", "Ubuntu Mono", monospace;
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
  background: #282A36;
}
:not(pre) > code[class*="language-"] {
  padding: 0.1em;
  border-radius: 0.3em;
  white-space: normal;
}
.token.cdata,
.token.comment,
.token.doctype,
.token.prolog {
  color: #6272A4;
}
.token.punctuation {
  color: #F8F8F2;
}
.namespace {
  opacity: 0.7;
}
.token.constant,
.token.deleted,
.token.property,
.token.symbol,
.token.tag {
  color: #FF5555;
}
.token.boolean,
.token.number {
  color: #BD93F9;
}
.token.attr-name,
.token.builtin,
.token.char,
.token.inserted,
.token.selector,
.token.string {
  color: #50FA7B;
}
.language-css .token.string,
.style .token.string,
.token.entity,
.token.operator,
.token.url,
.token.variable {
  color: #F8F8F2;
}
.token.atrule,
.token.attr-value,
.token.class-name,
.token.function {
  color: #F1FA8C;
}
.token.keyword {
  color: #8BE9FD;
}
.token.important,
.token.regex {
  color: #FFB86C;
}
.token.bold,
.token.important {
  font-weight: 700;
}
.token.italic {
  font-style: italic;
}
.token.entity {
  cursor: help;
}`,l={name:n,id:e,version:1,license:o,description:a,colorScheme:r,compatibilityVersion:1,authors:t,scopes:c,codeBlockCSS:F};export{t as authors,F as codeBlockCSS,r as colorScheme,i as compatibilityVersion,l as default,a as description,e as id,o as license,n as name,c as scopes,s as version};
