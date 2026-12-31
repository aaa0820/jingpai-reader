package io.github.aaa0820.jingpaireader;

import android.os.Bundle;
import android.view.KeyEvent;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(JingpaiNativePlugin.class);
        super.onCreate(savedInstanceState);
        // 引用原文件阅读：拦截 /__jingpai_ref__/<token>，流式返回原文件本体，
        // 其余请求照常走 Capacitor 本地服务器（桥接/页面资源不受影响）。
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().setWebViewClient(new BridgeWebViewClient(getBridge()) {
                @Override
                public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                    WebResourceResponse ref = JingpaiNativePlugin.handleRefRequest(
                            MainActivity.this, request.getUrl());
                    if (ref != null) return ref;
                    return super.shouldInterceptRequest(view, request);
                }
            });
        }
        // 系统返回键/手势返回统一交给前端（关弹窗/回进来处/首页双击退出）
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (JingpaiNativePlugin.instance != null) {
                    JingpaiNativePlugin.instance.onBackButton();
                } else {
                    finish();
                }
            }
        });
    }


    // 音量键翻页：前端开关开着且在阅读页时才拦截（JS 同步 enabled 状态），
    // 其余时候音量键照常调音量。
    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        int code = event.getKeyCode();
        if (JingpaiNativePlugin.volumeKeysEnabled
                && (code == KeyEvent.KEYCODE_VOLUME_UP || code == KeyEvent.KEYCODE_VOLUME_DOWN)) {
            if (event.getAction() == KeyEvent.ACTION_DOWN
                    && JingpaiNativePlugin.instance != null) {
                JingpaiNativePlugin.instance.onVolumeKey(
                        code == KeyEvent.KEYCODE_VOLUME_DOWN ? 1 : -1);
            }
            return true;
        }
        return super.dispatchKeyEvent(event);
    }
}
