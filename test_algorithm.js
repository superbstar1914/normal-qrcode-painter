/**
 * Automated Algorithm Benchmark & Scannability Test Suite
 * Tests WarpEngine + QREngine against real jsQR decoding across:
 *  - 6 hand-drawn stroke presets (Heart, Smiley, Star, Spiral, "HI", Dense Sketch)
 *  - Multiple QR versions (V5, V6) & ECC levels (M, Q, H)
 *  - QArt ON vs OFF comparison
 *  - ECC preservation ON vs OFF
 *  - Simulated camera conditions: crisp, downscaled (320px / 240px), blurred, tinted paper
 */
const fs = require('fs');
const path = require('path');
const { PNG } = require('pngjs');
const jsQR = require('jsqr');
const QREngine = require('./src/qr-engine.js');
const WarpEngine = require('./src/warp-engine.js');

const TARGET_URL = 'https://youtu.be/dQw4w9WgXcQ';

// ---------------- Preset Hand-Drawn Strokes (normalized 0..1) ----------------
function normToMod(strokes, size) {
  return strokes.map((s) => ({
    width: s.width || 0.54,
    color: s.color || '#16181d',
    points: s.points.map(([x, y]) => ({ x: x * size, y: y * size })),
  }));
}

const PRESETS = {
  heart: (() => {
    const pts = [];
    for (let i = 0; i <= 60; i++) {
      const t = (i / 60) * Math.PI * 2;
      const hx = 16 * Math.pow(Math.sin(t), 3);
      const hy = -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t));
      pts.push([0.5 + hx * 0.021, 0.52 + hy * 0.021]);
    }
    return [{ width: 0.62, points: pts }];
  })(),

  smiley: (() => {
    const face = [];
    for (let i = 0; i <= 48; i++) {
      const a = (i / 48) * Math.PI * 2;
      face.push([0.5 + Math.cos(a) * 0.28, 0.5 + Math.sin(a) * 0.28]);
    }
    const smile = [];
    for (let i = 0; i <= 24; i++) {
      const a = Math.PI * 0.2 + (i / 24) * Math.PI * 0.6;
      smile.push([0.5 + Math.cos(a) * 0.16, 0.51 + Math.sin(a) * 0.14]);
    }
    const leftEye = [[0.40, 0.42], [0.40, 0.45]];
    const rightEye = [[0.60, 0.42], [0.60, 0.45]];
    return [
      { width: 0.58, points: face },
      { width: 0.56, points: smile },
      { width: 0.72, points: leftEye },
      { width: 0.72, points: rightEye },
    ];
  })(),

  star: (() => {
    const pts = [];
    for (let i = 0; i <= 10; i++) {
      const a = -Math.PI / 2 + (i * Math.PI) / 5;
      const r = i % 2 === 0 ? 0.32 : 0.13;
      pts.push([0.5 + Math.cos(a) * r, 0.52 + Math.sin(a) * r]);
    }
    return [{ width: 0.58, points: pts }];
  })(),

  spiral: (() => {
    const pts = [];
    for (let i = 0; i <= 80; i++) {
      const t = i / 80;
      const a = t * Math.PI * 6;
      const r = 0.04 + t * 0.30;
      pts.push([0.5 + Math.cos(a) * r, 0.5 + Math.sin(a) * r]);
    }
    return [{ width: 0.52, points: pts }];
  })(),

  hi: [
    { width: 0.60, points: [[0.26, 0.32], [0.26, 0.68]] },
    { width: 0.60, points: [[0.46, 0.32], [0.46, 0.68]] },
    { width: 0.60, points: [[0.26, 0.50], [0.46, 0.50]] },
    { width: 0.60, points: [[0.60, 0.32], [0.74, 0.32]] },
    { width: 0.60, points: [[0.67, 0.32], [0.67, 0.68]] },
    { width: 0.60, points: [[0.60, 0.68], [0.74, 0.68]] },
  ],

  dense: (() => {
    const s = [];
    for (let k = 0; k < 5; k++) {
      const y = 0.28 + k * 0.11;
      s.push({ width: 0.56, points: [[0.24, y], [0.76, y]] });
    }
    for (let k = 0; k < 4; k++) {
      const x = 0.32 + k * 0.12;
      s.push({ width: 0.56, points: [[x, 0.24], [x, 0.76]] });
    }
    return s;
  })(),
};

