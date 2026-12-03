const o="Study Beast – Focus Mode",n="study-beast",d=3,e="GPL-3.0-or-later",r="Dark-mode study theme tuned for focus: warm off‑white text, cyan accents, soft gray dividers.",a="dark",s=1,c=[{name:"Malaz"}],t={base:{primary:{accent:"#4DD0E1",paragraph:"#EAE6E1",background:"#121212",border:"#2A2A2A",heading:"#EAE6E1",icon:"#BFBFBF",separator:"#3A3A3A",placeholder:"#9AA0A6",hover:"#1E1E1E",accentForeground:"#0A0A0A",backdrop:"#00000080"},secondary:{accent:"#4DD0E1",paragraph:"#CFCBC6",background:"#1A1A1A",border:"#2A2A2A",heading:"#CFCBC6",icon:"#BFBFBF",separator:"#3A3A3A",placeholder:"#9AA0A6",hover:"#1E1E1E",accentForeground:"#0A0A0A",backdrop:"#00000080"},disabled:{accent:"#4DD0E1",paragraph:"#8B8B8B",background:"#121212",border:"#2A2A2A",heading:"#9A9A9A",icon:"#808080",separator:"#3A3A3A",placeholder:"#6E6E6E",hover:"#1E1E1E",accentForeground:"#0A0A0A",backdrop:"#00000080"},selected:{accent:"#4DD0E1",paragraph:"#EAE6E1",background:"#1E1E1E",border:"#2A2A2A",heading:"#EAE6E1",icon:"#EAE6E1",separator:"#3A3A3A",placeholder:"#9AA0A6",hover:"#1E1E1E",accentForeground:"#0A0A0A",backdrop:"#00000080"},error:{accent:"#FF6B6B",paragraph:"#FF6B6B",background:"#3A1111",border:"#2A2A2A",heading:"#FF6B6B",icon:"#FF6B6B",separator:"#3A3A3A",placeholder:"#9AA0A6",hover:"#1E1E1E",accentForeground:"#0A0A0A",backdrop:"#00000080"},success:{accent:"#5AD786",paragraph:"#5AD786",background:"#10361C",border:"#2A2A2A",heading:"#5AD786",icon:"#5AD786",separator:"#3A3A3A",placeholder:"#9AA0A6",hover:"#1E1E1E",accentForeground:"#0A0A0A",backdrop:"#00000080"}},statusBar:{primary:{paragraph:"#9AA0A6",background:"#121212"}},editor:{selected:{background:"#12373E"}},navigationMenu:{primary:{paragraph:"#CFCBC6",background:"#1A1A1A",icon:"#CFCBC6",hover:"#1E1E1E"},secondary:{background:"#1E1E1E"},selected:{background:"#1E1E1E",hover:"#1E1E1E"}},contextMenu:{primary:{background:"#1E1E1E"}},sheet:{selected:{paragraph:"#4DD0E1"}}},A=`code[class*="language-"],
pre[class*="language-"] {
  background: var(--background-secondary); 
  color: #D4D4D4; 
  font-family: "Fira Code", "Fira Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace;
  line-height: 1.5;
  tab-size: 2;
  hyphens: none;
}
.token.comment,
.token.prolog,
.token.cdata {
  color: #6A9955; 
  font-style: italic;
}
.token.keyword {
  color: #569CD6; 
  font-weight: 500;
}
.token.string,
.token.char {
  color: #CE9178; 
}
.token.number,
.token.boolean,
.token.constant {
  color: #B5CEA8; 
}
.token.function,
.token.class-name {
  color: #DCDCAA; 
}
.token.operator,
.token.punctuation,
.token.variable {
  color: #D4D4D4; 
}
.token.deleted,
.token.symbol,
.token.tag,
.token.property {
  color: #F44747; 
}
.token.important,
.token.regex {
  color: #D7BA7D; 
  font-weight: bold;
}`,i={name:o,id:n,version:3,license:e,description:r,colorScheme:a,compatibilityVersion:1,authors:c,scopes:t,codeBlockCSS:A};export{c as authors,A as codeBlockCSS,a as colorScheme,s as compatibilityVersion,i as default,r as description,n as id,e as license,o as name,t as scopes,d as version};
