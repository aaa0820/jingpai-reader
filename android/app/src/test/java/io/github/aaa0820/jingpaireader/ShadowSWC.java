package io.github.aaa0820.jingpaireader;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.ServiceWorkerWebSettings;
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;
@Implements(ServiceWorkerController.class)
public class ShadowSWC {
    @Implementation public static ServiceWorkerController getInstance() {
        return new ServiceWorkerController() {
            public ServiceWorkerWebSettings getServiceWorkerWebSettings() { return null; }
            public void setServiceWorkerClient(ServiceWorkerClient c) {}
        };
    }
}