// ---------------- Crisp SDF Rasterizer for Node Testing ----------------
function parseHex(hex) {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function drawLineAA(buf, W, x0, y0, x1, y1, radius, rgb) {
  const minX = Math.max(0, Math.floor(Math.min(x0, x1) - radius - 1));
  const maxX = Math.min(W - 1, Math.ceil(Math.max(x0, x1) + radius + 1));
  const minY = Math.max(0, Math.floor(Math.min(y0, y1) - radius - 1));
  const maxY = Math.min(W - 1, Math.ceil(Math.max(y0, y1) + radius + 1));
  const abx = x1 - x0;
  const aby = y1 - y0;
  const lenSq = abx * abx + aby * aby;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      let t = lenSq < 1e-8 ? 0 : ((px - x0) * abx + (py - y0) * aby) / lenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const d = Math.hypot(px - (x0 + abx * t), py - (y0 + aby * t)) - radius;
      if (d <= 0.5) {
        const cov = d <= -0.5 ? 1 : 0.5 - d;
        const idx = (y * W + x) * 4;
        buf[idx] = Math.round(buf[idx] * (1 - cov) + rgb[0] * cov);
        buf[idx + 1] = Math.round(buf[idx + 1] * (1 - cov) + rgb[1] * cov);
        buf[idx + 2] = Math.round(buf[idx + 2] * (1 - cov) + rgb[2] * cov);
      }
    }
  }
}

function drawCircleAA(buf, W, cx, cy, radius, rgb) {
  drawLineAA(buf, W, cx, cy, cx, cy, radius, rgb);
}

