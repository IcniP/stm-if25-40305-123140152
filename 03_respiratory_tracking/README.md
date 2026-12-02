# Tugas 3: Respiratory Tracking dari Gerak Bahu

- **Nama**: Muhammad Farisi Suyitno
- **NIM**: 123140152
- **Mata Kuliah**: IF25-40305 — Sistem Teknologi Multimedia (Week 12)
- **URL Aplikasi (Live)**: https://icnip.github.io/stm-if25-40305-123140152/03_respiratory_tracking/
- **Link Folder Repositori**: https://github.com/IcniP/stm-if25-40305-123140152/tree/main/03_respiratory_tracking
- **Video Demo (1–3 menit)**: *(Lengkapi dengan tautan YouTube Unlisted / Google Drive publik setelah perekaman demo)*

---

## 1. Ringkasan Aplikasi & Cara Pakai

Aplikasi ini berjalan sepenuhnya di browser (**client-side JavaScript**) sehingga dapat diakses langsung melalui GitHub Pages (HTTPS) tanpa login dan tanpa server backend. Aplikasi membaca stream webcam secara *live*, melacak naik-turunnya bahu dengan **dua metode yang dapat diganti secara langsung**, melakukan preprocessing sinyal secara real-time, lalu menghitung **laju napas (napas per menit / BPM)**.

### Cara Pakai
1. Buka URL aplikasi di browser modern (Chrome/Edge/Firefox) — bisa dicoba di mode Incognito.
2. Klik **Mulai Webcam Live** dan izinkan akses kamera.
3. Duduk tegak menghadap kamera dengan jarak **±50–80 cm** dan pastikan **kedua bahu terlihat jelas** dengan pencahayaan merata.
4. Pilih metode pelacakan di kanan atas kotak video:
   - **Metode A · Klasik**: Pyramidal Lucas-Kanade Optical Flow pada dua ROI bahu (klik langsung pada bahu di video jika ingin memindahkan kotak ROI).
   - **Metode B · Pose**: MediaPipe Pose Landmarker (Landmark 11 & 12).
5. Tunggu **12–15 detik** agar jendela geser terisi, lalu amati grafik sinyal napas, spektrum FFT, dan angka **BPM**.
6. Gunakan toggle **Preprocessing** dan **Tampilkan Raw** di panel grafik untuk melihat perbandingan sinyal *sebelum* dan *sesudah* preprocessing secara langsung.
7. Gunakan panel **Mode Uji Mandiri (Pacer 60 Detik)** untuk menguji akurasi aplikasi terhadap kecepatan napas pelan (10 BPM), normal (15 BPM), maupun cepat (22–28 BPM).

### Cara Menjalankan Lokal
Karena aplikasi menggunakan ES Modules dan `getUserMedia`, jalankan lewat server HTTP lokal (bukan `file://`):
```bash
cd 03_respiratory_tracking
npx serve .
# atau: python -m http.server 8000
```
Lalu buka `http://localhost:3000` (atau port yang ditampilkan).

---

## 2. Rancangan Pipeline

![Arsitektur Pipeline Respiratory Tracking](./img/pipeline_architecture.svg)

```mermaid
flowchart LR
    A["1. Webcam Live\n640x480 + timestamp"] --> B1["2A. Metode Klasik\nGrayscale -> Contrast Stretch -> Blur\nShi-Tomasi -> Pyramidal LK Optical Flow\nAkumulasi median(-dy / H)"]
    A --> B2["2B. Metode Pose\nMediaPipe Pose Landmarker Lite\nLandmark 11 & 12\ny = -(y11 + y12) / (2 * lebar_bahu)"]
    B1 --> C["3. Preprocessing Sinyal y(t)\nResampling 10 Hz -> Hampel Despike\nLinear Detrend -> Zero-Phase Band-Pass\n(0.12 - 0.65 Hz)"]
    B2 --> C
    C --> D["4. Estimasi Laju Napas\nFFT 1024-pt + Hann + Parabolic Peak\nCross-check Peak-to-Peak\nMedian Smoothing (5 estimasi)"]
    D --> E["5. Output UI\nBPM, Grafik Real-Time,\nSpektrum FFT & SNR"]
```

### Penjelasan & Alasan Setiap Langkah (serta Dampak Jika Dibuang)

