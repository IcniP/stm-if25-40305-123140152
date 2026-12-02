/**
 * app.js — Main Controller for Respiratory Tracking App (STM IF25-40305)
 * Muhammad Farisi Suyitno — 123140152
 */

import { processRespiratorySignal, median, SIGNAL_CONFIG } from './signal.js';
import { ClassicalOpticalFlowTracker } from './tracker-classical.js';
import { MediaPipePoseTracker } from './tracker-pose.js';
import { drawWaveformChart, drawSpectrumChart } from './charts.js';

// DOM Elements
const videoEl = document.getElementById('webcamVideo');
const overlayCanvas = document.getElementById('overlayCanvas');
const overlayCtx = overlayCanvas.getContext('2d');
const waveformCanvas = document.getElementById('waveformCanvas');
const spectrumCanvas = document.getElementById('spectrumCanvas');

const btnStartCam = document.getElementById('btnStartCam');
const btnStopCam = document.getElementById('btnStopCam');
const btnResetSignal = document.getElementById('btnResetSignal');
const btnResetRoi = document.getElementById('btnResetRoi');
const btnExportPng = document.getElementById('btnExportPng');

const btnMethodClassical = document.getElementById('btnMethodClassical');
const btnMethodPose = document.getElementById('btnMethodPose');
const togglePreproc = document.getElementById('togglePreproc');
const toggleShowRaw = document.getElementById('toggleShowRaw');

const cameraPlaceholder = document.getElementById('cameraPlaceholder');
const roiHintBanner = document.getElementById('roiHintBanner');
const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');

const bpmDisplay = document.getElementById('bpmDisplay');
const bpmStatusText = document.getElementById('bpmStatusText');
const bpmCategoryBadge = document.getElementById('bpmCategoryBadge');
const fftBpmValue = document.getElementById('fftBpmValue');
const peakBpmValue = document.getElementById('peakBpmValue');
const snrValue = document.getElementById('snrValue');
const fpsValue = document.getElementById('fpsValue');
const activeMethodBadge = document.getElementById('activeMethodBadge');
const trackerDetailText = document.getElementById('trackerDetailText');
const collectProgressBar = document.getElementById('collectProgressBar');
const collectProgressWrap = document.getElementById('collectProgressWrap');

// Self-Test / Pacer controls
const btnStartSelfTest = document.getElementById('btnStartSelfTest');
const pacerBpmSelect = document.getElementById('pacerBpmSelect');
const selfTestTimerEl = document.getElementById('selfTestTimer');
const pacerPhaseEl = document.getElementById('pacerPhase');
const pacerCircle = document.getElementById('pacerCircle');

// App State
let stream = null;
let isRunning = false;
let rafId = null;
let activeMethod = 'pose'; // 'pose' (Method B) or 'classical' (Method A)
let usePreprocessing = true;
let showRawOverlay = true;

const classicalTracker = new ClassicalOpticalFlowTracker(320, 240);
const poseTracker = new MediaPipePoseTracker();

let rawSamples = []; // [{ t, y }] in seconds
let bpmHistory = [];
let lastAnalysisTime = 0;
let lastResult = null;
let lastTrackData = null;

// FPS measurement
let frameCount = 0;
let fpsLastTime = performance.now();
let currentFps = 0;

// Self-test state
let selfTestActive = false;
let selfTestStartMs = 0;
let selfTestBpmReadings = [];
let selfTestRafId = null;

function setStatus(msg, state = 'idle') {
  statusText.textContent = msg;
  statusDot.className = 'status-dot';
  if (state === 'live') statusDot.classList.add('live');
  else if (state === 'loading') statusDot.classList.add('loading');
  else if (state === 'error') statusDot.classList.add('error');
}

function clearSignalBuffer() {
  rawSamples = [];
  bpmHistory = [];
  lastResult = null;
  classicalTracker.reset();
  poseTracker.reset();
  bpmDisplay.textContent = '--';
  bpmStatusText.textContent = 'Mengumpulkan data bahu (min. 12 detik)...';
  bpmCategoryBadge.textContent = 'Menunggu';
  bpmCategoryBadge.className = 'badge badge-muted';
  fftBpmValue.textContent = '--';
  peakBpmValue.textContent = '--';
  snrValue.textContent = '--';
  collectProgressWrap.style.display = 'block';
  collectProgressBar.style.width = '0%';
  drawWaveformChart(waveformCanvas, null, { showRaw: showRawOverlay, usePreprocessing });
  drawSpectrumChart(spectrumCanvas, null);
}