function rasterizeResult(result, W) {
  const qz = result.quietZone;
  const scale = W / (result.size + qz * 2);
  const bg = parseHex(result.opts.bgColor);
  const ink = parseHex(result.opts.inkColor);
  const buf = new Uint8ClampedArray(W * W * 4);
  for (let i = 0; i < W * W; i++) {
    buf[i * 4] = bg[0];
    buf[i * 4 + 1] = bg[1];
    buf[i * 4 + 2] = bg[2];
    buf[i * 4 + 3] = 255;
  }

  // Fallback marks
  for (const m of result.fallbackMarks) {
    if (m.type === 'dot') {
      drawCircleAA(buf, W, (m.cx + qz) * scale, (m.cy + qz) * scale, m.r * scale, ink);
    } else {
      drawLineAA(buf, W, (m.x0 + qz) * scale, (m.y0 + qz) * scale, (m.x1 + qz) * scale, (m.y1 + qz) * scale, m.r * scale, ink);
    }
  }
  // Extensions (supports both multi-point vine paths and quadratic Bezier)
  for (const ext of result.extensions) {
    const extCol = parseHex(ext.color || result.opts.inkColor);
    if (ext.points && ext.points.length >= 2) {
      for (let i = 0; i < ext.points.length - 1; i++) {
        const a = ext.points[i];
        const b = ext.points[i + 1];
        drawLineAA(buf, W, (a.x + qz) * scale, (a.y + qz) * scale, (b.x + qz) * scale, (b.y + qz) * scale, ext.width * 0.5 * scale, extCol);
      }
    } else {
      const steps = 10;
      let px = ext.x0, py = ext.y0;
      for (let i = 1; i <= steps; i++) {
        const t = i / steps, mt = 1 - t;
        const nx = mt * mt * ext.x0 + 2 * mt * t * ext.cx + t * t * ext.x1;
        const ny = mt * mt * ext.y0 + 2 * mt * t * ext.cy + t * t * ext.y1;
        drawLineAA(buf, W, (px + qz) * scale, (py + qz) * scale, (nx + qz) * scale, (ny + qz) * scale, ext.width * 0.5 * scale, extCol);
        px = nx; py = ny;
      }
    }
    if (ext.capRadius && ext.capRadius > 0.01) {
      drawCircleAA(buf, W, (ext.x1 + qz) * scale, (ext.y1 + qz) * scale, ext.capRadius * scale, extCol);
    }
  }
  // Rendered user strokes (supports variable per-point pressure width)
  for (const s of result.renderedStrokes) {
    const c = parseHex(s.color || result.opts.inkColor);
    for (let i = 0; i < s.points.length - 1; i++) {
      const a = s.points[i];
      const b = s.points[i + 1];
      const wa = typeof a.w === 'number' ? a.w : s.width;
      const wb = typeof b.w === 'number' ? b.w : s.width;
      drawLineAA(buf, W, (a.x + qz) * scale, (a.y + qz) * scale, (b.x + qz) * scale, (b.y + qz) * scale, ((wa + wb) * 0.25) * scale, c);
    }
  }
  // Hard cutouts
  for (const cr of result.hardMaskCutouts) {
    drawCircleAA(buf, W, (cr.cx + qz) * scale, (cr.cy + qz) * scale, cr.r * scale, bg);
  }
  // Structural patterns
  for (let r = 0; r < result.size; r++) {
    for (let c = 0; c < result.size; c++) {
      if (!WarpEngine.isProtectedCell(result.qr.role[r][c])) continue;
      const col = result.qr.matrix[r][c] === 1 ? ink : bg;
      const x0 = Math.floor((c + qz) * scale);
      const y0 = Math.floor((r + qz) * scale);
      const x1 = Math.ceil((c + 1 + qz) * scale);
      const y1 = Math.ceil((r + 1 + qz) * scale);
      for (let y = Math.max(0, y0); y < Math.min(W, y1); y++) {
        for (let x = Math.max(0, x0); x < Math.min(W, x1); x++) {
          const idx = (y * W + x) * 4;
          buf[idx] = col[0];
          buf[idx + 1] = col[1];
          buf[idx + 2] = col[2];
        }
      }
    }
  }
  return buf;
}

function boxBlur3x3(buf, W) {
  const out = new Uint8ClampedArray(buf.length);
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      let r = 0, g = 0, b = 0, cnt = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const ny = y + dy, nx = x + dx;
          if (ny < 0 || ny >= W || nx < 0 || nx >= W) continue;
          const idx = (ny * W + nx) * 4;
          r += buf[idx]; g += buf[idx + 1]; b += buf[idx + 2]; cnt++;
        }
      }
      const o = (y * W + x) * 4;
      out[o] = r / cnt; out[o + 1] = g / cnt; out[o + 2] = b / cnt; out[o + 3] = 255;
    }
  }
  return out;
}

function tryDecode(buf, W) {
  const res = jsQR(buf, W, W, { inversionAttempts: 'dontInvert' });
  return res && res.data === TARGET_URL;
}

function savePNG(buf, W, outPath) {
  const png = new PNG({ width: W, height: W });
  png.data = Buffer.from(buf);
  fs.writeFileSync(outPath, PNG.sync.write(png));
}

