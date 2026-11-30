package dev.nativekit.isolatedbrowser;

import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Color;

/**
 * Resolved colours for the browser shell.
 *
 * The shell used to be hard-wired to a near-black navy (#07111F) in every
 * state. Appearance is now the user's choice: Light / Dark / Follow system,
 * an accent colour and a start/loading backdrop, all persisted in
 * {@link BrowserStore}. Every surface reads its colours from one instance of
 * this class so a change re-paints the whole shell at once.
 */
final class BrowserTheme {

    /** name, light-mode accent, dark-mode accent. */
    static final Object[][] ACCENTS = {
        { "Blue",    Color.rgb(37, 99, 235),  Color.rgb(96, 165, 250) },
        { "Violet",  Color.rgb(124, 58, 237), Color.rgb(167, 139, 250) },
        { "Teal",    Color.rgb(13, 148, 136), Color.rgb(45, 212, 191) },
        { "Green",   Color.rgb(22, 163, 74),  Color.rgb(74, 222, 128) },
        { "Orange",  Color.rgb(234, 88, 12),  Color.rgb(251, 146, 60) },
        { "Rose",    Color.rgb(225, 29, 72),  Color.rgb(251, 113, 133) },
        { "Graphite", Color.rgb(71, 85, 105), Color.rgb(148, 163, 184) },
    };

    /** name, top colour, bottom colour (0 = use the theme ground). */
    static final Object[][] BACKDROPS = {
        { "Plain",   0, 0 },
        { "Aurora",  Color.rgb(99, 102, 241), Color.rgb(20, 184, 166) },
        { "Sunset",  Color.rgb(249, 115, 22), Color.rgb(236, 72, 153) },
        { "Ocean",   Color.rgb(14, 165, 233), Color.rgb(37, 99, 235) },
        { "Forest",  Color.rgb(34, 197, 94), Color.rgb(13, 148, 136) },
        { "Dusk",    Color.rgb(139, 92, 246), Color.rgb(30, 41, 59) },
    };

    static final String[] MODES = { "system", "light", "dark" };
    static final String[] MODE_LABELS = { "Follow system", "Light", "Dark" };

    final boolean dark;
    final int accent;
    final int onAccent;
    final int ground;      // window / content ground
    final int chrome;      // toolbar surface
    final int surface;     // cards, address pill
    final int surface2;    // pressed / secondary surface
    final int text;
    final int muted;
    final int border;
    final int backdropTop;
    final int backdropBottom;
    final int incognito;
    /** Material 3 tonal roles used by the mini-app shell and control panel. */
    final int secondaryContainer;
    final int onSecondaryContainer;
    final int error;
    final int outline;

    private BrowserTheme(boolean dark, int accent, int backdrop) {
        this.dark = dark;
        this.accent = accent;
        this.onAccent = Color.WHITE;
        this.secondaryContainer = blend(accent, dark ? Color.rgb(18, 20, 24) : Color.WHITE, dark ? 0.70f : 0.82f);
        this.onSecondaryContainer = dark ? Color.rgb(236, 239, 244) : Color.rgb(17, 24, 39);
        this.error = dark ? Color.rgb(255, 180, 171) : Color.rgb(186, 26, 26);
        this.outline = dark ? Color.rgb(140, 145, 153) : Color.rgb(116, 119, 127);
        if (dark) {
            ground = Color.rgb(18, 20, 24);
            chrome = Color.rgb(28, 31, 36);
            surface = Color.rgb(40, 44, 51);
            surface2 = Color.rgb(52, 57, 66);
            text = Color.rgb(236, 239, 244);
            muted = Color.rgb(156, 163, 175);
            border = Color.rgb(58, 63, 72);
            incognito = Color.rgb(91, 33, 182);
        } else {
            ground = Color.rgb(246, 247, 249);
            chrome = Color.rgb(255, 255, 255);
            surface = Color.rgb(239, 241, 245);
            surface2 = Color.rgb(226, 230, 236);
            text = Color.rgb(17, 24, 39);
            muted = Color.rgb(100, 108, 122);
            border = Color.rgb(222, 226, 232);
            incognito = Color.rgb(109, 40, 217);
        }
        Object[] b = BACKDROPS[clamp(backdrop, BACKDROPS.length)];
        int top = (Integer) b[1];
        int bottom = (Integer) b[2];
        backdropTop = top == 0 ? ground : blend(top, ground, dark ? 0.55f : 0.25f);
        backdropBottom = bottom == 0 ? ground : blend(bottom, ground, dark ? 0.75f : 0.55f);
    }

