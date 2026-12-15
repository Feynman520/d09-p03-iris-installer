#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Unpacks a zip made on Windows onto macOS. usage: unzip.py <zip> <dest> [--exclude PREFIX ...]

Why not /usr/bin/unzip: file names with Korean letters must come out right, and archives made on
Windows carry no execute bits, so programs and scripts inside get the bit back here
(Mach-O binaries and files that start with "#!").
Refuses entries that would land outside <dest>. Prints "files=<n> exec=<n>".
"""
import os
import sys
import zipfile

MACHO = (b"\xcf\xfa\xed\xfe", b"\xce\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca")


def main():
    args = sys.argv[1:]
    if len(args) < 2:
        print("usage: unzip.py <zip> <dest> [--exclude PREFIX ...]")
        return 2
    src, dest = args[0], os.path.abspath(args[1])
    excludes = []
    i = 2
    while i < len(args):
        if args[i] == "--exclude" and i + 1 < len(args):
            excludes.append(args[i + 1].replace("\\", "/").strip("/") + "/")
            i += 2
        else:
            i += 1
    os.makedirs(dest, exist_ok=True)
    files = 0
    made_exec = 0
    with zipfile.ZipFile(src) as z:
        for info in z.infolist():
            name = info.filename
            if not (info.flag_bits & 0x800):
                # no UTF-8 flag: the bytes may still be UTF-8 (python decoded them as cp437)
                try:
                    name = name.encode("cp437").decode("utf-8")
                except Exception:
                    pass
            name = name.replace("\\", "/")
            if name.startswith("/") or ".." in name.split("/"):
                print("refused entry outside the folder: " + name)
                return 3
            if any((name + "/").startswith(e) or name.startswith(e) for e in excludes):
                continue
            target = os.path.abspath(os.path.join(dest, *[p for p in name.split("/") if p]))
            if target != dest and not target.startswith(dest + os.sep):
                print("refused entry outside the folder: " + name)
                return 3
            if name.endswith("/"):
                os.makedirs(target, exist_ok=True)
                continue
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with z.open(info) as fin, open(target, "wb") as fout:
                head = fin.read(4)
                fout.write(head)
                while True:
                    chunk = fin.read(1 << 20)
                    if not chunk:
                        break
                    fout.write(chunk)
            files += 1
            mode = (info.external_attr >> 16) & 0o777
            if head in MACHO or head[:2] == b"#!" or (mode & 0o111):
                os.chmod(target, 0o755)
                made_exec += 1
    print("files=%d exec=%d" % (files, made_exec))
    return 0


if __name__ == "__main__":
    sys.exit(main())
