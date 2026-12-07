package dev.nativekit.isolatedbrowser;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.ViewGroup;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Host-owned chooser (HOST process): the user picks one item (a Bluetooth device, a USB
 * serial port, the mini app that receives a share). The list can be updated while it is
 * open (scan results stream in). Started with FLAG_ACTIVITY_NEW_TASK and a one-time
 * in-memory nonce like MiniAppActivityResultActivity, so it shows above the mini app and a
 * forged intent finds nothing. The mini app never sees the list, only the item the user
 * picked. The callback runs once on the main thread: the picked id, or null on cancel.
 */
public final class MiniAppChooserActivity extends Activity {
    static final String EXTRA_NONCE = "dev.nativekit.isolatedbrowser.chooserNonce";

    interface Callback { void done(String pickedId); }

    static final class Item {
        final String id;
        final String label;
        Item(String id, String label) { this.id = id; this.label = label; }
        @Override public String toString() { return label; }
    }

    /** A live chooser: update its items or close it (counts as cancel when nothing was picked). */
    static final class Handle {
        final String nonce;
        final String title;
        final String subtitle;
        final Callback callback;
        final List<Item> items = new ArrayList<>();
        MiniAppChooserActivity activity;
        boolean settled;
        Handle(String nonce, String title, String subtitle, Callback callback) { this.nonce = nonce; this.title = title; this.subtitle = subtitle; this.callback = callback; }

        void update(List<Item> next) {
            main.post(() -> {
                synchronized (items) { items.clear(); items.addAll(next); }
                if (activity != null) activity.refresh();
            });
        }

        void close() { main.post(() -> { settle(null); if (activity != null) activity.finish(); }); }

        void settle(String id) {
            if (settled) return;
            settled = true;
            pending.remove(nonce);
            main.post(() -> callback.done(id));
        }
    }

    private static final Map<String, Handle> pending = new ConcurrentHashMap<>();
    private static final Handler main = new Handler(Looper.getMainLooper());
    private Handle handle;
    private ArrayAdapter<Item> adapter;
    private TextView empty;

    static Handle show(Context context, String title, String subtitle, List<Item> initial, Callback callback) {
        String id = UUID.randomUUID().toString();
        Handle handle = new Handle(id, title, subtitle, callback);
        if (initial != null) handle.items.addAll(initial);
        pending.put(id, handle);
        try {
            Intent intent = new Intent(context, MiniAppChooserActivity.class);
            intent.putExtra(EXTRA_NONCE, id);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_ANIMATION);
            context.startActivity(intent);
        } catch (Exception error) {
            handle.settle(null);
        }
        return handle;
    }

    private int dp(int value) { return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics()); }

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setBackgroundDrawable(new ColorDrawable(0x99000000));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) getWindow().setHideOverlayWindows(true);
        String nonce = getIntent() == null ? null : getIntent().getStringExtra(EXTRA_NONCE);
        handle = nonce == null ? null : pending.get(nonce);
        if (handle == null || handle.settled) { finish(); return; }
        handle.activity = this;

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.WHITE);
        root.setPadding(dp(20), dp(20), dp(20), dp(12));
        TextView title = new TextView(this);
        title.setText(handle.title);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
        title.setTextColor(Color.BLACK);
        root.addView(title);
        if (handle.subtitle != null && !handle.subtitle.isEmpty()) {
            TextView subtitle = new TextView(this);
            subtitle.setText(handle.subtitle);
            subtitle.setTextColor(0xff555555);
            subtitle.setPadding(0, dp(6), 0, dp(6));
            root.addView(subtitle);
        }
        empty = new TextView(this);
        empty.setText("Searching…");
        empty.setTextColor(0xff777777);
        empty.setPadding(0, dp(12), 0, dp(12));
        root.addView(empty);
        ListView list = new ListView(this);
        adapter = new ArrayAdapter<>(this, android.R.layout.simple_list_item_1, new ArrayList<>());
        list.setAdapter(adapter);
        list.setOnItemClickListener((parent, view, position, id) -> {
            Item item = adapter.getItem(position);
            if (item == null) return;
            handle.settle(item.id);
            finish();
        });
        root.addView(list, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(320)));
        Button cancel = new Button(this);
        cancel.setText(android.R.string.cancel);
        cancel.setOnClickListener((view) -> { handle.settle(null); finish(); });
        LinearLayout.LayoutParams buttonParams = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        buttonParams.gravity = Gravity.END;
        root.addView(cancel, buttonParams);
        LinearLayout outer = new LinearLayout(this);
        outer.setGravity(Gravity.CENTER);
        outer.setPadding(dp(24), dp(24), dp(24), dp(24));
        outer.addView(root, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        setContentView(outer);
        refresh();
    }

    void refresh() {
        if (adapter == null || handle == null) return;
        adapter.clear();
        synchronized (handle.items) { adapter.addAll(handle.items); }
        adapter.notifyDataSetChanged();
        empty.setVisibility(adapter.getCount() == 0 ? android.view.View.VISIBLE : android.view.View.GONE);
    }

    @Override public void onBackPressed() {
        if (handle != null) handle.settle(null);
        super.onBackPressed();
    }

    @Override protected void onDestroy() {
        if (handle != null && !isChangingConfigurations()) { handle.settle(null); handle.activity = null; }
        super.onDestroy();
    }
}
