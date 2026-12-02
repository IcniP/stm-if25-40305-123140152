/**
 * tracker-pose.js — Metode B: Pose (MediaPipe Pose Landmarker)
 *
 * Menggunakan @mediapipe/tasks-vision (PoseLandmarker Lite) di browser (WASM + WebGL/CPU).
 * Alur kerja:
 * 1. Deteksi 33 landmark tubuh per frame video live.
 * 2. Ambil Landmark 11 (bahu kiri) & Landmark 12 (bahu kanan) beserta skor visibilitasnya.
 * 3. Hitung titik tengah vertikal bahu: y_mid = (y_11 + y_12) / 2.
 * 4. Normalisasi terhadap lebar bahu (shoulderWidth = hypot(x_12 - x_11, y_12 - y_11))
 *    agar skala sinyal konsisten meski jarak pengguna ke kamera berbeda.
 * 5. Balik tanda (-y_mid / shoulderWidth) sehingga menarik napas (bahu naik)
 *    menghasilkan puncak gelombang ke atas.
 */

const MEDIAPIPE_VISION_CDN =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/+esm';
const MEDIAPIPE_WASM_ROOT =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
const POSE_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';

export class MediaPipePoseTracker {
  constructor() {
    this.landmarker = null;
    this.isLoading = false;
    this.isReady = false;
    this.error = null;
    this.lastVideoTime = -1;
    this.emaWidth = null;
  }

  async init(onStatus) {
    if (this.isReady) return true;
    if (this.isLoading) return false;

    this.isLoading = true;
    this.error = null;

    try {
      if (onStatus) onStatus('Memuat model MediaPipe Pose Landmarker...');
      const vision = await import(MEDIAPIPE_VISION_CDN);
      const { FilesetResolver, PoseLandmarker } = vision;

      const filesetResolver = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_ROOT);

      try {
        this.landmarker = await PoseLandmarker.createFromOptions(filesetResolver, {
          baseOptions: {
            modelAssetPath: POSE_MODEL_URL,
            delegate: 'GPU',
          },
          runningMode: 'VIDEO',
          numPoses: 1,
          minPoseDetectionConfidence: 0.45,
          minPosePresenceConfidence: 0.45,
          minTrackingConfidence: 0.45,
        });
      } catch (_gpuErr) {
        // Fallback to CPU if WebGL delegate fails on certain laptops
        this.landmarker = await PoseLandmarker.createFromOptions(filesetResolver, {
          baseOptions: {
            modelAssetPath: POSE_MODEL_URL,
            delegate: 'CPU',
          },
          runningMode: 'VIDEO',
          numPoses: 1,
          minPoseDetectionConfidence: 0.45,
          minPosePresenceConfidence: 0.45,
          minTrackingConfidence: 0.45,
        });
      }

      this.isReady = true;
      this.isLoading = false;
      if (onStatus) onStatus('MediaPipe Pose siap.');
      return true;
    } catch (err) {
      this.isLoading = false;
      this.error = err?.message || 'Gagal memuat MediaPipe Pose Landmarker.';
      if (onStatus) onStatus(`Error Pose: ${this.error}`);
      return false;
    }
  }

  reset() {
    this.lastVideoTime = -1;
    this.emaWidth = null;
  }

  /**
   * Process one live video frame.
   * Returns { valid, signalY, leftShoulder, rightShoulder, shoulderWidth, visibility }.
   */
  processFrame(videoEl, timestampMs) {
    if (!this.isReady || !this.landmarker) {
      return { valid: false, signalY: null };
    }

    if (videoEl.currentTime === this.lastVideoTime) {
      return { valid: false, skipped: true };
    }
    this.lastVideoTime = videoEl.currentTime;

    const result = this.landmarker.detectForVideo(videoEl, timestampMs);
    if (!result.landmarks || result.landmarks.length === 0) {
      return { valid: false, signalY: null, visibility: 0 };
    }

    const lm = result.landmarks[0];
    const left = lm[11];  // Landmark 11: Left Shoulder
    const right = lm[12]; // Landmark 12: Right Shoulder

    if (!left || !right) {
      return { valid: false, signalY: null, visibility: 0 };
    }

    const visL = left.visibility ?? 1;
    const visR = right.visibility ?? 1;
    const minVis = Math.min(visL, visR);

    if (minVis < 0.35) {
      return {
        valid: false,
        signalY: null,
        leftShoulder: left,
        rightShoulder: right,
        visibility: minVis,
      };
    }

    const rawWidth = Math.hypot(right.x - left.x, right.y - left.y);
    // Smooth shoulder width slowly so normalization doesn't inject high-frequency noise
    if (this.emaWidth === null) {
      this.emaWidth = Math.max(0.08, rawWidth);
    } else {
      this.emaWidth = 0.96 * this.emaWidth + 0.04 * Math.max(0.08, rawWidth);
    }

    const yMid = (left.y + right.y) * 0.5;
    // Invert sign so inhaling (shoulders moving up -> smaller y) produces upward peak
    const signalY = -yMid / this.emaWidth;

    return {
      valid: true,
      signalY,
      leftShoulder: { x: left.x, y: left.y, visibility: visL },
      rightShoulder: { x: right.x, y: right.y, visibility: visR },
      shoulderWidth: this.emaWidth,
      visibility: minVis,
    };
  }
}
