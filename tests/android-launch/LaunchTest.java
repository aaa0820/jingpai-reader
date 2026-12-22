import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;
import io.github.aaa0820.jingpaireader.MainActivity;
import static org.junit.Assert.*;
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35, shadows = {ShadowSWC.class, ShadowWV.class})
public class LaunchTest {
    @Test public void mainActivityCreates() {
        MainActivity a = Robolectric.buildActivity(MainActivity.class).create().start().resume().get();
        assertNotNull(a);
        int id = a.getResources().getIdentifier("webview","id",a.getPackageName());
        System.out.println("MAINACTIVITY_OK webviewId=" + id + " webviewFound=" + (a.findViewById(id) != null));
        assertTrue(a.findViewById(id) != null);
    }
}