// ---------------- Run Benchmark Matrix ----------------
const configs = [
  { name: 'V5-M QArt OFF', version: 5, eccLevel: 'M', useQArt: false, farDotRadius: 0.30, preserveBudgetPct: 0 },
  { name: 'V5-M QArt ON ', version: 5, eccLevel: 'M', useQArt: true,  farDotRadius: 0.30, preserveBudgetPct: 0 },
  { name: 'V5-Q QArt ON ', version: 5, eccLevel: 'Q', useQArt: true,  farDotRadius: 0.30, preserveBudgetPct: 0 },
  { name: 'V5-H QArt ON ', version: 5, eccLevel: 'H', useQArt: true,  farDotRadius: 0.30, preserveBudgetPct: 0 },
  { name: 'V6-Q QArt ON ', version: 6, eccLevel: 'Q', useQArt: true,  farDotRadius: 0.30, preserveBudgetPct: 0 },
  { name: 'V6-H QArt ON ', version: 6, eccLevel: 'H', useQArt: true,  farDotRadius: 0.30, preserveBudgetPct: 0 },
  { name: 'V5-Q r=0.22  ', version: 5, eccLevel: 'Q', useQArt: true,  farDotRadius: 0.22, preserveBudgetPct: 0 },
  { name: 'V5-Q r=0.26  ', version: 5, eccLevel: 'Q', useQArt: true,  farDotRadius: 0.26, preserveBudgetPct: 0 },
  { name: 'V5-H ECC=40% ', version: 5, eccLevel: 'H', useQArt: true,  farDotRadius: 0.28, preserveBudgetPct: 40 },
  { name: 'V6-H ECC=40% ', version: 6, eccLevel: 'H', useQArt: true,  farDotRadius: 0.28, preserveBudgetPct: 40 },
];

fs.mkdirSync(path.join(__dirname, 'test_out'), { recursive: true });

console.log('CONFIG        | 640px | 320px | 240px | Blur | Intact% | QArtMatch% | AvgWarp | Splits | Exts');
console.log('-'.repeat(98));

for (const cfg of configs) {
  let ok640 = 0, ok320 = 0, ok240 = 0, okBlur = 0;
  let sumIntact = 0, sumMatch = 0, sumWarp = 0, sumSplits = 0, sumExts = 0;
  const presetNames = Object.keys(PRESETS);

  for (const pName of presetNames) {
    const size = QREngine.VERSION_SPECS[cfg.version].size;
    const strokes = normToMod(PRESETS[pName], size);
    const res = WarpEngine.solve(strokes, TARGET_URL, cfg);
    const buf640 = rasterizeResult(res, 640);
    const buf320 = rasterizeResult(res, 320);
    const buf240 = rasterizeResult(res, 240);
    const bufBlur = boxBlur3x3(buf320, 320);

    if (tryDecode(buf640, 640)) ok640++;
    if (tryDecode(buf320, 320)) ok320++;
    if (tryDecode(buf240, 240)) ok240++;
    if (tryDecode(bufBlur, 320)) okBlur++;

    sumIntact += res.stats.origIntactPct;
    sumMatch += res.stats.strokeMatchPct;
    sumWarp += res.stats.avgWarpDist;
    sumSplits += res.stats.counts.split;
    sumExts += res.stats.counts.extended;

    if (cfg.name === 'V5-Q QArt ON ' && (pName === 'heart' || pName === 'smiley' || pName === 'hi')) {
      savePNG(buf640, 640, path.join(__dirname, 'test_out', `${pName}_v5q.png`));
    }
    if (cfg.name === 'V6-H ECC=40% ' && pName === 'heart') {
      savePNG(buf640, 640, path.join(__dirname, 'test_out', `heart_v6h_ecc40.png`));
    }
  }
  const n = presetNames.length;
  console.log(
    `${cfg.name} |  ${ok640}/${n}  |  ${ok320}/${n}  |  ${ok240}/${n}  | ${okBlur}/${n}  | ${(sumIntact / n).toFixed(1).padStart(6)}% | ${(sumMatch / n).toFixed(1).padStart(9)}% | ${(sumWarp / n).toFixed(3).padStart(7)} | ${(sumSplits / n).toFixed(1).padStart(6)} | ${(sumExts / n).toFixed(1).padStart(4)}`
  );
}
