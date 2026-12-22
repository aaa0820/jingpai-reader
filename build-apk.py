#!/usr/bin/env python3
"""手动构建安卓 APK（本机 Gradle daemon 的本地 TCP 被环境拦截，无法用 Gradle）。
流程等价于 assembleRelease：aapt2 编资源 -> javac -> d8 -> zipalign -> apksigner。
依赖 AAR/JAR 从 Google Maven / Maven Central 拉取并缓存到 .build-deps/。
用法：JAVA_HOME=... ANDROID_HOME=... python3 build-apk.py
"""
import os, re, shutil, subprocess, sys, urllib.request, zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parent
JAVA_HOME = Path(os.environ.get('JAVA_HOME', Path.home() / 'toolchains/jdk17'))
ANDROID_HOME = Path(os.environ.get('ANDROID_HOME', Path.home() / 'toolchains/android-sdk'))
BT = ANDROID_HOME / 'build-tools/35.0.0'
ANDROID_JAR = ANDROID_HOME / 'platforms/android-35/android.jar'
DEPS = ROOT / '.build-deps'
WORK = ROOT / '.build-manual'
REPOS = ['https://dl.google.com/dl/android/maven2/', 'https://repo1.maven.org/maven2/']

# 与 android/variables.gradle + capacitor build.gradle 对齐的直接依赖
DIRECT = [
    ('androidx.appcompat', 'appcompat', '1.7.0'),
    ('androidx.core', 'core', '1.15.0'),
    ('androidx.activity', 'activity', '1.9.2'),
    ('androidx.fragment', 'fragment', '1.8.4'),
    ('androidx.coordinatorlayout', 'coordinatorlayout', '1.2.0'),
    ('androidx.webkit', 'webkit', '1.12.1'),
    ('androidx.core', 'core-splashscreen', '1.0.1'),
    ('org.apache.cordova', 'framework', '10.1.1'),
]

def fetch(url, dest):
    if dest.exists() and dest.stat().st_size > 0:
        return True
    dest.parent.mkdir(parents=True, exist_ok=True)
    try:
        req = urllib.request.Request(url, headers={'User-Agent': 'jingpai-build'})
        with urllib.request.urlopen(req, timeout=120) as r, open(dest, 'wb') as f:
            shutil.copyfileobj(r, f)
        return dest.stat().st_size > 0
    except Exception:
        dest.unlink(missing_ok=True)
        return False

def artifact_url(group, name, version, ext):
    path = f"{group.replace('.', '/')}/{name}/{version}/{name}-{version}.{ext}"
    for repo in REPOS:
        dest = DEPS / path
        if fetch(repo + path, dest):
            return dest
    return None

NS = {'m': 'http://maven.apache.org/POM/4.0.0'}
def pom_deps(group, name, version):
    pom = artifact_url(group, name, version, 'pom')
    if not pom:
        return []
    try:
        tree = ET.parse(pom)
    except ET.ParseError:
        return []
    root = tree.getroot()
    props = {}
    props_el = root.find('m:properties', NS)
    if props_el is not None:
        for child in props_el:
            props[child.tag.split('}')[-1]] = child.text or ''
    def resolve(v):
        if v and v.startswith('${') and v.endswith('}'):
            return props.get(v[2:-1], v)
        return v
    out = []
    deps_el = root.find('m:dependencies', NS)
    if deps_el is None:
        return out
    for dep in deps_el.findall('m:dependency', NS):
        scope = dep.findtext('m:scope', 'compile', NS)
        if scope in ('test', 'provided', 'system'):
            continue
        if dep.findtext('m:optional', 'false', NS) == 'true':
            continue
        g = resolve(dep.findtext('m:groupId', '', NS))
        a = resolve(dep.findtext('m:artifactId', '', NS))
        v = resolve(dep.findtext('m:version', '', NS))
        if g and a and v and not v.startswith('${'):
            # 版本区间取下限
            v = v.strip('[]()').split(',')[0]
            out.append((g, a, v))
    return out

def version_key(v):
    # 1.10.0 > 1.9.0；预发布后缀排在正式版之前
    parts = re.split(r'[.\-]', v)
    key = []
    for p in parts:
        key.append((1, int(p), '') if p.isdigit() else (0, 0, p))
    return key

