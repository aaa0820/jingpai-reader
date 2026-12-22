#!/usr/bin/env python3
"""dex 引用完整性：引用到 dex 内已定义类的方法/字段，必须在该类或其父类/接口中找到。"""
import struct, sys, zipfile
from pathlib import Path

def uleb(data, off):
    r = 0; s = 0
    while True:
        b = data[off]; off += 1
        r |= (b & 0x7f) << s
        if not b & 0x80: return r, off
        s += 7

class Dex:
    def __init__(self, data):
        self.d = data
        f = lambda o: struct.unpack_from('<I', data, o)[0]
        self.strings = []
        n, off = f(0x38), f(0x3c)
        for i in range(n):
            so = f(off + i*4)
            ln, p = uleb(data, so)
            self.strings.append(data[p:p+ln].decode('utf-8', 'replace'))
        n, off = f(0x40), f(0x44)
        self.types = [self.strings[f(off + i*4)] for i in range(n)]
        n, off = f(0x48), f(0x4c)
        self.protos = []
        for i in range(n):
            shorty, ret, params = struct.unpack_from('<III', data, off + i*12)
            plist = []
            if params:
                cnt = struct.unpack_from('<I', data, params)[0]
                plist = [self.types[struct.unpack_from('<H', data, params+4+j*2)[0]] for j in range(cnt)]
            self.protos.append((self.types[ret], tuple(plist)))
        n, off = f(0x50), f(0x54)
        self.fields = []
        for i in range(n):
            cls, typ, name = struct.unpack_from('<HHI', data, off + i*8)
            self.fields.append((self.types[cls], self.types[typ], self.strings[name]))
        n, off = f(0x58), f(0x5c)
        self.methods = []
        for i in range(n):
            cls, proto, name = struct.unpack_from('<HHI', data, off + i*8)
            self.methods.append((self.types[cls], self.protos[proto], self.strings[name]))
        n, off = f(0x60), f(0x64)
        self.classes = {}  # name -> (super, interfaces, methods set, fields set)
        for i in range(n):
            cls, acc, sup, ifaces, src, ann, cdata, sval = struct.unpack_from('<IIIIIIII', data, off + i*32)
            name = self.types[cls]
            super_name = self.types[sup] if sup != 0xffffffff else None
            iface_names = []
            if ifaces:
                cnt = struct.unpack_from('<I', data, ifaces)[0]
                iface_names = [self.types[struct.unpack_from('<H', data, ifaces+4+j*2)[0]] for j in range(cnt)]
            mset, fset = set(), set()
            if cdata:
                p = cdata
                sf, p = uleb(data, p); inf, p = uleb(data, p)
                dm, p = uleb(data, p); vm, p = uleb(data, p)
                idx = 0
                for _ in range(sf):
                    delta, p = uleb(data, p); _, p = uleb(data, p); idx += delta
                    fset.add((self.fields[idx][2], self.fields[idx][1]))
                idx = 0
                for _ in range(inf):
                    delta, p = uleb(data, p); _, p = uleb(data, p); idx += delta
                    fset.add((self.fields[idx][2], self.fields[idx][1]))
                idx = 0
                for _ in range(dm):
                    delta, p = uleb(data, p); _, p = uleb(data, p); _, p = uleb(data, p); idx += delta
                    mset.add((self.methods[idx][2], self.methods[idx][1]))
                idx = 0
                for _ in range(vm):
                    delta, p = uleb(data, p); _, p = uleb(data, p); _, p = uleb(data, p); idx += delta
                    mset.add((self.methods[idx][2], self.methods[idx][1]))
            self.classes[name] = (super_name, iface_names, mset, fset)

def main(apk):
    dexes = []
    with zipfile.ZipFile(apk) as z:
        for name in z.namelist():
            if name.endswith('.dex'):
                dexes.append(Dex(z.read(name)))
    classes = {}
    for d in dexes: classes.update(d.classes)
    def lookup(cls, kind, key, seen=None):
        # 返回 True=找到或层级走出 dex（框架类，可能在那里）；False=全层级在 dex 内且没有
        if seen is None: seen = set()
        if cls in seen: return False
        if cls not in classes: return True
        seen.add(cls)
        sup, ifaces, mset, fset = classes[cls]
        if key in (mset if kind == 'm' else fset): return True
        if sup and lookup(sup, kind, key, seen): return True
        return any(lookup(i, kind, key, seen) for i in ifaces)
    missing_m, missing_f = set(), set()
    for d in dexes:
        for cls, proto, name in d.methods:
            if name == '<init>':
                # 构造器不可继承，必须在类本身；系统框架类构造器在运行时提供，跳过
                if cls.startswith(('Landroid/', 'Ljava/', 'Ljavax/')):
                    continue
                if cls in classes and (name, proto) not in classes[cls][2]:
                    missing_m.add(f'{cls}->{name}{proto}')
            elif cls in classes and not lookup(cls, 'm', (name, proto)):
                missing_m.add(f'{cls}->{name}{proto}')
        for cls, typ, name in d.fields:
            if cls in classes and not lookup(cls, 'f', (name, typ)):
                missing_f.add(f'{cls}->{name}:{typ}')
    print(f'dex {len(dexes)} 个，定义类 {len(classes)}，缺失方法 {len(missing_m)}，缺失字段 {len(missing_f)}')
    for x in sorted(missing_m)[:20]: print('  M', x)
    for x in sorted(missing_f)[:20]: print('  F', x)
    return 1 if missing_m or missing_f else 0

if __name__ == '__main__':
    sys.exit(main(sys.argv[1]))
