/*
 * Types of the my-NoteBook themes server, inlined so the native build does
 * not depend on the server package. The theme store itself is reached over
 * HTTPS at runtime (common/themes-router.ts).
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
