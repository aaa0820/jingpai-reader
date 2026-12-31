package io.github.aaa0820.jingpaireader;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Base64;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.WebResourceResponse;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

// 原生桥：选书只引用原文件（SAF 持久授权，不复制本体）/ 系统 TTS / 常亮 / 沉浸 / 音量键。
// 书记录只存 document Uri+相对路径+大小+修改时间，600 本约 10GB 不占双份空间；
// 打开时经 WebView 请求拦截按 Uri 流式读原文件，不落盘临时副本。
// 旧版复制进 filesDir/books/ 的书继续可读，重新导入匹配上后转引用再删副本。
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

    /* ---------- 选书（SAF 引用原文件）：文件多选 / 文件夹整批扫描子目录 ----------
       只拿持久授权 + 元数据（Uri/相对路径/大小/修改时间），绝不复制书籍本体。 */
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
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(call, intent, "pickResult");
    }

    @ActivityCallback
    private void pickResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            JSObject ret = new JSObject();
            ret.put("files", new JSArray());
            ret.put("grantFailed", 0);
            call.resolve(ret);
            return;
        }
        Intent data = result.getData();
        boolean folder = Boolean.TRUE.equals(call.getBoolean("folder", false));
        int flags = data.getFlags()
                & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        if (flags == 0) flags = Intent.FLAG_GRANT_READ_URI_PERMISSION;
        // 持久授权：重启后仍能读原文件。文件夹整棵树只占 1 个授权名额；
        // 逐个选文件每个占 1 个，系统上限约 128 个，超了 grantFailed 计数回前端提示改选文件夹。
        int grantFailed = 0;
        List<Uri> grantUris = new ArrayList<>();
        if (data.getData() != null) grantUris.add(data.getData());
        if (data.getClipData() != null) {
            for (int i = 0; i < data.getClipData().getItemCount(); i++) {
                Uri u = data.getClipData().getItemAt(i).getUri();
                if (u != null && !grantUris.contains(u)) grantUris.add(u);
            }
        }
        for (Uri u : grantUris) {
            try {
                getContext().getContentResolver().takePersistableUriPermission(u, flags);
            } catch (Exception e) {
                grantFailed++;
            }
        }
        final int failed = grantFailed;
        new Thread(() -> {
            JSArray files = new JSArray();
            try {
                if (folder) {
                    Uri tree = data.getData();
                    if (tree != null) {
                        collectTree(tree, DocumentsContract.getTreeDocumentId(tree), "", files);
                    }
                } else {
                    for (Uri uri : grantUris) {
                        JSObject f = refMeta(uri, null);
                        if (f != null) files.put(f);
                        JSObject prog = new JSObject();
                        prog.put("done", files.length());
                        prog.put("total", grantUris.size());
                        notifyListeners("importProgress", prog);
                    }
                }
            } catch (Exception ignored) {
                // 枚举中途出错也把已找到的交回去，不整批丢
            }
            JSObject ret = new JSObject();
            ret.put("files", files);
            ret.put("grantFailed", failed);
            call.resolve(ret);
        }).start();
    }

    private void collectTree(Uri treeUri, String docId, String relPrefix, JSArray out) {
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, docId);
        String[] cols = {DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED};
        try (Cursor c = getContext().getContentResolver().query(children, cols, null, null, null)) {
            if (c == null) return;
            while (c.moveToNext()) {
                String id = c.getString(0);
                String name = c.getString(1);
                String mime = c.getString(2);
                if (name == null) continue;
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    collectTree(treeUri, id, relPrefix + name + "/", out);
                } else if (isBookName(name)) {
                    JSObject f = new JSObject();
                    f.put("name", name);
                    f.put("size", c.isNull(3) ? 0 : c.getLong(3));
                    f.put("lastModified", c.isNull(4) ? 0 : c.getLong(4));
                    f.put("uri", DocumentsContract.buildDocumentUriUsingTree(treeUri, id).toString());
                    f.put("relativePath", relPrefix + name);
                    out.put(f);
                    if (out.length() % 50 == 0) {
                        JSObject prog = new JSObject();
                        prog.put("done", out.length());
                        prog.put("total", 0);
                        notifyListeners("importProgress", prog);
                    }
                }
            }
        } catch (Exception ignored) {}
    }

    private JSObject refMeta(Uri uri, String relativePath) {
        String name = null;
        long size = 0, modified = 0;
        try (Cursor c = getContext().getContentResolver().query(uri,
                new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE,
                        DocumentsContract.Document.COLUMN_LAST_MODIFIED},
                null, null, null)) {
            if (c != null && c.moveToFirst()) {
                name = c.getString(0);
                if (!c.isNull(1)) size = c.getLong(1);
                if (c.getColumnCount() > 2 && !c.isNull(2)) modified = c.getLong(2);
            }
        } catch (Exception ignored) {}
        if (name == null || !isBookName(name)) return null;
        JSObject f = new JSObject();
        f.put("name", name);
        f.put("size", size);
        f.put("lastModified", modified);
        f.put("uri", uri.toString());
        f.put("relativePath", relativePath == null ? name : relativePath);
        return f;
    }

    private boolean isBookName(String name) {
        String n = name.toLowerCase(Locale.ROOT);
        return n.endsWith(".epub") || n.endsWith(".txt") || n.endsWith(".pdf");
    }

    /* ---------- 按引用读原文件：区间读（解析元数据/抽样指纹）+ 整本流式（阅读） ---------- */
    // JS 数字经桥接 JSON 到原生：<2^31 解析成 Integer、≥2^31 成 Long、小数成 Double。
    // Capacitor PluginCall.getLong 只认 Long、其余回落默认值——v1.0.17 真机
    // offset 恒为 0，区间读全读文件头，EPUB 尾部中央目录找不到、全报解析失败。
    // 数值参数一律按 Number 读，Integer/Long/Double 都接。
    static long numberArg(PluginCall call, String name, long def) {
        Object v = call.getData() == null ? null : call.getData().opt(name);
        return v instanceof Number ? ((Number) v).longValue() : def;
    }

    @PluginMethod
    public void readRange(PluginCall call) {
        String uriStr = call.getString("uri", "");
        long offset = numberArg(call, "offset", 0L);
        int length = (int) numberArg(call, "length", 0L);
        if (offset < 0 || length <= 0 || length > 4 * 1024 * 1024) {
            call.reject("读取长度不合法", "BAD_RANGE");
            return;
        }
        new Thread(() -> {
            try (ParcelFileDescriptor pfd = getContext().getContentResolver()
                    .openFileDescriptor(Uri.parse(uriStr), "r")) {
                if (pfd == null) throw new Exception("打不开原文件");
                byte[] buf = new byte[length];
                int got = 0;
                try (FileInputStream in = new FileInputStream(pfd.getFileDescriptor())) {
                    try {
                        in.getChannel().position(offset);
                    } catch (Exception seekFailed) {
                        // 个别 SAF 提供方给的是不可定位的 fd：退回从头 skip 到偏移
                        long left = offset;
                        while (left > 0) {
                            long skipped = in.skip(left);
                            if (skipped <= 0) {
                                if (in.read() < 0) break;
                                skipped = 1;
                            }
                            left -= skipped;
                        }
                    }
                    while (got < length) {
                        int n = in.read(buf, got, length - got);
                        if (n < 0) break;
                        got += n;
                    }
                }
                JSObject ret = new JSObject();
                ret.put("base64", Base64.encodeToString(buf, 0, got, Base64.NO_WRAP));
                ret.put("bytes", got);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("原文件找不到了", "REF_MISSING", e);
            }
        }).start();
    }

    // 批量查引用还在不在（原文件被移动/删除/授权失效）。只查元数据不读本体。
    @PluginMethod
    public void checkRefs(PluginCall call) {
        JSArray uris = call.getArray("uris", new JSArray());
        new Thread(() -> {
            JSArray missing = new JSArray();
            for (int i = 0; i < uris.length(); i++) {
                String u = uris.optString(i, "");
                boolean ok = false;
                try (ParcelFileDescriptor pfd = getContext().getContentResolver()
                        .openFileDescriptor(Uri.parse(u), "r")) {
                    ok = pfd != null;
                } catch (Exception ignored) {}
                if (!ok) missing.put(u);
            }
            JSObject ret = new JSObject();
            ret.put("missing", missing);
            call.resolve(ret);
        }).start();
    }

    // 整本阅读：前端 fetch /__jingpai_ref__/<token>，MainActivity 拦截后
    // 经 ContentResolver 流式返回原文件，不落盘、不走 base64。
    private static final Map<String, String[]> REF_TOKENS = new ConcurrentHashMap<>();

    @PluginMethod
    public void refUrl(PluginCall call) {
        String uri = call.getString("uri", "");
        String name = call.getString("name", "");
        String token = UUID.randomUUID().toString();
        if (REF_TOKENS.size() > 64) REF_TOKENS.clear();
        REF_TOKENS.put(token, new String[]{uri, mimeOf(name)});
        JSObject ret = new JSObject();
        ret.put("url", "/__jingpai_ref__/" + token);
        call.resolve(ret);
    }

    private static String mimeOf(String name) {
        String n = name == null ? "" : name.toLowerCase(Locale.ROOT);
        if (n.endsWith(".epub")) return "application/epub+zip";
        if (n.endsWith(".pdf")) return "application/pdf";
        return "text/plain";
    }

    static WebResourceResponse handleRefRequest(Context context, Uri url) {
        if (url == null || url.getPath() == null
                || !url.getPath().startsWith("/__jingpai_ref__/")) return null;
        String token = url.getPath().substring("/__jingpai_ref__/".length());
        String[] ref = REF_TOKENS.get(token);
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        if (ref == null) {
            headers.put("X-Jingpai-Missing", "1");
            WebResourceResponse r = new WebResourceResponse("text/plain", "utf-8",
                    new ByteArrayInputStream("missing".getBytes(StandardCharsets.UTF_8)));
            r.setStatusCodeAndReasonPhrase(404, "Not Found");
            r.setResponseHeaders(headers);
            return r;
        }
        try {
            InputStream in = context.getContentResolver().openInputStream(Uri.parse(ref[0]));
            if (in == null) throw new Exception("null stream");
            WebResourceResponse r = new WebResourceResponse(ref[1], null, in);
            r.setStatusCodeAndReasonPhrase(200, "OK");
            r.setResponseHeaders(headers);
            return r;
        } catch (Exception e) {
            headers.put("X-Jingpai-Missing", "1");
            WebResourceResponse r = new WebResourceResponse("text/plain", "utf-8",
                    new ByteArrayInputStream("missing".getBytes(StandardCharsets.UTF_8)));
            r.setStatusCodeAndReasonPhrase(404, "Not Found");
            r.setResponseHeaders(headers);
            return r;
        }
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

    /* ---------- 备份导出：SAF 保存对话框（WebView 里 a.download 不落地） ---------- */
    private String pendingSaveContent;

    @PluginMethod
    public void saveTextFile(PluginCall call) {
        String name = call.getString("name", "jingpai-backup.json");
        pendingSaveContent = call.getString("content", "");
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("application/json");
        intent.putExtra(Intent.EXTRA_TITLE, name);
        startActivityForResult(call, intent, "saveResult");
    }

    @ActivityCallback
    private void saveResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject ret = new JSObject();
        String content = pendingSaveContent == null ? "" : pendingSaveContent;
        pendingSaveContent = null;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null
                || result.getData().getData() == null) {
            ret.put("saved", false);
            call.resolve(ret);
            return;
        }
        Uri uri = result.getData().getData();
        // 写文件放后台线程，备份几 MB 不卡界面
        new Thread(() -> {
            try (java.io.OutputStream out = getContext().getContentResolver().openOutputStream(uri, "wt")) {
                if (out == null) throw new Exception("打不开保存位置");
                out.write(content.getBytes(java.nio.charset.StandardCharsets.UTF_8));
                ret.put("saved", true);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("保存失败：" + e.getMessage());
            }
        }).start();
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