function updateMethodUI() {
  const isPose = activeMethod === 'pose';
  btnMethodClassical.classList.toggle('active', !isPose);
  btnMethodPose.classList.toggle('active', isPose);
  btnResetRoi.style.display = isPose ? 'none' : 'inline-flex';
  roiHintBanner.style.display = isPose ? 'none' : 'block';
  activeMethodBadge.textContent = isPose
    ? 'Metode B · MediaPipe Pose (LM 11 & 12)'
    : 'Metode A · Lucas-Kanade Optical Flow';
}

async function switchMethod(method) {
  if (activeMethod === method) return;
  activeMethod = method;
  updateMethodUI();
  clearSignalBuffer();

  if (method === 'pose' && !poseTracker.isReady) {
    setStatus('Memuat model MediaPipe Pose...', 'loading');
    const ok = await poseTracker.init((msg) => setStatus(msg, 'loading'));
    if (ok && isRunning) {
      setStatus('Kamera aktif — Metode B (Pose)', 'live');
    } else if (!ok) {
      setStatus('Gagal memuat Pose, beralih ke Metode A (Klasik)', 'error');
      activeMethod = 'classical';
      updateMethodUI();
    }
  } else if (isRunning) {
    setStatus(
      activeMethod === 'pose'
        ? 'Kamera aktif — Metode B (Pose)'
        : 'Kamera aktif — Metode A (Optical Flow)',
      'live'
    );
  }
}

async function startCamera() {
  if (isRunning) return;
  setStatus('Meminta izin kamera...', 'loading');

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: 640 },
        height: { ideal: 480 },
        facingMode: 'user',
      },
      audio: false,
    });

    videoEl.srcObject = stream;
    await videoEl.play();

    overlayCanvas.width = videoEl.videoWidth || 640;
    overlayCanvas.height = videoEl.videoHeight || 480;

    cameraPlaceholder.style.display = 'none';
    btnStartCam.style.display = 'none';
    btnStopCam.style.display = 'inline-flex';
    btnResetSignal.disabled = false;
    btnExportPng.disabled = false;

    if (activeMethod === 'pose' && !poseTracker.isReady) {
      setStatus('Memuat model MediaPipe Pose Landmarker...', 'loading');
      const ok = await poseTracker.init((msg) => setStatus(msg, 'loading'));
      if (!ok) {
        activeMethod = 'classical';
        updateMethodUI();
      }
    }

    clearSignalBuffer();
    isRunning = true;
    fpsLastTime = performance.now();
    frameCount = 0;

    setStatus(
      activeMethod === 'pose'
        ? 'Kamera aktif — Metode B (Pose)'
        : 'Kamera aktif — Metode A (Optical Flow)',
      'live'
    );
    loop();
  } catch (err) {
    setStatus(`Izin kamera ditolak / tidak tersedia: ${err.message}`, 'error');
  }
}

function stopCamera() {
  isRunning = false;
  if (rafId) cancelAnimationFrame(rafId);
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  videoEl.srcObject = null;
  overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
  cameraPlaceholder.style.display = 'flex';
  btnStartCam.style.display = 'inline-flex';
  btnStopCam.style.display = 'none';
  setStatus('Kamera dihentikan', 'idle');
  stopSelfTest();
}

/**
 * Draw tracked shoulder landmarks or optical flow ROIs + feature points on overlay canvas.
 * Note: The video element is mirrored via CSS scaleX(-1), and overlayCanvas is also mirrored via CSS scaleX(-1)
 * so coordinates match 1:1 with video pixels; text labels are un-mirrored when drawn.
 */
