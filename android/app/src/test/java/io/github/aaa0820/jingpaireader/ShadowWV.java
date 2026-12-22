package io.github.aaa0820.jingpaireader;
import android.content.pm.PackageInfo;
import android.webkit.WebView;
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;
import org.robolectric.shadows.ShadowWebView;
@Implements(WebView.class)
public class ShadowWV extends ShadowWebView {
    @Implementation public static PackageInfo getCurrentWebViewPackage() {
        PackageInfo p = new PackageInfo();
        p.packageName = "com.google.android.webview";
        p.versionName = "130.0.0.0";
        return p;
    }
}
