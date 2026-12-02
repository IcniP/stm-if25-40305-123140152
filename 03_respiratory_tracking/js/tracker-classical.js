/**
 * tracker-classical.js — Metode A: Klasik (Lucas-Kanade Optical Flow)
 *
 * Tanpa model deep learning / pose estimation.
 * Alur kerja:
 * 1. Downscale frame ke 320x240 agar komputasi real-time cepat & stabil.
 * 2. Konversi ke Grayscale (Rec. 601), peregangan kontras lokal di dalam ROI bahu,
 *    dan 3x3 Gaussian blur ringan untuk menekan noise sensor kamera.
 * 3. Deteksi titik fitur (Shi-Tomasi / minimum eigenvalue) pada dua ROI bahu (kiri & kanan).
 * 4. Pelacakan antar-frame menggunakan Pyramidal Lucas-Kanade Optical Flow (2 level)
 *    dengan validasi determinan & batas pergeseran (outlier rejection).
 * 5. Ambil MEDIAN perpindahan vertikal (dy) dari seluruh titik valid pada kedua bahu,
 *    lalu akumulasikan sebagai sinyal y(t) (tanda dibalik agar tarik napas = naik).
 * 6. Re-seed otomatis titik fitur bila jumlah titik aktif turun di bawah ambang.
 */

import { median } from './signal.js';

export class ClassicalOpticalFlowTracker {
  constructor(procWidth = 320, procHeight = 240) {
    this.w = procWidth;
    this.h = procHeight;

    this.workCanvas = document.createElement('canvas');
    this.workCanvas.width = this.w;
    this.workCanvas.height = this.h;
    this.workCtx = this.workCanvas.getContext('2d', { willReadFrequently: true });

    // Default normalized shoulder ROIs [x, y, w, h] in [0..1] video coordinates
    this.defaultRois = [
      { label: 'Bahu Kiri', x: 0.20, y: 0.54, w: 0.20, h: 0.22 },
      { label: 'Bahu Kanan', x: 0.60, y: 0.54, w: 0.20, h: 0.22 },
    ];
    this.rois = this.defaultRois.map((r) => ({ ...r }));

    this.prevPyr = null;
    this.points = []; // [{ x, y, roiIdx }]
    this.accumulatedY = 0;
    this.lastDy = 0;
    this.trackedCount = 0;
    this.nextRoiToPlace = 0;
  }

  reset() {
    this.prevPyr = null;
    this.points = [];
    this.accumulatedY = 0;
    this.lastDy = 0;
    this.trackedCount = 0;
  }

  resetRois() {
    this.rois = this.defaultRois.map((r) => ({ ...r }));
    this.nextRoiToPlace = 0;
    this.reset();
  }

  /**
   * Allow user to click on video canvas to reposition shoulder ROIs.
   * Alternates between left ROI (0) and right ROI (1).
   */
  setRoiCenterNormalized(nx, ny) {
    const idx = this.nextRoiToPlace % 2;
    const roi = this.rois[idx];
    roi.x = Math.max(0.02, Math.min(1 - roi.w - 0.02, nx - roi.w / 2));
    roi.y = Math.max(0.02, Math.min(1 - roi.h - 0.02, ny - roi.h / 2));
    this.nextRoiToPlace = (idx + 1) % 2;
    this.points = []; // force immediate re-seeding inside updated ROI
  }

  /**
   * Extract grayscale buffer, apply mild 3x3 Gaussian blur, and build 2-level pyramid.
   */
  _buildPyramid(videoEl) {
    this.workCtx.drawImage(videoEl, 0, 0, this.w, this.h);
    const rgba = this.workCtx.getImageData(0, 0, this.w, this.h).data;

    const gray = new Float32Array(this.w * this.h);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    }