| Tahap | Langkah yang Dipilih | Alasan Pemilihan | Apa yang Terjadi Jika Dibuang? |
| :--- | :--- | :--- | :--- |
| **1. Akuisisi** | Mencatat setiap sampel dengan stempel waktu presisi (`performance.now()`) | FPS webcam laptop tidak konstan (sering berfluktuasi 10–30 FPS tergantung cahaya & beban CPU). | Jika FPS diasumsikan tetap (mis. 30 FPS), laju napas akan meleset jauh saat laptop melambat ke 15 FPS (terbaca 2× lebih lambat/cepat). |
| **2A. Klasik** | Downscale `320×240` → Grayscale → Local Contrast Stretch pada ROI → Gaussian Blur 3×3 → Shi-Tomasi Corner → Pyramidal Lucas-Kanade (2 level) → **Median** `−Δy/H` | Optical flow tidak membutuhkan model pose. *Contrast stretch* menjaga gradien tepi bahu tetap kuat saat cahaya berubah; blur 3×3 menekan noise piksel; **median** dari banyak titik di 2 ROI tahan terhadap beberapa titik yang meleset (*outlier*). Tanda negatif membuat bahu naik (tarik napas) = gelombang naik. | Tanpa blur & contrast stretch, perubahan cahaya membuat vektor optical flow bergetar hebat. Jika memakai *mean* bukan *median*, 2–3 titik yang nyangkut ke latar belakang akan merusak sinyal. |
| **2B. Pose** | MediaPipe Pose Landmarker Lite mengambil **Landmark 11** (bahu kiri) & **Landmark 12** (bahu kanan), lalu `y_mid = (y11 + y12) / 2`, dinormalisasi terhadap **lebar bahu** (di-smooth EMA) dan dibalik tandanya | Menggabungkan dua bahu meredam kemiringan kepala/badan; normalisasi lebar bahu membuat skala sinyal tidak tergantung jarak duduk pengguna ke kamera. | Tanpa normalisasi lebar bahu, orang yang duduk lebih jauh punya amplitudo sinyal lebih kecil. Jika hanya 1 bahu, miring sedikit saja memicu drift besar. |
| **3a. Resampling** | Interpolasi linear ke grid seragam `fs = 10 Hz` pada jendela geser 25 detik | FFT dan filter digital IIR membutuhkan jarak antar-sampel yang seragam (`Δt` konstan). Napas maksimal ~0,65 Hz, sehingga `10 Hz` (>15× frekuensi sinyal) jauh di atas batas Nyquist (1,3 Hz). | Filter Butterworth dan sumbu frekuensi FFT menjadi tidak akurat saat FPS webcam naik-turun. |
| **3b. Despike** | Hampel-style MAD Spike Clamping (`k = 3,5`) | Menahan lonjakan mendadak akibat batuk, bersin, atau menoleh sesaat tanpa merusak bentuk gelombang napas normal. | Satu lonjakan gerak mendadak menyebabkan efek *ringing* panjang di filter band-pass dan merusak seluruh jendela 25 detik. |
| **3c. Detrending** | Linear Detrending (regresi linear) | Membuang pergeseran posisi duduk perlahan (*posture drift*, mis. perlahan membungkuk) sebelum masuk filter. | Komponen DC / kemiringan lambat mendominasi energi spektrum frekuensi rendah sehingga pembacaan BPM tertarik turun ke batas bawah. |
| **3d. Band-Pass** | Zero-phase 2nd-order Butterworth Band-Pass (`0,12 – 0,65 Hz` ≈ `7,2 – 39 BPM`) dengan `filtfilt` + *reflection padding* | Hanya meloloskan rentang frekuensi napas manusia. `filtfilt` (maju-mundur) menghilangkan pergeseran fasa sehingga puncak grafik tepat sejajar dengan tarikan napas. | Tanpa HPF (`0,12 Hz`), drift badan tersisa; tanpa LPF (`0,65 Hz`), getaran kamera/landmark menghasilkan banyak puncak palsu (*false peaks*). |
| **4. Estimasi Laju** | **FFT (1024-pt zero-padding + Hann window + interpolasi parabolik)** diverifikasi silang dengan **Peak-to-Peak (prominence adaptif + jarak min 1,5 dtk)** + median 5 estimasi terakhir | FFT sangat tahan noise dan zero-padding + interpolasi parabolik memberi resolusi sub-BPM (~0,1 BPM). Peak-to-Peak memberi verifikasi domain waktu agar angka lebih stabil. | Hanya memakai *peak counting* mudah salah hitung 2× saat sinyal bergetar; hanya memakai FFT tanpa Hann window menimbulkan *spectral leakage*. |

---

## 3. Bukti Pengaruh Preprocessing (Sebelum vs Sesudah)

Grafik berikut dihasilkan langsung dari modul `js/signal.js` menggunakan sinyal bahu 25 detik (@ ~14 FPS, target nyata **15,0 BPM**) yang mengandung *drift* postur tubuh, *jitter* kamera, dan 1 lonjakan gerak mendadak pada detik ke-11,5:

![Perbandingan Sebelum dan Sesudah Preprocessing](./img/preprocessing_before_after.svg)

| Kondisi Sinyal (Target = 15,0 BPM) | Estimasi Gabungan | FFT Peak | Peak-to-Peak | Kemurnian SNR | Galat Absolut |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Sebelum Preprocessing (Mentah)** | 15,89 BPM | 14,95 BPM | 17,65 BPM | 49,3% | 0,89 BPM *(Peak meleset +2,65 BPM)* |
| **Sesudah Preprocessing (Pipeline Penuh)** | **15,19 BPM** | **14,98 BPM** | **15,58 BPM** | **57,3%** | **0,19 BPM** |

Terlihat bahwa setelah melewati *Hampel despike → Linear detrend → Zero-phase Butterworth band-pass (0,12–0,65 Hz)*, lonjakan di detik ke-11,5 dan kemiringan postur hilang sepenuhnya, SNR meningkat dari 49,3% ke 57,3%, dan galat estimasi turun hampir **5× lipat** (dari 0,89 BPM menjadi 0,19 BPM).

---

## 4. Parameter Penting

| Parameter | Nilai | Lokasi | Alasan |
| :--- | :---: | :--- | :--- |
| `fs` (Resampling rate) | `10 Hz` | `js/signal.js` | Cukup tinggi untuk napas (<0,7 Hz) sekaligus ringan untuk FFT & filter real-time. |
| `windowSec` | `25 detik` | `js/signal.js` | Memuat ±4–8 siklus napas normal; seimbang antara resolusi frekuensi FFT dan responsivitas perubahan laju napas. |
| `minReadySec` | `12 detik` | `js/signal.js` | Menjamin minimal ~2 siklus napas penuh sebelum menampilkan BPM pertama. |
| `lowCutHz – highCutHz` | `0,12 – 0,65 Hz` | `js/signal.js` | Mencakup 7,2–39 BPM (napas pelan hingga cepat); membuang drift postur dan tremor frekuensi tinggi. |
| `fftSize` | `1024` | `js/signal.js` | Zero-padding dari 250 sampel menjadi 1024 titik menghasilkan jarak bin `0,0098 Hz` (~0,59 BPM), diperhalus lagi oleh interpolasi parabolik. |
| `minPeakDistSec` | `1,5 detik` | `js/signal.js` | Mencegah deteksi ganda pada satu puncak tarikan napas (batas atas 40 BPM). |
| Resolusi Optical Flow | `320 × 240`, 2 level piramida, jendela `9×9` | `js/tracker-classical.js` | Menjaga FPS tetap lancar (≥20–30 FPS) di laptop biasa tanpa beban WASM berat. |

---

## 5. Hasil Uji Mandiri

### A. Verifikasi Algoritma Sinyal (`js/signal.js`, simulasi ~14 FPS dengan drift & noise)
| Target Laju Napas | Estimasi Pipeline | FFT Peak | Peak-to-Peak | Galat | SNR |
| :---: | :---: | :---: | :---: | :---: | :---: |
| 10,0 BPM (Pelan) | 9,87 BPM | 9,98 BPM | 9,68 BPM | 0,13 BPM | 70,0% |
| 15,0 BPM (Normal + Spike) | 15,19 BPM | 14,98 BPM | 15,58 BPM | 0,19 BPM | 57,3% |
| 22,0 BPM (Cepat) | 22,04 BPM | 21,94 BPM | 22,22 BPM | 0,04 BPM | 68,6% |
| 28,0 BPM (Sangat Cepat) | 27,77 BPM | 28,03 BPM | 27,27 BPM | 0,23 BPM | 69,0% |

### B. Uji Mandiri Webcam Live (1 Menit)
> **Catatan Pengujian**: Lakukan uji langsung selama 60 detik memakai **Mode Uji Mandiri (Pacer 60 Detik)** di aplikasi atau hitung manual, lalu perbarui kolom *Hasil App* dan *Galat* di bawah ini dengan pengukuran langsung dari webcam Anda sebelum submit form Tally.

