package io.github.loren1997.vipvideoweb;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.CancellationSignal;
import android.os.Process;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebView;
import android.widget.Toast;
import java.util.concurrent.ExecutorService;

/** A single, temporary user-selected document. Never grant the page general file access. */
final class DocumentChooser {
    static final int REQUEST = 3201;
    // onShowFileChooser cannot identify the requesting frame. Record a one-shot click
    // on our top-level form, including the hidden input clicked by the subtitle button.
    static final String INSTALL = """
            (function(){
              if (window.__vipTakeImport) return;
              var request;
              document.addEventListener('click', function(event){
                var field=event.target;
                if (!(field instanceof HTMLInputElement) || field.type !== 'file') return;
                var kind=field.closest('.player-subtitles .subtitle-actions') ? 'subtitle' :
                  field.matches('.import-file') ? 'config' : '';
                request=kind ? {field:field,kind:kind,at:Date.now()} : null;
              },true);
              window.__vipTakeImport=function(){
                var value=request; request=null;
                if (!value || !value.field.isConnected || Date.now()-value.at>1500 ||
                    document.activeElement.matches('frame,iframe,object,embed')) return '';
                return value.kind;
              };
            })();
            """;
    private final Activity activity;
    private final ExecutorService workers;
    private ValueCallback<Uri[]> pending;
    private String kind;
    private CancellationSignal signal;

    DocumentChooser(Activity activity, ExecutorService workers) {
        this.activity = activity;
        this.workers = workers;
    }

    boolean open(WebView view, ValueCallback<Uri[]> callback, WebChromeClient.FileChooserParams params) {
        if (pending != null || params.getMode() != WebChromeClient.FileChooserParams.MODE_OPEN || params.isCaptureEnabled()) return false;
        pending = callback;
        view.evaluateJavascript("window.__vipTakeImport && window.__vipTakeImport()", value -> {
            if (pending != callback) return;
            if ("\"subtitle\"".equals(value)) kind = "subtitle";
            else if ("\"config\"".equals(value)) kind = "config";
            else { cancel(); return; }
            // Some document providers label SRT / ASS as generic binary files.
            Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("*/*").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            try { activity.startActivityForResult(picker, REQUEST); }
            catch (ActivityNotFoundException | SecurityException unavailable) {
                fail("设备无法打开系统文件选择器，请检查文件管理器。");
            }
        });
        return true;
    }

    void result(int resultCode, Intent data) {
        if (pending == null) return;
        if (resultCode != Activity.RESULT_OK || data == null) { cancel(); return; }
        ClipData clip = data.getClipData();
        int count = clip == null ? -1 : clip.getItemCount();
        ClipData.Item item = count == 1 ? clip.getItemAt(0) : null;
        Uri uri = EndpointPolicy.singleDocument(data.getData(), count, item == null ? null : item.getUri());
        if (uri == null || !"content".equals(uri.getScheme()) ||
                activity.checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        != PackageManager.PERMISSION_GRANTED) {
            fail("无法读取所选文件，请从系统文件选择器选择一个文件。");
            return;
        }
        ValueCallback<Uri[]> target = pending;
        String requested = kind;
        CancellationSignal check = new CancellationSignal();
        signal = check;
        activity.getWindow().getDecorView().postDelayed(() -> {
            if (signal == check) fail("文件信息读取超时，请选择本机文件。");
        }, 5000);
        workers.execute(() -> {
            boolean valid = verify(uri, requested, check);
            activity.runOnUiThread(() -> {
                if (pending != target || signal != check) return;
                if (valid) finish(new Uri[] { uri });
                else fail("config".equals(requested) ? "请选择 1 MiB 以内的 JSON 配置文件。" : "请选择 2 MiB 以内的 SRT、VTT 或 ASS 字幕文件。");
            });
        });
    }

    private boolean verify(Uri uri, String requested, CancellationSignal check) {
        try {
            if (!DocumentsContract.isDocumentUri(activity, uri)) return false;
            String[] columns = { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE };
            try (Cursor cursor = activity.getContentResolver().query(uri, columns, null, null, null, check)) {
                if (cursor == null || !cursor.moveToFirst()) return false;
                String name = cursor.getString(cursor.getColumnIndexOrThrow(columns[0]));
                int size = cursor.getColumnIndexOrThrow(columns[1]);
                return !cursor.isNull(size) && EndpointPolicy.acceptsDocument(requested, name, cursor.getLong(size));
            }
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    private void fail(String message) {
        Toast.makeText(activity, message, Toast.LENGTH_LONG).show();
        cancel();
    }
    void cancel() { finish(null); }
    private void finish(Uri[] value) {
        ValueCallback<Uri[]> callback = pending;
        pending = null;
        kind = null;
        if (signal != null) { signal.cancel(); signal = null; }
        if (callback != null) callback.onReceiveValue(value);
    }
}
