/** SKILL.md files are bundled as text (esbuild loader "text"; vitest: the plugin in vitest.config.ts). */
declare module '*.md' {
  const text: string;
  export default text;
}