    // Contrast normalization inside each ROI (CLAHE-like local stretch) for lighting robustness
    for (const r of this.rois) {
      const x0 = Math.max(1, Math.floor(r.x * this.w));
      const y0 = Math.max(1, Math.floor(r.y * this.h));
      const x1 = Math.min(this.w - 2, Math.floor((r.x + r.w) * this.w));
      const y1 = Math.min(this.h - 2, Math.floor((r.y + r.h) * this.h));

      let minV = 255;
      let maxV = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * this.w;
        for (let x = x0; x < x1; x++) {
          const v = gray[row + x];
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
        }
      }
      const range = maxV - minV;
      if (range > 12) {
        const scale = 255 / range;
        for (let y = y0; y < y1; y++) {
          const row = y * this.w;
          for (let x = x0; x < x1; x++) {
            gray[row + x] = (gray[row + x] - minV) * scale;
          }
        }
      }
    }

    // 3x3 Gaussian blur [1 2 1; 2 4 2; 1 2 1] / 16
    const lvl0 = new Float32Array(this.w * this.h);
    for (let y = 1; y < this.h - 1; y++) {
      const rUp = (y - 1) * this.w;
      const rMid = y * this.w;
      const rDn = (y + 1) * this.w;
      for (let x = 1; x < this.w - 1; x++) {
        lvl0[rMid + x] =
          (gray[rUp + x - 1] + 2 * gray[rUp + x] + gray[rUp + x + 1] +
            2 * gray[rMid + x - 1] + 4 * gray[rMid + x] + 2 * gray[rMid + x + 1] +
            gray[rDn + x - 1] + 2 * gray[rDn + x] + gray[rDn + x + 1]) * 0.0625;
      }
    }

    // Level 1 (half resolution: 160x120)
    const w1 = this.w >> 1;
    const h1 = this.h >> 1;
    const lvl1 = new Float32Array(w1 * h1);
    for (let y = 0; y < h1; y++) {
      const sy = y * 2;
      const row0 = sy * this.w;
      const row1 = (sy + 1) * this.w;
      const dstRow = y * w1;
      for (let x = 0; x < w1; x++) {
        const sx = x * 2;
        lvl1[dstRow + x] =
          (lvl0[row0 + sx] + lvl0[row0 + sx + 1] + lvl0[row1 + sx] + lvl0[row1 + sx + 1]) * 0.25;
      }
    }

    return [
      { data: lvl0, w: this.w, h: this.h },
      { data: lvl1, w: w1, h: h1 },
    ];
  }

  /**
   * Shi-Tomasi corner / strong vertical gradient detector inside each shoulder ROI.
   */
  _seedPoints(lvl0) {
    const { data, w, h } = lvl0;
    const maxPerRoi = 24;
    const minDist = 6;
    const newPoints = [];

    this.rois.forEach((roi, roiIdx) => {
      const margin = 6;
      const x0 = Math.max(margin, Math.floor(roi.x * w) + 3);
      const y0 = Math.max(margin, Math.floor(roi.y * h) + 3);
      const x1 = Math.min(w - margin - 1, Math.floor((roi.x + roi.w) * w) - 3);
      const y1 = Math.min(h - margin - 1, Math.floor((roi.y + roi.h) * h) - 3);

      const candidates = [];
      for (let y = y0; y <= y1; y += 2) {
        for (let x = x0; x <= x1; x += 2) {
          let sumIx2 = 0;
          let sumIy2 = 0;
          let sumIxIy = 0;

          for (let wy = -2; wy <= 2; wy++) {
            const row = (y + wy) * w;
            const rowUp = (y + wy - 1) * w;
            const rowDn = (y + wy + 1) * w;
            for (let wx = -2; wx <= 2; wx++) {
              const idx = row + x + wx;
              const ix = (data[idx + 1] - data[idx - 1]) * 0.5;
              const iy = (data[rowDn + x + wx] - data[rowUp + x + wx]) * 0.5;
              sumIx2 += ix * ix;
              sumIy2 += iy * iy;
              sumIxIy += ix * iy;
            }
          }

          // Minimum eigenvalue of structure tensor (Shi-Tomasi score)
          const trace = sumIx2 + sumIy2;
          const diff = sumIx2 - sumIy2;
          const disc = Math.sqrt(diff * diff + 4 * sumIxIy * sumIxIy);
          const minEig = 0.5 * (trace - disc);

          // Also value vertical edges (shoulder silhouette has strong Iy)
          const score = minEig + 0.15 * sumIy2;
          if (score > 45) {
            candidates.push({ x, y, score });
          }
        }
      }

      candidates.sort((a, b) => b.score - a.score);
      const picked = [];
      for (const c of candidates) {
        if (picked.length >= maxPerRoi) break;
        const close = picked.some(
          (p) => (p.x - c.x) * (p.x - c.x) + (p.y - c.y) * (p.y - c.y) < minDist * minDist
        );
        if (!close) {
          picked.push({ x: c.x, y: c.y, roiIdx });
        }
      }

      // Fallback grid if ROI has very low texture (plain shirt)
      if (picked.length < 8) {
        const stepX = Math.max(6, Math.floor((x1 - x0) / 4));
        const stepY = Math.max(6, Math.floor((y1 - y0) / 4));
        for (let y = y0 + 2; y <= y1 - 2; y += stepY) {
          for (let x = x0 + 2; x <= x1 - 2; x += stepX) {
            if (picked.length >= maxPerRoi) break;
            picked.push({ x, y, roiIdx });
          }
        }
      }

      newPoints.push(...picked);
    });

    return newPoints;
  }

  /**
   * Bilinear interpolation helper for sub-pixel optical flow.
   */
  _sampleBilinear(data, w, h, x, y) {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    if (x0 < 0 || y0 < 0 || x0 >= w - 1 || y0 >= h - 1) return 0;
    const fx = x - x0;
    const fy = y - y0;
    const idx = y0 * w + x0;
    const v00 = data[idx];
    const v10 = data[idx + 1];
    const v01 = data[idx + w];
    const v11 = data[idx + w + 1];
    return (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
  }

  /**
   * Track a single point from prevPyr to currPyr using 2-level Pyramidal Lucas-Kanade.
   */
  _trackPointLK(prevPyr, currPyr, px, py) {
    let gx = 0;
    let gy = 0;
    const halfWin = 4; // 9x9 window
    const maxIter = 5;

    for (let lvl = 1; lvl >= 0; lvl--) {
      const scale = lvl === 1 ? 0.5 : 1.0;
      const prev = prevPyr[lvl];
      const curr = currPyr[lvl];
      const x = px * scale;
      const y = py * scale;

      if (lvl === 0) {
        gx *= 2;
        gy *= 2;
      }

      if (x < halfWin + 2 || y < halfWin + 2 || x >= prev.w - halfWin - 2 || y >= prev.h - halfWin - 2) {
        return null;
      }

      // Compute spatial gradients & structure tensor on prev image
      let Gxx = 0, Gyy = 0, Gxy = 0;
      const patchPrev = [];
      const patchIx = [];
      const patchIy = [];

      for (let wy = -halfWin; wy <= halfWin; wy++) {
        for (let wx = -halfWin; wx <= halfWin; wx++) {
          const sx = x + wx;
          const sy = y + wy;
          const val = this._sampleBilinear(prev.data, prev.w, prev.h, sx, sy);
          const ix = (this._sampleBilinear(prev.data, prev.w, prev.h, sx + 1, sy) -
            this._sampleBilinear(prev.data, prev.w, prev.h, sx - 1, sy)) * 0.5;
          const iy = (this._sampleBilinear(prev.data, prev.w, prev.h, sx, sy + 1) -
            this._sampleBilinear(prev.data, prev.w, prev.h, sx, sy - 1)) * 0.5;
          patchPrev.push(val);
          patchIx.push(ix);
          patchIy.push(iy);
          Gxx += ix * ix;
          Gyy += iy * iy;
          Gxy += ix * iy;
        }
      }

      const det = Gxx * Gyy - Gxy * Gxy;
      if (det < 1e-2) return null;
      const invDet = 1 / det;

      let vx = 0;
      let vy = 0;

      for (let iter = 0; iter < maxIter; iter++) {
        let bx = 0;
        let by = 0;
        let k = 0;
        const cx = x + gx + vx;
        const cy = y + gy + vy;

        if (cx < halfWin + 1 || cy < halfWin + 1 || cx >= curr.w - halfWin - 1 || cy >= curr.h - halfWin - 1) {
          return null;
        }

        for (let wy = -halfWin; wy <= halfWin; wy++) {
          for (let wx = -halfWin; wx <= halfWin; wx++) {
            const currVal = this._sampleBilinear(curr.data, curr.w, curr.h, cx + wx, cy + wy);
            const dt = patchPrev[k] - currVal;
            bx += dt * patchIx[k];
            by += dt * patchIy[k];
            k++;
          }
        }

        const dx = (Gyy * bx - Gxy * by) * invDet;
        const dy = (-Gxy * bx + Gxx * by) * invDet;
        vx += dx;
        vy += dy;

        if (dx * dx + dy * dy < 0.0025) break;
      }

      gx += vx;
      gy += vy;
    }

    // Reject unrealistic jump (> 12 px per frame at 320x240)
    if (!Number.isFinite(gx) || !Number.isFinite(gy) || Math.hypot(gx, gy) > 12) {
      return null;
    }

    return { nx: px + gx, ny: py + gy, dx: gx, dy: gy };
  }

  /**
   * Process one live video frame.
   * Returns { valid, signalY, dy, trackedCount, rois, pointsNormalized }.
   */
  processFrame(videoEl) {
    const currPyr = this._buildPyramid(videoEl);

    if (!this.prevPyr || this.points.length < 14) {
      this.points = this._seedPoints(currPyr[0]);
      this.prevPyr = currPyr;
      this.trackedCount = this.points.length;
      return {
        valid: true,
        signalY: this.accumulatedY,
        dy: 0,
        trackedCount: this.trackedCount,
        rois: this.rois,
        pointsNormalized: this.points.map((p) => ({
          x: p.x / this.w,
          y: p.y / this.h,
          roiIdx: p.roiIdx,
        })),
      };
    }

    const nextPoints = [];
    const dys = [];

    for (const pt of this.points) {
      const res = this._trackPointLK(this.prevPyr, currPyr, pt.x, pt.y);
      if (!res) continue;

      // Keep point only if it stays within its ROI bounds (with slight padding)
      const roi = this.rois[pt.roiIdx];
      const rx0 = roi.x * this.w - 4;
      const ry0 = roi.y * this.h - 4;
      const rx1 = (roi.x + roi.w) * this.w + 4;
      const ry1 = (roi.y + roi.h) * this.h + 4;

      if (res.nx >= rx0 && res.nx <= rx1 && res.ny >= ry0 && res.ny <= ry1) {
        nextPoints.push({ x: res.nx, y: res.ny, roiIdx: pt.roiIdx });
        dys.push(res.dy);
      }
    }

    this.prevPyr = currPyr;
    this.trackedCount = nextPoints.length;

    let medDy = 0;
    if (dys.length >= 6) {
      medDy = median(dys);
      // Normalize by frame height and invert sign so inhaling (shoulder up = negative pixel dy) gives +signal
      const normalizedDy = -medDy / this.h;
      this.accumulatedY += normalizedDy;
      this.lastDy = normalizedDy;
    }

    // Re-seed if points drifted out or became too sparse
    if (nextPoints.length < 16) {
      this.points = this._seedPoints(currPyr[0]);
    } else {
      this.points = nextPoints;
    }

    return {
      valid: dys.length >= 6,
      signalY: this.accumulatedY,
      dy: this.lastDy,
      trackedCount: this.trackedCount,
      rois: this.rois,
      pointsNormalized: this.points.map((p) => ({
        x: p.x / this.w,
        y: p.y / this.h,
        roiIdx: p.roiIdx,
      })),
    };
  }
}