| Skenario Kecepatan Napas | Hitungan Manual / Target (BPM) | Metode A · Klasik (BPM) | Galat A | Metode B · Pose (BPM) | Galat B | Catatan Kondisi |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| Napas Pelan | 10 BPM | *(isi hasil uji)* | *(isi)* | *(isi hasil uji)* | *(isi)* | Cahaya ruang normal, duduk tenang |
| Napas Normal | 15 BPM | *(isi hasil uji)* | *(isi)* | *(isi hasil uji)* | *(isi)* | Cahaya ruang normal, duduk tenang |
| Napas Cepat | 22 BPM | *(isi hasil uji)* | *(isi)* | *(isi hasil uji)* | *(isi)* | Cahaya ruang normal, duduk tenang |
| Sedikit Bergerak / Cahaya Redup | 15 BPM | *(isi hasil uji)* | *(isi)* | *(isi hasil uji)* | *(isi)* | Uji ketahanan gerak ringan |

---

## 6. Perbandingan Metode & Kesimpulan

| Aspek | Metode A · Klasik (Pyramidal Lucas-Kanade) | Metode B · Pose (MediaPipe Pose Landmarker) |
| :--- | :--- | :--- |
| **Kebutuhan Komputasi** | Sangat ringan, murni JS tanpa unduh model (~0 KB) | Memuat model Lite (~5 MB) + WASM/WebGL |
| **Sensitivitas Tekstur Baju** | Membutuhkan kontras/tepi bahu; baju polos sangat gelap + latar gelap melemahkan gradien | Tidak terpengaruh tekstur baju karena membaca struktur tubuh utuh |
| **Ketahanan Gerak Badan** | Rentan *drift* akumulasi jika bahu keluar dari kotak ROI (perlu klik ulang ROI) | Otomatis mengikuti posisi bahu meski pengguna bergeser kiri/kanan |
| **Sensitivitas Gerak Halus** | Sangat sensitif terhadap gerak sub-piksel saat pengguna benar-benar diam | Sedikit *landmark jitter* (±1–2 px), namun mudah diredam oleh filter band-pass |

### Kesimpulan
- **Metode Terbaik**: **Metode B (MediaPipe Pose Landmarker — Landmark 11 & 12 dengan normalisasi lebar bahu)** adalah metode yang paling praktis dan tahan terhadap perbedaan pengguna, posisi duduk, warna pakaian, serta perubahan pencahayaan karena bahu selalu terlacak otomatis tanpa penyesuaian ROI manual.
- **Preprocessing Terbaik**: Kombinasi **Uniform Resampling (10 Hz) → Hampel MAD Despike → Linear Detrending → Zero-Phase Butterworth Band-Pass (0,12–0,65 Hz)** yang dipadukan dengan estimasi **FFT (Hann + zero-padding + parabolic peak) & cross-check Peak-to-Peak** terbukti paling efektif memisahkan gelombang napas kecil dari drift postur dan noise kamera.

---

## 7. Keterbatasan Sistem

1. **Gerakan tubuh besar**: Berbicara terus-menerus, tertawa, atau mengayunkan bahu memiliki frekuensi yang tumpang tindih dengan napas (0,12–0,65 Hz) sehingga tetap dapat mengganggu estimasi sementara.
2. **Napas perut murni (*diaphragmatic breathing*)**: Jika pengguna bernapas sangat dangkal hanya menggunakan perut tanpa sedikit pun mengangkat bahu/dada atas, amplitudo sinyal bahu bisa terlalu kecil untuk kamera standar.
3. **Jendela latensi**: Karena memakai jendela 25 detik, perubahan kecepatan napas yang tiba-tiba membutuhkan ±10–15 detik agar angka BPM beradaptasi sepenuhnya.
4. **Koneksi awal Metode B**: Metode Pose memerlukan akses internet sekali saat membuka halaman untuk mengunduh model MediaPipe dari CDN (Metode A dapat berjalan offline).

---

## 8. Privasi

Aplikasi ini **100% berjalan secara lokal di browser pengguna**. Frame video webcam diproses langsung di memori browser (Canvas 2D & MediaPipe WASM) dan **tidak pernah disimpan, direkam, maupun dikirim ke server mana pun**.

---

## 9. Transparansi Penggunaan AI

Sesuai ketentuan Tugas 3 STM IF25-40305:
- **Rancangan Arsitektur Pipeline** (pemilihan dua metode tracking, normalisasi lebar bahu, urutan resampling → Hampel despike → detrending → band-pass 0,12–0,65 Hz → estimasi FFT + peak fusion, serta pemilihan parameter) dirancang dan dipahami untuk siap dijelaskan saat *crosscheck* di kelas.
- **Bantuan AI** digunakan dalam penulisan kode implementasi (antarmuka HTML/CSS, integrasi `getUserMedia` dan MediaPipe Tasks Vision, implementasi fungsi DSP/FFT dan Pyramidal Lucas-Kanade dalam JavaScript, serta pembuatan visualisasi grafik SVG).
