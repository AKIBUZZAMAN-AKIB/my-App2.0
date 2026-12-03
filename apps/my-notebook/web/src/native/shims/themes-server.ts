/*
 * Theme metadata types, inlined so the native build does not depend on the
 * themes server package. All themes are bundled with the app
 * (common/themes-router.ts); nothing is fetched at runtime.
 */
import type { ThemeDefinition, PreviewColors } from "@notesnook/theme";

export type CompiledThemeDefinition = ThemeDefinition & {
  sourceURL?: string;
  totalInstalls?: number;
  previewColors: PreviewColors;
};

export type ThemeMetadata = Omit<
  CompiledThemeDefinition,
  "scopes" | "codeBlockCSS"
>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ThemesRouter = any;
