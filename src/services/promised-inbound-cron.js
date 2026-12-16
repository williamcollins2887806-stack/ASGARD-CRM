'use strict';
/**
 * Планировщик контроля обещаний «пришлю на почту». (22.11.2026)
 *
 * Раз в час смотрит просроченные обещания: пришло ли письмо/заявка.
 * Не пришло — уведомляет того, кто говорил с клиентом, и даёт номер для
 * перезвона.
 *
 * ПОЧЕМУ РАЗ В ЧАС, А НЕ КАЖДУЮ МИНУТУ. Обещание живёт сутками; проверять
 * чаще незачем, а уведомления чаще раза в сутки — это спам, который
 * перестанут читать.
 */
class PromisedInboundCron {
  constructor(db, log, opts = {}) {
    this.db = db;
    this.log = log || console;
    this.timer = null;
    this.tickMs = opts.tickMs || 60 * 60 * 1000;   // раз в час
    this.busy = false;
    this.notify = opts.notify || null;
  }

  setNotifier(fn) { this.notify = fn; }

  start() {
    if (this.timer) return;
    // Первый прогон через 2 минуты после старта: даём сервису подняться и
    // не мешаем холодному старту.
    const first = setTimeout(() => {
      this.tick().catch((e) => this._warn(e.message));
    }, 2 * 60 * 1000);
    if (first.unref) first.unref();

    this.timer = setInterval(() => {
      this.tick().catch((e) => this._warn(e.message));
    }, this.tickMs);
    if (this.timer.unref) this.timer.unref();
    this._log(`[PromisedInbound] планировщик запущен, интервал ${Math.round(this.tickMs / 60000)} мин`);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const service = require('./promised-inbound');

      // Уведомление: через сервис notify (он пишет в notifications и шлёт push).
      let notifyFn = this.notify;
      if (!notifyFn) {
        let notifySvc = null;
        try { notifySvc = require('./notify'); } catch (_) { notifySvc = null; }
        notifyFn = async (userId, payload) => {
          if (notifySvc && typeof notifySvc.createNotification === 'function') {
            return notifySvc.createNotification(this.db, {
              user_id: userId,
              title: payload.title,
              message: payload.message,
              type: payload.type || 'telephony',
              link: payload.link,
            });
          }
        };
      }

      const stats = await service.runCheck(this.db, {
        notify: notifyFn,
        log: { log: (m) => this._log(m), warn: (m) => this._warn(m) },
      });

      if (stats.checked > 0) {
        this._log(
          `[PromisedInbound] проверено ${stats.checked}, ` +
          `пришло ${stats.arrived}, напомнили ${stats.reminded}`
        );
      }
    } finally {
      this.busy = false;
    }
  }

  _log(m) {
    if (this.log.info) this.log.info(m); else this.log.log(m);
  }

  _warn(m) {
    if (this.log.warn) this.log.warn(m); else this.log.log(m);
  }
}

module.exports = { PromisedInboundCron };
