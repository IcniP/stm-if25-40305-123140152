/**
 * signal.js — Signal Processing & Respiratory Rate Estimation Pipeline
 *
 * Pipeline:
 * 1. Timestamped buffer -> Uniform resampling (10 Hz) via linear interpolation
 * 2. Spike clamping (Hampel-style MAD outlier suppression)
 * 3. Linear detrending (removes slow posture drift)
 * 4. Zero-phase 2nd-order Butterworth band-pass filter (0.12–0.65 Hz ≈ 7–39 BPM)
 * 5. Dual estimation:
 *    - FFT spectral peak (Hann window, zero-padded to 1024, parabolic interpolation)
 *    - Adaptive peak-to-peak interval detection
 */

export const SIGNAL_CONFIG = {
  fs: 10,                   // Uniform resampling rate (Hz)
  windowSec: 25,            // Sliding analysis window (seconds)
  minReadySec: 12,          // Minimum seconds before showing BPM estimate
  lowCutHz: 0.12,           // 7.2 BPM lower bound
  highCutHz: 0.65,          // 39.0 BPM upper bound
  minPeakDistSec: 1.5,      // Max 40 BPM for peak detector
  fftSize: 1024,            // Zero-padded FFT length (~0.0098 Hz resolution)
};

/**
 * Compute median of a numeric array.
 */
export function median(arr) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

/**
 * Resample irregular timestamped samples [{ t, y }] onto a uniform grid at `fs` Hz.
 * `t` is in seconds. Returns { times, values, durationSec }.
 */
export function resampleUniform(samples, fs = SIGNAL_CONFIG.fs, windowSec = SIGNAL_CONFIG.windowSec) {
  if (samples.length < 4) {
    return { times: [], values: [], durationSec: 0 };
  }

  const tEnd = samples[samples.length - 1].t;
  const tFirst = samples[0].t;
  const tStart = Math.max(tFirst, tEnd - windowSec);
  const durationSec = tEnd - tStart;

  if (durationSec < 1.0) {
    return { times: [], values: [], durationSec };
  }

  const n = Math.floor(durationSec * fs) + 1;
  const times = new Array(n);
  const values = new Array(n);

  let idx = 0;
  for (let i = 0; i < n; i++) {
    const t = tStart + i / fs;
    times[i] = t;

    while (idx < samples.length - 2 && samples[idx + 1].t < t) {
      idx++;
    }

    const s0 = samples[idx];
    const s1 = samples[Math.min(idx + 1, samples.length - 1)];
    const dt = s1.t - s0.t;
    if (dt <= 1e-6) {
      values[i] = s0.y;
    } else {
      const alpha = Math.max(0, Math.min(1, (t - s0.t) / dt));
      values[i] = s0.y + alpha * (s1.y - s0.y);
    }
  }

  return { times, values, durationSec };
}

/**
 * Hampel-style spike suppression: clamps sudden motion artifacts
 * exceeding `k * MAD` relative to a local median window.
 */
export function clampSpikes(values, halfWin = 5, k = 3.5) {
  const n = values.length;
  if (n < halfWin * 2 + 1) return [...values];

  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const start = Math.max(0, i - halfWin);
    const end = Math.min(n, i + halfWin + 1);
    const slice = values.slice(start, end);
    const med = median(slice);
    const absDevs = slice.map((v) => Math.abs(v - med));
    const mad = median(absDevs) * 1.4826 + 1e-6;
    const diff = values[i] - med;
    if (Math.abs(diff) > k * mad) {
      out[i] = med + Math.sign(diff) * k * mad;
    } else {
      out[i] = values[i];
    }
  }
  return out;
}

/**
 * Remove linear trend (least-squares line) to eliminate slow posture drift.
 */
export function detrendLinear(values) {
  const n = values.length;
  if (n < 2) return [...values];

  const meanX = (n - 1) / 2;
  let meanY = 0;
  for (let i = 0; i < n; i++) meanY += values[i];
  meanY /= n;

  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const dx = i - meanX;
    num += dx * (values[i] - meanY);
    den += dx * dx;
  }

  const slope = den > 1e-12 ? num / den : 0;
  const intercept = meanY - slope * meanX;

  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = values[i] - (slope * i + intercept);
  }
  return out;
}

