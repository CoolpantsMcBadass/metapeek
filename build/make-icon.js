#!/usr/bin/env node
// Draws the MetaPeek icon and bakes it into an .icns.
//
// The mark is the app's own summary in one picture: a page, and underneath the
// text a band of ticks — the strip the report opens with, which is the thing
// MetaPeek shows you that the document itself does not.
//
//   node build/make-icon.js            writes build/icon.svg + build/icon.icns
//   node build/make-icon.js --preview  also writes side-by-side variants to
//                                      the scratch folder for a look first
//
// Needs Inkscape (for SVG -> PNG) and iconutil (ships with macOS).

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const INKSCAPE = '/Applications/Inkscape.app/Contents/MacOS/inkscape';
const OUT = path.join(__dirname);

// The app's own tokens, so the icon and the window are demonstrably the same
// object. --signal is the one accent the interface allows itself.
const INK = '#191b17';
const PAPER = '#f7f7f3';
const RULE = '#cdd0c6';
const SIGNAL = '#5334d4';
const SIGNAL_SOFT = '#e4dffb';

const FIELDS = {
  // Deep ink, the instrument reading. Violet stays the accent it is in the app.
  ink: { top: '#2b2f28', bottom: '#141613' },
  // Violet, the loud reading. Same mark, more presence in a busy Dock.
  signal: { top: '#6b4ae4', bottom: '#3f22ab' },
};

// macOS draws app icons on an 824-point square inside a 1024 canvas, with the
// rounded-rect corner radius that Big Sur settled on. Anything outside that is
// margin the system expects to be empty.
const PLATE = { x: 100, y: 100, size: 824, radius: 185 };

const PAGE = { x: 298, y: 222, w: 428, h: 580, r: 26 };
const MARGIN = 50; // page edge to content
const COL = { x: PAGE.x + MARGIN, w: PAGE.w - MARGIN * 2 };

// Four lines of writing. Chunky on purpose: at 32 points these are under half
// a pixel if drawn at a realistic weight, and a smudge reads as nothing.
const LINES = [
  { y: 300, w: 1 },
  { y: 362, w: 0.86 },
  { y: 424, w: 0.95 },
  { y: 486, w: 0.68 },
];
const LINE_H = 22;

// The revealed band, and the strip standing on it.
const BAND_TOP = 556;
const TICK_BASE = 760;
const TICKS = [62, 116, 42, 150, 80, 106];
const TICK_W = 28;

function svg(field) {
  const gap = (COL.w - TICKS.length * TICK_W) / (TICKS.length - 1);

  const lines = LINES.map(
    (l) =>
      `<rect x="${COL.x}" y="${l.y}" width="${Math.round(COL.w * l.w)}" ` +
      `height="${LINE_H}" rx="${LINE_H / 2}" fill="${RULE}"/>`
  ).join('\n    ');

  const ticks = TICKS.map((h, i) => {
    const x = COL.x + i * (TICK_W + gap);
    return (
      `<rect x="${x.toFixed(1)}" y="${TICK_BASE - h}" width="${TICK_W}" ` +
      `height="${h}" rx="${TICK_W / 2}" fill="${SIGNAL}"/>`
    );
  }).join('\n    ');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="field" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${field.top}"/>
      <stop offset="1" stop-color="${field.bottom}"/>
    </linearGradient>
    <clipPath id="page">
      <rect x="${PAGE.x}" y="${PAGE.y}" width="${PAGE.w}" height="${PAGE.h}" rx="${PAGE.r}"/>
    </clipPath>
  </defs>

  <rect x="${PLATE.x}" y="${PLATE.y}" width="${PLATE.size}" height="${PLATE.size}"
        rx="${PLATE.radius}" fill="url(#field)"/>

  <rect x="${PAGE.x}" y="${PAGE.y}" width="${PAGE.w}" height="${PAGE.h}"
        rx="${PAGE.r}" fill="${PAPER}"/>

  <g clip-path="url(#page)">
    ${lines}
    <rect x="${PAGE.x}" y="${BAND_TOP}" width="${PAGE.w}"
          height="${PAGE.y + PAGE.h - BAND_TOP}" fill="${SIGNAL_SOFT}"/>
    ${ticks}
  </g>
</svg>
`;
}

function render(svgPath, pngPath, size) {
  execFileSync(INKSCAPE, [
    svgPath,
    '--export-type=png',
    `--export-filename=${pngPath}`,
    `--export-width=${size}`,
    `--export-height=${size}`,
  ], { stdio: 'ignore' });
}

// The eight sizes macOS asks for, each at 1x and 2x.
const ICONSET = [16, 32, 128, 256, 512];

function buildIcns(svgPath, icnsPath) {
  const set = icnsPath.replace(/\.icns$/, '.iconset');
  fs.rmSync(set, { recursive: true, force: true });
  fs.mkdirSync(set, { recursive: true });
  for (const size of ICONSET) {
    render(svgPath, path.join(set, `icon_${size}x${size}.png`), size);
    render(svgPath, path.join(set, `icon_${size}x${size}@2x.png`), size * 2);
  }
  execFileSync('/usr/bin/iconutil', ['-c', 'icns', set, '-o', icnsPath]);
  fs.rmSync(set, { recursive: true, force: true });
}

function main() {
  const preview = process.argv.includes('--preview');
  const which = (process.argv.find((a) => a.startsWith('--field=')) || '').split('=')[1];

  if (preview) {
    const dir = process.env.PREVIEW_DIR || OUT;
    for (const [name, field] of Object.entries(FIELDS)) {
      const s = path.join(dir, `icon-${name}.svg`);
      fs.writeFileSync(s, svg(field));
      for (const size of [512, 128, 32]) {
        render(s, path.join(dir, `icon-${name}-${size}.png`), size);
      }
    }
    console.log(`preview PNGs written to ${dir}`);
    return;
  }

  const field = FIELDS[which || 'signal'];
  if (!field) throw new Error(`unknown field "${which}"`);
  const svgPath = path.join(OUT, 'icon.svg');
  fs.writeFileSync(svgPath, svg(field));
  buildIcns(svgPath, path.join(OUT, 'icon.icns'));
  render(svgPath, path.join(OUT, 'icon.png'), 512); // for Linux/Windows packaging
  console.log('build/icon.svg, build/icon.icns and build/icon.png written');
}

main();