def resolve_deps():
    # Gradle 冲突消解是最高版本优先。先到先得会把旧版传递依赖钉死
    # （v1.0.0 闪退根因：collection 1.0.0 被钉死，core 1.15 的
    # ComponentActivity 构造器调用 collection>=1.4 才有的 Kotlin 构造器，
    # Activity 一创建就 NoSuchMethodError）。
    seen = {}
    queue = list(DIRECT)
    while queue:
        g, a, v = queue.pop(0)
        key = (g, a)
        if key in seen and version_key(seen[key]) >= version_key(v):
            continue
        seen[key] = v
        queue.extend(pom_deps(g, a, v))
    return [(g, a, v) for (g, a), v in sorted(seen.items())]

def run(cmd, **kw):
    print('+', Path(str(cmd[0])).name, '...')
    env = kw.pop('env', dict(os.environ))
    env['PATH'] = str(JAVA_HOME / 'bin') + os.pathsep + env.get('PATH', '')
    env['JAVA_HOME'] = str(JAVA_HOME)
    r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True, env=env, **kw)
    if r.returncode != 0:
        print(r.stdout[-4000:])
        print(r.stderr[-4000:])
        sys.exit(f'命令失败: {cmd[0]}')
    return r

def main():
    if WORK.exists():
        shutil.rmtree(WORK)
    (WORK / 'flats').mkdir(parents=True)
    (WORK / 'classes').mkdir()
    (WORK / 'gen').mkdir()
    (WORK / 'dex').mkdir()

    deps = resolve_deps()
    print(f'依赖 {len(deps)} 个')
    jars, res_dirs, extra_pkgs, asset_dirs = [], [], [], []
    for g, a, v in deps:
        aar = artifact_url(g, a, v, 'aar')
        if aar:
            dest = DEPS / 'extracted' / f'{g}-{a}-{v}'
            if not dest.exists():
                dest.mkdir(parents=True)
                with zipfile.ZipFile(aar) as z:
                    z.extractall(dest)
            if (dest / 'classes.jar').exists():
                jars.append(dest / 'classes.jar')
            for extra in dest.glob('libs/*.jar'):
                jars.append(extra)
            if (dest / 'res').exists():
                res_dirs.append(dest / 'res')
            if (dest / 'assets').exists():
                asset_dirs.append(dest / 'assets')
            # R 类包名从 AAR manifest package 属性取
            man = dest / 'AndroidManifest.xml'
            if man.exists():
                m = re.search(r'package="([^"]+)"', man.read_text(errors='ignore'))
                if m:
                    extra_pkgs.append(m.group(1))
            continue
        jar = artifact_url(g, a, v, 'jar')
        if jar:
            jars.append(jar)
        else:
            print(f'警告: 拉不到 {g}:{a}:{v}')

    cap = ROOT / 'node_modules/@capacitor/android/capacitor/src/main'
    app_res = ROOT / 'android/app/src/main/res'
    res_dirs = res_dirs + [cap / 'res', app_res]

    # 1) aapt2 compile 资源
    flats = []
    for i, rd in enumerate(res_dirs):
        out = WORK / 'flats' / f'res{i}.zip'
        run([BT / 'aapt2', 'compile', '--dir', rd, '-o', out])
        flats.append(out)

    # 2) aapt2 link：清单 + 资源 + assets(public) -> apk 骨架 + R.java
    manifest = WORK / 'AndroidManifest.xml'
    text = (ROOT / 'android/app/src/main/AndroidManifest.xml').read_text()
    text = text.replace('<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android"\n'
        '    package="io.github.aaa0820.jingpaireader"\n'
        '    android:versionCode="1000003" android:versionName="1.0.3">\n'
        '    <uses-sdk android:minSdkVersion="23" android:targetSdkVersion="35" />')
    text = text.replace('${applicationId}', 'io.github.aaa0820.jingpaireader')
    manifest.write_text(text)

    assets = WORK / 'assets'
    # 库 assets 先铺底（Capacitor 的 native-bridge.js 在这里，漏拷会导致
    # window.Capacitor 只有 stub、插件调用同步抛错、启动白屏，v1.0.1 事故）
    for ad in asset_dirs:
        shutil.copytree(ad, assets, dirs_exist_ok=True)
    cap_assets = cap / 'assets'
    if cap_assets.exists():
        shutil.copytree(cap_assets, assets, dirs_exist_ok=True)
    assert (assets / 'native-bridge.js').exists(), 'native-bridge.js 缺失，拒绝打包'
    shutil.copytree(ROOT / 'public', assets / 'public')
    shutil.copy(ROOT / 'capacitor.config.json', assets / 'capacitor.config.json')
    (assets / 'capacitor.plugins.json').write_text('[]')

    unsigned = WORK / 'unsigned.apk'
    cmd = [BT / 'aapt2', 'link', '-o', unsigned, '-I', ANDROID_JAR,
           '--manifest', manifest, '-A', assets,
           '--java', WORK / 'gen', '--auto-add-overlay',
           '--min-sdk-version', '23', '--target-sdk-version', '35',
           '--version-code', '1000003', '--version-name', '1.0.3']
    pkgs = sorted(set(extra_pkgs + ['com.getcapacitor.android']))
    if pkgs:
        cmd += ['--extra-packages', ':'.join(pkgs)]
    for f in flats[:-1]:
        cmd += ['-R', f]
    cmd += [flats[-1]]
    run(cmd)

    # 3) javac：App + Capacitor 核心 + 生成的 R.java
    sources = []
    for base in [ROOT / 'android/app/src/main/java', cap / 'java', WORK / 'gen']:
        sources += [str(p) for p in base.rglob('*.java')]
    cp = ':'.join([str(ANDROID_JAR)] + [str(j) for j in jars])
    run([JAVA_HOME / 'bin/javac', '-encoding', 'UTF-8', '-source', '17', '-target', '17',
         '-cp', cp, '-d', WORK / 'classes'] + sources)

    # kotlin-stdlib 是 multi-release jar，d8 处理不了 META-INF/versions，剔除后用
    cleaned = []
    for j in jars:
        try:
            with zipfile.ZipFile(j) as z:
                names = z.namelist()
                if any(n.startswith('META-INF/versions/') for n in names):
                    out = WORK / ('clean-' + Path(j).name)
                    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as zo:
                        for item in z.infolist():
                            if item.filename.startswith('META-INF/versions/'):
                                continue
                            zo.writestr(item, z.read(item.filename))
                    cleaned.append(out)
                    continue
        except zipfile.BadZipFile:
            pass
        cleaned.append(j)
    # kotlin-stdlib-jdk7/jdk8 旧版与新版 stdlib 重复类，Gradle 会冲突消解掉，手动排除
    jars = [j for j in cleaned if 'kotlin-stdlib-jdk' not in Path(j).name]

    # 4) d8 转 dex（依赖 jar 一并打入）
    class_files = [str(p) for p in (WORK / 'classes').rglob('*.class')]
    run([BT / 'd8', '--lib', ANDROID_JAR, '--min-api', '23',
         '--output', WORK / 'dex'] + class_files + [str(j) for j in jars])

    # 5) dex 进 apk -> zipalign -> apksigner
    with zipfile.ZipFile(unsigned, 'a', zipfile.ZIP_DEFLATED) as z:
        for dex in sorted((WORK / 'dex').glob('*.dex')):
            z.write(dex, dex.name)
    aligned = WORK / 'aligned.apk'
    run([BT / 'zipalign', '-p', '-f', '4', unsigned, aligned])

    props = {}
    for line in (ROOT / 'android/keystore.properties').read_text().splitlines():
        if '=' in line:
            k, v = line.split('=', 1)
            props[k.strip()] = v.strip()
    out_apk = ROOT / 'jingpai-reader-v1.0.3.apk'
    env = dict(os.environ, JAVA_HOME=str(JAVA_HOME))
    run([BT / 'apksigner', 'sign', '--ks', props['storeFile'],
         '--ks-pass', f"pass:{props['storePassword']}",
         '--ks-key-alias', props['keyAlias'],
         '--key-pass', f"pass:{props['keyPassword']}",
         '--out', out_apk, aligned], env=env)
    print(f'APK: {out_apk} ({out_apk.stat().st_size/1048576:.1f} MB)')

if __name__ == '__main__':
    main()
