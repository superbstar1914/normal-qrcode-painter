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
    extendRadius: 1.55, // max distance to grow curved extension from stroke to dark cell
    extensionStyle: 'tendril', // 'tendril' | 'arc' | 'dot'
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

  function resamplePolyline(points, step = 0.16) {
    if (!points || points.length === 0) return [];
    if (points.length === 1) return [{ x: points[0].x, y: points[0].y }];
    const out = [{ x: points[0].x, y: points[0].y }];
    let acc = 0;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      const segLen = Math.hypot(b.x - a.x, b.y - a.y);
      if (segLen < 1e-6) continue;
      let pos = step - acc;
      while (pos <= segLen) {
        const t = pos / segLen;
        out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
        pos += step;
      }
      acc = segLen - (pos - step);
    }
    const last = points[points.length - 1];
    const tail = out[out.length - 1];
    if (Math.hypot(last.x - tail.x, last.y - tail.y) > 1e-3) {
      out.push({ x: last.x, y: last.y });
    }
    return out;
  }

  function closestPointOnStrokes(px, py, strokes) {
    let best = null;
    for (let sIdx = 0; sIdx < strokes.length; sIdx++) {
      const s = strokes[sIdx];
      const pts = s.points;
      if (pts.length === 1) {
        const d = Math.hypot(px - pts[0].x, py - pts[0].y);
        if (!best || d < best.dist) {
          best = { dist: d, x: pts[0].x, y: pts[0].y, sIdx, segIdx: 0, t: 0, width: s.width };
        }
        continue;
      }
      for (let i = 0; i < pts.length - 1; i++) {
        const res = pointToSegmentDist(px, py, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y);
        if (!best || res.dist < best.dist) {
          best = { dist: res.dist, x: res.cx, y: res.cy, sIdx, segIdx: i, t: res.t, width: s.width };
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
      const hw = s.width * 0.5;
      if (pts.length === 1) {
        const d = Math.hypot(px - pts[0].x, py - pts[0].y) - hw;
        if (d < best) best = d;
        continue;
      }
      for (let i = 0; i < pts.length - 1; i++) {
        const res = pointToSegmentDist(px, py, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y);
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
        dense.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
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

    // Simplify collinear-ish dense points slightly to keep SVG compact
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
      if (res.dist > tol || distSq(cur.x, cur.y, prev.x, prev.y) > 0.25) {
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

    // Normalize & filter strokes
    const inputStrokes = (rawStrokes || [])
      .filter((s) => s && s.points && s.points.length >= 1)
      .map((s) => ({
        points: s.points.map((p) => ({ x: p.x, y: p.y })),
        width: s.width || opts.defaultStrokeWidth,
        color: s.color || opts.inkColor,
      }));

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
      points: resamplePolyline(s.points, 0.16).map((p) => ({
        x: p.x,
        y: p.y,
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

    // Step 6: Smart Extension / Curved Tendrils from renderedStrokes -> nearby DARK (1) cells
    const extensions = [];
    const fallbackDark = [];
    const extendRadius = opts.extensionStyle === 'dot' ? 0 : Math.max(0, opts.extendRadius);

    // Sort closest first so extensions chain gracefully outward!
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
          color: opts.inkColor,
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

    // 3. Curved extensions / tendrils from user lines -> dark centers
    for (const ext of result.extensions) {
      ctx.strokeStyle = activeInk;
      ctx.lineWidth = ext.width * scale;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo((ext.x0 + qz) * scale, (ext.y0 + qz) * scale);
      ctx.quadraticCurveTo(
        (ext.cx + qz) * scale,
        (ext.cy + qz) * scale,
        (ext.x1 + qz) * scale,
        (ext.y1 + qz) * scale
      );
      ctx.stroke();
      // Small core dot cap guarantees scanner hits center cleanly
      ctx.fillStyle = activeInk;
      ctx.beginPath();
      ctx.arc((ext.x1 + qz) * scale, (ext.y1 + qz) * scale, ext.capRadius * scale, 0, Math.PI * 2);
      ctx.fill();
    }

    // 4. Minimally warped & cleanly split user strokes
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const s of result.renderedStrokes) {
      if (s.points.length < 2) continue;
      ctx.strokeStyle = binarized ? '#000000' : s.color || activeInk;
      ctx.lineWidth = s.width * scale;
      ctx.beginPath();
      ctx.moveTo((s.points[0].x + qz) * scale, (s.points[0].y + qz) * scale);
      for (let i = 1; i < s.points.length; i++) {
        ctx.lineTo((s.points[i].x + qz) * scale, (s.points[i].y + qz) * scale);
      }
      ctx.stroke();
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

    // Curved extensions
    if (result.extensions.length > 0) {
      lines.push(`  <g fill="none" stroke="${ink}" stroke-linecap="round">`);
      for (const ext of result.extensions) {
        lines.push(
          `    <path d="M ${fmt(ext.x0 + qz)} ${fmt(ext.y0 + qz)} Q ${fmt(ext.cx + qz)} ${fmt(ext.cy + qz)} ${fmt(ext.x1 + qz)} ${fmt(ext.y1 + qz)}" stroke-width="${fmt(ext.width)}" />`
        );
        lines.push(
          `    <circle cx="${fmt(ext.x1 + qz)}" cy="${fmt(ext.y1 + qz)}" r="${fmt(ext.capRadius)}" fill="${ink}" stroke="none" />`
        );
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
      const d = s.points
        .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${fmt(p.x + qz)} ${fmt(p.y + qz)}`)
        .join(' ');
      lines.push(`    <path d="${d}" stroke="${s.color || ink}" stroke-width="${fmt(s.width)}" />`);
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
