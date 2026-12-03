/*
 * my-App2.0: every theme of the Appearance section ships inside the app.
 *
 * The notebook used to list, install and update themes from a remote themes
 * server. That needs the network and a website, so the whole catalogue is
 * bundled instead: themes-catalog.json holds the list (names, authors and
 * preview colours) and each full theme is its own JSON file under
 * assets/themes/, split into its own minified chunk that loads only when the
 * theme is applied. Nothing here touches the network.
 */
import {
  THEME_COMPATIBILITY_VERSION,
  type ThemeDefinition
} from "@notesnook/theme";
import type { ThemeMetadata } from "../native/shims/themes-server";
import catalog from "./themes-catalog.json";

const loaders = import.meta.glob<ThemeDefinition>("../assets/themes/*.json", {
  import: "default"
});

function loaderFor(id: string) {
  return loaders[`../assets/themes/${id}.json`];
}

export type ThemeFilters = {
  term?: string;
  colorScheme?: "dark" | "light";
};

export const BUNDLED_THEMES = (catalog as unknown as ThemeMetadata[]).filter(
  (theme) =>
    theme.compatibilityVersion === THEME_COMPATIBILITY_VERSION &&
    !!loaderFor(theme.id)
);

export function listThemes(filters: ThemeFilters = {}): ThemeMetadata[] {
  const term = filters.term?.trim().toLowerCase();
  return BUNDLED_THEMES.filter((theme) => {
    if (filters.colorScheme && theme.colorScheme !== filters.colorScheme)
      return false;
    if (!term) return true;
    return [
      theme.name,
      theme.description,
      theme.id,
      ...(theme.authors || []).map((author) => author.name),
      ...((theme as { tags?: string[] }).tags || [])
    ]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(term));
  });
}

async function loadTheme(id: string): Promise<ThemeDefinition | undefined> {
  const load = loaderFor(id);
  if (!load) return undefined;
  const theme = await load();
  // JSON modules are shared; hand out a copy the stores can keep.
  return JSON.parse(JSON.stringify(theme)) as ThemeDefinition;
}

export const ThemesRouter = {
  installTheme: {
    query: async (input: { id: string; compatibilityVersion?: number }) =>
      loadTheme(input.id)
  },
  updateTheme: {
    // Returns the bundled theme only when it is newer than the applied one.
    query: async (input: {
      id: string;
      version: number;
      compatibilityVersion?: number;
    }) => {
      const meta = BUNDLED_THEMES.find((theme) => theme.id === input.id);
      if (!meta || !(meta.version > input.version)) return undefined;
      return loadTheme(input.id);
    }
  }
};
