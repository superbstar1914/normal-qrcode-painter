/**
 * Pure-JS ISO/IEC 18004 QR Code Generator (V2–V6, Byte mode, ECC L/M/Q/H)
 * + Exact GF(2) Linear Solver (QArt-style zero-damage padding/ECC crafting)
 * + Per-block Reed-Solomon error-budget checker.
 *
 * Works in both Node.js (CommonJS) and Browser (window.QREngine).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.QREngine = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------- GF(256) Arithmetic (primitive poly 0x11D) ----------------
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  (function initGF() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return EXP[LOG[a] + LOG[b]];
  }

  function gfPolyMul(p, q) {
    const out = new Uint8Array(p.length + q.length - 1);
    for (let i = 0; i < p.length; i++) {
      for (let j = 0; j < q.length; j++) {
        out[i + j] ^= gfMul(p[i], q[j]);
      }
    }
    return out;
  }

  const RS_GEN_CACHE = new Map();
  function getRSGenerator(eccLen) {
    if (RS_GEN_CACHE.has(eccLen)) return RS_GEN_CACHE.get(eccLen);
    let g = new Uint8Array([1]);
    for (let i = 0; i < eccLen; i++) {
      g = gfPolyMul(g, new Uint8Array([1, EXP[i]]));
    }
    RS_GEN_CACHE.set(eccLen, g);
    return g;
  }

  function rsEncode(dataBytes, eccLen) {
    const gen = getRSGenerator(eccLen);
    const buf = new Uint8Array(dataBytes.length + eccLen);
    buf.set(dataBytes, 0);
    for (let i = 0; i < dataBytes.length; i++) {
      const factor = buf[i];
      if (factor !== 0) {
        for (let j = 1; j < gen.length; j++) {
          buf[i + j] ^= gfMul(gen[j], factor);
        }
      }
    }
    return buf.slice(dataBytes.length);
  }

  // ---------------- ISO/IEC 18004 Tables (V2–V6) ----------------
  const ECC_LEVEL_BITS = { L: 0b01, M: 0b00, Q: 0b11, H: 0b10 };

  const VERSION_SPECS = {
    2: {
      size: 25,
      align: [6, 18],
      remBits: 7,
      blocks: {
        L: [{ count: 1, data: 34, ecc: 10 }],
        M: [{ count: 1, data: 28, ecc: 16 }],
        Q: [{ count: 1, data: 22, ecc: 22 }],
        H: [{ count: 1, data: 16, ecc: 28 }],
      },
    },
    3: {
      size: 29,
      align: [6, 22],
      remBits: 7,
      blocks: {
        L: [{ count: 1, data: 55, ecc: 15 }],
        M: [{ count: 1, data: 44, ecc: 26 }],
        Q: [{ count: 2, data: 17, ecc: 18 }],
        H: [{ count: 2, data: 13, ecc: 22 }],
      },
    },
    4: {
      size: 33,
      align: [6, 26],
      remBits: 7,
      blocks: {
        L: [{ count: 1, data: 80, ecc: 20 }],
        M: [{ count: 2, data: 32, ecc: 18 }],
        Q: [{ count: 2, data: 24, ecc: 26 }],
        H: [{ count: 4, data: 9, ecc: 16 }],
      },
    },
    5: {
      size: 37,
      align: [6, 30],
      remBits: 7,
      blocks: {
        L: [{ count: 1, data: 108, ecc: 26 }],
        M: [{ count: 2, data: 43, ecc: 24 }],
        Q: [
          { count: 2, data: 15, ecc: 18 },
          { count: 2, data: 16, ecc: 18 },
        ],
        H: [
          { count: 2, data: 11, ecc: 22 },
          { count: 2, data: 12, ecc: 22 },
        ],
      },
    },
    6: {
      size: 41,
      align: [6, 34],
      remBits: 7,
      blocks: {
        L: [{ count: 2, data: 68, ecc: 18 }],
        M: [{ count: 4, data: 27, ecc: 16 }],
        Q: [{ count: 4, data: 19, ecc: 24 }],
        H: [{ count: 4, data: 15, ecc: 28 }],
      },
    },
  };

  function expandBlocks(groups) {
    const out = [];
    for (const g of groups) {
      for (let i = 0; i < g.count; i++) {
        out.push({ data: g.data, ecc: g.ecc });
      }
    }
    return out;
  }

  function getFormatBits(eccLevel, maskId) {
    const data = (ECC_LEVEL_BITS[eccLevel] << 3) | maskId;
    let d = data << 10;
    const poly = 0x537;
    for (let i = 14; i >= 10; i--) {
      if ((d >> i) & 1) {
        d ^= poly << (i - 10);
      }
    }
    return ((data << 10) | d) ^ 0x5412;
  }

  const MASK_FNS = [
    (r, c) => (r + c) % 2 === 0,
    (r, c) => r % 2 === 0,
    (r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];

  // ---------------- Matrix Layout & Module Role Map ----------------
  const ROLE_DATA = 0;
  const ROLE_FINDER = 1;
  const ROLE_SEPARATOR = 2;
  const ROLE_TIMING = 3;
  const ROLE_ALIGN = 4;
  const ROLE_FORMAT = 5;
  const ROLE_DARK = 6;
  const ROLE_REMAINDER = 7;

  function buildTemplate(version) {
    const spec = VERSION_SPECS[version];
    if (!spec) throw new Error('Unsupported version: ' + version);
    const size = spec.size;
    const reserved = Array.from({ length: size }, () => new Uint8Array(size));
    const fixed = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
    const role = Array.from({ length: size }, () => new Uint8Array(size));

    function setFixed(r, c, val, rType) {
      if (r < 0 || r >= size || c < 0 || c >= size) return;
      reserved[r][c] = 1;
      fixed[r][c] = val ? 1 : 0;
      role[r][c] = rType;
    }

    // Finder patterns + 1-module white separators
    function placeFinder(top, left) {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = top + dr;
          const c = left + dc;
          if (r < 0 || r >= size || c < 0 || c >= size) continue;
          if (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6) {
            const onOuter = dr === 0 || dr === 6 || dc === 0 || dc === 6;
            const inInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
            setFixed(r, c, onOuter || inInner ? 1 : 0, ROLE_FINDER);
          } else {
            setFixed(r, c, 0, ROLE_SEPARATOR);
          }
        }
      }
    }

    placeFinder(0, 0);
    placeFinder(0, size - 7);
    placeFinder(size - 7, 0);

    // Alignment patterns
    const coords = spec.align;
    for (let i = 0; i < coords.length; i++) {
      for (let j = 0; j < coords.length; j++) {
        const cr = coords[i];
        const cc = coords[j];
        if (reserved[cr][cc]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dist = Math.max(Math.abs(dr), Math.abs(dc));
            setFixed(cr + dr, cc + dc, dist === 2 || dist === 0 ? 1 : 0, ROLE_ALIGN);
          }
        }
      }
    }

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      if (!reserved[6][i]) setFixed(6, i, i % 2 === 0 ? 1 : 0, ROLE_TIMING);
      if (!reserved[i][6]) setFixed(i, 6, i % 2 === 0 ? 1 : 0, ROLE_TIMING);
    }

    // Dark module
    setFixed(size - 8, 8, 1, ROLE_DARK);

    // Format info placeholders
    for (let i = 0; i <= 8; i++) {
      if (i !== 6) {
        if (!reserved[8][i]) setFixed(8, i, 0, ROLE_FORMAT);
        if (!reserved[i][8]) setFixed(i, 8, 0, ROLE_FORMAT);
      }
    }
    for (let i = size - 8; i < size; i++) {
      if (!reserved[8][i]) setFixed(8, i, 0, ROLE_FORMAT);
    }
    for (let i = size - 7; i < size; i++) {
      if (!reserved[i][8]) setFixed(i, 8, 0, ROLE_FORMAT);
    }

    // Collect zigzag data bit positions
    const bitCoords = [];
    let dir = -1;
    let r = size - 1;
    for (let col = size - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      while (r >= 0 && r < size) {
        for (let dc = 0; dc < 2; dc++) {
          const c = col - dc;
          if (!reserved[r][c]) {
            bitCoords.push([r, c]);
          }
        }
        r += dir;
      }
      dir = -dir;
      r += dir;
    }

    return { size, reserved, fixed, role, bitCoords, spec };
  }

  function writeFormatBits(matrix, size, eccLevel, maskId) {
    const bits = getFormatBits(eccLevel, maskId);
    const getBit = (idx) => (bits >> idx) & 1;

    // Copy 1: top-left (bit 14 -> bit 0)
    const c1 = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i++) {
      matrix[c1[i][0]][c1[i][1]] = getBit(14 - i);
    }

    // Copy 2: bottom-left (bits 14..8) & top-right (bits 7..0)
    for (let i = 0; i < 7; i++) {
      matrix[size - 1 - i][8] = getBit(14 - i);
    }
    for (let i = 0; i < 8; i++) {
      matrix[8][size - 8 + i] = getBit(7 - i);
    }
  }

  // ---------------- Text -> Payload Bytes ----------------
  function encodeTextBytes(text) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(text);
    }
    return Uint8Array.from(Buffer.from(text, 'utf8'));
  }

  function buildDataStream(text, totalDataBytes) {
    const raw = encodeTextBytes(text);
    const bitsNeeded = 4 + 8 + raw.length * 8;
    if (bitsNeeded > totalDataBytes * 8) {
      return null;
    }
    const stream = new Uint8Array(totalDataBytes);
    const bits = [];
    const pushBits = (val, count) => {
      for (let i = count - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };

    // Byte mode (0100) + 8-bit length (valid for V1–V9)
    pushBits(0b0100, 4);
    pushBits(raw.length, 8);
    for (let i = 0; i < raw.length; i++) pushBits(raw[i], 8);

    // Terminator (up to 4 zero bits)
    const term = Math.min(4, totalDataBytes * 8 - bits.length);
    pushBits(0, term);

    // Pad to byte boundary
    while (bits.length % 8 !== 0) bits.push(0);

    const usedDataBytes = bits.length / 8;

    // Standard alternating padding bytes 0xEC, 0x11
    let padToggle = 0;
    while (bits.length < totalDataBytes * 8) {
      pushBits(padToggle === 0 ? 0xec : 0x11, 8);
      padToggle ^= 1;
    }

    for (let i = 0; i < totalDataBytes; i++) {
      let b = 0;
      for (let j = 0; j < 8; j++) {
        b = (b << 1) | bits[i * 8 + j];
      }
      stream[i] = b;
    }

    return { stream, usedDataBytes, payloadLen: raw.length };
  }

  /**
   * Build the exact mapping between interleaved stream bit positions
   * and per-block (blockIdx, byteInBlock, bitInByte) descriptors.
   */
  function buildBlockMapping(blockDefs) {
    const numBlocks = blockDefs.length;
    const maxData = Math.max(...blockDefs.map((b) => b.data));
    const maxEcc = Math.max(...blockDefs.map((b) => b.ecc));

    // Sequential offsets into global dataBytes
    const seqOffsets = [];
    let offset = 0;
    for (let b = 0; b < numBlocks; b++) {
      seqOffsets.push(offset);
      offset += blockDefs[b].data;
    }
    const totalDataBytes = offset;

    // Interleaved codeword order: data codewords first, then ECC codewords
    const codewordMap = [];
    for (let i = 0; i < maxData; i++) {
      for (let b = 0; b < numBlocks; b++) {
        if (i < blockDefs[b].data) {
          codewordMap.push({
            blockIdx: b,
            localByte: i,
            isEcc: false,
            globalDataIdx: seqOffsets[b] + i,
          });
        }
      }
    }
    for (let i = 0; i < maxEcc; i++) {
      for (let b = 0; b < numBlocks; b++) {
        if (i < blockDefs[b].ecc) {
          codewordMap.push({
            blockIdx: b,
            localByte: blockDefs[b].data + i,
            isEcc: true,
            globalDataIdx: -1,
          });
        }
      }
    }

    return { seqOffsets, totalDataBytes, codewordMap };
  }

  // ---------------- Bitset Helpers (Uint32Array) ----------------
  function getBit(arr, idx) {
    return (arr[idx >>> 5] >>> (idx & 31)) & 1;
  }
  function setBit(arr, idx, val) {
    if (val) arr[idx >>> 5] |= 1 << (idx & 31);
    else arr[idx >>> 5] &= ~(1 << (idx & 31));
  }
  function xorInto(dst, src) {
    for (let i = 0; i < dst.length; i++) dst[i] ^= src[i];
  }

  /**
   * Solve GF(2) linear system for a single block so free padding bits + ECC bits
   * match the caller's desired QR module values in priority order!
   *
   * Returns:
   *  - codeword: Uint8Array(D + E) — guaranteed valid RS codeword!
   *  - lockedSet: Set of localBitIdx forced by QArt GF(2) solver
   */
  function solveBlockQArt(blockData, blockDef, blockStartGlobal, usedDataBytes, blockConstraints) {
    const D = blockDef.data;
    const E = blockDef.ecc;
    const T = D + E;
    const numBits = T * 8;
    const words = Math.ceil(numBits / 32);

    // Compute baseline valid codeword
    const baseEcc = rsEncode(blockData, E);
    const baseBytes = new Uint8Array(T);
    baseBytes.set(blockData, 0);
    baseBytes.set(baseEcc, D);

    const cur = new Uint32Array(words);
    for (let byteIdx = 0; byteIdx < T; byteIdx++) {
      const byteVal = baseBytes[byteIdx];
      for (let b = 0; b < 8; b++) {
        if ((byteVal >> (7 - b)) & 1) setBit(cur, byteIdx * 8 + b, 1);
      }
    }

    // Identify free data bit indices (strictly after usedDataBytes)
    const freeLocalBits = [];
    for (let localByte = 0; localByte < D; localByte++) {
      const globalIdx = blockStartGlobal + localByte;
      if (globalIdx >= usedDataBytes) {
        for (let b = 0; b < 8; b++) {
          freeLocalBits.push(localByte * 8 + b);
        }
      }
    }

    if (freeLocalBits.length === 0 || blockConstraints.length === 0) {
      return { codeword: baseBytes, lockedBits: new Set(), freeBitCount: freeLocalBits.length };
    }

    // Build basis rows: each row is flipping 1 free data bit + its exact RS parity effect
    const rows = [];
    const zeroData = new Uint8Array(D);
    for (let k = 0; k < freeLocalBits.length; k++) {
      const fBit = freeLocalBits[k];
      const byteIdx = fBit >> 3;
      const bitInByte = 7 - (fBit & 7);
      zeroData[byteIdx] = 1 << bitInByte;
      const ecc = rsEncode(zeroData, E);
      zeroData[byteIdx] = 0;

      const row = new Uint32Array(words);
      setBit(row, fBit, 1);
      for (let ei = 0; ei < E; ei++) {
        const val = ecc[ei];
        if (val === 0) continue;
        for (let b = 0; b < 8; b++) {
          if ((val >> (7 - b)) & 1) setBit(row, (D + ei) * 8 + b, 1);
        }
      }
      rows.push(row);
    }

    // Sort constraints by priority weight descending
    const sorted = blockConstraints.slice().sort((a, b) => b.weight - a.weight);

    let rank = 0;
    const lockedBits = new Set();
    for (let c = 0; c < sorted.length && rank < rows.length; c++) {
      const { localBit, want } = sorted[c];
      // Find unused row with bit localBit == 1
      let pivot = -1;
      for (let r = rank; r < rows.length; r++) {
        if (getBit(rows[r], localBit) === 1) {
          pivot = r;
          break;
        }
      }
      if (pivot === -1) continue; // Already linearly determined

      // Swap pivot into rank
      if (pivot !== rank) {
        const tmp = rows[rank];
        rows[rank] = rows[pivot];
        rows[pivot] = tmp;
      }

      // Eliminate localBit from all subsequent unused rows
      const pivotRow = rows[rank];
      for (let r = rank + 1; r < rows.length; r++) {
        if (getBit(rows[r], localBit) === 1) {
          xorInto(rows[r], pivotRow);
        }
      }

      // Flip cur if needed to satisfy constraint
      if (getBit(cur, localBit) !== want) {
        xorInto(cur, pivotRow);
      }

      lockedBits.add(localBit);
      rank++;
    }

    // Convert cur bitset back to Uint8Array
    const out = new Uint8Array(T);
    for (let byteIdx = 0; byteIdx < T; byteIdx++) {
      let val = 0;
      for (let b = 0; b < 8; b++) {
        val = (val << 1) | getBit(cur, byteIdx * 8 + b);
      }
      out[byteIdx] = val;
    }

    return { codeword: out, lockedBits, freeBitCount: freeLocalBits.length };
  }

  /**
   * Generate a valid QR matrix (optionally QArt-optimized to match target grid!).
   *
   * options:
   *  - version: 2..6 (default 5)
   *  - eccLevel: 'L' | 'M' | 'Q' | 'H' (default 'H')
   *  - maskId: 0..7 or 'auto' (default 'auto')
   *  - useQArt: boolean (default true)
   *  - targetGrid: size×size array of 0/1 (desired color: 1=dark, 0=light)
   *  - weightGrid: size×size array of float >= 0 (priority; 0 = don't care)
   */
  function generate(text, options = {}) {
    const version = options.version || 5;
    const eccLevel = options.eccLevel || 'H';
    const useQArt = options.useQArt !== false;
    const targetGrid = options.targetGrid || null;
    const weightGrid = options.weightGrid || null;
    const requestedMask = options.maskId !== undefined ? options.maskId : 'auto';

    const tpl = buildTemplate(version);
    const { size, fixed, role, bitCoords, spec } = tpl;
    const blockDefs = expandBlocks(spec.blocks[eccLevel]);
    const mapping = buildBlockMapping(blockDefs);
    const ds = buildDataStream(text, mapping.totalDataBytes);
    if (!ds) {
      throw new Error(`Text too long for V${version}-${eccLevel} (max ${mapping.totalDataBytes - 2} bytes)`);
    }

    // Build bit-level cell lookup per block
    const blockBitCells = blockDefs.map(() => []);
    for (let cwIdx = 0; cwIdx < mapping.codewordMap.length; cwIdx++) {
      const cw = mapping.codewordMap[cwIdx];
      for (let b = 0; b < 8; b++) {
        const bitGlobalIdx = cwIdx * 8 + b;
        if (bitGlobalIdx >= bitCoords.length) break;
        const [r, c] = bitCoords[bitGlobalIdx];
        const localBit = cw.localByte * 8 + b;
        blockBitCells[cw.blockIdx].push({ r, c, localBit, isEcc: cw.isEcc, globalDataIdx: cw.globalDataIdx });
      }
    }

    // Remainder bits coords
    const remCoords = bitCoords.slice(mapping.codewordMap.length * 8);

    const candidateMasks =
      requestedMask === 'auto' ? [0, 1, 2, 3, 4, 5, 6, 7] : [Number(requestedMask)];

    let bestResult = null;
    let bestScore = Infinity;

    for (const maskId of candidateMasks) {
      const maskFn = MASK_FNS[maskId];
      const matrix = fixed.map((row) => new Uint8Array(row.map((v) => (v === -1 ? 0 : v))));
      const qartCrafted = Array.from({ length: size }, () => new Uint8Array(size));
      const freeBitMask = Array.from({ length: size }, () => new Uint8Array(size));

      // Solve per block
      let totalFreeBits = 0;
      let totalLockedBits = 0;
      const blockCodewords = [];

      for (let b = 0; b < blockDefs.length; b++) {
        const bDef = blockDefs[b];
        const startGlobal = mapping.seqOffsets[b];
        const blockData = ds.stream.slice(startGlobal, startGlobal + bDef.data);

        const constraints = [];
        const cells = blockBitCells[b];
        for (let i = 0; i < cells.length; i++) {
          const cell = cells[i];
          const isFreeData = !cell.isEcc && cell.globalDataIdx >= ds.usedDataBytes;
          if (isFreeData) freeBitMask[cell.r][cell.c] = 1;
          if (useQArt && targetGrid && weightGrid) {
            const w = weightGrid[cell.r][cell.c];
            if (w > 0) {
              const target = targetGrid[cell.r][cell.c] ? 1 : 0;
              const m = maskFn(cell.r, cell.c) ? 1 : 0;
              // Only constrain free data bits or ECC bits
              if (isFreeData || cell.isEcc) {
                constraints.push({
                  localBit: cell.localBit,
                  want: target ^ m,
                  weight: w,
                  r: cell.r,
                  c: cell.c,
                });
              }
            }
          }
        }

        const solved = useQArt
          ? solveBlockQArt(blockData, bDef, startGlobal, ds.usedDataBytes, constraints)
          : {
              codeword: (() => {
                const out = new Uint8Array(bDef.data + bDef.ecc);
                out.set(blockData, 0);
                out.set(rsEncode(blockData, bDef.ecc), bDef.data);
                return out;
              })(),
              lockedBits: new Set(),
              freeBitCount: cells.filter((cl) => !cl.isEcc && cl.globalDataIdx >= ds.usedDataBytes).length,
            };

        blockCodewords.push(solved.codeword);
        totalFreeBits += solved.freeBitCount;
        totalLockedBits += solved.lockedBits.size;

        // Place solved bits into matrix with mask applied
        for (let i = 0; i < cells.length; i++) {
          const cell = cells[i];
          const byteIdx = cell.localBit >> 3;
          const bitInByte = 7 - (cell.localBit & 7);
          const unmasked = (solved.codeword[byteIdx] >> bitInByte) & 1;
          const masked = unmasked ^ (maskFn(cell.r, cell.c) ? 1 : 0);
          matrix[cell.r][cell.c] = masked;
          if (solved.lockedBits.has(cell.localBit)) {
            qartCrafted[cell.r][cell.c] = 1;
          }
        }
      }

      // Remainder bits: zero unmasked -> maskFn(r,c)
      for (const [rr, cc] of remCoords) {
        role[rr][cc] = ROLE_REMAINDER;
        matrix[rr][cc] = maskFn(rr, cc) ? 1 : 0;
      }

      // Write format info
      writeFormatBits(matrix, size, eccLevel, maskId);

      // Score this mask against targetGrid + weightGrid
      let score = 0;
      let weightedMatches = 0;
      let weightedTotal = 0;
      let strokeHits = 0;
      let strokeTotal = 0;
      if (targetGrid && weightGrid) {
        for (let r = 0; r < size; r++) {
          for (let c = 0; c < size; c++) {
            if (role[r][c] !== ROLE_DATA) continue;
            const w = weightGrid[r][c];
            if (w <= 0) continue;
            const want = targetGrid[r][c] ? 1 : 0;
            const got = matrix[r][c];
            weightedTotal += w;
            if (want === got) weightedMatches += w;
            else score += w;
            if (want === 1) {
              strokeTotal++;
              if (got === 1) strokeHits++;
            }
          }
        }
      } else {
        // Fallback: prefer lower conflict / balanced dark ratio
        let dark = 0;
        for (let r = 0; r < size; r++) {
          for (let c = 0; c < size; c++) dark += matrix[r][c];
        }
        score = Math.abs(dark - (size * size) / 2);
      }

      if (score < bestScore) {
        bestScore = score;
        bestResult = {
          version,
          eccLevel,
          maskId,
          size,
          matrix,
          role: role.map((row) => new Uint8Array(row)),
          qartCrafted,
          freeBitMask,
          blockDefs,
          blockBitCells,
          blockCodewords,
          mapping,
          remCoords,
          usedDataBytes: ds.usedDataBytes,
          totalDataBytes: mapping.totalDataBytes,
          stats: {
            freeBits: totalFreeBits,
            lockedBits: totalLockedBits,
            weightedMatchPct: weightedTotal > 0 ? Math.round((weightedMatches / weightedTotal) * 1000) / 10 : 100,
            strokeMatchPct: strokeTotal > 0 ? Math.round((strokeHits / strokeTotal) * 1000) / 10 : 100,
            conflictScore: Math.round(score * 10) / 10,
          },
        };
      }
    }

    return bestResult;
  }

  /**
   * Compute EXACT Reed-Solomon byte error counts per block if the given
   * sampledMatrix (size×size of 0/1) were scanned right now!
   * Note: this counts corrupted bytes vs each block's max correctable byte errors floor(ecc / 2).
   */
  function evaluateErrorBudget(qr, sampledMatrix) {
    const { maskId, blockDefs, blockBitCells, blockCodewords } = qr;
    const maskFn = MASK_FNS[maskId];

    const perBlock = [];
    let totalByteErrors = 0;
    let totalCapacity = 0;
    let anyOverflow = false;
    let maxUtilization = 0;

    for (let b = 0; b < blockDefs.length; b++) {
      const bDef = blockDefs[b];
      const maxCorrectable = Math.floor(bDef.ecc / 2);
      const cells = blockBitCells[b];
      const ref = blockCodewords[b];
      const T = bDef.data + bDef.ecc;
      const byteHasError = new Uint8Array(T);
      let bitErrors = 0;

      for (let i = 0; i < cells.length; i++) {
        const cell = cells[i];
        const byteIdx = cell.localBit >> 3;
        const bitInByte = 7 - (cell.localBit & 7);
        const refBit = (ref[byteIdx] >> bitInByte) & 1;
        const sampledUnmasked = (sampledMatrix[cell.r][cell.c] ? 1 : 0) ^ (maskFn(cell.r, cell.c) ? 1 : 0);
        if (sampledUnmasked !== refBit) {
          byteHasError[byteIdx] = 1;
          bitErrors++;
        }
      }

      let byteErrors = 0;
      for (let i = 0; i < T; i++) byteErrors += byteHasError[i];

      const util = maxCorrectable > 0 ? byteErrors / maxCorrectable : byteErrors > 0 ? 99 : 0;
      if (util > maxUtilization) maxUtilization = util;
      if (byteErrors > maxCorrectable) anyOverflow = true;

      totalByteErrors += byteErrors;
      totalCapacity += maxCorrectable;
      perBlock.push({
        blockIdx: b,
        byteErrors,
        bitErrors,
        maxCorrectable,
        utilization: Math.round(util * 1000) / 10,
      });
    }

    return {
      valid: !anyOverflow,
      totalByteErrors,
      totalCapacity,
      maxUtilizationPct: Math.round(maxUtilization * 1000) / 10,
      perBlock,
    };
  }

  /**
   * Compute theoretical minimum cell role lookup for fast hit-testing.
   */
  function getModuleByteMap(qr) {
    const { size, blockBitCells } = qr;
    const map = Array.from({ length: size }, () => new Array(size).fill(null));
    for (let b = 0; b < blockBitCells.length; b++) {
      const cells = blockBitCells[b];
      for (let i = 0; i < cells.length; i++) {
        const c = cells[i];
        map[c.r][c.c] = { blockIdx: b, localByte: c.localBit >> 3, localBit: c.localBit, isEcc: c.isEcc };
      }
    }
    return map;
  }

  return {
    VERSION_SPECS,
    ROLE_DATA,
    ROLE_FINDER,
    ROLE_SEPARATOR,
    ROLE_TIMING,
    ROLE_ALIGN,
    ROLE_FORMAT,
    ROLE_DARK,
    ROLE_REMAINDER,
    MASK_FNS,
    rsEncode,
    getFormatBits,
    generate,
    evaluateErrorBudget,
    getModuleByteMap,
  };
});
