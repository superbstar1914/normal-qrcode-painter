# Normal QR Code Painter

A pure front-end interactive QR code sketching studio. Draw freely or import an image on the canvas — the solver uses GF(2) QArt optimization with minimal line warping, clean splits, and organic extensions to keep your sketch recognizable and scannable with classic 1:1:3:1:1 finder patterns.

## Features

- **Minimal-distortion sketch-to-QR**: Combines GF(2) linear-algebra padding optimization (QArt), bounded stroke warping, clean white-center splits, and curved ink extensions.
- **Interactive canvas**: Brush, eraser, undo/redo, clear, 5 built-in presets, and image-to-sketch tracing (Sobel edge contour / silhouette fill).
- **Keypoint inspector**: Toggle between Final Art, Keypoints View (7 color-coded categories with hover tooltip), and Scanner Binarized View.
- **Live scan verification**: Built-in `jsQR` decoder checks scannability in real time.
- **Vector & raster export**: One-click **SVG** and **PNG** (1200×1200) export.
- **Zero backend**: Runs 100% locally in the browser.

## Run Algorithm Tests

```bash
npm install
node test_algorithm.js
```
