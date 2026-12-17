/**
 * 生成「带启动画面 + 缓存复用」的绿色版 exe。
 *
 * 文件结构：[原生启动器 exe] + [应用 zip] + [72 字节页脚]
 * 启动器双击后立即显示启动画面；命中缓存则直接启动，
 * 未命中才解压 zip 到缓存目录并显示实时进度。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const unpacked = path.join(root, 'dist', 'win-unpacked');
const launcher = path.join(root, 'launcher', 'target', 'x86_64-pc-windows-msvc', 'release', 'kd-launcher.exe');
const payload = path.join(root, 'dist', 'payload.zip');
const output = path.join(root, 'dist', '看电视-绿色版.exe');
const rcedit = path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache',
  'winCodeSign', 'winCodeSign-2.6.0', 'rcedit-x64.exe');

const PYTHON_ZIP = [
  'import sys, os, zipfile',
  'src, dst = sys.argv[1], sys.argv[2]',
  "with zipfile.ZipFile(dst, 'w', compression=zipfile.ZIP_BZIP2, compresslevel=9, allowZip64=True) as z:",
  '    for root, dirs, files in os.walk(src):',
  '        for name in files:',
  '            full = os.path.join(root, name)',
  "            arc = os.path.relpath(full, src).replace('\\\\', '/')",
  '            z.write(full, arc)',
  "print('  压缩后:', os.path.getsize(dst), 'bytes')",
].join('\n');

function main() {
  for (const f of [unpacked, launcher]) {
    if (!fs.existsSync(f)) throw new Error('缺少输入文件: ' + f);
  }

  console.log('[1/4] 精简语言包并压缩应用文件…');
  // Electron 自带 55 个语言包共约 49 MB，界面为中文，仅保留 zh-CN 与英文回退
  const locales = path.join(unpacked, 'locales');
  if (fs.existsSync(locales)) {
    let removed = 0;
    for (const name of fs.readdirSync(locales)) {
      if (name === 'zh-CN.pak' || name === 'en-US.pak') continue;
      const file = path.join(locales, name);
      if (fs.statSync(file).isFile()) { fs.unlinkSync(file); removed++; }
    }
    console.log('  已删除语言包:', removed, '个');
  }
  execFileSync('python', ['-c', PYTHON_ZIP, unpacked, payload], { stdio: 'inherit' });

  const zipSize = fs.statSync(payload).size;
  const tag = crypto.createHash('sha256')
    .update(fs.readFileSync(payload))
    .digest('hex').slice(0, 24);
  console.log('[2/4] 缓存标识:', tag);

  console.log('[3/4] 写入应用图标…');
  const icon = path.join(root, 'build', 'icon.ico');
  if (fs.existsSync(icon) && fs.existsSync(rcedit)) {
    try {
      execFileSync(rcedit, [launcher, '--set-icon', icon], { stdio: 'ignore' });
    } catch (e) {
      console.warn('  图标写入失败，保留默认图标:', e.message);
    }
  }

  console.log('[4/4] 合成绿色版 exe…');
  const marker = Buffer.alloc(16);
  Buffer.from('KDS-LAUNCH-2026\0', 'latin1').copy(marker);
  const tagBuf = Buffer.alloc(32);
  tagBuf.write(tag, 0, 'ascii');
  const footer = Buffer.alloc(72);
  marker.copy(footer, 0);
  tagBuf.copy(footer, 16);
  footer.writeBigUInt64LE(BigInt(fs.statSync(launcher).size), 48);
  footer.writeBigUInt64LE(BigInt(zipSize), 56);
  Buffer.from('KDSEND01', 'latin1').copy(footer, 64);

  fs.copyFileSync(launcher, output);
  const outFd = fs.openSync(output, 'a');
  const inFd = fs.openSync(payload, 'r');
  const chunk = Buffer.allocUnsafe(4 * 1024 * 1024);
  let n;
  while ((n = fs.readSync(inFd, chunk, 0, chunk.length, null)) > 0) {
    fs.writeSync(outFd, chunk, 0, n);
  }
  fs.closeSync(inFd);
  fs.writeSync(outFd, footer, 0, footer.length);
  fs.closeSync(outFd);

  try { fs.unlinkSync(payload); } catch (_) { /* 中间产物，可安全忽略 */ }

  const size = fs.statSync(output).size;
  console.log('完成:', output);
  console.log('大小:', (size / 1024 / 1024).toFixed(1), 'MB');
}

Promise.resolve().then(main).catch((e) => { console.error(e); process.exit(1); });
