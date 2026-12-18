package io.github.loren1997.vipvideoweb;

import android.app.Activity;
import android.app.Dialog;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/** IPv4 entry for projectors whose system keyboard needs a pointer. */
final class RemoteAddressPad {
    private static final String[] KEYS = {
            "1", "2", "3", "删除",
            "4", "5", "6", "清空",
            "7", "8", "9", "取消",
            ".", "0", ":", "保存并连接"
    };
    private static final int MUTED = 0xffaec1d6;

    private RemoteAddressPad() {}

    // Never silently downgrade HTTPS, strip a path, or map implicit port 80 to 3000.
    static String initialValue(String value) {
        String saved = value.trim();
        if (saved.matches("[0-9.:]{1,21}")) return saved;
        if (!saved.startsWith("http://")) return "";
        String ip = saved.substring(7);
        if (!ip.matches("[0-9.:]{1,21}")) return "";
        if (ip.endsWith(":3000")) ip = ip.substring(0, ip.length() - 5);
        try {
            return EndpointPolicy.tvHome(ip).equals(saved) ? ip : "";
        } catch (IllegalArgumentException invalid) {
            return "";
        }
    }

    static void show(Activity activity, EditText address, Button save) {
        if (activity.isFinishing() || activity.isDestroyed() || !address.isAttachedToWindow()) return;
        InputMethodManager ime = activity.getSystemService(InputMethodManager.class);
        if (ime != null) ime.hideSoftInputFromWindow(address.getWindowToken(), 0);

        Dialog dialog = new Dialog(activity);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        Window window = dialog.getWindow();
        window.setBackgroundDrawable(new ColorDrawable(Color.rgb(23, 31, 44)));
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN);

        int unit = Math.round(4 * activity.getResources().getDisplayMetrics().density);
        ScrollView scroll = new ScrollView(activity);
        LinearLayout panel = new LinearLayout(activity);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(5 * unit, 4 * unit, 5 * unit, 4 * unit);
        scroll.addView(panel);
        TextView title = new TextView(activity);
        title.setText("输入 NAS 局域网地址");
        title.setTextSize(22);
        title.setTextColor(Color.WHITE);
        panel.addView(title);

        String original = address.getText().toString().trim();
        String draft = initialValue(original);
        String hint = draft.isEmpty() && !original.isEmpty()
                ? "连接将替换原地址，按返回取消"
                : "默认端口 3000，按返回取消";
        TextView status = new TextView(activity);
        status.setText(hint);
        status.setTextSize(16);
        status.setTextColor(MUTED);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        panel.addView(status);
        TextView display = new TextView(activity);
        display.setText(draft);
        display.setHint("例如 192.168.1.20");
        display.setTextColor(Color.rgb(103, 232, 249));
        display.setHintTextColor(MUTED);
        display.setTextSize(25);
        display.setGravity(Gravity.CENTER);
        display.setPadding(0, 2 * unit, 0, 2 * unit);
        panel.addView(display);

        LinearLayout row = null;
        Button first = null;
        for (int i = 0; i < KEYS.length; i++) {
            if (i % 4 == 0) {
                row = new LinearLayout(activity);
                panel.addView(row);
            }
            String label = KEYS[i];
            Button key = new Button(activity);
            if (i == 0) first = key;
            key.setText(label);
            key.setTextColor(Color.WHITE);
            key.setTextSize(label.length() == 1 ? 23 : 18);
            key.setBackgroundResource(R.drawable.control_background);
            key.setPadding(unit, unit, unit, unit);
            key.setMinHeight(12 * unit);
            key.setFocusable(true);
            LinearLayout.LayoutParams cell = new LinearLayout.LayoutParams(0,
                    LinearLayout.LayoutParams.WRAP_CONTENT, i % 4 == 3 ? 1.4f : 1f);
            cell.setMargins(unit, unit, unit, unit);
            row.addView(key, cell);
            key.setOnClickListener(v -> {
                String text = display.getText().toString();
                status.setText(hint);
                status.setTextColor(MUTED);
                switch (label) {
                    case "取消":
                        dialog.cancel();
                        return;
                    case "保存并连接":
                        try {
                            EndpointPolicy.tvHome(text);
                        } catch (IllegalArgumentException invalid) {
                            status.setText("请检查局域网 IP 和端口，例如 192.168.1.20:3000");
                            status.setTextColor(Color.rgb(252, 165, 165));
                            return;
                        }
                        address.setText(text);
                        dialog.dismiss();
                        save.performClick();
                        return;
                    case "删除":
                        if (!text.isEmpty()) display.setText(text.substring(0, text.length() - 1));
                        return;
                    case "清空":
                        display.setText("");
                        return;
                    default:
                        if (text.length() < 21) display.append(label);
                }
            });
        }
        dialog.setContentView(scroll);
        dialog.show();
        int width = Math.min(150 * unit, Math.round(activity.getResources().getDisplayMetrics().widthPixels * 0.9f));
        window.setLayout(width, WindowManager.LayoutParams.WRAP_CONTENT);
        first.requestFocus();
    }
}
