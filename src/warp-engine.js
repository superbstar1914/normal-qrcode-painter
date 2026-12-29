/**
 * Minimal-Distortion Stroke-to-QR Engine
 *
 * Pipeline:
 *  1. Sample user strokes (polylines) into QR module target & weight grids.
 *  2. Run QREngine with exact GF(2) QArt solver + best mask (0..7) so the QR code
 *     itself bends around the user's drawing with ZERO error-correction damage.
 *  3. Apply minimal local stroke deformation (gentle warp/nudge):
 *     - Pull strokes subtly toward nearby dark (1) sampling centers.
 *     - Push strokes subtly around nearby white (0) sampling centers.
 *  4. Cleanly split/notch strokes that run unavoidably through white (0) centers.
 *  5. Grow smooth curved ink extensions/tendrils from nearby strokes to dark (1) centers.
 *  6. Place minimal far-field marks (dot / orbiting flow / hatching tick / connected dash)
 *     for distant isolated dark (1) centers.
 *  7. Optional ECC Preservation Pass: keep hardest-to-fix splits/warps untouched within
 *     a safe percentage of each Reed-Solomon block's exact byte-error budget!
 *
 * Works in both Node.js (CommonJS) and Browser (window.WarpEngine).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./qr-engine.js'));
  } else {
    root.WarpEngine = factory(root.QREngine);
  }
})(typeof self !== 'undefined' ? self : this, function (QREngine) {
  'use strict';

  const DEFAULT_OPTIONS = {
    version: 5, // 37x37 (sweet spot for Rickroll URL + smooth drawing)
    eccLevel: 'M', // 'L' | 'M' | 'Q' | 'H' — V5-M gives 448 QArt free bits (~94% intact!)
    maskId: 'auto',
    useQArt: true,
    maxWarp: 0.42, // max displacement in module units
    pullRadius: 0.65, // max distance to bend stroke toward a dark cell center
    extendRadius: 1.55, // max distance for non-growth modes ('tendril' | 'arc')
    extensionStyle: 'growth', // 'growth' | 'tendril' | 'arc' | 'dot'
    whiteSafeRadius: 0.30, // clear radius around 0-cell center
    darkCoreRadius: 0.25, // minimum dark mark radius at 1-cell center
    splitGapRadius: 0.32, // clear gap radius when splitting a stroke across a 0-cell
    farDotStyle: 'flow', // 'dot' | 'tick' | 'flow' | 'dash'
    farDotRadius: 0.27, // far-field fallback dot/stroke radius
    preserveBudgetPct: 0, // 0..75 (% of per-block RS byte-error budget to keep original line intact)
    defaultStrokeWidth: 0.54,
    inkColor: '#16181d',
    bgColor: '#fcfbf7',
  };

  // ---------------- Geometry Helpers ----------------
  function distSq(ax, ay, bx, by) {
    const dx = ax - bx;
    const dy = ay - by;
    return dx * dx + dy * dy;
  }

  function pointToSegmentDist(px, py, ax, ay, bx, by) {
    const abx = bx - ax;
    const aby = by - ay;
    const lenSq = abx * abx + aby * aby;
    if (lenSq < 1e-10) {
      return { dist: Math.hypot(px - ax, py - ay), t: 0, cx: ax, cy: ay };
    }
    let t = ((px - ax) * abx + (py - ay) * aby) / lenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const cx = ax + abx * t;
    const cy = ay + aby * t;
    return { dist: Math.hypot(px - cx, py - cy), t, cx, cy };
  }

  function resamplePolyline(points, step = 0.16, fallbackWidth = 0.54) {
    if (!points || points.length === 0) return [];
    const getW = (pt) => (typeof pt.w === 'number' && isFinite(pt.w) ? pt.w : fallbackWidth);
    const getP = (pt) => (typeof pt.p === 'number' && isFinite(pt.p) ? pt.p : 0.5);
    if (points.length === 1) {
      return [{ x: points[0].x, y: points[0].y, w: getW(points[0]), p: getP(points[0]) }];
    }
    const out = [{ x: points[0].x, y: points[0].y, w: getW(points[0]), p: getP(points[0]) }];
    let acc = 0;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      const wa = getW(a);
      const wb = getW(b);
      const pa = getP(a);
      const pb = getP(b);
      const segLen = Math.hypot(b.x - a.x, b.y - a.y);
      if (segLen < 1e-6) continue;
      let pos = step - acc;
      while (pos <= segLen) {
        const t = pos / segLen;
        out.push({
          x: a.x + (b.x - a.x) * t,
          y: a.y + (b.y - a.y) * t,
          w: wa + (wb - wa) * t,
          p: pa + (pb - pa) * t,
        });
        pos += step;
      }
      acc = segLen - (pos - step);
    }
    const last = points[points.length - 1];
    const tail = out[out.length - 1];
    if (Math.hypot(last.x - tail.x, last.y - tail.y) > 1e-3) {
      out.push({ x: last.x, y: last.y, w: getW(last), p: getP(last) });
    }
    return out;
  }

  function strokePointWidth(s, pt) {
    return pt && typeof pt.w === 'number' && isFinite(pt.w) ? pt.w : s.width;
  }

  function closestPointOnStrokes(px, py, strokes) {
    let best = null;
    for (let sIdx = 0; sIdx < strokes.length; sIdx++) {
      const s = strokes[sIdx];
      const pts = s.points;
      if (pts.length === 1) {
        const d = Math.hypot(px - pts[0].x, py - pts[0].y);
        if (!best || d < best.dist) {
          best = {
            dist: d,
            x: pts[0].x,
            y: pts[0].y,
            sIdx,
            segIdx: 0,
            t: 0,
            width: strokePointWidth(s, pts[0]),
            color: s.color,
            depth: s.depth || 0,
          };
        }
        continue;
      }
      for (let i = 0; i < pts.length - 1; i++) {
        const res = pointToSegmentDist(px, py, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y);
        if (!best || res.dist < best.dist) {
          const wa = strokePointWidth(s, pts[i]);
          const wb = strokePointWidth(s, pts[i + 1]);
          best = {
            dist: res.dist,
            x: res.cx,
            y: res.cy,
            sIdx,
            segIdx: i,
            t: res.t,
            width: wa + (wb - wa) * res.t,
            color: s.color,
            depth: s.depth || 0,
          };
        }
      }
    }
    return best;
  }

  function minDistToStrokes(px, py, strokes) {
    let best = Infinity;
    for (let sIdx = 0; sIdx < strokes.length; sIdx++) {
      const s = strokes[sIdx];
      const pts = s.points;
      if (pts.length === 1) {
        const d = Math.hypot(px - pts[0].x, py - pts[0].y) - strokePointWidth(s, pts[0]) * 0.5;
        if (d < best) best = d;
        continue;
      }
      for (let i = 0; i < pts.length - 1; i++) {
        const res = pointToSegmentDist(px, py, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y);
        const wa = strokePointWidth(s, pts[i]);
        const wb = strokePointWidth(s, pts[i + 1]);
        const hw = (wa + (wb - wa) * res.t) * 0.5;
        const d = res.dist - hw;
        if (d < best) best = d;
      }
    }
    return best;
  }

  /**
   * Compute exact structural clearance mask for finder, separator, timing, align, format, dark module.
   */
  function isProtectedCell(roleVal) {
    return (
      roleVal === QREngine.ROLE_FINDER ||
      roleVal === QREngine.ROLE_SEPARATOR ||
      roleVal === QREngine.ROLE_TIMING ||
      roleVal === QREngine.ROLE_ALIGN ||
      roleVal === QREngine.ROLE_FORMAT ||
      roleVal === QREngine.ROLE_DARK
    );
  }

  function isDataCell(roleVal) {
    return roleVal === QREngine.ROLE_DATA || roleVal === QREngine.ROLE_REMAINDER;
  }

  /**
   * Sample a quadratic Bezier curve into small polyline segments for collision checking.
   */
  function sampleQuadBezier(x0, y0, cx, cy, x1, y1, steps = 8) {
    const pts = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const mt = 1 - t;
      pts.push({
        x: mt * mt * x0 + 2 * mt * t * cx + t * t * x1,
        y: mt * mt * y0 + 2 * mt * t * cy + t * t * y1,
      });
    }
    return pts;
  }

  /**
   * Check whether a polyline path keeps safe clearance from all WHITE (0) centers
   * and ALL protected structural cells.
   */
  function isPathClear(pts, strokeHalfWidth, qr, whiteSafeRadius, targetCell) {
    const { size, matrix, role } = qr;
    const minNeeded = whiteSafeRadius + strokeHalfWidth - 0.04;
    for (let i = 0; i < pts.length - 1; i++) {
      const ax = pts[i].x;
      const ay = pts[i].y;
      const bx = pts[i + 1].x;
      const by = pts[i + 1].y;
      const rMin = Math.max(0, Math.floor(Math.min(ay, by) - 1.2));
      const rMax = Math.min(size - 1, Math.ceil(Math.max(ay, by) + 1.2));
      const cMin = Math.max(0, Math.floor(Math.min(ax, bx) - 1.2));
      const cMax = Math.min(size - 1, Math.ceil(Math.max(ax, bx) + 1.2));
      for (let r = rMin; r <= rMax; r++) {
        for (let c = cMin; c <= cMax; c++) {
          if (targetCell && r === targetCell.r && c === targetCell.c) continue;
          const isProt = isProtectedCell(role[r][c]);
          const isWhite = matrix[r][c] === 0;
          if (!isWhite && !isProt) continue;
          const res = pointToSegmentDist(c + 0.5, r + 0.5, ax, ay, bx, by);
          const clearReq = isProt ? 0.55 + strokeHalfWidth : minNeeded;
          if (res.dist < clearReq) return false;
        }
      }
    }
    return true;
  }

  /**
   * 8-neighborhood A* pathfinder on a 0.5-module sub-grid.
   * Finds an organic obstacle-avoiding vine path between two points that never
   * touches WHITE (0) cell centers or protected structural zones.
   */
  function findVinePath(startX, startY, goalX, goalY, qr, whiteSafeRadius, vineHalfWidth, targetCell) {
    const { size, matrix, role } = qr;
    const step = 0.5;
    const gw = size * 2 + 1;
    const gh = size * 2 + 1;
    const toG = (v) => Math.max(0, Math.min(gw - 1, Math.round(v * 2)));
    const sx = toG(startX);
    const sy = toG(startY);
    const gx = toG(goalX);
    const gy = toG(goalY);
    if (sx === gx && sy === gy) return null;

    const minWhiteClear = whiteSafeRadius + vineHalfWidth - 0.04;
    const minProtClear = 0.52 + vineHalfWidth * 0.5;

    function isNodeSafe(ix, iy) {
      if (ix === sx && iy === sy) return true;
      if (ix === gx && iy === gy) return true;
      const x = ix * step;
      const y = iy * step;
      if (x < 0.25 || x > size - 0.25 || y < 0.25 || y > size - 0.25) return false;
      const rMin = Math.max(0, Math.floor(y - 1.1));
      const rMax = Math.min(size - 1, Math.ceil(y + 1.1));
      const cMin = Math.max(0, Math.floor(x - 1.1));
      const cMax = Math.min(size - 1, Math.ceil(x + 1.1));
      for (let r = rMin; r <= rMax; r++) {
        for (let c = cMin; c <= cMax; c++) {
          if (targetCell && r === targetCell.r && c === targetCell.c) continue;
          const isProt = isProtectedCell(role[r][c]);
          const isWhite = matrix[r][c] === 0;
          if (!isWhite && !isProt) continue;
          const d = Math.hypot(x - (c + 0.5), y - (r + 0.5));
          if (d < (isProt ? minProtClear : minWhiteClear)) return false;
        }
      }
      return true;
    }

    // Simple fallback clearance check if strict clearance blocks start/goal neighborhoods
    function isEdgeSafe(ix0, iy0, ix1, iy1, relax) {
      const ax = ix0 * step;
      const ay = iy0 * step;
      const bx = ix1 * step;
      const by = iy1 * step;
      const mx = (ax + bx) * 0.5;
      const my = (ay + by) * 0.5;
      const rMin = Math.max(0, Math.floor(my - 1.2));
      const rMax = Math.min(size - 1, Math.ceil(my + 1.2));
      const cMin = Math.max(0, Math.floor(mx - 1.2));
      const cMax = Math.min(size - 1, Math.ceil(mx + 1.2));
      const wClear = Math.max(0.24, minWhiteClear - relax);
      const pClear = Math.max(0.46, minProtClear - relax * 0.5);
      for (let r = rMin; r <= rMax; r++) {
        for (let c = cMin; c <= cMax; c++) {
          if (targetCell && r === targetCell.r && c === targetCell.c) continue;
          const isProt = isProtectedCell(role[r][c]);
          const isWhite = matrix[r][c] === 0;
          if (!isWhite && !isProt) continue;
          const res = pointToSegmentDist(c + 0.5, r + 0.5, ax, ay, bx, by);
          if (res.dist < (isProt ? pClear : wClear)) return false;
        }
      }
      return true;
    }

    const dirs = [
      [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
      [1, 1, 1.414], [1, -1, 1.414], [-1, 1, 1.414], [-1, -1, 1.414],
    ];

    for (const relax of [0, 0.06, 0.12]) {
      const total = gw * gh;
      const gScore = new Float32Array(total);
      gScore.fill(1e9);
      const cameFrom = new Int32Array(total);
      cameFrom.fill(-1);
      const closed = new Uint8Array(total);
      const open = [];
      const key = (ix, iy) => iy * gw + ix;
      const startK = key(sx, sy);
      const goalK = key(gx, gy);
      gScore[startK] = 0;
      open.push({ ix: sx, iy: sy, f: Math.hypot(gx - sx, gy - sy) });

      let found = false;
      let iters = 0;
      while (open.length > 0 && iters++ < 2200) {
        let bestIdx = 0;
        for (let i = 1; i < open.length; i++) {
          if (open[i].f < open[bestIdx].f) bestIdx = i;
        }
        const cur = open.splice(bestIdx, 1)[0];
        const ck = key(cur.ix, cur.iy);
        if (ck === goalK) {
          found = true;
          break;
        }
        if (closed[ck]) continue;
        closed[ck] = 1;

        for (let d = 0; d < dirs.length; d++) {
          const nx = cur.ix + dirs[d][0];
          const ny = cur.iy + dirs[d][1];
          if (nx < 0 || nx >= gw || ny < 0 || ny >= gh) continue;
          const nk = key(nx, ny);
          if (closed[nk]) continue;
          if (!isEdgeSafe(cur.ix, cur.iy, nx, ny, relax)) continue;
          const tentative = gScore[ck] + dirs[d][2];
          if (tentative < gScore[nk]) {
            cameFrom[nk] = ck;
            gScore[nk] = tentative;
            // Subtle deterministic wobble bias gives more organic vine routing
            const wobble = ((nx * 17 + ny * 31) % 7) * 0.015;
            open.push({ ix: nx, iy: ny, f: tentative + Math.hypot(gx - nx, gy - ny) + wobble });
          }
        }
      }

      if (found) {
        const path = [];
        let ck = goalK;
        while (ck !== -1) {
          const iy = Math.floor(ck / gw);
          const ix = ck % gw;
          path.push({ x: ix * step, y: iy * step });
          ck = cameFrom[ck];
        }
        path.reverse();
        if (path.length >= 2) {
          path[0] = { x: startX, y: startY };
          path[path.length - 1] = { x: goalX, y: goalY };
          return smoothVinePath(path);
        }
      }
    }
    return null;
  }

  function smoothVinePath(pts) {
    if (pts.length <= 2) return pts;
    // Chaikin corner-cutting pass for soft, rounded organic curves
    let cur = pts.map((p) => ({ x: p.x, y: p.y }));
    const chaikin = [{ x: cur[0].x, y: cur[0].y }];
    for (let i = 0; i < cur.length - 1; i++) {
      const a = cur[i];
      const b = cur[i + 1];
      chaikin.push({ x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25 });
      chaikin.push({ x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 });
    }
    chaikin.push({ x: cur[cur.length - 1].x, y: cur[cur.length - 1].y });
    cur = chaikin;
    for (let iter = 0; iter < 3; iter++) {
      for (let i = 1; i < cur.length - 1; i++) {
        cur[i] = {
          x: cur[i].x * 0.5 + (cur[i - 1].x + cur[i + 1].x) * 0.25,
          y: cur[i].y * 0.5 + (cur[i - 1].y + cur[i + 1].y) * 0.25,
        };
      }
    }
    return cur;
  }

  /**
   * Split a polyline wherever it enters any cutout circle { cx, cy, r }.
   * Also clips against protected structural zones so finder patterns stay razor sharp!
   */
  function splitPolylineByCircles(points, circles, protectedBounds) {
    if (points.length < 2) return [];
    const subPaths = [];
    let current = [];

    // Densify segments slightly so circular gaps look crisp & accurate
    const dense = [];
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i];
      const b = points[i + 1];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      const steps = Math.max(1, Math.ceil(len / 0.06));
      for (let k = 0; k < steps; k++) {
        const t = k / steps;
        dense.push({
          x: a.x + (b.x - a.x) * t,
          y: a.y + (b.y - a.y) * t,
          w: typeof a.w === 'number' && typeof b.w === 'number' ? a.w + (b.w - a.w) * t : a.w,
          p: typeof a.p === 'number' && typeof b.p === 'number' ? a.p + (b.p - a.p) * t : a.p,
        });
      }
    }
    dense.push(points[points.length - 1]);

    // Build spatial hash for cutout circles (key = floor(cx), floor(cy))
    const size = protectedBounds.size;
    const role = protectedBounds.role;
    const circleGrid = new Map();
    for (let i = 0; i < circles.length; i++) {
      const cr = circles[i];
      const key = Math.floor(cr.cy) * 100 + Math.floor(cr.cx);
      if (!circleGrid.has(key)) circleGrid.set(key, []);
      circleGrid.get(key).push(cr);
    }

    function isCut(p) {
      // Clip outside QR bounds
      if (p.x < 0.05 || p.x > size - 0.05 || p.y < 0.05 || p.y > size - 0.05) return true;
      const rr = Math.floor(p.y);
      const cc = Math.floor(p.x);
      if (rr >= 0 && rr < size && cc >= 0 && cc < size) {
        if (isProtectedCell(role[rr][cc])) return true;
      }
      // Check nearby cutout circles (3x3 cell neighborhood)
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const list = circleGrid.get((rr + dr) * 100 + (cc + dc));
          if (!list) continue;
          for (let j = 0; j < list.length; j++) {
            const cr = list[j];
            if (distSq(p.x, p.y, cr.cx, cr.cy) < cr.r * cr.r) return true;
          }
        }
      }
      return false;
    }

    for (let i = 0; i < dense.length; i++) {
      const p = dense[i];
      if (!isCut(p)) {
        current.push(p);
      } else {
        if (current.length >= 2) subPaths.push(current);
        current = [];
      }
    }
    if (current.length >= 2) subPaths.push(current);

    // Simplify collinear-ish dense points slightly to keep SVG compact (preserve pressure variation)
    return subPaths.map((sp) => simplifyPath(sp, 0.015));
  }

  function simplifyPath(pts, tol = 0.015) {
    if (pts.length <= 2) return pts;
    const out = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      const prev = out[out.length - 1];
      const cur = pts[i];
      const next = pts[i + 1];
      const res = pointToSegmentDist(cur.x, cur.y, prev.x, prev.y, next.x, next.y);
      const dw = typeof cur.w === 'number' && typeof prev.w === 'number' ? Math.abs(cur.w - prev.w) : 0;
      if (res.dist > tol || dw > 0.03 || distSq(cur.x, cur.y, prev.x, prev.y) > 0.25) {
        out.push(cur);
      }
    }
    out.push(pts[pts.length - 1]);
    return out;
  }

  /**
   * Main Solver: Convert user strokes into a minimally-distorted, scannable QR artwork!
   */
  function solve(rawStrokes, url, userOptions = {}) {
    const opts = Object.assign({}, DEFAULT_OPTIONS, userOptions);
    const spec = QREngine.VERSION_SPECS[opts.version];
    if (!spec) throw new Error('Unsupported version: ' + opts.version);
    const size = spec.size;

    // Normalize & filter strokes (preserve optional per-point width w and pressure p)
    const inputStrokes = (rawStrokes || [])
      .filter((s) => s && s.points && s.points.length >= 1)
      .map((s) => {
        const sw = s.width || opts.defaultStrokeWidth;
        return {
          points: s.points.map((p) => {
            const pt = { x: p.x, y: p.y };
            if (typeof p.w === 'number' && isFinite(p.w)) pt.w = p.w;
            if (typeof p.p === 'number' && isFinite(p.p)) pt.p = p.p;
            return pt;
          }),
          width: sw,
          color: s.color || opts.inkColor,
        };
      });

    // Step 1: Build targetGrid & weightGrid from user strokes
    const targetGrid = Array.from({ length: size }, () => new Uint8Array(size));
    const weightGrid = Array.from({ length: size }, () => new Float32Array(size));
    const origCovered = Array.from({ length: size }, () => new Uint8Array(size));

    let centroidX = size / 2;
    let centroidY = size / 2;
    let ptCount = 0;
    let sumX = 0;
    let sumY = 0;
    for (const s of inputStrokes) {
      for (const p of s.points) {
        sumX += p.x;
        sumY += p.y;
        ptCount++;
      }
    }
    if (ptCount > 0) {
      centroidX = sumX / ptCount;
      centroidY = sumY / ptCount;
    }

    const strokeCount = inputStrokes.length;
    if (strokeCount > 0) {
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          const cx = c + 0.5;
          const cy = r + 0.5;
          const d = minDistToStrokes(cx, cy, inputStrokes);
          if (d <= 0.14) {
            targetGrid[r][c] = 1;
            weightGrid[r][c] = 140;
            if (d <= 0.0) origCovered[r][c] = 1;
          } else if (d <= 0.9) {
            targetGrid[r][c] = 0;
            weightGrid[r][c] = 85;
          } else if (d <= 2.2) {
            targetGrid[r][c] = 0;
            weightGrid[r][c] = 32;
          } else {
            targetGrid[r][c] = 0;
            weightGrid[r][c] = 6;
          }
        }
      }
    }

    // Step 2: Generate QR matrix with GF(2) QArt solver
    const qr = QREngine.generate(url, {
      version: opts.version,
      eccLevel: opts.eccLevel,
      maskId: opts.maskId,
      useQArt: opts.useQArt,
      targetGrid: strokeCount > 0 ? targetGrid : null,
      weightGrid: strokeCount > 0 ? weightGrid : null,
    });

    // Baseline (non-QArt, same mask) for comparing which bits QArt actually saved!
    const baselineQR = QREngine.generate(url, {
      version: opts.version,
      eccLevel: opts.eccLevel,
      maskId: qr.maskId,
      useQArt: false,
    });

    // Track per-cell status for Keypoint Inspector!
    // statuses: 'structural' | 'match' | 'qart_match' | 'warped' | 'split' | 'extended' | 'fallback' | 'ecc_preserved'
    const cellStatus = Array.from({ length: size }, (_, r) =>
      Array.from({ length: size }, (_, c) => {
        const isData = isDataCell(qr.role[r][c]);
        return {
          r,
          c,
          cx: c + 0.5,
          cy: r + 0.5,
          bit: qr.matrix[r][c],
          role: qr.role[r][c],
          isData,
          qartFlipped: isData && baselineQR.matrix[r][c] !== qr.matrix[r][c],
          qartCrafted: qr.qartCrafted[r][c] === 1,
          origCovered: origCovered[r][c] === 1,
          status: isData ? 'match' : 'structural',
          warpDist: 0,
          note: '',
        };
      })
    );

    // Step 3: Resample strokes for smooth minimal warping
    const warpedStrokes = inputStrokes.map((s) => ({
      width: s.width,
      color: s.color,
      points: resamplePolyline(s.points, 0.16, s.width).map((p) => ({
        x: p.x,
        y: p.y,
        w: p.w,
        p: p.p,
        origX: p.x,
        origY: p.y,
        displaced: false,
      })),
    }));

    const maxWarp = Math.max(0, opts.maxWarp);
    const pullRadius = Math.max(0, opts.pullRadius);

    // Helper: push/pull vertex smoothly with neighbor falloff
    function applySmoothDelta(stroke, vIdx, dx, dy, spread = 3) {
      const pts = stroke.points;
      const n = pts.length;
      for (let off = -spread; off <= spread; off++) {
        const idx = vIdx + off;
        if (idx < 0 || idx >= n) continue;
        const w = Math.exp(-(off * off) / (spread * 0.85));
        const p = pts[idx];
        const nx = p.x + dx * w;
        const ny = p.y + dy * w;
        const odx = nx - p.origX;
        const ody = ny - p.origY;
        const od = Math.hypot(odx, ody);
        if (od > maxWarp && od > 1e-6) {
          p.x = p.origX + (odx / od) * maxWarp;
          p.y = p.origY + (ody / od) * maxWarp;
        } else {
          p.x = nx;
          p.y = ny;
        }
        if (Math.hypot(p.x - p.origX, p.y - p.origY) > 0.04) {
          p.displaced = true;
        }
      }
    }

    // Step 3a: Iterative local warp (attraction to nearby DARK + repulsion from WHITE)
    const warpIters = maxWarp > 0.01 && warpedStrokes.length > 0 ? 7 : 0;
    const warpedDarkCells = new Set();
    const warpedWhiteCells = new Set();

    for (let iter = 0; iter < warpIters; iter++) {
      // Pull nearby stroke gently toward uncovered DARK (1) cell centers
      if (iter < 4 && pullRadius > 0.05) {
        for (let r = 0; r < size; r++) {
          for (let c = 0; c < size; c++) {
            if (!isDataCell(qr.role[r][c]) || qr.matrix[r][c] !== 1) continue;
            const cx = c + 0.5;
            const cy = r + 0.5;
            let best = null;
            for (let sIdx = 0; sIdx < warpedStrokes.length; sIdx++) {
              const s = warpedStrokes[sIdx];
              const pts = s.points;
              for (let i = 0; i < pts.length; i++) {
                const p = pts[i];
                const d = Math.hypot(cx - p.x, cy - p.y);
                if (d < s.width * 0.5 - 0.02) {
                  best = null; // Already covered!
                  sIdx = warpedStrokes.length;
                  break;
                }
                if (d <= pullRadius + s.width * 0.5 && (!best || d < best.d)) {
                  best = { sIdx, i, d, p };
                }
              }
            }
            if (best) {
              const s = warpedStrokes[best.sIdx];
              const dx = cx - best.p.x;
              const dy = cy - best.p.y;
              const needed = Math.max(0, best.d - s.width * 0.25);
              if (needed > 0.01 && best.d > 1e-5) {
                const ux = dx / best.d;
                const uy = dy / best.d;
                const step = needed * 0.62;
                const testX = best.p.x + ux * step;
                const testY = best.p.y + uy * step;
                if (Math.hypot(testX - best.p.origX, testY - best.p.origY) <= maxWarp + 0.02) {
                  applySmoothDelta(s, best.i, ux * step, uy * step, 3);
                  warpedDarkCells.add(r * 100 + c);
                }
              }
            }
          }
        }
      }

      // Push vertices gently away from WHITE (0) cell centers (only if within maxWarp!)
      for (let sIdx = 0; sIdx < warpedStrokes.length; sIdx++) {
        const s = warpedStrokes[sIdx];
        const pts = s.points;
        const hw = s.width * 0.5;
        for (let i = 0; i < pts.length; i++) {
          const p = pts[i];
          const rMin = Math.max(0, Math.floor(p.y - 1));
          const rMax = Math.min(size - 1, Math.ceil(p.y + 1));
          const cMin = Math.max(0, Math.floor(p.x - 1));
          const cMax = Math.min(size - 1, Math.ceil(p.x + 1));

          for (let r = rMin; r <= rMax; r++) {
            for (let c = cMin; c <= cMax; c++) {
              if (!isDataCell(qr.role[r][c]) || qr.matrix[r][c] !== 0) continue;
              const cx = c + 0.5;
              const cy = r + 0.5;
              const dx = p.x - cx;
              const dy = p.y - cy;
              const d = Math.hypot(dx, dy);
              const clearance = opts.whiteSafeRadius + hw;
              if (d < clearance) {
                // Only bend if we can escape within maxWarp (otherwise Phase 4 splits cleanly!)
                const pushAmt = clearance - d;
                const curOrigDist = Math.hypot(p.x - p.origX, p.y - p.origY);
                if (d < 0.06 || curOrigDist + pushAmt > maxWarp * 1.15) continue;
                let ux = dx / d;
                let uy = dy / d;
                // Slightly bias push direction toward nearest dark neighbor for natural flow
                let biasX = 0;
                let biasY = 0;
                for (let nr = Math.max(0, r - 1); nr <= Math.min(size - 1, r + 1); nr++) {
                  for (let nc = Math.max(0, c - 1); nc <= Math.min(size - 1, c + 1); nc++) {
                    if (nr === r && nc === c) continue;
                    if (qr.matrix[nr][nc] === 1 && isDataCell(qr.role[nr][nc])) {
                      const vx = nc + 0.5 - cx;
                      const vy = nr + 0.5 - cy;
                      if (vx * ux + vy * uy > 0) {
                        biasX += vx;
                        biasY += vy;
                      }
                    }
                  }
                }
                if (biasX !== 0 || biasY !== 0) {
                  const bl = Math.hypot(biasX, biasY);
                  ux = ux * 0.75 + (biasX / bl) * 0.25;
                  uy = uy * 0.75 + (biasY / bl) * 0.25;
                  const ul = Math.hypot(ux, uy);
                  ux /= ul;
                  uy /= ul;
                }
                applySmoothDelta(s, i, ux * pushAmt * 0.55, uy * pushAmt * 0.55, 2);
                warpedWhiteCells.add(r * 100 + c);
              }
            }
          }
        }
      }

      // Gentle elastic pull-back toward original user stroke shape for clean flow
      for (let sIdx = 0; sIdx < warpedStrokes.length; sIdx++) {
        const pts = warpedStrokes[sIdx].points;
        for (let i = 1; i < pts.length - 1; i++) {
          const p = pts[i];
          const avgX = (pts[i - 1].x + pts[i + 1].x) * 0.5;
          const avgY = (pts[i - 1].y + pts[i + 1].y) * 0.5;
          p.x = p.x * 0.8 + avgX * 0.14 + p.origX * 0.06;
          p.y = p.y * 0.8 + avgY * 0.14 + p.origY * 0.06;
        }
      }
    }

    // Measure actual average & max vertex displacement
    let totalDisp = 0;
    let maxDisp = 0;
    let totalVerts = 0;
    let displacedVerts = 0;
    for (const s of warpedStrokes) {
      for (const p of s.points) {
        const d = Math.hypot(p.x - p.origX, p.y - p.origY);
        totalDisp += d;
        totalVerts++;
        if (d > maxDisp) maxDisp = d;
        if (d > 0.04) displacedVerts++;
      }
    }

    // Step 4: Identify WHITE (0) cells still hit by warped strokes -> SPLIT / CUTOUT
    const splitCandidates = [];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isDataCell(qr.role[r][c]) || qr.matrix[r][c] !== 0) continue;
        const cx = c + 0.5;
        const cy = r + 0.5;
        const d = minDistToStrokes(cx, cy, warpedStrokes);
        if (d < opts.whiteSafeRadius) {
          splitCandidates.push({
            r,
            c,
            cx,
            cy,
            penetration: opts.whiteSafeRadius - d,
            radius: opts.splitGapRadius,
          });
        }
      }
    }

    // Step 4b (Optional ECC Preservation): keep hardest splits intact if within budget!
    const preservedWhiteCells = new Set();
    if (opts.preserveBudgetPct > 0 && splitCandidates.length > 0) {
      // Rank by penetration descending (deepest cuts in hero lines get saved first!)
      const ranked = splitCandidates.slice().sort((a, b) => b.penetration - a.penetration);
      const moduleMap = QREngine.getModuleByteMap(qr);
      const byteUsed = qr.blockDefs.map((b) => new Uint8Array(b.data + b.ecc));
      const blockByteErrs = qr.blockDefs.map(() => 0);
      const budgetFactor = Math.min(0.75, opts.preserveBudgetPct / 100);

      for (const cand of ranked) {
        const info = moduleMap[cand.r][cand.c];
        if (!info) continue;
        const bIdx = info.blockIdx;
        const maxCorrectable = Math.floor(qr.blockDefs[bIdx].ecc / 2);
        const allowed = Math.floor(maxCorrectable * budgetFactor);
        const alreadyErrByte = byteUsed[bIdx][info.localByte] === 1;
        if (alreadyErrByte || blockByteErrs[bIdx] < allowed) {
          if (!alreadyErrByte) {
            byteUsed[bIdx][info.localByte] = 1;
            blockByteErrs[bIdx]++;
          }
          preservedWhiteCells.add(cand.r * 100 + cand.c);
        }
      }
    }

    const activeCutouts = [];
    for (const cand of splitCandidates) {
      const key = cand.r * 100 + cand.c;
      if (preservedWhiteCells.has(key)) {
        cellStatus[cand.r][cand.c].status = 'ecc_preserved';
        cellStatus[cand.r][cand.c].note = '以 ECC 容錯保留原畫不斷開';
      } else {
        activeCutouts.push({ cx: cand.cx, cy: cand.cy, r: cand.radius, row: cand.r, col: cand.c });
        cellStatus[cand.r][cand.c].status = 'split';
        cellStatus[cand.r][cand.c].note = '拆開避開白點';
      }
    }

    // Apply geometric split/clip to each warped stroke!
    const renderedStrokes = [];
    for (const s of warpedStrokes) {
      // For each stroke, enlarge cutout circles by stroke half-width for thin strokes
      // so the rendered stroke edge NEVER intrudes into splitGapRadius around white centers!
      const effectiveCircles = activeCutouts.map((cr) => ({
        cx: cr.cx,
        cy: cr.cy,
        r: Math.max(cr.r, cr.r + Math.min(s.width * 0.42, 0.14)),
      }));
      const subPaths = splitPolylineByCircles(s.points, effectiveCircles, { size, role: qr.role });
      for (const sp of subPaths) {
        renderedStrokes.push({
          points: sp,
          width: s.width,
          color: s.color,
        });
      }
    }

    // Also compute extra visual cutouts (for thick strokes or clean edge guarantee in Canvas/SVG)
    const hardMaskCutouts = activeCutouts.map((cr) => ({ cx: cr.cx, cy: cr.cy, r: cr.r }));

    // Step 5: Check which DARK (1) cells are ALREADY satisfied by renderedStrokes
    const uncoveredDark = [];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isDataCell(qr.role[r][c])) continue;
        const cs = cellStatus[r][c];
        if (qr.matrix[r][c] === 0) {
          if (cs.status === 'match') {
            if (warpedWhiteCells.has(r * 100 + c)) {
              cs.status = 'warped';
              cs.note = '微幅扭曲繞過白點';
            } else if (cs.qartCrafted || cs.qartFlipped) {
              cs.status = 'qart_match';
              cs.note = 'QArt 位元最佳化';
            }
          }
          continue;
        }
        const cx = c + 0.5;
        const cy = r + 0.5;
        const d = renderedStrokes.length > 0 ? minDistToStrokes(cx, cy, renderedStrokes) : Infinity;
        if (d <= -0.02 || (d <= 0.06 && cs.origCovered)) {
          // Covered nicely!
          if (warpedDarkCells.has(r * 100 + c) && !cs.origCovered) {
            cs.status = 'warped';
            cs.note = '微幅拉近觸及黑點';
          } else if (cs.qartCrafted || cs.qartFlipped) {
            cs.status = 'qart_match';
            cs.note = 'QArt 位元最佳化';
          } else {
            cs.status = 'match';
            cs.note = '原畫自然吻合';
          }
        } else {
          uncoveredDark.push({ r, c, cx, cy, dToStroke: d });
        }
      }
    }

    // Step 6: Smart Extension / Plant-Growth Branching from renderedStrokes -> DARK (1) cells
    const extensions = [];
    const fallbackDark = [];
    const isGrowthMode = opts.extensionStyle === 'growth';
    const extendRadius = opts.extensionStyle === 'dot' ? 0 : Math.max(0, opts.extendRadius);

    if (isGrowthMode) {
      // Seed branch pool with rendered user strokes (preserving each stroke's color!)
      const branchPool = renderedStrokes.map((s) => ({
        points: s.points,
        width: s.width,
        color: s.color || opts.inkColor,
        depth: 0,
      }));

      // If canvas is empty, seed subtly from finder-pattern inner corners so no isolated dots appear
      if (branchPool.length === 0) {
        branchPool.push(
          { points: [{ x: 6.5, y: 6.5, w: 0.30 }], width: 0.30, color: opts.inkColor, depth: 0 },
          { points: [{ x: size - 6.5, y: 6.5, w: 0.30 }], width: 0.30, color: opts.inkColor, depth: 0 },
          { points: [{ x: 6.5, y: size - 6.5, w: 0.30 }], width: 0.30, color: opts.inkColor, depth: 0 }
        );
      }

      // Helper: try direct curved Bezier vine from anchor to target cell
      function tryDirectVine(anchor, cell, extWidth, relax) {
        const { r, c, cx, cy } = cell;
        const mx = (anchor.x + cx) * 0.5;
        const my = (anchor.y + cy) * 0.5;
        const vx = cx - anchor.x;
        const vy = cy - anchor.y;
        const len = Math.hypot(vx, vy) || 1;
        const nx = -vy / len;
        const ny = vx / len;
        // Deterministic alternating bend direction for natural plant-like feel
        const sign = (r * 7 + c * 13) % 2 === 0 ? 1 : -1;
        const offsets = [0.22 * sign, -0.22 * sign, 0.45 * sign, -0.45 * sign, 0.08 * sign, 0, 0.72 * sign, -0.72 * sign];
        const safeR = Math.max(0.24, opts.whiteSafeRadius - relax);
        for (const off of offsets) {
          const ctrlX = mx + nx * off * Math.min(1.4, len * 0.8);
          const ctrlY = my + ny * off * Math.min(1.4, len * 0.8);
          const samples = sampleQuadBezier(anchor.x, anchor.y, ctrlX, ctrlY, cx, cy, Math.max(6, Math.min(14, Math.ceil(len * 4))));
          if (isPathClear(samples, extWidth * 0.42, qr, safeR, { r, c })) {
            return { x: ctrlX, y: ctrlY, samples, curveOffset: off };
          }
        }
        return null;
      }

      // Prim-like iterative growth: always sprout from the closest existing stroke/vine tip!
      let remaining = uncoveredDark.slice();
      const stuck = [];

      // Precompute closest anchor for each cell (updated incrementally when a branch is added)
      const bestAnchors = remaining.map((cell) => closestPointOnStrokes(cell.cx, cell.cy, branchPool));

      while (remaining.length > 0) {
        // Pick remaining cell closest to current living vine network
        let bestIdx = -1;
        let bestDist = Infinity;
        for (let i = 0; i < remaining.length; i++) {
          const a = bestAnchors[i];
          if (a && a.dist < bestDist) {
            bestDist = a.dist;
            bestIdx = i;
          }
        }
        if (bestIdx === -1) break;

        const cell = remaining[bestIdx];
        const anchor = bestAnchors[bestIdx];
        remaining.splice(bestIdx, 1);
        bestAnchors.splice(bestIdx, 1);

        const nextDepth = (anchor.depth || 0) + 1;
        // Thick, lush, rounded vine with zero pinhead node dot at the tip
        const extWidth = Math.max(0.32, Math.min(0.42, (anchor.width || 0.42) * 0.94));
        const vineColor = anchor.color || opts.inkColor;

        let addedBranch = null;
        // Try direct smooth Bezier curve (only for reasonably short hops so vines branch organically!)
        const directMax = 3.2;
        if (anchor.dist <= directMax) {
          const direct = tryDirectVine(anchor, cell, extWidth, 0.02);
          if (direct) {
            const extObj = {
              x0: anchor.x,
              y0: anchor.y,
              cx: direct.x,
              cy: direct.y,
              x1: cell.cx,
              y1: cell.cy,
              width: extWidth,
              capRadius: 0,
              color: vineColor,
              depth: nextDepth,
              r: cell.r,
              c: cell.c,
            };
            extensions.push(extObj);
            addedBranch = { points: direct.samples, width: extWidth, color: vineColor, depth: nextDepth };
            cellStatus[cell.r][cell.c].status = 'extended';
            cellStatus[cell.r][cell.c].note = `植物生長延伸 (深度 ${nextDepth})`;
          }
        }

        if (!addedBranch) {
          // Defer to Pass B (A* obstacle-avoiding vine routing!)
          stuck.push(cell);
          continue;
        }

        // Grow the vine network and incrementally update nearest anchor for remaining cells
        branchPool.push(addedBranch);
        const lastArr = [addedBranch];
        for (let i = 0; i < remaining.length; i++) {
          const alt = closestPointOnStrokes(remaining[i].cx, remaining[i].cy, lastArr);
          if (alt && (!bestAnchors[i] || alt.dist < bestAnchors[i].dist)) {
            bestAnchors[i] = alt;
          }
        }
      }

      // Pass B: Route blocked / distant cells via 8-neighborhood A* on 0.5-module sub-grid
      // Sort closest-to-network first so each routed vine can host subsequent nearby cells!
      for (let pass = 0; pass < 2 && stuck.length > 0; pass++) {
        stuck.sort((a, b) => {
          const da = closestPointOnStrokes(a.cx, a.cy, branchPool);
          const db = closestPointOnStrokes(b.cx, b.cy, branchPool);
          return (da ? da.dist : Infinity) - (db ? db.dist : Infinity);
        });
        const stillStuck = [];
        for (const cell of stuck) {
          const anchor = closestPointOnStrokes(cell.cx, cell.cy, branchPool);
          if (!anchor) {
            stillStuck.push(cell);
            continue;
          }
          const nextDepth = (anchor.depth || 0) + 1;
          const vineColor = anchor.color || opts.inkColor;
          const extWidth = Math.max(0.28, Math.min(0.38, (anchor.width || 0.36) * 0.94));

          // First re-check direct vine (now that new branches may have grown closer!)
          const direct = anchor.dist <= 2.6 ? tryDirectVine(anchor, cell, extWidth, 0.05) : null;
          if (direct) {
            extensions.push({
              x0: anchor.x,
              y0: anchor.y,
              cx: direct.x,
              cy: direct.y,
              x1: cell.cx,
              y1: cell.cy,
              width: extWidth,
              capRadius: 0,
              color: vineColor,
              depth: nextDepth,
              r: cell.r,
              c: cell.c,
            });
            branchPool.push({ points: direct.samples, width: extWidth, color: vineColor, depth: nextDepth });
            cellStatus[cell.r][cell.c].status = 'extended';
            cellStatus[cell.r][cell.c].note = `植物生長分枝 (深度 ${nextDepth})`;
            continue;
          }

          // A* graph pathfinding around white cell centers and protected structural zones
          const vinePath = findVinePath(
            anchor.x,
            anchor.y,
            cell.cx,
            cell.cy,
            qr,
            opts.whiteSafeRadius,
            extWidth * 0.45,
            { r: cell.r, c: cell.c }
          );

          if (vinePath && vinePath.length >= 2) {
            extensions.push({
              points: vinePath,
              x0: vinePath[0].x,
              y0: vinePath[0].y,
              x1: cell.cx,
              y1: cell.cy,
              width: extWidth,
              capRadius: 0,
              color: vineColor,
              depth: nextDepth,
              r: cell.r,
              c: cell.c,
            });
            branchPool.push({ points: vinePath, width: extWidth, color: vineColor, depth: nextDepth });
            cellStatus[cell.r][cell.c].status = 'extended';
            cellStatus[cell.r][cell.c].note = `繞障藤蔓生長 (深度 ${nextDepth})`;
          } else {
            // Last resort thin direct tendril on final pass so NO isolated dot appears
            if (pass === 1) {
              const mx = (anchor.x + cell.cx) * 0.5;
              const my = (anchor.y + cell.cy) * 0.5;
              const lastSamples = sampleQuadBezier(anchor.x, anchor.y, mx, my, cell.cx, cell.cy, 6);
              extensions.push({
                x0: anchor.x,
                y0: anchor.y,
                cx: mx,
                cy: my,
                x1: cell.cx,
                y1: cell.cy,
                width: 0.24,
                capRadius: 0,
                color: vineColor,
                depth: nextDepth,
                r: cell.r,
                c: cell.c,
              });
              branchPool.push({ points: lastSamples, width: 0.24, color: vineColor, depth: nextDepth });
              cellStatus[cell.r][cell.c].status = 'extended';
              cellStatus[cell.r][cell.c].note = '細絲連結補點';
            } else {
              stillStuck.push(cell);
            }
          }
        }
        stuck.length = 0;
        for (const cItem of stillStuck) stuck.push(cItem);
      }
    } else {
      // Legacy modes ('tendril' | 'arc' | 'dot')
      uncoveredDark.sort((a, b) => a.dToStroke - b.dToStroke);

      for (const cell of uncoveredDark) {
        const { r, c, cx, cy } = cell;
        if (renderedStrokes.length === 0 || extendRadius <= 0.1) {
          fallbackDark.push(cell);
          continue;
        }

        const cp = closestPointOnStrokes(cx, cy, renderedStrokes);
        if (!cp || cp.dist > extendRadius) {
          fallbackDark.push(cell);
          continue;
        }

        const isArc = opts.extensionStyle === 'arc';
        const extWidth = isArc
          ? Math.min(0.28, Math.max(0.20, cp.width * 0.48))
          : Math.min(0.32, Math.max(0.22, cp.width * 0.54));
        const mx = (cp.x + cx) * 0.5;
        const my = (cp.y + cy) * 0.5;
        const vx = cx - cp.x;
        const vy = cy - cp.y;
        const len = Math.hypot(vx, vy) || 1;
        const nx = -vy / len;
        const ny = vx / len;

        // 'arc' prefers smooth sweeping curves; 'tendril' prefers subtle organic curves
        const offsets = isArc
          ? [0.46, -0.46, 0.78, -0.78, 0.24, -0.24, 0]
          : [0.18, -0.18, 0, 0.42, -0.42, 0.72, -0.72];
        let chosenCtrl = null;
        for (const off of offsets) {
          const ctrlX = mx + nx * off * Math.min(1.2, len * 0.85);
          const ctrlY = my + ny * off * Math.min(1.2, len * 0.85);
          const samples = sampleQuadBezier(cp.x, cp.y, ctrlX, ctrlY, cx, cy, 8);
          if (isPathClear(samples, extWidth * 0.45, qr, opts.whiteSafeRadius, { r, c })) {
            chosenCtrl = { x: ctrlX, y: ctrlY, curveOffset: off };
            break;
          }
        }

        if (chosenCtrl) {
          extensions.push({
            x0: cp.x,
            y0: cp.y,
            cx: chosenCtrl.x,
            cy: chosenCtrl.y,
            x1: cx,
            y1: cy,
            width: extWidth,
            capRadius: Math.max(opts.darkCoreRadius, 0.25),
            color: cp.color || opts.inkColor,
            r,
            c,
          });
          cellStatus[r][c].status = 'extended';
          cellStatus[r][c].note =
            Math.abs(chosenCtrl.curveOffset) > 0.05 ? '弧線延伸避白點' : '短線延伸補黑點';
        } else {
          fallbackDark.push(cell);
        }
      }
    }

    // Step 7: Minimal Far-Field Marks for remaining isolated DARK (1) cells
    const fallbackMarks = [];
    const fallbackSet = new Set(fallbackDark.map((d) => d.r * 100 + d.c));
    const dashUsed = new Set();
    const markR = Math.max(0.18, opts.farDotRadius);

    for (const cell of fallbackDark) {
      const { r, c, cx, cy } = cell;
      cellStatus[r][c].status = 'fallback';
      cellStatus[r][c].note = '遠距微點/筆觸';

      const dx = cx - centroidX;
      const dy = cy - centroidY;
      const angleRadial = Math.atan2(dy, dx);

      if (opts.farDotStyle === 'dash') {
        // Connect horizontal pairs/triples of adjacent fallback dark cells cleanly
        const key = r * 100 + c;
        if (dashUsed.has(key)) continue;
        let runEnd = c;
        while (runEnd + 1 < size && fallbackSet.has(r * 100 + (runEnd + 1)) && runEnd - c < 3) {
          runEnd++;
        }
        if (runEnd > c) {
          for (let cc = c; cc <= runEnd; cc++) dashUsed.add(r * 100 + cc);
          fallbackMarks.push({
            type: 'pill',
            x0: c + 0.5,
            y0: cy,
            x1: runEnd + 0.5,
            y1: cy,
            r: markR,
            color: opts.inkColor,
          });
          continue;
        }
      }

      if (opts.farDotStyle === 'tick' || opts.farDotStyle === 'flow') {
        // Orbiting tangent angle around drawing centroid!
        const tangent = angleRadial + Math.PI / 2;
        const len = opts.farDotStyle === 'flow' ? Math.min(0.42, markR * 1.15) : Math.min(0.28, markR * 0.75);
        // Check endpoints stay safely clear of adjacent WHITE (0) cells
        const ex0 = cx - Math.cos(tangent) * len * 0.5;
        const ey0 = cy - Math.sin(tangent) * len * 0.5;
        const ex1 = cx + Math.cos(tangent) * len * 0.5;
        const ey1 = cy + Math.sin(tangent) * len * 0.5;
        const clear = isPathClear(
          [
            { x: ex0, y: ey0 },
            { x: ex1, y: ey1 },
          ],
          markR * 0.65,
          qr,
          opts.whiteSafeRadius * 0.88,
          { r, c }
        );
        if (clear) {
          fallbackMarks.push({
            type: 'pill',
            x0: ex0,
            y0: ey0,
            x1: ex1,
            y1: ey1,
            r: markR * 0.92,
            color: opts.inkColor,
          });
          continue;
        }
      }

      // Default clean dot centered at exact QR module keypoint
      fallbackMarks.push({
        type: 'dot',
        cx,
        cy,
        r: markR,
        color: opts.inkColor,
      });
    }

    // Step 8: Tally comprehensive algorithm stats!
    const counts = {
      structural: 0,
      match: 0,
      qart_match: 0,
      warped: 0,
      split: 0,
      extended: 0,
      fallback: 0,
      ecc_preserved: 0,
    };
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        counts[cellStatus[r][c].status]++;
      }
    }

    // Exact simulated matrix for RS error-budget report
    const simulatedMatrix = qr.matrix.map((row) => new Uint8Array(row));
    for (const key of preservedWhiteCells) {
      const rr = Math.floor(key / 100);
      const cc = key % 100;
      simulatedMatrix[rr][cc] = 1; // intentionally left ink over white cell
    }
    const rsBudget = QREngine.evaluateErrorBudget(qr, simulatedMatrix);

    // Original drawing preservation ratio (on cells originally covered by user ink!)
    let origDarkCells = 0;
    let origIntactCells = 0;
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const cs = cellStatus[r][c];
        if (!cs.isData || !cs.origCovered) continue;
        origDarkCells++;
        if (cs.status !== 'split') origIntactCells++;
      }
    }

    return {
      url,
      opts,
      size,
      quietZone: 4,
      qr,
      inputStrokes,
      warpedStrokes,
      renderedStrokes,
      hardMaskCutouts,
      extensions,
      fallbackMarks,
      cellStatus,
      centroid: { x: centroidX, y: centroidY },
      stats: {
        version: opts.version,
        eccLevel: opts.eccLevel,
        maskId: qr.maskId,
        qartFreeBits: qr.stats.freeBits,
        qartLockedBits: qr.stats.lockedBits,
        strokeMatchPct: qr.stats.strokeMatchPct,
        origIntactPct: origDarkCells > 0 ? Math.round((origIntactCells / origDarkCells) * 1000) / 10 : 100,
        origDarkCells,
        origIntactCells,
        avgWarpDist: totalVerts > 0 ? Math.round((totalDisp / totalVerts) * 1000) / 1000 : 0,
        maxWarpDist: Math.round(maxDisp * 1000) / 1000,
        displacedPct: totalVerts > 0 ? Math.round((displacedVerts / totalVerts) * 1000) / 10 : 0,
        counts,
        rsBudget,
      },
    };
  }

  // ---------------- Shared Canvas Renderer ----------------
  function drawStructural(ctx, qr, scale, qz, color, bgColor) {
    const size = qr.size;
    // Draw crisp white quiet zone & structural pads
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, (size + qz * 2) * scale, (size + qz * 2) * scale);

    ctx.fillStyle = color;
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const rv = qr.role[r][c];
        if (!isProtectedCell(rv)) continue;
        if (qr.matrix[r][c] === 1) {
          // Slight +0.3px overlap prevents subpixel white hairlines between adjacent finder squares
          const x = (c + qz) * scale;
          const y = (r + qz) * scale;
          ctx.fillRect(x, y, scale + 0.35, scale + 0.35);
        }
      }
    }
  }

  function renderToCanvas(ctx, result, canvasSize, viewOpts = {}) {
    const qz = result.quietZone;
    const totalMods = result.size + qz * 2;
    const scale = canvasSize / totalMods;
    const ink = viewOpts.inkColor || result.opts.inkColor;
    const bg = viewOpts.bgColor || result.opts.bgColor;
    const showGhost = !!viewOpts.showGhost;
    const showKeypoints = !!viewOpts.showKeypoints;
    const showGrid = !!viewOpts.showGrid;
    const binarized = !!viewOpts.binarized;

    ctx.save();
    // 1. Background + classic 1:1:3:1:1 finder patterns + timing + alignment + format
    ctx.fillStyle = binarized ? '#ffffff' : bg;
    ctx.fillRect(0, 0, canvasSize, canvasSize);

    if (showGrid && !binarized) {
      ctx.strokeStyle = 'rgba(22, 24, 29, 0.06)';
      ctx.lineWidth = 1;
      for (let i = 0; i <= result.size; i++) {
        const pos = (i + qz) * scale;
        ctx.beginPath();
        ctx.moveTo(pos, qz * scale);
        ctx.lineTo(pos, (result.size + qz) * scale);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(qz * scale, pos);
        ctx.lineTo((result.size + qz) * scale, pos);
        ctx.stroke();
      }
    }

    // Optional ghost of original untouched user drawing
    if (showGhost && !binarized && result.inputStrokes.length > 0) {
      ctx.save();
      ctx.strokeStyle = 'rgba(230, 81, 0, 0.25)';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const s of result.inputStrokes) {
        if (s.points.length < 2) continue;
        ctx.lineWidth = s.width * scale;
        ctx.beginPath();
        ctx.moveTo((s.points[0].x + qz) * scale, (s.points[0].y + qz) * scale);
        for (let i = 1; i < s.points.length; i++) {
          ctx.lineTo((s.points[i].x + qz) * scale, (s.points[i].y + qz) * scale);
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    const activeInk = binarized ? '#000000' : ink;
    const activeBg = binarized ? '#ffffff' : bg;

    // 2. Fallback far-field marks (drawn gently)
    ctx.fillStyle = activeInk;
    ctx.strokeStyle = activeInk;
    ctx.lineCap = 'round';
    for (const m of result.fallbackMarks) {
      if (m.type === 'dot') {
        ctx.beginPath();
        ctx.arc((m.cx + qz) * scale, (m.cy + qz) * scale, m.r * scale, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.lineWidth = m.r * 2 * scale;
        ctx.beginPath();
        ctx.moveTo((m.x0 + qz) * scale, (m.y0 + qz) * scale);
        ctx.lineTo((m.x1 + qz) * scale, (m.y1 + qz) * scale);
        ctx.stroke();
      }
    }

    // 3. Curved extensions / plant-growth vines from user lines -> dark centers
    const growthProgress =
      typeof viewOpts.growthProgress === 'number'
        ? Math.max(0, Math.min(1, viewOpts.growthProgress))
        : 1;
    const totalExts = result.extensions.length;
    const visibleFloat = growthProgress * totalExts;
    for (let eIdx = 0; eIdx < totalExts; eIdx++) {
      if (growthProgress < 1 && eIdx >= visibleFloat) break;
      const ext = result.extensions[eIdx];
      // Smooth per-branch grow-in fraction (0..1)
      const localT = growthProgress >= 1 ? 1 : Math.min(1, Math.max(0, (visibleFloat - eIdx) * 1.4));
      const extColor = binarized ? '#000000' : (ext.color || activeInk);
      ctx.strokeStyle = extColor;
      ctx.lineWidth = ext.width * scale;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      if (ext.points && ext.points.length >= 2) {
        if (localT >= 0.999) {
          ctx.moveTo((ext.points[0].x + qz) * scale, (ext.points[0].y + qz) * scale);
          for (let i = 1; i < ext.points.length; i++) {
            ctx.lineTo((ext.points[i].x + qz) * scale, (ext.points[i].y + qz) * scale);
          }
        } else {
          const maxSeg = localT * (ext.points.length - 1);
          const fullSegs = Math.floor(maxSeg);
          const frac = maxSeg - fullSegs;
          ctx.moveTo((ext.points[0].x + qz) * scale, (ext.points[0].y + qz) * scale);
          for (let i = 1; i <= fullSegs; i++) {
            ctx.lineTo((ext.points[i].x + qz) * scale, (ext.points[i].y + qz) * scale);
          }
          if (fullSegs < ext.points.length - 1) {
            const a = ext.points[fullSegs];
            const b = ext.points[fullSegs + 1];
            ctx.lineTo((a.x + (b.x - a.x) * frac + qz) * scale, (a.y + (b.y - a.y) * frac + qz) * scale);
          }
        }
      } else if (localT >= 0.999) {
        ctx.moveTo((ext.x0 + qz) * scale, (ext.y0 + qz) * scale);
        ctx.quadraticCurveTo(
          (ext.cx + qz) * scale,
          (ext.cy + qz) * scale,
          (ext.x1 + qz) * scale,
          (ext.y1 + qz) * scale
        );
      } else {
        // De Casteljau split for partial quadratic Bezier growth animation
        const ax = ext.x0 + (ext.cx - ext.x0) * localT;
        const ay = ext.y0 + (ext.cy - ext.y0) * localT;
        const bx = ext.cx + (ext.x1 - ext.cx) * localT;
        const by = ext.cy + (ext.y1 - ext.cy) * localT;
        const px = ax + (bx - ax) * localT;
        const py = ay + (by - ay) * localT;
        ctx.moveTo((ext.x0 + qz) * scale, (ext.y0 + qz) * scale);
        ctx.quadraticCurveTo((ax + qz) * scale, (ay + qz) * scale, (px + qz) * scale, (py + qz) * scale);
      }
      ctx.stroke();
      // Only draw separate endpoint dot cap when explicitly requested (legacy modes)
      if (ext.capRadius && ext.capRadius > 0.01 && localT >= 0.95) {
        ctx.fillStyle = extColor;
        ctx.beginPath();
        ctx.arc((ext.x1 + qz) * scale, (ext.y1 + qz) * scale, ext.capRadius * scale, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 4. Minimally warped & cleanly split user strokes (supports variable pressure width!)
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const s of result.renderedStrokes) {
      if (s.points.length < 2) continue;
      ctx.strokeStyle = binarized ? '#000000' : s.color || activeInk;
      const hasVarWidth = s.points.some((p) => typeof p.w === 'number' && Math.abs(p.w - s.width) > 0.025);
      if (!hasVarWidth) {
        ctx.lineWidth = s.width * scale;
        ctx.beginPath();
        ctx.moveTo((s.points[0].x + qz) * scale, (s.points[0].y + qz) * scale);
        for (let i = 1; i < s.points.length; i++) {
          ctx.lineTo((s.points[i].x + qz) * scale, (s.points[i].y + qz) * scale);
        }
        ctx.stroke();
      } else {
        for (let i = 0; i < s.points.length - 1; i++) {
          const a = s.points[i];
          const b = s.points[i + 1];
          const wa = typeof a.w === 'number' ? a.w : s.width;
          const wb = typeof b.w === 'number' ? b.w : s.width;
          ctx.lineWidth = ((wa + wb) * 0.5) * scale;
          ctx.beginPath();
          ctx.moveTo((a.x + qz) * scale, (a.y + qz) * scale);
          ctx.lineTo((b.x + qz) * scale, (b.y + qz) * scale);
          ctx.stroke();
        }
      }
    }

    // 5. Crisp white clearance holes at split white-cell centers (ensures thick brushes never bleed!)
    ctx.fillStyle = activeBg;
    for (const cr of result.hardMaskCutouts) {
      ctx.beginPath();
      ctx.arc((cr.cx + qz) * scale, (cr.cy + qz) * scale, cr.r * scale, 0, Math.PI * 2);
      ctx.fill();
    }

    // 6. Structural zones (clear separators + crisp classic finder/align/timing/format!)
    for (let r = 0; r < result.size; r++) {
      for (let c = 0; c < result.size; c++) {
        const rv = result.qr.role[r][c];
        if (!isProtectedCell(rv)) continue;
        const x = (c + qz) * scale;
        const y = (r + qz) * scale;
        if (result.qr.matrix[r][c] === 0) {
          ctx.fillStyle = activeBg;
          ctx.fillRect(x - 0.3, y - 0.3, scale + 0.6, scale + 0.6);
        }
      }
    }
    ctx.fillStyle = activeInk;
    for (let r = 0; r < result.size; r++) {
      for (let c = 0; c < result.size; c++) {
        const rv = result.qr.role[r][c];
        if (!isProtectedCell(rv)) continue;
        if (result.qr.matrix[r][c] === 1) {
          const x = (c + qz) * scale;
          const y = (r + qz) * scale;
          ctx.fillRect(x, y, scale + 0.35, scale + 0.35);
        }
      }
    }

    // 7. Keypoint Inspector Overlay (關鍵點檢視)
    if (showKeypoints && !binarized) {
      const palette = {
        match: 'rgba(16, 185, 129, 0.78)', // green: original matched
        qart_match: 'rgba(14, 165, 233, 0.85)', // sky blue: QArt bit crafted
        warped: 'rgba(245, 158, 11, 0.92)', // amber: minimally nudged/bent
        extended: 'rgba(168, 85, 247, 0.92)', // violet: extended tendril
        split: 'rgba(249, 115, 22, 0.95)', // orange: cleanly split
        fallback: 'rgba(100, 116, 139, 0.45)', // slate: distant fallback mark
        ecc_preserved: 'rgba(239, 68, 68, 0.95)', // red: kept untouched via ECC
      };
      const filter = viewOpts.keypointFilter || null;
      for (let r = 0; r < result.size; r++) {
        for (let c = 0; c < result.size; c++) {
          const cs = result.cellStatus[r][c];
          if (!cs.isData) continue;
          if (filter && !filter[cs.status]) continue;
          // Keep inspector clean: highlight active edits strongly, natural background subtly
          if (cs.status === 'match' && !cs.origCovered && !viewOpts.showAllMatches) continue;
          const isBgQart = cs.status === 'qart_match' && !cs.origCovered && !cs.qartFlipped;
          const px = (cs.cx + qz) * scale;
          const py = (cs.cy + qz) * scale;
          const rad = cs.status === 'fallback' || isBgQart ? scale * 0.13 : scale * 0.24;

          ctx.fillStyle = isBgQart ? 'rgba(14, 165, 233, 0.30)' : (palette[cs.status] || 'rgba(0,0,0,0.4)');
          ctx.beginPath();
          ctx.arc(px, py, rad, 0, Math.PI * 2);
          ctx.fill();

          if (cs.status === 'split' || cs.status === 'warped' || cs.status === 'extended' || cs.status === 'ecc_preserved') {
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = Math.max(1, scale * 0.08);
            ctx.stroke();
          }
        }
      }
    }

    ctx.restore();
  }

  // ---------------- Clean Vector SVG Exporter ----------------
  function renderToSVG(result, pixelSize = 1024, viewOpts = {}) {
    const qz = result.quietZone;
    const totalMods = result.size + qz * 2;
    const ink = viewOpts.inkColor || result.opts.inkColor;
    const bg = viewOpts.bgColor || result.opts.bgColor;
    const fmt = (n) => Math.round(n * 1000) / 1000;

    const lines = [];
    lines.push(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${pixelSize}" height="${pixelSize}" viewBox="0 0 ${totalMods} ${totalMods}">`
    );
    lines.push(`  <rect width="${totalMods}" height="${totalMods}" fill="${bg}" />`);

    // Far-field fallback marks
    lines.push(`  <g fill="${ink}" stroke="${ink}" stroke-linecap="round">`);
    for (const m of result.fallbackMarks) {
      if (m.type === 'dot') {
        lines.push(`    <circle cx="${fmt(m.cx + qz)}" cy="${fmt(m.cy + qz)}" r="${fmt(m.r)}" stroke="none" />`);
      } else {
        lines.push(
          `    <line x1="${fmt(m.x0 + qz)}" y1="${fmt(m.y0 + qz)}" x2="${fmt(m.x1 + qz)}" y2="${fmt(m.y1 + qz)}" stroke-width="${fmt(m.r * 2)}" />`
        );
      }
    }
    lines.push(`  </g>`);

    // Curved extensions / plant-growth vines
    if (result.extensions.length > 0) {
      lines.push(`  <g fill="none" stroke-linecap="round" stroke-linejoin="round">`);
      for (const ext of result.extensions) {
        const ec = ext.color || ink;
        if (ext.points && ext.points.length >= 2) {
          const d = ext.points
            .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${fmt(p.x + qz)} ${fmt(p.y + qz)}`)
            .join(' ');
          lines.push(`    <path d="${d}" stroke="${ec}" stroke-width="${fmt(ext.width)}" />`);
        } else {
          lines.push(
            `    <path d="M ${fmt(ext.x0 + qz)} ${fmt(ext.y0 + qz)} Q ${fmt(ext.cx + qz)} ${fmt(ext.cy + qz)} ${fmt(ext.x1 + qz)} ${fmt(ext.y1 + qz)}" stroke="${ec}" stroke-width="${fmt(ext.width)}" />`
          );
        }
        if (ext.capRadius && ext.capRadius > 0.01) {
          lines.push(
            `    <circle cx="${fmt(ext.x1 + qz)}" cy="${fmt(ext.y1 + qz)}" r="${fmt(ext.capRadius)}" fill="${ec}" stroke="none" />`
          );
        }
      }
      lines.push(`  </g>`);
    }

    // Rendered user strokes (masked cleanly at split points for thick brushes too!)
    if (result.hardMaskCutouts.length > 0) {
      lines.push(`  <defs><mask id="qr-splits">`);
      lines.push(`    <rect width="${totalMods}" height="${totalMods}" fill="white" />`);
      for (const cr of result.hardMaskCutouts) {
        lines.push(`    <circle cx="${fmt(cr.cx + qz)}" cy="${fmt(cr.cy + qz)}" r="${fmt(cr.r)}" fill="black" />`);
      }
      lines.push(`  </mask></defs>`);
    }
    const maskAttr = result.hardMaskCutouts.length > 0 ? ' mask="url(#qr-splits)"' : '';
    lines.push(`  <g fill="none" stroke-linecap="round" stroke-linejoin="round"${maskAttr}>`);
    for (const s of result.renderedStrokes) {
      if (s.points.length < 2) continue;
      const sc = s.color || ink;
      const hasVarWidth = s.points.some((p) => typeof p.w === 'number' && Math.abs(p.w - s.width) > 0.025);
      if (!hasVarWidth) {
        const d = s.points
          .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${fmt(p.x + qz)} ${fmt(p.y + qz)}`)
          .join(' ');
        lines.push(`    <path d="${d}" stroke="${sc}" stroke-width="${fmt(s.width)}" />`);
      } else {
        for (let i = 0; i < s.points.length - 1; i++) {
          const a = s.points[i];
          const b = s.points[i + 1];
          const wa = typeof a.w === 'number' ? a.w : s.width;
          const wb = typeof b.w === 'number' ? b.w : s.width;
          lines.push(
            `    <line x1="${fmt(a.x + qz)}" y1="${fmt(a.y + qz)}" x2="${fmt(b.x + qz)}" y2="${fmt(b.y + qz)}" stroke="${sc}" stroke-width="${fmt((wa + wb) * 0.5)}" />`
          );
        }
      }
    }
    lines.push(`  </g>`);

    // Structural patterns (white backing + crisp dark squares)
    lines.push(`  <g fill="${bg}">`);
    for (let r = 0; r < result.size; r++) {
      for (let c = 0; c < result.size; c++) {
        if (isProtectedCell(result.qr.role[r][c]) && result.qr.matrix[r][c] === 0) {
          lines.push(`    <rect x="${fmt(c + qz - 0.02)}" y="${fmt(r + qz - 0.02)}" width="1.04" height="1.04" />`);
        }
      }
    }
    lines.push(`  </g>`);
    lines.push(`  <g fill="${ink}">`);
    for (let r = 0; r < result.size; r++) {
      for (let c = 0; c < result.size; c++) {
        if (isProtectedCell(result.qr.role[r][c]) && result.qr.matrix[r][c] === 1) {
          lines.push(`    <rect x="${fmt(c + qz)}" y="${fmt(r + qz)}" width="1.02" height="1.02" />`);
        }
      }
    }
    lines.push(`  </g>`);
    lines.push(`</svg>`);
    return lines.join('\n');
  }

  return {
    DEFAULT_OPTIONS,
    solve,
    renderToCanvas,
    renderToSVG,
    isProtectedCell,
    isDataCell,
  };
});