    static BrowserTheme resolve(Context context, BrowserStore store) {
        String mode = store == null ? "system" : store.themeMode();
        boolean dark;
        if ("dark".equals(mode)) dark = true;
        else if ("light".equals(mode)) dark = false;
        else {
            int night = context.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
            dark = night == Configuration.UI_MODE_NIGHT_YES;
        }
        Object[] a = ACCENTS[clamp(store == null ? 0 : store.accentIndex(), ACCENTS.length)];
        int accent = (Integer) (dark ? a[2] : a[1]);
        return new BrowserTheme(dark, accent, store == null ? 0 : store.backdropIndex());
    }

    /** Explicit-palette constructor (used for Material You dynamic colours). */
    private BrowserTheme(boolean dark, int accent, int onAccent, int ground, int chrome, int surface, int surface2,
                         int text, int muted, int border, int outline, int secondaryContainer,
                         int onSecondaryContainer, int error) {
        this.dark = dark;
        this.accent = accent;
        this.onAccent = onAccent;
        this.ground = ground;
        this.chrome = chrome;
        this.surface = surface;
        this.surface2 = surface2;
        this.text = text;
        this.muted = muted;
        this.border = border;
        this.outline = outline;
        this.secondaryContainer = secondaryContainer;
        this.onSecondaryContainer = onSecondaryContainer;
        this.error = error;
        this.incognito = dark ? Color.rgb(91, 33, 182) : Color.rgb(109, 40, 217);
        this.backdropTop = ground;
        this.backdropBottom = ground;
    }

    /** True when the system is currently in dark mode. */
    static boolean systemDark(Context context) {
        int night = context.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return night == Configuration.UI_MODE_NIGHT_YES;
    }

    /**
     * System theme for the mini-app shell: follows the system light/dark mode and,
     * on Android 12+ (API 31), the user's Material You wallpaper palette
     * (android.R.color.system_accent1_* / system_neutral*_*). Older releases fall
     * back to the shell's neutral palette with the default blue accent.
     */
    static BrowserTheme system(Context context) {
        boolean dark = systemDark(context);
        if (android.os.Build.VERSION.SDK_INT >= 31) {
            try {
                if (dark) {
                    return new BrowserTheme(true,
                        sys(context, android.R.color.system_accent1_200), sys(context, android.R.color.system_accent1_800),
                        sys(context, android.R.color.system_neutral1_900), sys(context, android.R.color.system_neutral1_900),
                        sys(context, android.R.color.system_neutral1_800), sys(context, android.R.color.system_neutral1_700),
                        sys(context, android.R.color.system_neutral1_100), sys(context, android.R.color.system_neutral2_200),
                        sys(context, android.R.color.system_neutral2_700), sys(context, android.R.color.system_neutral2_400),
                        sys(context, android.R.color.system_accent2_700), sys(context, android.R.color.system_accent2_100),
                        Color.rgb(255, 180, 171));
                }
                return new BrowserTheme(false,
                    sys(context, android.R.color.system_accent1_600), sys(context, android.R.color.system_accent1_0),
                    sys(context, android.R.color.system_neutral1_10), sys(context, android.R.color.system_neutral1_10),
                    sys(context, android.R.color.system_neutral1_50), sys(context, android.R.color.system_neutral1_100),
                    sys(context, android.R.color.system_neutral1_900), sys(context, android.R.color.system_neutral2_700),
                    sys(context, android.R.color.system_neutral2_200), sys(context, android.R.color.system_neutral2_500),
                    sys(context, android.R.color.system_accent2_100), sys(context, android.R.color.system_accent2_900),
                    Color.rgb(186, 26, 26));
            } catch (Exception ignored) {
                // Fall through to the static palette (OEM builds without the system palette).
            }
        }
        Object[] a = ACCENTS[0];
        return new BrowserTheme(dark, (Integer) (dark ? a[2] : a[1]), 0);
    }

    private static int sys(Context context, int id) {
        return context.getResources().getColor(id, context.getTheme());
    }

    /** Colour with the given alpha (0..255). */
    static int alpha(int color, int alpha) {
        return Color.argb(alpha, Color.red(color), Color.green(color), Color.blue(color));
    }

    /** Mixes a toward b by t (0 = a, 1 = b). */
    static int blend(int a, int b, float t) {
        return Color.rgb(
            Math.round(Color.red(a) + (Color.red(b) - Color.red(a)) * t),
            Math.round(Color.green(a) + (Color.green(b) - Color.green(a)) * t),
            Math.round(Color.blue(a) + (Color.blue(b) - Color.blue(a)) * t));
    }

    /** #RRGGBB for handing the accent to the in-page agent panel. */
    static String hex(int color) {
        return String.format("#%06X", 0xFFFFFF & color);
    }

    static int clamp(int index, int length) {
        return index < 0 || index >= length ? 0 : index;
    }
}
