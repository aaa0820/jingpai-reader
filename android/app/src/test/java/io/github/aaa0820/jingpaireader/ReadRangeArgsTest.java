package io.github.aaa0820.jingpaireader;

import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

import static org.junit.Assert.assertEquals;

// v1.0.17 真机引用导入全失败回归：JS 数字经桥接 JSON 到原生，
// <2^31 的 offset 被 org.json 解析成 Integer，Capacitor getLong 只认 Long
// 回落默认值 0，区间读恒读文件头，EPUB 中央目录找不到。
// 这里用桥接真实形状的 JSON 构造 PluginCall，钉死 numberArg 读法。
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class ReadRangeArgsTest {
    private PluginCall callOf(String json) throws Exception {
        return new PluginCall(null, "JingpaiNative", "1", "readRange", new JSObject(json));
    }

    @Test
    public void offsetUnder2GbReadsAsInteger() throws Exception {
        PluginCall call = callOf("{\"uri\":\"content://x/book.epub\",\"offset\":1712345,\"length\":66022}");
        // 旧读法确实是坏的（留作对照，Capacitor 若修了 getLong 这里会红提醒复查）
        assertEquals(Long.valueOf(0L), call.getLong("offset", 0L));
        assertEquals(1712345L, JingpaiNativePlugin.numberArg(call, "offset", 0L));
        assertEquals(66022L, JingpaiNativePlugin.numberArg(call, "length", 0L));
    }

    @Test
    public void offsetOver2GbAndZeroAndMissing() throws Exception {
        assertEquals(3000000000L,
                JingpaiNativePlugin.numberArg(callOf("{\"offset\":3000000000}"), "offset", 0L));
        assertEquals(0L, JingpaiNativePlugin.numberArg(callOf("{\"offset\":0}"), "offset", 9L));
        assertEquals(9L, JingpaiNativePlugin.numberArg(callOf("{}"), "offset", 9L));
    }
}