function drawOverlay(trackData) {
  const w = overlayCanvas.width;
  const h = overlayCanvas.height;
  overlayCtx.clearRect(0, 0, w, h);

  if (!trackData) return;

  if (activeMethod === 'pose') {
    const l = trackData.leftShoulder;
    const r = trackData.rightShoulder;
    if (l && r) {
      const lx = l.x * w;
      const ly = l.y * h;
      const rx = r.x * w;
      const ry = r.y * h;
      const mx = (lx + rx) / 2;
      const my = (ly + ry) / 2;

      // Shoulder line
      overlayCtx.strokeStyle = trackData.valid ? '#0d9488' : '#e11d48';
      overlayCtx.lineWidth = 3;
      overlayCtx.beginPath();
      overlayCtx.moveTo(lx, ly);
      overlayCtx.lineTo(rx, ry);
      overlayCtx.stroke();

      // Vertical reference tick at midpoint
      overlayCtx.strokeStyle = 'rgba(21, 128, 61, 0.9)';
      overlayCtx.lineWidth = 2;
      overlayCtx.beginPath();
      overlayCtx.moveTo(mx, my - 16);
      overlayCtx.lineTo(mx, my + 16);
      overlayCtx.stroke();

      // Landmark circles (11 & 12)
      for (const pt of [
        { x: lx, y: ly, color: '#0f766e' },
        { x: rx, y: ry, color: '#0f766e' },
        { x: mx, y: my, color: '#16a34a' },
      ]) {
        overlayCtx.beginPath();
        overlayCtx.arc(pt.x, pt.y, 7, 0, Math.PI * 2);
        overlayCtx.fillStyle = pt.color;
        overlayCtx.fill();
        overlayCtx.lineWidth = 2;
        overlayCtx.strokeStyle = '#ffffff';
        overlayCtx.stroke();
      }
    }
  } else {
    // Classical Optical Flow ROIs & tracked corner points
    const rois = trackData.rois || classicalTracker.rois;
    rois.forEach((roi, idx) => {
      const x = roi.x * w;
      const y = roi.y * h;
      const rw = roi.w * w;
      const rh = roi.h * h;

      overlayCtx.strokeStyle = idx === 0 ? '#2563eb' : '#0f766e';
      overlayCtx.lineWidth = 2;
      overlayCtx.setLineDash([6, 4]);
      overlayCtx.strokeRect(x, y, rw, rh);
      overlayCtx.setLineDash([]);

      overlayCtx.fillStyle = idx === 0 ? 'rgba(37, 99, 235, 0.12)' : 'rgba(15, 118, 110, 0.12)';
      overlayCtx.fillRect(x, y, rw, rh);
    });

    const pts = trackData.pointsNormalized || [];
    for (const p of pts) {
      overlayCtx.beginPath();
      overlayCtx.arc(p.x * w, p.y * h, 3.2, 0, Math.PI * 2);
      overlayCtx.fillStyle = p.roiIdx === 0 ? '#3b82f6' : '#14b8a6';
      overlayCtx.fill();
    }
  }
}

function classifyBpm(bpm) {
  if (bpm < 12) return { label: 'Napas Pelan', cls: 'badge badge-cyan' };
  if (bpm <= 20) return { label: 'Normal (12–20)', cls: 'badge badge-emerald' };
  if (bpm <= 28) return { label: 'Agak Cepat', cls: 'badge badge-amber' };
  return { label: 'Napas Cepat', cls: 'badge badge-rose' };
}

function updateMetricsUI(result) {
  const pct = Math.min(100, (result.durationSec / SIGNAL_CONFIG.minReadySec) * 100);
  collectProgressBar.style.width = `${pct.toFixed(0)}%`;

  if (!result.ready) {
    collectProgressWrap.style.display = 'block';
    const remain = Math.max(0, Math.ceil(SIGNAL_CONFIG.minReadySec - result.durationSec));
    bpmDisplay.textContent = '--';
    bpmStatusText.textContent = `Mengumpulkan data... (${remain} dtk lagi)`;
    bpmCategoryBadge.textContent = 'Kalibrasi';
    bpmCategoryBadge.className = 'badge badge-muted';
    return;
  }

  collectProgressWrap.style.display = 'none';

  // Smooth BPM over last 5 estimates using median to prevent jitter
  if (Number.isFinite(result.bpm)) {
    bpmHistory.push(result.bpm);
    if (bpmHistory.length > 5) bpmHistory.shift();
  }
  const smoothBpm = bpmHistory.length ? median(bpmHistory) : result.bpm;

  if (result.quality === 'weak') {
    bpmDisplay.textContent = '--';
    bpmStatusText.textContent = 'Gerak bahu terlalu kecil — pastikan bahu terlihat jelas.';
    bpmCategoryBadge.textContent = 'Sinyal Lemah';
    bpmCategoryBadge.className = 'badge badge-amber';
  } else {
    bpmDisplay.textContent = smoothBpm.toFixed(1);
    const cat = classifyBpm(smoothBpm);
    bpmCategoryBadge.textContent = cat.label;
    bpmCategoryBadge.className = cat.cls;

    if (result.quality === 'good') {
      bpmStatusText.textContent = `Sinyal stabil · Jendela ${result.durationSec.toFixed(0)} dtk`;
    } else if (result.quality === 'fair') {
      bpmStatusText.textContent = `Sinyal cukup · Tetap duduk tenang (${result.durationSec.toFixed(0)} dtk)`;
    } else {
      bpmStatusText.textContent = `Terdeteksi noise/gerak badan · Tunggu stabilisasi`;
    }

    if (selfTestActive) {
      selfTestBpmReadings.push(smoothBpm);
    }
  }

  fftBpmValue.textContent = result.bpmFFT ? `${result.bpmFFT.toFixed(1)}` : '--';
  peakBpmValue.textContent = result.bpmPeaks ? `${result.bpmPeaks.toFixed(1)}` : '--';
  snrValue.textContent = `${Math.round(result.snr * 100)}%`;
}

