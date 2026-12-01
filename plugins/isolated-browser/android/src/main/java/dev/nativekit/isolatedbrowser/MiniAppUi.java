package dev.nativekit.isolatedbrowser;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.ImageButton;
import android.widget.TextView;

/**
 * Small Material 3 styled widget factory for the mini-app shell.
 *
 * Every view is built with an explicit background (shape + ripple) and
 * {@code setStateListAnimator(null)} so nothing falls back to the framework /
 * AppCompat default Button drawable. That default drawable is an inset grey
 * shape with an elevation shadow; drawn on the old hard-coded #07111F toolbar
 * its inset margin and shadow read as a permanent black border around "Close".
 */
final class MiniAppUi {
    private MiniAppUi() {}

    static int dp(Context context, float value) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, context.getResources().getDisplayMetrics()));
    }

    static GradientDrawable shape(int fill, float radius, int strokeWidth, int strokeColor) {
        GradientDrawable shape = new GradientDrawable();
        shape.setShape(GradientDrawable.RECTANGLE);
        shape.setColor(fill);
        shape.setCornerRadius(radius);
        if (strokeWidth > 0) shape.setStroke(strokeWidth, strokeColor);
        return shape;
    }

    /** Bounded ripple over the given content drawable (mask = same shape). */
    static Drawable ripple(BrowserTheme theme, Drawable content, float radius) {
        int rippleColor = BrowserTheme.alpha(theme.text, theme.dark ? 0x33 : 0x1F);
        GradientDrawable mask = shape(0xFFFFFFFF, radius, 0, 0);
        return new RippleDrawable(ColorStateList.valueOf(rippleColor), content, mask);
    }

    /** Material 3 standard icon button: 48dp touch target, circular ripple, tinted icon. */
    static ImageButton iconButton(Context context, BrowserTheme theme, int icon, String description) {
        ImageButton button = new ImageButton(context);
        button.setImageResource(icon);
        button.setImageTintList(ColorStateList.valueOf(theme.muted));
        button.setScaleType(android.widget.ImageView.ScaleType.CENTER);
        button.setBackground(ripple(theme, shape(0x00000000, dp(context, 24), 0, 0), dp(context, 24)));
        button.setStateListAnimator(null);
        button.setContentDescription(description);
        button.setMinimumWidth(dp(context, 48));
        button.setMinimumHeight(dp(context, 48));
        if (android.os.Build.VERSION.SDK_INT >= 26) button.setTooltipText(description);
        return button;
    }

    /** Material 3 tonal button (secondary container) used for the toolbar "Close". */
    static TextView tonalButton(Context context, BrowserTheme theme, String label) {
        TextView button = baseButton(context, label);
        button.setTextColor(theme.onSecondaryContainer);
        float radius = dp(context, 20);
        button.setBackground(ripple(theme, shape(theme.secondaryContainer, radius, 0, 0), radius));
        return button;
    }

    /** Material 3 filled button (primary). */
    static TextView filledButton(Context context, BrowserTheme theme, String label) {
        TextView button = baseButton(context, label);
        button.setTextColor(theme.onAccent);
        float radius = dp(context, 20);
        button.setBackground(ripple(theme, shape(theme.accent, radius, 0, 0), radius));
        return button;
    }

    /** Material 3 outlined button; {@code destructive} uses the error role. */
    static TextView outlinedButton(Context context, BrowserTheme theme, String label, boolean destructive) {
        TextView button = baseButton(context, label);
        int color = destructive ? theme.error : theme.accent;
        button.setTextColor(color);
        float radius = dp(context, 20);
        button.setBackground(ripple(theme, shape(0x00000000, radius, dp(context, 1), destructive ? color : theme.outline), radius));
        return button;
    }

    private static TextView baseButton(Context context, String label) {
        TextView button = new TextView(context);
        button.setText(label);
        button.setAllCaps(false);
        button.setGravity(Gravity.CENTER);
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        button.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        button.setLetterSpacing(0.01f);
        button.setPadding(dp(context, 20), 0, dp(context, 20), 0);
        button.setMinHeight(dp(context, 40));
        button.setMinimumHeight(dp(context, 40));
        button.setClickable(true);
        button.setFocusable(true);
        button.setStateListAnimator(null);
        button.setContentDescription(label);
        button.setAccessibilityDelegate(new View.AccessibilityDelegate() {
            @Override public void onInitializeAccessibilityNodeInfo(View host, android.view.accessibility.AccessibilityNodeInfo info) {
                super.onInitializeAccessibilityNodeInfo(host, info);
                info.setClassName(android.widget.Button.class.getName());
            }
        });
        return button;
    }
}
