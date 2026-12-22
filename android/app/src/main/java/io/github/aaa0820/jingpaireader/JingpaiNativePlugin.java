package io.github.aaa0820.jingpaireader;

import android.app.Activity;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;

// 原生桥：选书复制到 App 私有目录 / 系统 TTS / 常亮 / 沉浸 / 音量键。
// 书文件存 filesDir/books/（App 私有，600 本约 10GB 不受 WebView 配额限制），
// 元数据/进度/书签笔记/统计仍在前端 IndexedDB+localStorage（同为 App 私有数据）。
@CapacitorPlugin(name = "JingpaiNative")
public class JingpaiNativePlugin extends Plugin {
    static JingpaiNativePlugin instance;
    static volatile boolean volumeKeysEnabled = false;

    private TextToSpeech tts;
    private volatile boolean ttsReady = false;
    private String pendingText;
    private float pendingRate = 1f;
    private int pendingId = -1;

    @Override
    public void load() {
        instance = this;
    }

    private File booksDir() {
        File dir = new File(getContext().getFilesDir(), "books");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    /* ---------- 选书（SAF）：文件多选 / 文件夹整批扫描子目录 ---------- */
    @PluginMethod
    public void pickBooks(PluginCall call) {
        boolean folder = Boolean.TRUE.equals(call.getBoolean("folder", false));
        Intent intent;
        if (folder) {
            intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        } else {
            intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
            intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                    "application/epub+zip", "text/plain", "application/pdf",
                    "application/octet-stream"});
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }
        startActivityForResult(call, intent, "pickResult");
    }

    @ActivityCallback
    private void pickResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            JSObject ret = new JSObject();
            ret.put("files", new JSArray());
            call.resolve(ret);
            return;
        }
        Intent data = result.getData();
        boolean folder = Boolean.TRUE.equals(call.getBoolean("folder", false));
        List<Uri> uris = new ArrayList<>();
        if (folder) {
            Uri tree = data.getData();
            if (tree != null) collectTree(tree, DocumentsContract.getTreeDocumentId(tree), uris);
        } else {
            if (data.getClipData() != null) {
                for (int i = 0; i < data.getClipData().getItemCount(); i++) {
                    uris.add(data.getClipData().getItemAt(i).getUri());
                }
            } else if (data.getData() != null) {
                uris.add(data.getData());
            }
        }
        // 复制到私有目录（后台线程，600 本逐个报进度）
        new Thread(() -> {
            JSArray files = new JSArray();
            int done = 0;
            for (Uri uri : uris) {
                try {
                    JSObject f = copyIntoBooks(uri);
                    if (f != null) files.put(f);
                } catch (Exception ignored) {
                    // 单本复制失败跳过，不中断整批
                }
                done++;
                JSObject prog = new JSObject();
                prog.put("done", done);
                prog.put("total", uris.size());
                notifyListeners("importProgress", prog);
            }
            JSObject ret = new JSObject();
            ret.put("files", files);
            call.resolve(ret);
        }).start();
    }

    private void collectTree(Uri treeUri, String docId, List<Uri> out) {
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, docId);
        String[] cols = {DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE};
        try (Cursor c = getContext().getContentResolver().query(children, cols, null, null, null)) {
            if (c == null) return;
            while (c.moveToNext()) {
                String id = c.getString(0);
                String name = c.getString(1);
                String mime = c.getString(2);
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    collectTree(treeUri, id, out);
                } else if (name != null && isBookName(name)) {
                    out.add(DocumentsContract.buildDocumentUriUsingTree(treeUri, id));
                }
            }
        } catch (Exception ignored) {}
    }

    private boolean isBookName(String name) {
        String n = name.toLowerCase(Locale.ROOT);
        return n.endsWith(".epub") || n.endsWith(".txt") || n.endsWith(".pdf");
    }

    private JSObject copyIntoBooks(Uri uri) throws Exception {
        String name = null;
        long size = 0;
        try (Cursor c = getContext().getContentResolver().query(uri,
                new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                name = c.getString(0);
                if (!c.isNull(1)) size = c.getLong(1);
            }
        }
        if (name == null || !isBookName(name)) return null;
        String ext = name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT);
        File dest = new File(booksDir(), UUID.randomUUID().toString() + "." + ext);
        try (InputStream in = getContext().getContentResolver().openInputStream(uri);
             FileOutputStream out = new FileOutputStream(dest)) {
            if (in == null) return null;
            byte[] buf = new byte[256 * 1024];
            int n;
            long total = 0;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
                total += n;
            }
            if (size == 0) size = total;
        }
        JSObject f = new JSObject();
        f.put("name", name);
        f.put("size", size);
        f.put("path", dest.getAbsolutePath());
        return f;
    }

    @PluginMethod
    public void deleteFile(PluginCall call) {
        String path = call.getString("path", "");
        File f = new File(path);
        // 只删 books 私有目录内的文件
        if (f.getParentFile() != null
                && f.getParentFile().getAbsolutePath().equals(booksDir().getAbsolutePath())) {
            f.delete();
        }
        call.resolve();
    }

    @PluginMethod
    public void cleanupOrphans(PluginCall call) {
        JSArray keep = call.getArray("keep", new JSArray());
        Set<String> keepSet = new HashSet<>();
        try {
            for (int i = 0; i < keep.length(); i++) keepSet.add(keep.getString(i));
        } catch (Exception ignored) {}
        File[] files = booksDir().listFiles();
        if (files != null) {
            for (File f : files) {
                if (!keepSet.contains(f.getAbsolutePath())) f.delete();
            }
        }
        call.resolve();
    }

    /* ---------- 系统 TTS：默认引擎、不挑发音人、语速可调（默认 1.0 跟随系统） ---------- */
    @PluginMethod
    public void ttsSpeak(PluginCall call) {
        String text = call.getString("text", "");
        float rate = call.getFloat("rate", 1f);
        int id = call.getInt("id", 0);
        getActivity().runOnUiThread(() -> {
            ensureTts();
            if (ttsReady) {
                speakNow(text, rate, id);
            } else {
                pendingText = text;
                pendingRate = rate;
                pendingId = id;
            }
            call.resolve();
        });
    }

    private void ensureTts() {
        if (tts != null) return;
        // 不指定引擎包名 = 系统默认引擎；不 setVoice = 默认发音人
        tts = new TextToSpeech(getContext(), status -> {
            if (status == TextToSpeech.SUCCESS) {
                tts.setLanguage(Locale.SIMPLIFIED_CHINESE);
                tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                    @Override
                    public void onStart(String utteranceId) {}

                    @Override
                    public void onDone(String utteranceId) {
                        JSObject e = new JSObject();
                        e.put("id", Integer.parseInt(utteranceId));
                        notifyListeners("ttsDone", e);
                    }

                    @Override
                    public void onError(String utteranceId) {
                        JSObject e = new JSObject();
                        e.put("id", Integer.parseInt(utteranceId));
                        e.put("message", "系统朗读引擎出错");
                        notifyListeners("ttsError", e);
                    }
                });
                ttsReady = true;
                if (pendingText != null) {
                    speakNow(pendingText, pendingRate, pendingId);
                    pendingText = null;
                }
            } else {
                JSObject e = new JSObject();
                e.put("id", pendingId);
                e.put("message", "系统朗读引擎初始化失败");
                notifyListeners("ttsError", e);
                pendingText = null;
            }
        });
    }

    private void speakNow(String text, float rate, int id) {
        tts.setSpeechRate(rate);
        tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, String.valueOf(id));
    }

    @PluginMethod
    public void ttsStop(PluginCall call) {
        pendingText = null;
        if (tts != null) tts.stop();
        call.resolve();
    }

    /* ---------- 常亮 / 沉浸 / 音量键开关 ---------- */
    @PluginMethod
    public void setKeepAwake(PluginCall call) {
        boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        getActivity().runOnUiThread(() -> {
            if (on) getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        });
        call.resolve();
    }

    @PluginMethod
    public void setImmersive(PluginCall call) {
        // 主页不沉浸（保留状态栏/导航栏），进阅读页才全屏，退出恢复。
        boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        getActivity().runOnUiThread(() -> {
            android.view.Window window = getActivity().getWindow();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                WindowInsetsController controller = window.getInsetsController();
                if (controller != null) {
                    controller.setSystemBarsBehavior(
                            WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                    if (on) controller.hide(WindowInsets.Type.systemBars());
                    else controller.show(WindowInsets.Type.systemBars());
                }
            } else {
                // Android 10 及以下：旧 systemUiVisibility 沉浸开关
                android.view.View decor = window.getDecorView();
                int flags = decor.getSystemUiVisibility();
                int immersive = android.view.View.SYSTEM_UI_FLAG_FULLSCREEN
                        | android.view.View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | android.view.View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                        | android.view.View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | android.view.View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                        | android.view.View.SYSTEM_UI_FLAG_LAYOUT_STABLE;
                decor.setSystemUiVisibility(on ? flags | immersive : flags & ~immersive);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                WindowManager.LayoutParams lp = window.getAttributes();
                lp.layoutInDisplayCutoutMode = on
                        ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                        : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT;
                window.setAttributes(lp);
            }
        });
        call.resolve();
    }

    @PluginMethod
    public void setVolumeKeys(PluginCall call) {
        volumeKeysEnabled = Boolean.TRUE.equals(call.getBoolean("on", false));
        call.resolve();
    }

    void onBackButton() {
        notifyListeners("backButton", new JSObject());
    }

    @PluginMethod
    public void exitApp(PluginCall call) {
        call.resolve();
        getActivity().runOnUiThread(() -> getActivity().finish());
    }

    void onVolumeKey(int direction) {
        JSObject e = new JSObject();
        e.put("direction", direction);
        notifyListeners("volumeKey", e);
    }
}
