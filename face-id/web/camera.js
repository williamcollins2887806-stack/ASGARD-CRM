/* Камера: живой поток с getUserMedia + фолбэк на нативное фото (iOS/Safari,
   где камера доступна только через input capture). Плюс сжатие кадра до
   разумного размера, чтобы не гонять 8 МБ по мобильной сети. */

const MAX_SIDE = 1280;
const JPEG_QUALITY = 0.9;

export class Camera {
  constructor(videoEl) {
    this.video = videoEl;
    this.stream = null;
    this.facing = 'user';
  }

  get live() {
    return !!(this.stream && this.video && this.video.srcObject);
  }

  static supported() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  async start(facing = 'user') {
    if (!Camera.supported()) {
      throw new Error('Браузер не даёт доступ к камере. Снимите фото кнопкой ниже.');
    }
    await this.stop();
    this.facing = facing;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: facing,
        width: { ideal: 1280 },
        height: { ideal: 960 },
      },
    });
    await this._attach();
  }

  /** Перепривязать уже открытый поток к новому <video> (после перерисовки DOM). */
  async _attach() {
    if (!this.video || !this.stream) return;
    this.video.srcObject = this.stream;
    this.video.setAttribute('playsinline', 'true');
    this.video.muted = true;
    this._paintFacing();
    await this.video.play().catch(() => {});
  }

  /** Подключить поток к элементу, не перезапуская камеру. */
  async bind(videoEl) {
    this.video = videoEl;
    this._paintFacing();
    if (this.stream) await this._attach();
  }

  /** Класс на контейнере: тыловая камера не зеркалится (иначе превью ≠ кадр). */
  _paintFacing() {
    const wrap = this.video && this.video.closest('.cam');
    if (wrap) wrap.classList.toggle('is-back', this.facing !== 'user');
  }

  async switchFacing() {
    await this.start(this.facing === 'user' ? 'environment' : 'user');
  }

  async stop() {
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    if (this.video) this.video.srcObject = null;
  }

  /** Снимок: возвращает { blob, dataUrl, width, height }.
   *  small=true — быстрый кадр для живой подсказки (детекция, не эталон). */
  grab({ mirror = true, small = false } = {}) {
    const v = this.video;
    if (!v || !v.videoWidth) throw new Error('Камера ещё не готова');

    const limit = small ? 480 : MAX_SIDE;
    let w = v.videoWidth;
    let h = v.videoHeight;
    const scale = Math.min(1, limit / Math.max(w, h));
    w = Math.round(w * scale);
    h = Math.round(h * scale);

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (mirror && this.facing === 'user') {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(v, 0, 0, w, h);

    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            reject(new Error('Не удалось сделать снимок'));
            return;
          }
          resolve({ blob, dataUrl: canvas.toDataURL('image/jpeg', JPEG_QUALITY), width: w, height: h });
        },
        'image/jpeg',
        JPEG_QUALITY
      );
    });
  }
}

/** Сжатие уже готового файла с телефона (фолбэк / input capture). */
export async function fileToShot(file) {
  const bitmap = await createImageBitmap(file);
  let w = bitmap.width;
  let h = bitmap.height;
  const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
  w = Math.round(w * scale);
  h = Math.round(h * scale);

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);

  const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', JPEG_QUALITY));
  return {
    blob,
    dataUrl: canvas.toDataURL('image/jpeg', JPEG_QUALITY),
    width: w,
    height: h,
  };
}

/** Резкость по Лапласу — быстрая локальная подсказка до отправки на сервер. */
export function localSharpness(dataUrl) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const max = 160;
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const w = Math.max(8, Math.round(img.width * scale));
      const h = Math.max(8, Math.round(img.height * scale));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, w, h);
      const { data } = ctx.getImageData(0, 0, w, h);

      const gray = new Float32Array(w * h);
      let bright = 0;
      for (let i = 0, p = 0; i < data.length; i += 4, p++) {
        const g = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        gray[p] = g;
        bright += g;
      }
      bright /= w * h;

      let sum = 0;
      let sumSq = 0;
      let n = 0;
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const i = y * w + x;
          const lap = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w];
          sum += lap;
          sumSq += lap * lap;
          n++;
        }
      }
      const mean = sum / (n || 1);
      const variance = sumSq / (n || 1) - mean * mean;
      resolve({ sharpness: Math.max(0, variance), brightness: bright });
    };
    img.onerror = () => resolve({ sharpness: 0, brightness: 0 });
    img.src = dataUrl;
  });
}
