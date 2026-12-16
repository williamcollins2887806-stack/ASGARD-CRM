/**
 * ASGARD OIL — викинги.
 * Позы бурильщика и бригадира берутся из арт-пака (people/...).
 * Поза переключается по такту качалки: вверх — pull, вниз — idle.
 * Крик бригадира — shout на время ярости; ярл в крике оборачивается к игроку.
 */

const POSE_BY_KEY = {
  brigadier: { idle: 'brigadier-idle', shout: 'brigadier-shout', pull: 'brigadier-pull' },
  'driller-a': { idle: 'driller-a-idle', shout: 'driller-a-shout', pull: 'driller-a-pull' },
  'driller-b': { idle: 'driller-b-idle', shout: 'driller-b-shout', pull: 'driller-b-pull' },
  'driller-c': { idle: 'driller-c-idle', shout: 'driller-c-shout', pull: 'driller-c-pull' },
};

/**
 * Ярлы-директора. Портрет стоит на поле вместо бригадира, когда выбран ярл.
 * Кадров поз у них пока нет — берём единственный портрет на все состояния,
 * но если появятся jarl-<id>-idle/shout, подхватятся автоматически.
 */
export const JARL_POSE_BY_KEY = {
  'oleg-s': { idle: 'jarl-oleg-s', shout: 'jarl-oleg-s', pull: 'jarl-oleg-s' },
  'oleg-v': { idle: 'jarl-oleg-v', shout: 'jarl-oleg-v', pull: 'jarl-oleg-v' },
  andrey: { idle: 'jarl-andrey', shout: 'jarl-andrey', pull: 'jarl-andrey' },
};

/**
 * Мастер стоит спиной к камере, лицом к бригаде, поэтому берёт свой набор
 * кадров. Пока файлов back-* нет, рендерер откатывается на обычные позы —
 * кадр не ломается, а подмена арта не требует правки логики.
 */
export const BACK_POSE_BY_KEY = {
  brigadier: { idle: 'brigadier-back-idle', shout: 'brigadier-back-shout', pull: 'brigadier-back-pull' },
};

export class VikingRenderer {  constructor({ ctx, loader, who = 'brigadier', back = false, hasAsset = null }) {
    this.ctx = ctx;
    this.loader = loader;
    this.who = who;
    // back=true — кадры со спины (мастер смотрит на бригаду, а не в камеру)
    this.back = back;
    // проверка наличия кадра по манифесту: без неё пробный запрос даёт 404
    this.hasAsset = hasAsset;
    this.pose = 'idle';
    this.poseChangedAt = 0;
    /** Последний удачный кадр — чтобы не прыгать на «тройной» front, пока грузится back. */
    this.lastGood = null;
  }

  setWho(who) {
    this.who = who;
    this.pose = 'idle';
    this.lastGood = null;
  }

  /** Кадр готов и не является листом из трёх фигур. */
  usable(img) {
    if (!img?.complete || !img.naturalWidth) return false;
    // Старые листы из трёх фигур лежат отдельными файлами `*.sheet1400.webp`.
    //
    // Раньше здесь стоял размерный порог «ширина ≥ 900 и аспект < 1.6».
    // Под него попадали НОРМАЛЬНЫЕ кадры буровиков: они тоже 1400×1875,
    // а аспект у них 1.34–1.65. Рендерер считал живой кадр «листом» и рисовал
    // вместо викинга узкий серый прямоугольник-заглушку (h × 0.62) — игрок
    // видел его как фигуру, «обрезанную по бокам». Отличаем по имени файла,
    // а не по размеру: sheet-файлы так и называются.
    if (/\.sheet\d*\./i.test(img.src || '')) return false;
    return true;
  }

  // кадр со спины берём только если он реально в паке — иначе лицевой
  imageFor(pose) {
    const jarlMap = JARL_POSE_BY_KEY[this.who];
    const map = jarlMap || POSE_BY_KEY[this.who] || POSE_BY_KEY.brigadier;
    const front = this.loader(`people/${map[pose] || map.idle}.webp`);

    // У ярла один портрет: он лицевой и годится для любого состояния.
    if (jarlMap) {
      if (this.usable(front)) this.lastGood = front;
      return this.usable(front) ? front : this.lastGood;
    }

    // Во время крика ярл оборачивается к игроку: берём лицевой shout.
    // Так и баг «три фигуры из sheet» не всплывает, и крик читается.
    if (pose === 'shout') {
      if (this.usable(front)) {
        this.lastGood = front;
        return front;
      }
      return this.lastGood;
    }

    if (!this.back) {
      if (this.usable(front)) this.lastGood = front;
      return this.usable(front) ? front : this.lastGood;
    }

    const backMap = BACK_POSE_BY_KEY[this.who];
    if (!backMap) {
      if (this.usable(front)) this.lastGood = front;
      return this.usable(front) ? front : this.lastGood;
    }
    const backName = backMap[pose] || backMap.idle;
    if (this.hasAsset && !this.hasAsset(`people/${backName}`)) {
      if (this.usable(front)) this.lastGood = front;
      return this.usable(front) ? front : this.lastGood;
    }
    const back = this.loader(`people/${backName}.webp`);
    if (this.usable(back)) {
      this.lastGood = back;
      return back;
    }
    // Пока back грузится — держим прошлый хороший кадр, а не sheet-front.
    if (this.usable(this.lastGood)) return this.lastGood;
    if (this.usable(front)) {
      this.lastGood = front;
      return front;
    }
    return null;
  }

  /** Поза по такту: работает или отдыхает. */
  poseFromStroke(upstroke) {
    return upstroke ? 'pull' : 'idle';
  }

  /**
   * @param {object} opts { x, y, h, shout, upstroke, now, flip, alpha }
   */
  draw(opts) {
    const { ctx } = this;
    const now = opts.now ?? performance.now();
    let pose = opts.shout ? 'shout' : this.poseFromStroke(opts.upstroke);
    // крик держим минимум 120 мс, чтобы не мигал; shout всегда сразу
    if (pose !== this.pose) {
      if (pose === 'shout' || now - this.poseChangedAt > 120) {
        this.pose = pose;
        this.poseChangedAt = now;
      } else {
        pose = this.pose;
      }
    }

    const img = this.imageFor(pose);
    const h = opts.h ?? 260;
    const x = opts.x ?? 0;
    const y = opts.y ?? 0;
    if (!this.usable(img)) {
      // заглушка до приёмки арта: силуэт, честно помеченный
      ctx.save();
      ctx.globalAlpha = 0.35;
      ctx.fillStyle = '#2E3A59';
      const w = h * 0.62;
      ctx.beginPath();
      ctx.roundRect?.(x - w / 2, y - h, w, h, 18);
      if (!ctx.roundRect) ctx.rect(x - w / 2, y - h, w, h);
      ctx.fill();
      ctx.restore();
      return pose;
    }

    const ratio = img.naturalHeight / img.naturalWidth;
    const w = h / ratio;
    ctx.save();
    if (opts.alpha != null) ctx.globalAlpha = opts.alpha;
    if (opts.flip) {
      ctx.translate(x, y);
      ctx.scale(-1, 1);
      ctx.drawImage(img, -w / 2, -h, w, h);
    } else {
      ctx.drawImage(img, x - w / 2, y - h, w, h);
    }
    ctx.restore();
    return pose;
  }
}