/**
 * Design 2nd-order Butterworth low-pass or high-pass biquad coefficients.
 */
function designBiquad(type, cutoffHz, fs) {
  const omega = (2 * Math.PI * cutoffHz) / fs;
  const sinW = Math.sin(omega);
  const cosW = Math.cos(omega);
  const q = Math.SQRT1_2; // Butterworth Q = 0.7071
  const alpha = sinW / (2 * q);

  let b0, b1, b2, a0, a1, a2;
  if (type === 'lowpass') {
    b0 = (1 - cosW) / 2;
    b1 = 1 - cosW;
    b2 = (1 - cosW) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosW;
    a2 = 1 - alpha;
  } else {
    b0 = (1 + cosW) / 2;
    b1 = -(1 + cosW);
    b2 = (1 + cosW) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosW;
    a2 = 1 - alpha;
  }

  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
  };
}

function applyBiquad(x, c) {
  const n = x.length;
  const y = new Array(n);
  let x1 = x[0], x2 = x[0];
  let y1 = 0, y2 = 0;

  for (let i = 0; i < n; i++) {
    const xi = x[i];
    const yi = c.b0 * xi + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    y[i] = yi;
    x2 = x1;
    x1 = xi;
    y2 = y1;
    y1 = yi;
  }
  return y;
}

/**
 * Zero-phase forward-backward filter (filtfilt) with reflection padding
 * to prevent edge transients.
 */
function filtfiltBiquad(values, c) {
  const n = values.length;
  if (n < 12) return [...values];

  const pad = Math.min(18, n - 1);
  const padded = new Array(n + 2 * pad);

  for (let i = 0; i < pad; i++) {
    padded[i] = 2 * values[0] - values[pad - i];
  }
  for (let i = 0; i < n; i++) {
    padded[pad + i] = values[i];
  }
  for (let i = 0; i < pad; i++) {
    padded[pad + n + i] = 2 * values[n - 1] - values[n - 2 - i];
  }

  const fwd = applyBiquad(padded, c);
  fwd.reverse();
  const rev = applyBiquad(fwd, c);
  rev.reverse();

  return rev.slice(pad, pad + n);
}

/**
 * Zero-phase band-pass filter (cascade of 2nd-order HPF + 2nd-order LPF).
 */
export function bandpassFilter(
  values,
  fs = SIGNAL_CONFIG.fs,
  lowHz = SIGNAL_CONFIG.lowCutHz,
  highHz = SIGNAL_CONFIG.highCutHz
) {
  const hpf = designBiquad('highpass', lowHz, fs);
  const lpf = designBiquad('lowpass', highHz, fs);
  const highPassed = filtfiltBiquad(values, hpf);
  return filtfiltBiquad(highPassed, lpf);
}

/**
 * In-place radix-2 Cooley-Tukey FFT.
 */
function fftRadix2(re, im) {
  const n = re.length;
  // Bit reversal
  let j = 0;
  for (let i = 0; i < n; i++) {
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
    let m = n >> 1;
    while (m >= 1 && j >= m) {
      j -= m;
      m >>= 1;
    }
    j += m;
  }

  // Butterfly passes
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = (-2 * Math.PI) / size;
    for (let i = 0; i < n; i += size) {
      for (let k = 0; k < half; k++) {
        const angle = step * k;
        const wr = Math.cos(angle);
        const wi = Math.sin(angle);
        const uRe = re[i + k];
        const uIm = im[i + k];
        const vRe = re[i + k + half] * wr - im[i + k + half] * wi;
        const vIm = re[i + k + half] * wi + im[i + k + half] * wr;
        re[i + k] = uRe + vRe;
        im[i + k] = uIm + vIm;
        re[i + k + half] = uRe - vRe;
        im[i + k + half] = uIm - vIm;
      }
    }
  }
}

/**
 * Estimate respiratory rate via FFT with Hann window + zero padding + parabolic peak interpolation.
 * Returns { bpm, peakHz, snr, spectrum: [{ freqHz, bpm, power }] }.
 */
