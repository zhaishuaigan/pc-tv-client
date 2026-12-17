/* 由 icon.svg 生成多尺寸 PNG 与 Windows ICO */
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const toIco = require('png-to-ico');

const root = path.join(__dirname, '..');
const svg = fs.readFileSync(path.join(root, 'build', 'icon.svg'));
const outDir = path.join(root, 'build');
const sizes = [16, 24, 32, 48, 64, 128, 256, 512];

(async () => {
  const pngFiles = [];
  for (const size of sizes) {
    const file = path.join(outDir, `icon-${size}.png`);
    await sharp(svg).resize(size, size).png().toFile(file);
    pngFiles.push(file);
    console.log('生成', path.basename(file));
  }
  await sharp(svg).resize(512, 512).png().toFile(path.join(outDir, 'icon.png'));

  const icoBuffers = await toIco([16, 32, 48, 64, 128, 256].map((s) => path.join(outDir, `icon-${s}.png`)));
  fs.writeFileSync(path.join(outDir, 'icon.ico'), icoBuffers);
  console.log('生成 icon.ico', icoBuffers.length, 'bytes');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
