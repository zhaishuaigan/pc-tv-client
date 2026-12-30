/**
 * 生成「带启动画面 + 缓存复用」的绿色版 exe。
 *
 * 文件结构：[原生启动器 exe] + [7z LZMA2 应用包] + [72 字节页脚]
 * 缓存命中：直接启动应用，不显示任何启动画面；
 * 缓存未命中：显示启动画面并后台解压，显示实时进度。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const unpacked = path.join(root, 'dist', 'win-unpacked');
const launcher = path.join(root, 'launcher', 'target', 'x86_64-pc-windows-gnu', 'release', 'kd-launcher.exe');
const payload = path.join(root, 'dist', 'payload.7z');
const output = path.join(root, 'dist', '看电视-绿色版.exe');
const rcedit = path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache',
  'winCodeSign', 'winCodeSign-2.6.0', 'rcedit-x64.exe');

// 播放器只用了 HLS/FLV 视频播放，不需要 WebGPU / Vulkan / DXC 着色器编译器
const REMOVED_FILES = [
  'dxcompiler.dll',           // DXC 着色器编译器（WebGPU/D3D12）
  'vk_swiftshader.dll',       // SwiftShader 软件 Vulkan
  'vulkan-1.dll',             // Vulkan 加载器
  'vk_swiftshader_icd.json',  // Vulkan ICD 描述
  'd3dcompiler_47.dll',       // D3D 着色器编译器
  'LICENSES.chromium.html',   // Chromium 开源声明
  'LICENSE.electron.txt',     // Electron 许可
  'electron_wer.dll'          // Windows 错误报告
];

function find7z() {
  const candidates = [
    'C:/Program Files/7-Zip/7z.exe',
    'C:/Program Files (x86)/7-Zip/7z.exe',
    '7z'
  ];
  for (const c of candidates) {
    if (c === '7z' || fs.existsSync(c)) return c;
  }
  throw new Error('未找到 7-Zip，请安装 7-Zip 后重试');
}

function main() {
  for (const f of [unpacked, launcher]) {
    if (!fs.existsSync(f)) throw new Error('缺少输入文件: ' + f);
  }

  console.log('[1/4] 精简语言包与无用组件…');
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
  for (const name of REMOVED_FILES) {
    const file = path.join(unpacked, name);
    if (fs.existsSync(file)) { fs.unlinkSync(file); console.log('  已删除:', name); }
  }

  console.log('[2/4] 7z LZMA2 极限压缩应用文件…');
  try { fs.unlinkSync(payload); } catch (_) {}
  // 从 unpacked 目录内部打包 "."，保证解压后文件直接落在缓存根目录
  execFileSync(find7z(), [
    'a', '-t7z', '-mx=9', '-mfb=64', '-md=64m', '-ms=on', '-y',
    payload, '.'
  ], { cwd: unpacked, stdio: ['ignore', 'pipe', 'pipe'] });

  const zipSize = fs.statSync(payload).size;
  const tag = crypto.createHash('sha256')
    .update(fs.readFileSync(payload))
    .digest('hex').slice(0, 24);
  console.log('  压缩包:', (zipSize / 1024 / 1024).toFixed(1), 'MB');
  console.log('  缓存标识:', tag);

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
