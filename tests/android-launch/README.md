# 安卓启动测试（每次打包必跑）

v1.0.0 闪退（collection 钉死旧版）、v1.0.1 白屏（漏拷 native-bridge.js）后立规矩：
打包后必须 ① Robolectric 真跑 MainActivity ② dex 引用完整性 ③ 解包 assets 等效服务截图。

## dex 引用完整性
```bash
python3 tests/android-launch/dexcheck.py jingpai-reader-vX.Y.Z.apk
# 期望：缺失方法 0，缺失字段 0（构造器不可继承，单独查）
```

## Robolectric 启动
依赖在 `.robo/`（robolectric 4.14.1 jars + android-all + AAR classes.jar，本地缓存不入库）。
要点：classpath 里同名依赖只留最高版（旧版 collection 在前会复现 v1.0.0 闪退）；
binary resources 用 `.robo/testconfig/com/android/tools/test_config.properties`
指向 `.build-manual/unsigned.apk`（aapt2 link 产物，含 resources.arsc）。

```bash
export JAVA_HOME=$HOME/toolchains/jdk17; export PATH="$JAVA_HOME/bin:$PATH"
AARS=$(ls .robo/robo-aar/*/classes.jar | tr '\n' ':')
java --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.util=ALL-UNNAMED \
  --add-opens=java.base/java.io=ALL-UNNAMED --add-opens=java.base/java.net=ALL-UNNAMED \
  --add-opens=java.base/java.nio=ALL-UNNAMED \
  -Drobolectric.offline=true -Drobolectric.dependency.dir=$PWD/.robo/robo-offline \
  -Drobolectric.resourcesMode=binary \
  -cp ".robo/testconfig:.robo/robo-test-classes:.build-manual/classes:<depjars-best>:$(cat .robo/classpath.txt):$AARS$HOME/toolchains/android-sdk/platforms/android-35/android.jar" \
  org.junit.runner.JUnitCore LaunchTest
# 期望：MAINACTIVITY_OK webviewFound=true / OK (1 test)
```
depjars-best：.build-deps 下 jars 同名只留最高版（脚本见 git 历史/会话记录）。
测试类改动后需用同一 classpath 重新 javac tests/android-launch/*.java 到 .robo/robo-test-classes。