function updateSelfTest(nowMs) {
  if (!selfTestActive) return;

  const elapsedSec = (nowMs - selfTestStartMs) / 1000;
  const targetBpm = Number(pacerBpmSelect.value) || 15;
  const periodSec = 60 / targetBpm;
  const phase = (elapsedSec % periodSec) / periodSec; // 0..1

  // Smooth sinusoidal pacer: 0..0.45 inhale, 0.45..1.0 exhale
  const isInhale = phase < 0.45;
  const scale = isInhale
    ? 0.72 + 0.48 * Math.sin((phase / 0.45) * (Math.PI / 2))
    : 0.72 + 0.48 * Math.cos(((phase - 0.45) / 0.55) * (Math.PI / 2));

  pacerCircle.style.transform = `scale(${scale.toFixed(3)})`;
  pacerCircle.classList.toggle('inhale', isInhale);
  pacerPhaseEl.textContent = isInhale ? 'Tarik Napas...' : 'Hembuskan...';

  const remain = Math.max(0, 60 - elapsedSec);
  selfTestTimerEl.textContent = `${Math.ceil(remain)} dtk`;

  if (elapsedSec >= 60) {
    const avgBpm = selfTestBpmReadings.length
      ? selfTestBpmReadings.reduce((a, b) => a + b, 0) / selfTestBpmReadings.length
      : null;
    stopSelfTest();
    if (avgBpm !== null) {
      const err = Math.abs(avgBpm - targetBpm);
      pacerPhaseEl.textContent = `Selesai! Rata-rata App: ${avgBpm.toFixed(1)} BPM (Target ${targetBpm}, Galat ${err.toFixed(1)} BPM)`;
    } else {
      pacerPhaseEl.textContent = 'Selesai! (Pastikan kamera aktif selama 60 detik)';
    }
  }
}

function stopSelfTest() {
  selfTestActive = false;
  if (selfTestRafId) {
    cancelAnimationFrame(selfTestRafId);
    selfTestRafId = null;
  }
  btnStartSelfTest.textContent = 'Mulai Uji 60 dtk';
  pacerCircle.style.transform = 'scale(0.85)';
  pacerCircle.classList.remove('inhale');
}

function selfTestLoop() {
  if (!selfTestActive) return;
  updateSelfTest(performance.now());
  if (selfTestActive) {
    selfTestRafId = requestAnimationFrame(selfTestLoop);
  }
}