export function estimateRateFFT(
  values,
  fs = SIGNAL_CONFIG.fs,
  lowHz = SIGNAL_CONFIG.lowCutHz,
  highHz = SIGNAL_CONFIG.highCutHz
) {
  const n = values.length;
  const fftSize = SIGNAL_CONFIG.fftSize;
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);

  // Mean-center and apply Hann window
  let mean = 0;
  for (let i = 0; i < n; i++) mean += values[i];
  mean /= n || 1;

  for (let i = 0; i < n; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1 || 1)));
    re[i] = (values[i] - mean) * w;
  }

  fftRadix2(re, im);

  const df = fs / fftSize;
  const minBin = Math.max(1, Math.floor(lowHz / df));
  const maxBin = Math.min(fftSize / 2 - 2, Math.ceil(highHz / df));

  let maxPower = 0;
  let maxIdx = minBin;
  let totalBandPower = 0;
  const spectrum = [];

  for (let k = minBin; k <= maxBin; k++) {
    const power = re[k] * re[k] + im[k] * im[k];
    totalBandPower += power;
    spectrum.push({
      freqHz: k * df,
      bpm: k * df * 60,
      power,
    });
    if (power > maxPower) {
      maxPower = power;
      maxIdx = k;
    }
  }

  // Parabolic interpolation around peak bin for sub-bin accuracy
  let refinedBin = maxIdx;
  if (maxIdx > minBin && maxIdx < maxBin) {
    const pL = Math.sqrt(re[maxIdx - 1] ** 2 + im[maxIdx - 1] ** 2);
    const pC = Math.sqrt(maxPower);
    const pR = Math.sqrt(re[maxIdx + 1] ** 2 + im[maxIdx + 1] ** 2);
    const denom = pL - 2 * pC + pR;
    if (Math.abs(denom) > 1e-12) {
      const delta = 0.5 * (pL - pR) / denom;
      if (Math.abs(delta) <= 1) {
        refinedBin = maxIdx + delta;
      }
    }
  }

  // Spectral purity / SNR: ratio of energy around peak (±2 bins) vs total band energy
  let peakNeighborhood = 0;
  for (let k = Math.max(minBin, maxIdx - 2); k <= Math.min(maxBin, maxIdx + 2); k++) {
    peakNeighborhood += re[k] * re[k] + im[k] * im[k];
  }
  const snr = totalBandPower > 1e-12 ? peakNeighborhood / totalBandPower : 0;

  const peakHz = refinedBin * df;
  return {
    bpm: peakHz * 60,
    peakHz,
    snr,
    spectrum,
  };
}

/**
 * Detect inhalation peaks in the filtered signal and compute BPM from median inter-peak interval.
 * Returns { bpm, peakIndices }.
 */
export function estimateRatePeaks(
  values,
  fs = SIGNAL_CONFIG.fs,
  minDistSec = SIGNAL_CONFIG.minPeakDistSec
) {
  const n = values.length;
  if (n < fs * 5) return { bpm: null, peakIndices: [] };

  let mean = 0;
  for (let i = 0; i < n; i++) mean += values[i];
  mean /= n;

  let variance = 0;
  for (let i = 0; i < n; i++) {
    const d = values[i] - mean;
    variance += d * d;
  }
  const std = Math.sqrt(variance / n);
  if (std < 1e-6) return { bpm: null, peakIndices: [] };

  const minProminence = 0.32 * std;
  const minDistSamples = Math.round(minDistSec * fs);

  // Collect local maxima
  const candidates = [];
  for (let i = 1; i < n - 1; i++) {
    if (values[i] > values[i - 1] && values[i] >= values[i + 1] && values[i] - mean > minProminence * 0.5) {
      candidates.push(i);
    }
  }

  // Greedy non-maximum suppression by minimum peak distance
  const sortedByHeight = [...candidates].sort((a, b) => values[b] - values[a]);
  const selected = [];
  for (const idx of sortedByHeight) {
    const tooClose = selected.some((s) => Math.abs(s - idx) < minDistSamples);
    if (!tooClose) {
      // Check local prominence against nearby troughs
      const leftBound = Math.max(0, idx - minDistSamples);
      const rightBound = Math.min(n - 1, idx + minDistSamples);
      let leftMin = values[idx];
      let rightMin = values[idx];
      for (let j = leftBound; j < idx; j++) if (values[j] < leftMin) leftMin = values[j];
      for (let j = idx + 1; j <= rightBound; j++) if (values[j] < rightMin) rightMin = values[j];
      const prominence = values[idx] - Math.max(leftMin, rightMin);
      if (prominence >= minProminence) {
        selected.push(idx);
      }
    }
  }

  selected.sort((a, b) => a - b);

  if (selected.length < 2) {
    return { bpm: null, peakIndices: selected };
  }

  const intervals = [];
  for (let i = 1; i < selected.length; i++) {
    const dt = (selected[i] - selected[i - 1]) / fs;
    if (dt >= 1.4 && dt <= 9.0) {
      intervals.push(dt);
    }
  }

  if (!intervals.length) {
    return { bpm: null, peakIndices: selected };
  }

  const medInterval = median(intervals);
  return {
    bpm: 60 / medInterval,
    peakIndices: selected,
  };
}

