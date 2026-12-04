// verify/console-host.mjs — static check ㉔: the IRIS 창 part ships the newer
// console host that node-pty bundles (conpty/conpty.dll + conpty/OpenConsole.exe).
//
// Why (2026-12-03 computer-lab report, Windows 10): sessions on the Windows 10
// built-in console host dropped a while after opening. IRIS 창 now asks node-pty
// for its bundled host (P01 daemon/pty-host.mjs, node-pty's useConptyDll). If the
// two files are not where node-pty's loader looks, the window falls back to the
// built-in host without any error -- the fix silently does nothing. So the zip
// that ships must have them.
//
// The rule is the same as P01 daemon/pty-host.mjs bundledHostFiles(): node-pty
// looks for conpty.node in build/Release -> build/Debug -> prebuilds/<platform>-<arch>
// and for the host in a conpty\ folder beside it. Which conpty.node actually
// loads cannot be known from the files, so EVERY location that has conpty.node
// must have both host files, and at least one location must have conpty.node.
import fs from 'node:fs';
import path from 'node:path';

export const CONSOLE_HOST_FILES = ['conpty.dll', 'OpenConsole.exe'];

export function consoleHostLocations({ platform = 'win32', arch = 'x64' } = {}) {
  return ['build/Release', 'build/Debug', `prebuilds/${platform}-${arch}`];
}

/** → { ok, detail, checked: [relative dirs that hold conpty.node], missing: [relative paths] } */
export function bundledConsoleHost(ptyDir, { platform = 'win32', arch = 'x64', exists = fs.existsSync } = {}) {
  const checked = [];
  const missing = [];
  for (const rel of consoleHostLocations({ platform, arch })) {
    const dir = path.join(ptyDir, rel);
    if (!exists(path.join(dir, 'conpty.node'))) continue;
    checked.push(rel);
    for (const f of CONSOLE_HOST_FILES) {
      if (!exists(path.join(dir, 'conpty', f))) missing.push(`${rel}/conpty/${f}`);
    }
  }
  if (checked.length === 0) {
    return { ok: false, checked, missing, detail: `no conpty.node under node_modules/node-pty (${consoleHostLocations({ platform, arch }).join(', ')}) -- IRIS 창 would run every session on the Windows built-in console host` };
  }
  if (missing.length) {
    return { ok: false, checked, missing, detail: `missing ${missing.join(', ')} -- IRIS 창 would silently fall back to the Windows built-in console host` };
  }
  return { ok: true, checked, missing, detail: `both files beside conpty.node in ${checked.join(', ')}` };
}