function loop() {
  if (!isRunning) return;

  const nowMs = performance.now();
  const nowSec = nowMs / 1000;

  if (videoEl.readyState >= 2) {
    frameCount++;
    if (nowMs - fpsLastTime >= 1000) {
      currentFps = Math.round((frameCount * 1000) / (nowMs - fpsLastTime));
      fpsValue.textContent = `${currentFps} FPS`;
      frameCount = 0;
      fpsLastTime = nowMs;
    }

    if (activeMethod === 'pose') {
      const res = poseTracker.processFrame(videoEl, nowMs);
      if (!res.skipped) {
        lastTrackData = res;
        if (res.valid && Number.isFinite(res.signalY)) {
          rawSamples.push({ t: nowSec, y: res.signalY });
          trackerDetailText.textContent = `Visibilitas bahu: ${Math.round(res.visibility * 100)}% · Lebar bahu: ${(res.shoulderWidth * 100).toFixed(0)}% frame`;
        } else {
          trackerDetailText.textContent = 'Bahu tidak terdeteksi — mundur sedikit agar kedua bahu masuk frame.';
        }
      }
    } else {
      const res = classicalTracker.processFrame(videoEl);
      lastTrackData = res;
      if (res.valid && Number.isFinite(res.signalY)) {
        rawSamples.push({ t: nowSec, y: res.signalY });
        trackerDetailText.textContent = `Titik Lucas-Kanade aktif: ${res.trackedCount} titik (klik video untuk pindah ROI)`;
      } else {
        trackerDetailText.textContent = 'Mencari fitur tekstur pada ROI bahu...';
      }
    }

    // Prune buffer to last 32 seconds
    const cutoff = nowSec - (SIGNAL_CONFIG.windowSec + 7);
    while (rawSamples.length > 0 && rawSamples[0].t < cutoff) {
      rawSamples.shift();
    }

    drawOverlay(lastTrackData);

    // Run signal processing & redraw charts every 250ms (4 Hz UI refresh)
    if (nowMs - lastAnalysisTime >= 250) {
      lastAnalysisTime = nowMs;
      lastResult = processRespiratorySignal(rawSamples, usePreprocessing);
      updateMetricsUI(lastResult);
      drawWaveformChart(waveformCanvas, lastResult, {
        showRaw: showRawOverlay,
        usePreprocessing,
      });
      drawSpectrumChart(spectrumCanvas, lastResult);
    }
  }

  rafId = requestAnimationFrame(loop);
}

// Click on video/overlay to reposition Classical ROI
overlayCanvas.addEventListener('click', (e) => {
  if (activeMethod !== 'classical' || !isRunning) return;
  const rect = overlayCanvas.getBoundingClientRect();
  // Mirror X because canvas is displayed with scaleX(-1)
  const nx = 1 - (e.clientX - rect.left) / rect.width;
  const ny = (e.clientY - rect.top) / rect.height;
  classicalTracker.setRoiCenterNormalized(nx, ny);
});

// Event Listeners
btnStartCam.addEventListener('click', startCamera);
btnStopCam.addEventListener('click', stopCamera);
btnResetSignal.addEventListener('click', clearSignalBuffer);
btnResetRoi.addEventListener('click', () => {
  classicalTracker.resetRois();
  clearSignalBuffer();
});

btnMethodClassical.addEventListener('click', () => switchMethod('classical'));
btnMethodPose.addEventListener('click', () => switchMethod('pose'));

togglePreproc.addEventListener('change', (e) => {
  usePreprocessing = e.target.checked;
  bpmHistory = [];
  if (lastResult) {
    lastResult = processRespiratorySignal(rawSamples, usePreprocessing);
    updateMetricsUI(lastResult);
    drawWaveformChart(waveformCanvas, lastResult, {
      showRaw: showRawOverlay,
      usePreprocessing,
    });
    drawSpectrumChart(spectrumCanvas, lastResult);
  }
});

toggleShowRaw.addEventListener('change', (e) => {
  showRawOverlay = e.target.checked;
  if (lastResult) {
    drawWaveformChart(waveformCanvas, lastResult, {
      showRaw: showRawOverlay,
      usePreprocessing,
    });
  }
});

btnStartSelfTest.addEventListener('click', () => {
  if (selfTestActive) {
    stopSelfTest();
    pacerPhaseEl.textContent = 'Uji mandiri dibatalkan.';
    return;
  }
  selfTestActive = true;
  selfTestStartMs = performance.now();
  selfTestBpmReadings = [];
  btnStartSelfTest.textContent = 'Hentikan Uji';
  selfTestTimerEl.textContent = '60 dtk';
  selfTestLoop();
});

btnExportPng.addEventListener('click', () => {
  const link = document.createElement('a');
  link.download = `respiratory_waveform_${activeMethod}_${usePreprocessing ? 'filtered' : 'raw'}.png`;
  link.href = waveformCanvas.toDataURL('image/png');
  link.click();
});

// Initial UI setup
updateMethodUI();
drawWaveformChart(waveformCanvas, null, { showRaw: showRawOverlay, usePreprocessing });
drawSpectrumChart(spectrumCanvas, null);