/**
 * Complete signal processing & rate estimation pipeline.
 * @param {Array<{t: number, y: number}>} rawSamples - timestamped samples (seconds)
 * @param {boolean} usePreprocessing - toggle to demonstrate before vs after preprocessing
 */
export function processRespiratorySignal(rawSamples, usePreprocessing = true) {
  const { times, values, durationSec } = resampleUniform(
    rawSamples,
    SIGNAL_CONFIG.fs,
    SIGNAL_CONFIG.windowSec
  );

  if (values.length < 20) {
    return {
      ready: false,
      durationSec,
      times: [],
      rawResampled: [],
      processed: [],
      bpm: null,
      bpmFFT: null,
      bpmPeaks: null,
      peakIndices: [],
      snr: 0,
      quality: 'collecting',
      spectrum: [],
    };
  }

  // Always compute mean-centered raw signal for visual comparison
  const rawMean = values.reduce((a, b) => a + b, 0) / values.length;
  const rawCentered = values.map((v) => v - rawMean);

  let processed;
  if (usePreprocessing) {
    const despiked = clampSpikes(values, 5, 3.5);
    const detrended = detrendLinear(despiked);
    processed = bandpassFilter(detrended, SIGNAL_CONFIG.fs, SIGNAL_CONFIG.lowCutHz, SIGNAL_CONFIG.highCutHz);
  } else {
    processed = rawCentered;
  }

  const ready = durationSec >= SIGNAL_CONFIG.minReadySec;
  if (!ready) {
    return {
      ready: false,
      durationSec,
      times,
      rawResampled: rawCentered,
      processed,
      bpm: null,
      bpmFFT: null,
      bpmPeaks: null,
      peakIndices: [],
      snr: 0,
      quality: 'collecting',
      spectrum: [],
    };
  }

  const fftRes = estimateRateFFT(processed, SIGNAL_CONFIG.fs);
  const peakRes = estimateRatePeaks(processed, SIGNAL_CONFIG.fs);

  // Fuse FFT and Peak estimates (FFT is primary; if Peak agrees closely, blend for stability)
  let fusedBpm = fftRes.bpm;
  if (peakRes.bpm !== null) {
    const diff = Math.abs(fftRes.bpm - peakRes.bpm);
    if (diff <= 4.0) {
      fusedBpm = 0.65 * fftRes.bpm + 0.35 * peakRes.bpm;
    } else if (fftRes.snr < 0.28) {
      fusedBpm = 0.5 * fftRes.bpm + 0.5 * peakRes.bpm;
    }
  }

  // Check if signal amplitude is virtually flat (no motion / frozen camera)
  const procStd = Math.sqrt(
    processed.reduce((acc, v) => acc + v * v, 0) / processed.length
  );

  let quality = 'good';
  if (procStd < 1e-5) {
    quality = 'weak';
  } else if (fftRes.snr >= 0.38) {
    quality = 'good';
  } else if (fftRes.snr >= 0.22) {
    quality = 'fair';
  } else {
    quality = 'noisy';
  }

  return {
    ready: true,
    durationSec,
    times,
    rawResampled: rawCentered,
    processed,
    bpm: fusedBpm,
    bpmFFT: fftRes.bpm,
    bpmPeaks: peakRes.bpm,
    peakIndices: peakRes.peakIndices,
    snr: fftRes.snr,
    quality,
    spectrum: fftRes.spectrum,
  };
}
