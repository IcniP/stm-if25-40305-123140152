/**
 * charts.js — Real-time High-DPI Canvas Renderers (Light Clinical Theme)
 * 1. Respiratory Waveform Chart (Raw vs. Preprocessed + Inhalation Peaks)
 * 2. FFT Frequency Spectrum Chart (0.12–0.65 Hz / 7–39 BPM)
 */

function prepCanvas(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(240, Math.floor(rect.width));
  const h = Math.max(120, Math.floor(rect.height));

  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }

  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

/**
 * Draw real-time respiratory waveform (last ~25 seconds).
 */
export function drawWaveformChart(canvas, result, options = {}) {
  const { showRaw = true, usePreprocessing = true } = options;
  const { ctx, w, h } = prepCanvas(canvas);

  // White/clinical paper fill (also ensures clean PNG export)
  ctx.fillStyle = '#fbfcfb';
  ctx.fillRect(0, 0, w, h);

  const padL = 12;
  const padR = 12;
  const padT = 18;
  const padB = 24;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  ctx.strokeStyle = '#e5ece8';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = padT + (plotH * i) / 4;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(w - padR, y);
    ctx.stroke();
  }

  // Zero baseline
  const midY = padT + plotH * 0.5;
  ctx.strokeStyle = '#cbd5d1';
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(padL, midY);
  ctx.lineTo(w - padR, midY);
  ctx.stroke();
  ctx.setLineDash([]);

  const proc = result?.processed || [];
  const raw = result?.rawResampled || [];
  const times = result?.times || [];

  if (proc.length < 2) {
    ctx.fillStyle = '#64748b';
    ctx.font = '12px "Plus Jakarta Sans", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Menunggu sinyal gerak bahu dari webcam...', w / 2, h / 2);
    return;
  }

  const maxAbsProc = Math.max(1e-4, ...proc.map((v) => Math.abs(v)));
  const maxAbsRaw = Math.max(1e-4, ...raw.map((v) => Math.abs(v)));

  const n = proc.length;
  const mapX = (i) => padL + (i / (n - 1)) * plotW;

  // 1. Optional Raw signal trace (ochre/amber)
  if (showRaw && usePreprocessing && raw.length === n) {
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = mapX(i);
      const y = midY - (raw[i] / (maxAbsRaw * 1.15)) * (plotH * 0.45);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = 'rgba(217, 119, 6, 0.45)';
    ctx.lineWidth = 1.4;
    ctx.stroke();
  }

  // 2. Main active signal (Deep Clinical Teal or Ochre when raw-only)
  const strokeColor = usePreprocessing ? '#0f766e' : '#d97706';
  const fillTop = usePreprocessing
    ? 'rgba(15, 118, 110, 0.16)'
    : 'rgba(217, 119, 6, 0.14)';

  ctx.beginPath();
  for (let i = 0; i < n; i++) {
    const x = mapX(i);
    const y = midY - (proc[i] / (maxAbsProc * 1.15)) * (plotH * 0.44);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 2.2;
  ctx.lineJoin = 'round';
  ctx.stroke();

  // Area fill under curve to baseline
  ctx.lineTo(mapX(n - 1), midY);
  ctx.lineTo(mapX(0), midY);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
  grad.addColorStop(0, fillTop);
  grad.addColorStop(0.55, 'rgba(15, 118, 110, 0.02)');
  grad.addColorStop(1, 'rgba(15, 118, 110, 0.0)');
  ctx.fillStyle = grad;
  ctx.fill();

  // 3. Inhalation peak markers
  const peaks = result?.peakIndices || [];
  for (const idx of peaks) {
    if (idx < 0 || idx >= n) continue;
    const x = mapX(idx);
    const y = midY - (proc[idx] / (maxAbsProc * 1.15)) * (plotH * 0.44);

    ctx.beginPath();
    ctx.arc(x, y, 4.2, 0, Math.PI * 2);
    ctx.fillStyle = '#15803d';
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.6;
    ctx.stroke();
  }

  // 4. Time axis labels
  const dur = times.length >= 2 ? times[times.length - 1] - times[0] : 0;
  ctx.fillStyle = '#52635d';
  ctx.font = '10px "IBM Plex Mono", monospace';
  ctx.textAlign = 'left';
  ctx.fillText(`-${dur.toFixed(0)} dtk`, padL, h - 6);
  ctx.textAlign = 'center';
  ctx.fillText(`-${(dur / 2).toFixed(0)} dtk`, padL + plotW / 2, h - 6);
  ctx.textAlign = 'right';
  ctx.fillText('Sekarang', w - padR, h - 6);
}

/**
 * Draw FFT Frequency Spectrum (7 - 39 BPM band).
 */
export function drawSpectrumChart(canvas, result) {
  const { ctx, w, h } = prepCanvas(canvas);
  ctx.fillStyle = '#fbfcfb';
  ctx.fillRect(0, 0, w, h);

  const padL = 10;
  const padR = 10;
  const padT = 14;
  const padB = 22;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const spectrum = result?.spectrum || [];
  if (!spectrum.length) {
    ctx.fillStyle = '#64748b';
    ctx.font = '11px "Plus Jakarta Sans", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Spektrum FFT muncul setelah ≥ 12 dtk data terkumpul', w / 2, h / 2);
    return;
  }

  const maxPower = Math.max(1e-9, ...spectrum.map((s) => s.power));
  const peakBpm = result?.bpmFFT || 0;

  ctx.beginPath();
  spectrum.forEach((pt, i) => {
    const x = padL + (i / (spectrum.length - 1)) * plotW;
    const y = padT + plotH - (pt.power / maxPower) * (plotH - 6);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = '#1d4ed8';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.lineTo(padL + plotW, padT + plotH);
  ctx.lineTo(padL, padT + plotH);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
  grad.addColorStop(0, 'rgba(29, 78, 216, 0.22)');
  grad.addColorStop(1, 'rgba(29, 78, 216, 0.02)');
  ctx.fillStyle = grad;
  ctx.fill();

  const minBpm = spectrum[0].bpm;
  const maxBpm = spectrum[spectrum.length - 1].bpm;
  if (peakBpm >= minBpm && peakBpm <= maxBpm) {
    const px = padL + ((peakBpm - minBpm) / (maxBpm - minBpm)) * plotW;
    ctx.strokeStyle = '#0f766e';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(px, padT);
    ctx.lineTo(px, padT + plotH);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = '#0f766e';
    ctx.font = 'bold 10px "IBM Plex Mono", monospace';
    ctx.textAlign = px > w * 0.75 ? 'right' : 'left';
    ctx.fillText(`${peakBpm.toFixed(1)} BPM`, px + (px > w * 0.75 ? -4 : 4), padT + 10);
  }

  ctx.fillStyle = '#52635d';
  ctx.font = '10px "IBM Plex Mono", monospace';
  ctx.textAlign = 'center';
  for (const tick of [10, 15, 20, 25, 30, 35]) {
    if (tick < minBpm || tick > maxBpm) continue;
    const tx = padL + ((tick - minBpm) / (maxBpm - minBpm)) * plotW;
    ctx.fillText(`${tick}`, tx, h - 5);
  }
}
