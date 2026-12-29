(function () {
  'use strict';

  const RICKROLL_URL = 'https://youtu.be/dQw4w9WgXcQ';

  // ---------------- Normalized Presets (0..1 space) ----------------
  const PRESETS = {
    heart: () => {
      const pts = [];
      for (let i = 0; i <= 64; i++) {
        const t = (i / 64) * Math.PI * 2;
        const hx = 16 * Math.pow(Math.sin(t), 3);
        const hy = -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t));
        pts.push({ x: 0.5 + hx * 0.0185, y: 0.52 + hy * 0.0185 });
      }
      return [{ width: 0.62, color: '#8b2635', points: pts }];
    },
    smiley: () => {
      const face = [];
      for (let i = 0; i <= 48; i++) {
        const a = (i / 48) * Math.PI * 2;
        face.push({ x: 0.5 + Math.cos(a) * 0.27, y: 0.5 + Math.sin(a) * 0.27 });
      }
      const smile = [];
      for (let i = 0; i <= 24; i++) {
        const a = Math.PI * 0.2 + (i / 24) * Math.PI * 0.6;
        smile.push({ x: 0.5 + Math.cos(a) * 0.15, y: 0.51 + Math.sin(a) * 0.13 });
      }
      return [
        { width: 0.58, color: '#1e4d3b', points: face },
        { width: 0.56, color: '#1e4d3b', points: smile },
        { width: 0.72, color: '#16181d', points: [{ x: 0.40, y: 0.41 }, { x: 0.40, y: 0.45 }] },
        { width: 0.72, color: '#16181d', points: [{ x: 0.60, y: 0.41 }, { x: 0.60, y: 0.45 }] },
      ];
    },
    star: () => {
      const pts = [];
      for (let i = 0; i <= 10; i++) {
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const r = i % 2 === 0 ? 0.30 : 0.125;
        pts.push({ x: 0.5 + Math.cos(a) * r, y: 0.52 + Math.sin(a) * r });
      }
      return [{ width: 0.58, color: '#0f3d6e', points: pts }];
    },
    spiral: () => {
      const pts = [];
      for (let i = 0; i <= 88; i++) {
        const t = i / 88;
        const a = t * Math.PI * 6;
        const r = 0.035 + t * 0.275;
        pts.push({ x: 0.5 + Math.cos(a) * r, y: 0.5 + Math.sin(a) * r });
      }
      return [{ width: 0.52, color: '#1e4d3b', points: pts }];
    },
    hi: () => [
      { width: 0.62, color: '#16181d', points: [{ x: 0.27, y: 0.32 }, { x: 0.27, y: 0.68 }] },
      { width: 0.62, color: '#16181d', points: [{ x: 0.45, y: 0.32 }, { x: 0.45, y: 0.68 }] },
      { width: 0.62, color: '#16181d', points: [{ x: 0.27, y: 0.50 }, { x: 0.45, y: 0.50 }] },
      { width: 0.62, color: '#8b2635', points: [{ x: 0.59, y: 0.32 }, { x: 0.73, y: 0.32 }] },
      { width: 0.62, color: '#8b2635', points: [{ x: 0.66, y: 0.32 }, { x: 0.66, y: 0.68 }] },
      { width: 0.62, color: '#8b2635', points: [{ x: 0.59, y: 0.68 }, { x: 0.73, y: 0.68 }] },
    ],
  };

  // ---------------- Application State ----------------
  const state = {
    url: RICKROLL_URL,
    // All strokes stored in normalized [0..1] coords so version changes scale seamlessly
    strokes: PRESETS.heart(),
    undoStack: [],
    redoStack: [],
    tool: 'draw', // 'draw' | 'erase'
    view: 'art', // 'art' | 'keypoints' | 'scanner'
    showGhost: false,
    showGrid: false,
    brushWidth: 0.56, // in QR module units
    brushColor: '#16181d', // per-stroke brush color (multi-color support)
    pressureEnabled: true, // stylus pressure + velocity simulation fallback for mouse
    isDirty: false, // true when canvas/settings changed and awaiting user confirmation
    opts: {
      version: 5,
      eccLevel: 'M',
      useQArt: true,
      maxWarp: 0.42,
      pullRadius: 0.65,
      extendRadius: 1.55,
      extensionStyle: 'growth', // plant-growth branching with no isolated dots
      farDotStyle: 'flow',
      farDotRadius: 0.27,
      splitGapRadius: 0.32,
      preserveBudgetPct: 20,
      inkColor: '#16181d',
      bgColor: '#fcfbf7',
    },
    kpFilter: {
      match: true,
      qart_match: true,
      warped: true,
      extended: true,
      split: true,
      ecc_preserved: true,
      fallback: true,
    },
    uploadedImage: null,
    imageMode: 'edge',
    imageThreshold: 125,
    imageScale: 100,
    result: null,
    isPointerDown: false,
    activeStroke: null,
    lastPointerTime: 0,
    lastPointerPressure: 0.5,
    lastDecodeText: null,
    decodeTimer: null,
  };

  // ---------------- DOM References ----------------
  const canvas = document.getElementById('qr-canvas');
  const ctx = canvas.getContext('2d');
  const canvasWrap = document.getElementById('canvas-wrap');
  const liveCursor = document.getElementById('live-cursor');
  const kpTooltip = document.getElementById('keypoint-tooltip');
  const draftBadge = document.getElementById('draft-badge');
  const btnConfirm = document.getElementById('btn-confirm-generate');
  const confirmBtnText = document.getElementById('confirm-btn-text');
  const settingsDrawer = document.getElementById('settings-drawer');
  const drawerBackdrop = document.getElementById('drawer-backdrop');
  const btnToggleSettings = document.getElementById('btn-toggle-settings');

  // Offscreen clean canvas used strictly for jsQR verification
  const verifyCanvas = document.createElement('canvas');
  verifyCanvas.width = 560;
  verifyCanvas.height = 560;
  const verifyCtx = verifyCanvas.getContext('2d', { willReadFrequently: true });

  const STATUS_LABELS = {
    match: '原畫自然吻合',
    qart_match: 'QArt 位元最佳化',
    warped: '微幅扭曲位移',
    extended: '植物生長延伸',
    split: '拆開避開白點',
    ecc_preserved: 'ECC 容錯保留',
    fallback: '遠距微點/筆觸',
    structural: '定位/結構保護區',
  };

  // ---------------- Color & Contrast Helpers ----------------
  function hexToRgb(hex) {
    const clean = (hex || '#000000').replace('#', '');
    if (clean.length !== 6) return [22, 24, 29];
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }

  function relLuminance(hex) {
    const [r, g, b] = hexToRgb(hex).map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function contrastRatio(hex1, hex2) {
    const l1 = relLuminance(hex1);
    const l2 = relLuminance(hex2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  function updateContrastWarning() {
    const warnEl = document.getElementById('contrast-warn');
    if (!warnEl) return;
    const minRatio = Math.min(
      contrastRatio(state.opts.inkColor, state.opts.bgColor),
      contrastRatio(state.brushColor, state.opts.bgColor)
    );
    warnEl.hidden = minRatio >= 3.2;
  }

  // ---------------- Pressure Helper ----------------
  function pressureToWidth(p) {
    const clamped = Math.max(0.08, Math.min(1, p));
    const w = state.brushWidth * (0.45 + clamped * 0.98);
    return Math.max(0.22, Math.min(1.38, w));
  }

  function computeStrokePressure(e, distNorm, dtMs) {
    if (!state.pressureEnabled) return 0.56;
    // Real stylus / Apple Pencil / tablet pen pressure
    if (e.pointerType === 'pen' || (typeof e.pressure === 'number' && e.pressure > 0 && e.pressure !== 0.5)) {
      const raw = typeof e.pressure === 'number' ? e.pressure : 0.5;
      const smoothed = state.lastPointerPressure * 0.35 + raw * 0.65;
      state.lastPointerPressure = smoothed;
      return smoothed;
    }
    // Velocity-simulated pressure for mouse / touchpads (slower = thicker, faster = thinner)
    const speed = dtMs > 0 ? distNorm / (dtMs / 1000) : 0; // norm units per second
    const target = Math.max(0.22, Math.min(0.92, 0.88 - speed * 0.58));
    const smoothed = state.lastPointerPressure * 0.72 + target * 0.28;
    state.lastPointerPressure = smoothed;
    return smoothed;
  }

  // ---------------- History Helpers ----------------
  function cloneStrokes(arr) {
    return arr.map((s) => ({
      width: s.width,
      color: s.color,
      fromImage: !!s.fromImage,
      points: s.points.map((p) => {
        const out = { x: p.x, y: p.y };
        if (typeof p.w === 'number') out.w = p.w;
        if (typeof p.p === 'number') out.p = p.p;
        return out;
      }),
    }));
  }

  function pushHistory() {
    state.undoStack.push(cloneStrokes(state.strokes));
    if (state.undoStack.length > 40) state.undoStack.shift();
    state.redoStack = [];
    updateHistoryButtons();
  }

  function updateHistoryButtons() {
    document.getElementById('btn-undo').disabled = state.undoStack.length === 0;
    document.getElementById('btn-redo').disabled = state.redoStack.length === 0;
  }

  let growthAnimId = null;
  let growthProgress = 1;

  function stopGrowthAnimation() {
    if (growthAnimId !== null) {
      cancelAnimationFrame(growthAnimId);
      growthAnimId = null;
    }
    growthProgress = 1;
  }

  function startGrowthAnimation() {
    stopGrowthAnimation();
    if (!state.result || !state.result.extensions || state.result.extensions.length === 0) {
      growthProgress = 1;
      renderDisplay();
      return;
    }
    const duration = 1150;
    const start = performance.now();
    growthProgress = 0;

    function tick(now) {
      if (state.isDirty || !state.result) {
        growthAnimId = null;
        return;
      }
      const rawT = Math.min(1, (now - start) / duration);
      // Soft ease-in-out cubic so sprouts emerge gently then settle naturally
      growthProgress = rawT < 0.5
        ? 4 * rawT * rawT * rawT
        : 1 - Math.pow(-2 * rawT + 2, 3) / 2;
      renderDisplay();
      if (rawT < 1) {
        growthAnimId = requestAnimationFrame(tick);
      } else {
        growthAnimId = null;
        growthProgress = 1;
        renderDisplay();
      }
    }
    growthAnimId = requestAnimationFrame(tick);
  }

  // ---------------- Dirty / Confirm State ----------------
  function markDirty() {
    stopGrowthAnimation();
    state.isDirty = true;
    btnConfirm.classList.add('is-dirty');
    confirmBtnText.textContent = '確認生成 QR';
    draftBadge.hidden = false;
    const pill = document.getElementById('decode-status');
    const textEl = document.getElementById('decode-status-text');
    pill.classList.remove('status-ok', 'status-fail');
    pill.classList.add('status-checking');
    textEl.textContent = '畫布已修改，按下「確認生成」計算';
    renderDraft();
  }

  function markClean() {
    state.isDirty = false;
    btnConfirm.classList.remove('is-dirty');
    confirmBtnText.textContent = '已生成 · 重算';
    draftBadge.hidden = true;
  }

  // ---------------- Draft Canvas Renderer (fast, no QR solving!) ----------------
  function drawStrokeList(targetCtx, list, size, qz, scale, fallbackColor) {
    targetCtx.lineCap = 'round';
    targetCtx.lineJoin = 'round';
    for (const s of list) {
      if (!s.points || s.points.length === 0) continue;
      const strokeColor = s.color || fallbackColor;
      const baseW = s.width || state.brushWidth;
      targetCtx.strokeStyle = strokeColor;
      targetCtx.fillStyle = strokeColor;

      if (s.points.length === 1) {
        const p = s.points[0];
        const r = ((typeof p.w === 'number' ? p.w : baseW) * 0.5) * scale;
        targetCtx.beginPath();
        targetCtx.arc((p.x * size + qz) * scale, (p.y * size + qz) * scale, Math.max(1, r), 0, Math.PI * 2);
        targetCtx.fill();
        continue;
      }

      const hasVar = s.points.some((p) => typeof p.w === 'number' && Math.abs(p.w - baseW) > 0.025);
      if (!hasVar) {
        targetCtx.lineWidth = baseW * scale;
        targetCtx.beginPath();
        targetCtx.moveTo((s.points[0].x * size + qz) * scale, (s.points[0].y * size + qz) * scale);
        for (let i = 1; i < s.points.length; i++) {
          targetCtx.lineTo((s.points[i].x * size + qz) * scale, (s.points[i].y * size + qz) * scale);
        }
        targetCtx.stroke();
      } else {
        for (let i = 0; i < s.points.length - 1; i++) {
          const a = s.points[i];
          const b = s.points[i + 1];
          const wa = typeof a.w === 'number' ? a.w : baseW;
          const wb = typeof b.w === 'number' ? b.w : baseW;
          targetCtx.lineWidth = ((wa + wb) * 0.5) * scale;
          targetCtx.beginPath();
          targetCtx.moveTo((a.x * size + qz) * scale, (a.y * size + qz) * scale);
          targetCtx.lineTo((b.x * size + qz) * scale, (b.y * size + qz) * scale);
          targetCtx.stroke();
        }
      }
    }
  }

  function renderDraft() {
    const spec = QREngine.VERSION_SPECS[state.opts.version];
    const size = spec.size;
    const qz = 4;
    const totalMods = size + qz * 2;
    const scale = canvas.width / totalMods;

    canvasWrap.style.background = state.opts.bgColor;
    ctx.save();
    ctx.fillStyle = state.opts.bgColor;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Optional light grid
    if (state.showGrid) {
      ctx.strokeStyle = 'rgba(22, 24, 29, 0.06)';
      ctx.lineWidth = 1;
      for (let i = 0; i <= size; i++) {
        const pos = (i + qz) * scale;
        ctx.beginPath();
        ctx.moveTo(pos, qz * scale);
        ctx.lineTo(pos, (size + qz) * scale);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(qz * scale, pos);
        ctx.lineTo((size + qz) * scale, pos);
        ctx.stroke();
      }
    }

    // Subtle finder-pattern guide boxes so users know safe corners
    const corners = [
      [0, 0],
      [size - 7, 0],
      [0, size - 7],
    ];
    ctx.save();
    ctx.strokeStyle = 'rgba(22, 24, 29, 0.14)';
    ctx.lineWidth = Math.max(2, scale * 0.85);
    for (const [cx, cy] of corners) {
      ctx.strokeRect((cx + qz + 0.5) * scale, (cy + qz + 0.5) * scale, 6 * scale, 6 * scale);
      ctx.fillStyle = 'rgba(22, 24, 29, 0.12)';
      ctx.fillRect((cx + qz + 2) * scale, (cy + qz + 2) * scale, 3 * scale, 3 * scale);
    }
    ctx.restore();

    // Draw saved draft strokes
    drawStrokeList(ctx, state.strokes, size, qz, scale, state.opts.inkColor);

    // Active stroke while dragging
    if (state.isPointerDown && state.activeStroke) {
      if (state.tool === 'erase') {
        ctx.save();
        ctx.strokeStyle = 'rgba(194, 65, 12, 0.35)';
        ctx.lineWidth = Math.max(1.4, state.brushWidth * 2.2) * scale;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        const pts = state.activeStroke.points;
        if (pts.length >= 1) {
          ctx.beginPath();
          ctx.moveTo((pts[0].x * size + qz) * scale, (pts[0].y * size + qz) * scale);
          for (let i = 1; i < pts.length; i++) {
            ctx.lineTo((pts[i].x * size + qz) * scale, (pts[i].y * size + qz) * scale);
          }
          ctx.stroke();
        }
        ctx.restore();
      } else {
        drawStrokeList(ctx, [state.activeStroke], size, qz, scale, state.brushColor);
      }
    }

    ctx.restore();
  }

  // ---------------- Core Solve & Render ----------------
  function recompute(skipVerify = false, animate = false) {
    stopGrowthAnimation();
    const spec = QREngine.VERSION_SPECS[state.opts.version];
    const size = spec.size;

    // Convert normalized [0..1] strokes to module [0..size] coordinates
    const modStrokes = state.strokes
      .filter((s) => s.points && s.points.length >= 1)
      .map((s) => ({
        width: s.width || state.brushWidth,
        color: s.color || state.opts.inkColor,
        points: s.points.map((p) => {
          const out = { x: p.x * size, y: p.y * size };
          if (typeof p.w === 'number') out.w = p.w;
          if (typeof p.p === 'number') out.p = p.p;
          return out;
        }),
      }));

    try {
      const solveOpts = Object.assign({}, state.opts, {
        defaultStrokeWidth: state.brushWidth,
      });
      state.result = WarpEngine.solve(modStrokes, state.url, solveOpts);
      const urlErr = document.getElementById('url-error');
      urlErr.hidden = true;
    } catch (err) {
      const urlErr = document.getElementById('url-error');
      urlErr.textContent = `目前設定無法容納此網址：${err.message}`;
      urlErr.hidden = false;
      return;
    }

    markClean();
    if (animate) {
      startGrowthAnimation();
    } else {
      growthProgress = 1;
      renderDisplay();
    }
    updateMetricsUI();
    updateContrastWarning();
    if (!skipVerify) scheduleVerify();
  }

  function renderDisplay() {
    if (state.isDirty || !state.result) {
      renderDraft();
      return;
    }
    canvasWrap.style.background = state.view === 'scanner' ? '#ffffff' : state.opts.bgColor;
    WarpEngine.renderToCanvas(ctx, state.result, canvas.width, {
      inkColor: state.opts.inkColor,
      bgColor: state.opts.bgColor,
      showGhost: state.showGhost,
      showGrid: state.showGrid,
      showKeypoints: state.view === 'keypoints',
      binarized: state.view === 'scanner',
      keypointFilter: state.kpFilter,
      showAllMatches: false,
      growthProgress: state.view === 'scanner' ? 1 : growthProgress,
    });
  }

  function updateMetricsUI() {
    if (!state.result) return;
    const s = state.result.stats;
    document.getElementById('metric-mask').textContent = `V${s.version}-${s.eccLevel} · Mask ${s.maskId}`;
    document.getElementById('metric-intact').textContent = `${s.origIntactPct.toFixed(1)}%`;
    document.getElementById('metric-warp').textContent = `${s.avgWarpDist.toFixed(3)}`;
    document.getElementById('metric-splits').textContent = `${s.counts.split}`;
    document.getElementById('metric-exts').textContent = `${s.counts.extended}`;

    const rs = s.rsBudget;
    document.getElementById('metric-rs').textContent = `${rs.totalByteErrors} / ${rs.totalCapacity} bytes`;
    const fill = document.getElementById('rs-fill');
    const pct = Math.min(100, rs.maxUtilizationPct);
    fill.style.width = `${pct}%`;
    fill.classList.toggle('warn', pct >= 50 && pct < 80);
    fill.classList.toggle('danger', pct >= 80);

    document.getElementById('cnt-match').textContent = s.counts.match;
    document.getElementById('cnt-qart').textContent = s.counts.qart_match;
    document.getElementById('cnt-warped').textContent = s.counts.warped;
    document.getElementById('cnt-extended').textContent = s.counts.extended;
    document.getElementById('cnt-split').textContent = s.counts.split;
    document.getElementById('cnt-ecc').textContent = s.counts.ecc_preserved;
    document.getElementById('cnt-fallback').textContent = s.counts.fallback;
  }

  // ---------------- Live jsQR Decoder Verification (shown inside Settings Drawer) ----------------
  function scheduleVerify() {
    clearTimeout(state.decodeTimer);
    state.decodeTimer = setTimeout(runVerify, 60);
  }

  function runVerify() {
    if (!state.result || typeof window.jsQR !== 'function') return;
    WarpEngine.renderToCanvas(verifyCtx, state.result, verifyCanvas.width, {
      inkColor: state.opts.inkColor,
      bgColor: state.opts.bgColor,
      showGhost: false,
      showGrid: false,
      showKeypoints: false,
      binarized: false,
    });
    const imgData = verifyCtx.getImageData(0, 0, verifyCanvas.width, verifyCanvas.height);
    const decoded = window.jsQR(imgData.data, imgData.width, imgData.height, {
      inversionAttempts: 'dontInvert',
    });

    const pill = document.getElementById('decode-status');
    const textEl = document.getElementById('decode-status-text');
    pill.classList.remove('status-checking', 'status-ok', 'status-fail');

    if (decoded && decoded.data === state.url) {
      state.lastDecodeText = decoded.data;
      pill.classList.add('status-ok');
      btnToggleSettings.classList.remove('has-alert');
      const short = decoded.data.replace(/^https?:\/\//, '');
      textEl.textContent = short === 'youtu.be/dQw4w9WgXcQ' ? '可掃描 → Rickroll' : `可掃描 → ${short.slice(0, 22)}${short.length > 22 ? '…' : ''}`;
    } else if (decoded) {
      pill.classList.add('status-fail');
      btnToggleSettings.classList.add('has-alert');
      textEl.textContent = '解碼網址不符';
    } else {
      pill.classList.add('status-fail');
      btnToggleSettings.classList.add('has-alert');
      textEl.textContent = '暫時無法解碼（可降低保留率或提高對比）';
    }
  }

  // ---------------- Coordinate Conversion ----------------
  function clientToNorm(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const px = ((clientX - rect.left) / rect.width) * canvas.width;
    const py = ((clientY - rect.top) / rect.height) * canvas.height;
    const size = QREngine.VERSION_SPECS[state.opts.version].size;
    const qz = 4;
    const scale = canvas.width / (size + qz * 2);
    return {
      nx: (px / scale - qz) / size,
      ny: (py / scale - qz) / size,
      relX: clientX - rect.left,
      relY: clientY - rect.top,
      rectW: rect.width,
      rectH: rect.height,
    };
  }

  function eraseAt(nx, ny, radiusNorm) {
    const next = [];
    let changed = false;
    const rSq = radiusNorm * radiusNorm;
    for (const s of state.strokes) {
      let cur = [];
      for (const p of s.points) {
        const dx = p.x - nx;
        const dy = p.y - ny;
        if (dx * dx + dy * dy <= rSq) {
          changed = true;
          if (cur.length >= 2) {
            next.push({ width: s.width, color: s.color, fromImage: s.fromImage, points: cur });
          }
          cur = [];
        } else {
          cur.push(p);
        }
      }
      if (cur.length >= 2) {
        next.push({ width: s.width, color: s.color, fromImage: s.fromImage, points: cur });
      }
    }
    if (changed) state.strokes = next;
  }

  // ---------------- Pointer Events on Canvas ----------------
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    canvas.setPointerCapture(e.pointerId);
    const pt = clientToNorm(e.clientX, e.clientY);
    if (pt.nx < 0 || pt.nx > 1 || pt.ny < 0 || pt.ny > 1) return;

    pushHistory();
    clearActivePresetChip();
    state.isPointerDown = true;
    state.lastPointerTime = performance.now();
    kpTooltip.hidden = true;

    if (state.tool === 'erase') {
      const size = QREngine.VERSION_SPECS[state.opts.version].size;
      const radNorm = Math.max(1.4, state.brushWidth * 2.2) / size;
      eraseAt(pt.nx, pt.ny, radNorm);
      state.activeStroke = { points: [{ x: pt.nx, y: pt.ny }] };
      markDirty();
    } else {
      const initP = e.pointerType === 'pen' && typeof e.pressure === 'number' && e.pressure > 0 ? e.pressure : 0.62;
      state.lastPointerPressure = initP;
      const initW = state.pressureEnabled ? pressureToWidth(initP) : state.brushWidth;
      state.activeStroke = {
        width: state.brushWidth,
        color: state.brushColor,
        points: [{ x: pt.nx, y: pt.ny, p: initP, w: initW }],
      };
      markDirty();
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    const pt = clientToNorm(e.clientX, e.clientY);
    const size = QREngine.VERSION_SPECS[state.opts.version].size;
    const qz = 4;
    const pxPerMod = pt.rectW / (size + qz * 2);
    const cursorDia = (state.tool === 'erase' ? Math.max(1.4, state.brushWidth * 2.2) * 2 : state.brushWidth) * pxPerMod;
    liveCursor.hidden = state.view === 'keypoints' && !state.isPointerDown;
    liveCursor.style.left = `${pt.relX}px`;
    liveCursor.style.top = `${pt.relY}px`;
    liveCursor.style.width = `${Math.max(8, cursorDia)}px`;
    liveCursor.style.height = `${Math.max(8, cursorDia)}px`;

    if (state.isPointerDown) {
      if (state.tool === 'erase') {
        const radNorm = Math.max(1.4, state.brushWidth * 2.2) / size;
        eraseAt(pt.nx, pt.ny, radNorm);
        state.activeStroke.points.push({ x: pt.nx, y: pt.ny });
        renderDraft();
      } else if (state.activeStroke) {
        const prev = state.activeStroke.points[state.activeStroke.points.length - 1];
        const dist = Math.hypot(pt.nx - prev.x, pt.ny - prev.y);
        if (dist >= 0.006) {
          const now = performance.now();
          const dt = now - state.lastPointerTime;
          state.lastPointerTime = now;
          const p = computeStrokePressure(e, dist, dt);
          const w = state.pressureEnabled ? pressureToWidth(p) : state.brushWidth;
          state.activeStroke.points.push({
            x: Math.min(0.99, Math.max(0.01, pt.nx)),
            y: Math.min(0.99, Math.max(0.01, pt.ny)),
            p,
            w,
          });
          renderDraft();
        }
      }
      return;
    }

    // Hover Keypoint Tooltip when in Keypoint Inspector view (only when QR is already calculated)
    if (state.view === 'keypoints' && !state.isDirty && state.result) {
      const r = Math.floor(pt.ny * state.result.size);
      const c = Math.floor(pt.nx * state.result.size);
      if (r >= 0 && r < state.result.size && c >= 0 && c < state.result.size) {
        const cs = state.result.cellStatus[r][c];
        const statusText = STATUS_LABELS[cs.status] || cs.status;
        const bitText = cs.bit === 1 ? '黑(1)' : '白(0)';
        kpTooltip.hidden = false;
        kpTooltip.innerHTML = `(${r}, ${c}) · ${bitText}<br>${statusText}${cs.qartFlipped ? ' · ★GF(2)' : ''}`;
        let tx = pt.relX + 14;
        let ty = pt.relY - 46;
        if (tx + 170 > pt.rectW) tx = pt.relX - 170;
        if (ty < 8) ty = pt.relY + 14;
        kpTooltip.style.left = `${tx}px`;
        kpTooltip.style.top = `${ty}px`;
      } else {
        kpTooltip.hidden = true;
      }
    } else {
      kpTooltip.hidden = true;
    }
  });

  function finishStroke() {
    if (!state.isPointerDown) return;
    state.isPointerDown = false;
    if (state.tool === 'draw' && state.activeStroke && state.activeStroke.points.length >= 1) {
      if (state.activeStroke.points.length === 1) {
        const p = state.activeStroke.points[0];
        state.activeStroke.points.push({ x: p.x + 0.004, y: p.y + 0.004, p: p.p, w: p.w });
      }
      state.strokes.push(state.activeStroke);
    }
    state.activeStroke = null;
    // Stay in draft mode — only compute when user presses Confirm!
    renderDraft();
  }

  canvas.addEventListener('pointerup', finishStroke);
  canvas.addEventListener('pointercancel', finishStroke);
  canvas.addEventListener('pointerleave', () => {
    liveCursor.hidden = true;
    kpTooltip.hidden = true;
  });

  // ---------------- Image Upload -> Vector Sketch Strokes ----------------
  function traceImageToStrokes(img, mode, threshold, scalePct = 100) {
    const dim = 112;
    const off = document.createElement('canvas');
    off.width = dim;
    off.height = dim;
    const octx = off.getContext('2d', { willReadFrequently: true });
    octx.fillStyle = '#ffffff';
    octx.fillRect(0, 0, dim, dim);

    const zoom = Math.max(0.4, Math.min(1.6, scalePct / 100));
    const ratio = Math.min(dim / img.width, dim / img.height) * zoom;
    const dw = img.width * ratio;
    const dh = img.height * ratio;
    octx.drawImage(img, (dim - dw) / 2, (dim - dh) / 2, dw, dh);

    const data = octx.getImageData(0, 0, dim, dim).data;
    const gray = new Float32Array(dim * dim);
    for (let i = 0; i < dim * dim; i++) {
      gray[i] = data[i * 4] * 0.299 + data[i * 4 + 1] * 0.587 + data[i * 4 + 2] * 0.114;
    }

    const mask = new Uint8Array(dim * dim);
    if (mode === 'edge') {
      const edgeThresh = Math.max(18, 255 - threshold);
      for (let y = 1; y < dim - 1; y++) {
        for (let x = 1; x < dim - 1; x++) {
          const idx = y * dim + x;
          const gx =
            -gray[idx - dim - 1] + gray[idx - dim + 1] -
            2 * gray[idx - 1] + 2 * gray[idx + 1] -
            gray[idx + dim - 1] + gray[idx + dim + 1];
          const gy =
            -gray[idx - dim - 1] - 2 * gray[idx - dim] - gray[idx - dim + 1] +
            gray[idx + dim - 1] + 2 * gray[idx + dim] + gray[idx + dim + 1];
          const mag = Math.hypot(gx, gy) * 0.35;
          if (mag >= edgeThresh * 0.55) mask[idx] = 1;
        }
      }
    } else {
      for (let i = 0; i < dim * dim; i++) {
        if (gray[i] < threshold) mask[i] = 1;
      }
    }

    // Clamp traced area inside safe zone around center
    const padMin = 0.16;
    const span = 0.68;
    const rowStep = mode === 'edge' ? 2 : 3;
    const out = [];
    for (let y = 0; y < dim; y += rowStep) {
      let x = 0;
      while (x < dim) {
        if (!mask[y * dim + x]) {
          x++;
          continue;
        }
        const x0 = x;
        while (x < dim && mask[y * dim + x]) x++;
        const x1 = x - 1;
        if (x1 - x0 >= 1 || mode === 'edge') {
          out.push({
            fromImage: true,
            width: mode === 'edge' ? 0.44 : 0.62,
            color: state.brushColor,
            points: [
              { x: padMin + (x0 / (dim - 1)) * span, y: padMin + (y / (dim - 1)) * span },
              { x: padMin + (Math.max(x1, x0 + 0.6) / (dim - 1)) * span, y: padMin + (y / (dim - 1)) * span },
            ],
          });
        }
      }
    }

    if (out.length > 420) {
      const keep = [];
      const stride = out.length / 420;
      for (let i = 0; i < 420; i++) keep.push(out[Math.floor(i * stride)]);
      return keep;
    }
    return out;
  }

  function applyUploadedImage() {
    if (!state.uploadedImage) return;
    const traced = traceImageToStrokes(state.uploadedImage, state.imageMode, state.imageThreshold, state.imageScale);
    const manualStrokes = state.strokes.filter((s) => !s.fromImage);
    state.strokes = [...traced, ...manualStrokes];
    markDirty();
  }

  // ---------------- Drawer Toggle ----------------
  function toggleSettingsDrawer(forceOpen) {
    const open = forceOpen !== undefined ? forceOpen : settingsDrawer.hidden;
    settingsDrawer.hidden = !open;
    drawerBackdrop.hidden = !open;
    btnToggleSettings.setAttribute('aria-expanded', String(open));
  }
  btnToggleSettings.addEventListener('click', () => toggleSettingsDrawer());
  document.getElementById('btn-close-settings').addEventListener('click', () => toggleSettingsDrawer(false));
  drawerBackdrop.addEventListener('click', () => toggleSettingsDrawer(false));

  // ---------------- Wire Up UI Controls ----------------
  function clearActivePresetChip() {
    document.querySelectorAll('.preset-chip').forEach((b) => b.classList.remove('active'));
  }

  function setSegmentedActive(selector, value, attr) {
    document.querySelectorAll(selector).forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute(attr) === String(value));
    });
  }

  // Confirm button -> compute QR!
  btnConfirm.addEventListener('click', () => {
    recompute(false, true);
  });

  // View mode switch
  document.querySelectorAll('.view-switch .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.view = btn.dataset.view;
      setSegmentedActive('.view-switch .seg-btn', state.view, 'data-view');
      kpTooltip.hidden = true;
      renderDisplay();
    });
  });

  document.getElementById('chk-ghost').addEventListener('change', (e) => {
    state.showGhost = e.target.checked;
    renderDisplay();
  });
  document.getElementById('chk-grid').addEventListener('change', (e) => {
    state.showGrid = e.target.checked;
    renderDisplay();
  });

  // Drawing tools
  document.getElementById('tool-draw').addEventListener('click', () => {
    state.tool = 'draw';
    document.getElementById('tool-draw').classList.add('active');
    document.getElementById('tool-erase').classList.remove('active');
  });
  document.getElementById('tool-erase').addEventListener('click', () => {
    state.tool = 'erase';
    document.getElementById('tool-erase').classList.add('active');
    document.getElementById('tool-draw').classList.remove('active');
  });

  // Pressure toggle
  const btnPressure = document.getElementById('btn-pressure');
  btnPressure.addEventListener('click', () => {
    state.pressureEnabled = !state.pressureEnabled;
    btnPressure.setAttribute('aria-pressed', String(state.pressureEnabled));
  });

  // Multi-color brush picker
  const customColorInput = document.getElementById('brush-color-input');
  const customColorWrap = customColorInput.closest('.color-custom-wrap');
  function setBrushColor(hex, fromCustom = false) {
    state.brushColor = hex;
    document.querySelectorAll('.color-dot').forEach((dot) => {
      dot.classList.toggle('active', !fromCustom && dot.dataset.color.toLowerCase() === hex.toLowerCase());
    });
    customColorWrap.classList.toggle('active', fromCustom);
    customColorWrap.style.setProperty('--selected-custom', hex);
    customColorInput.value = hex;
    // Also switch back to draw tool for convenience when picking a color
    if (state.tool !== 'draw') {
      state.tool = 'draw';
      document.getElementById('tool-draw').classList.add('active');
      document.getElementById('tool-erase').classList.remove('active');
    }
    updateContrastWarning();
  }
  document.querySelectorAll('.color-dot').forEach((dot) => {
    dot.addEventListener('click', () => setBrushColor(dot.dataset.color, false));
  });
  customColorInput.addEventListener('input', (e) => setBrushColor(e.target.value, true));

  document.getElementById('btn-undo').addEventListener('click', () => {
    if (state.undoStack.length === 0) return;
    state.redoStack.push(cloneStrokes(state.strokes));
    state.strokes = state.undoStack.pop();
    updateHistoryButtons();
    markDirty();
  });
  document.getElementById('btn-redo').addEventListener('click', () => {
    if (state.redoStack.length === 0) return;
    state.undoStack.push(cloneStrokes(state.strokes));
    state.strokes = state.redoStack.pop();
    updateHistoryButtons();
    markDirty();
  });
  document.getElementById('btn-clear').addEventListener('click', () => {
    if (state.strokes.length === 0) return;
    pushHistory();
    clearActivePresetChip();
    state.strokes = [];
    markDirty();
  });

  // Presets (switches to draft preview until confirmed!)
  document.querySelectorAll('.preset-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const name = chip.dataset.preset;
      if (!PRESETS[name]) return;
      pushHistory();
      state.strokes = PRESETS[name]();
      state.uploadedImage = null;
      document.getElementById('image-panel').hidden = true;
      document.querySelectorAll('.preset-chip').forEach((b) => b.classList.toggle('active', b === chip));
      markDirty();
    });
  });

  // Upload image
  document.getElementById('image-upload').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        pushHistory();
        clearActivePresetChip();
        state.uploadedImage = img;
        state.strokes = [];
        document.getElementById('image-filename').textContent = file.name.slice(0, 28);
        document.getElementById('image-panel').hidden = false;
        applyUploadedImage();
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  });

  document.getElementById('btn-clear-image').addEventListener('click', () => {
    pushHistory();
    state.uploadedImage = null;
    state.strokes = state.strokes.filter((s) => !s.fromImage);
    document.getElementById('image-panel').hidden = true;
    markDirty();
  });

  document.querySelectorAll('[data-imgmode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.imageMode = btn.dataset.imgmode;
      setSegmentedActive('[data-imgmode]', state.imageMode, 'data-imgmode');
      applyUploadedImage();
    });
  });

  document.getElementById('slider-img-scale').addEventListener('input', (e) => {
    state.imageScale = Number(e.target.value);
    document.getElementById('val-img-scale').textContent = `${state.imageScale}%`;
    applyUploadedImage();
  });

  document.getElementById('slider-img-thresh').addEventListener('input', (e) => {
    state.imageThreshold = Number(e.target.value);
    document.getElementById('val-img-thresh').textContent = String(state.imageThreshold);
    applyUploadedImage();
  });

  // Keypoint filter chips
  document.querySelectorAll('.kp-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const k = chip.dataset.kp;
      state.kpFilter[k] = !state.kpFilter[k];
      chip.classList.toggle('active', state.kpFilter[k]);
      if (state.view !== 'keypoints') {
        state.view = 'keypoints';
        setSegmentedActive('.view-switch .seg-btn', 'keypoints', 'data-view');
      }
      renderDisplay();
    });
  });
  document.getElementById('btn-kp-all').addEventListener('click', () => {
    Object.keys(state.kpFilter).forEach((k) => { state.kpFilter[k] = true; });
    document.querySelectorAll('.kp-chip').forEach((c) => c.classList.add('active'));
    state.view = 'keypoints';
    setSegmentedActive('.view-switch .seg-btn', 'keypoints', 'data-view');
    renderDisplay();
  });

  // Style segmented buttons (mark dirty so user confirms to recompute!)
  document.querySelectorAll('[data-ext]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.opts.extensionStyle = btn.dataset.ext;
      setSegmentedActive('[data-ext]', btn.dataset.ext, 'data-ext');
      markDirty();
    });
  });
  document.querySelectorAll('[data-far]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.opts.farDotStyle = btn.dataset.far;
      setSegmentedActive('[data-far]', btn.dataset.far, 'data-far');
      markDirty();
    });
  });
  document.querySelectorAll('[data-ver]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.opts.version = Number(btn.dataset.ver);
      setSegmentedActive('[data-ver]', btn.dataset.ver, 'data-ver');
      markDirty();
    });
  });
  document.querySelectorAll('[data-ecc]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.opts.eccLevel = btn.dataset.ecc;
      setSegmentedActive('[data-ecc]', btn.dataset.ecc, 'data-ecc');
      markDirty();
    });
  });

  // Sliders
  function bindSlider(id, valId, fmt, onChange) {
    const el = document.getElementById(id);
    const valEl = document.getElementById(valId);
    el.addEventListener('input', () => {
      const v = Number(el.value);
      valEl.textContent = fmt(v);
      onChange(v);
      markDirty();
    });
  }
  bindSlider('slider-brush', 'val-brush', (v) => v.toFixed(2), (v) => { state.brushWidth = v; });
  bindSlider('slider-warp', 'val-warp', (v) => v.toFixed(2), (v) => { state.opts.maxWarp = v; });
  bindSlider('slider-extend', 'val-extend', (v) => v.toFixed(2), (v) => { state.opts.extendRadius = v; });
  bindSlider('slider-dot', 'val-dot', (v) => v.toFixed(2), (v) => { state.opts.farDotRadius = v; });
  bindSlider('slider-ecc-preserve', 'val-ecc-preserve', (v) => `${v}%`, (v) => { state.opts.preserveBudgetPct = v; });

  document.getElementById('chk-qart').addEventListener('change', (e) => {
    state.opts.useQArt = e.target.checked;
    markDirty();
  });

  // Paper / Main Ink theme swatches (keeps existing multi-color strokes intact!)
  document.querySelectorAll('.swatch').forEach((sw) => {
    sw.addEventListener('click', () => {
      state.opts.inkColor = sw.dataset.ink;
      state.opts.bgColor = sw.dataset.bg;
      document.querySelectorAll('.swatch').forEach((b) => b.classList.toggle('active', b === sw));
      updateContrastWarning();
      markDirty();
    });
  });

  // Hidden Easter Egg URL toggle
  const easterBar = document.getElementById('easter-bar');
  const urlInput = document.getElementById('custom-url-input');
  function toggleEasterBar(forceShow) {
    const show = forceShow !== undefined ? forceShow : easterBar.hidden;
    easterBar.hidden = !show;
    if (show) urlInput.focus();
  }
  document.getElementById('easter-trigger').addEventListener('click', () => toggleEasterBar());
  document.getElementById('app-title').addEventListener('dblclick', () => toggleEasterBar());
  document.getElementById('btn-close-easter').addEventListener('click', () => toggleEasterBar(false));

  document.getElementById('btn-apply-url').addEventListener('click', () => {
    const v = urlInput.value.trim();
    if (!v) return;
    state.url = v;
    markDirty();
  });
  urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      state.url = urlInput.value.trim() || RICKROLL_URL;
      recompute();
    }
  });
  document.getElementById('btn-reset-rickroll').addEventListener('click', () => {
    state.url = RICKROLL_URL;
    urlInput.value = RICKROLL_URL;
    document.getElementById('url-error').hidden = true;
    markDirty();
  });

  // Export PNG / SVG (always ensure latest result is rendered if dirty!)
  document.getElementById('btn-export-png').addEventListener('click', () => {
    if (state.isDirty || !state.result) recompute();
    if (!state.result) return;
    const exp = document.createElement('canvas');
    exp.width = 1200;
    exp.height = 1200;
    const ectx = exp.getContext('2d');
    WarpEngine.renderToCanvas(ectx, state.result, 1200, {
      inkColor: state.opts.inkColor,
      bgColor: state.opts.bgColor,
      showGhost: false,
      showGrid: false,
      showKeypoints: false,
      binarized: false,
    });
    const link = document.createElement('a');
    link.download = `ink-qr-v${state.opts.version}${state.opts.eccLevel.toLowerCase()}.png`;
    link.href = exp.toDataURL('image/png');
    link.click();
  });

  document.getElementById('btn-export-svg').addEventListener('click', () => {
    if (state.isDirty || !state.result) recompute();
    if (!state.result) return;
    const svgText = WarpEngine.renderToSVG(state.result, 1024, {
      inkColor: state.opts.inkColor,
      bgColor: state.opts.bgColor,
    });
    const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.download = `ink-qr-v${state.opts.version}${state.opts.eccLevel.toLowerCase()}.svg`;
    link.href = url;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !settingsDrawer.hidden) {
      toggleSettingsDrawer(false);
      return;
    }
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      recompute(false, true);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'u') {
      e.preventDefault();
      toggleEasterBar();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      document.getElementById('btn-undo').click();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) {
      e.preventDefault();
      document.getElementById('btn-redo').click();
      return;
    }
    if (e.key.toLowerCase() === 'b') document.getElementById('tool-draw').click();
    if (e.key.toLowerCase() === 'e') document.getElementById('tool-erase').click();
  });

  // Initial render (generate default heart once so user sees result immediately)
  updateHistoryButtons();
  updateContrastWarning();
  recompute();
})();
