'use strict';

const net = require('net');
const { EventEmitter } = require('events');
const { config, amiConfigured } = require('./config');

class AmiClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.host = opts.host || config.ami.host;
    this.port = opts.port || config.ami.port;
    this.user = opts.user || config.ami.user;
    this.secret = opts.secret || config.ami.secret;
    this.socket = null;
    this.buffer = '';
    this.connected = false;
    this.loggedIn = false;
    this._reconnectTimer = null;
    this._pending = new Map();
    this._actionId = 0;
  }

  _requireConfigured() {
    if (!this.user || !this.secret) {
      throw new Error('AMI not configured: set AMI_USER and AMI_SECRET');
    }
  }

  connect() {
    this._requireConfigured();
    if (this.socket) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.socket = net.createConnection({ host: this.host, port: this.port }, () => {
        this.connected = true;
        this._readLoop();
        this._login().then(resolve).catch(reject);
      });
      this.socket.on('error', (err) => {
        this.emit('error', err);
        if (!this.loggedIn) reject(err);
      });
      this.socket.on('close', () => {
        this.connected = false;
        this.loggedIn = false;
        this.socket = null;
        this._scheduleReconnect();
      });
    });
  }

  _scheduleReconnect() {
    if (this._reconnectTimer) return;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (amiConfigured()) {
        this.connect().catch(() => {});
      }
    }, 3000);
  }

  _readLoop() {
    this.socket.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      let idx;
      while ((idx = this.buffer.indexOf('\r\n\r\n')) !== -1) {
        const block = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 4);
        this._handleBlock(block);
      }
    });
  }

  _handleBlock(block) {
    const lines = block.split('\r\n');
    const msg = {};
    for (const line of lines) {
      const colon = line.indexOf(':');
      if (colon === -1) continue;
      const key = line.slice(0, colon).trim();
      const val = line.slice(colon + 1).trim();
      // ПОВТОРЯЮЩИЕСЯ КЛЮЧИ (25.11.2026). Ответ на `Action: Command` содержит
      // несколько строк `Output:` в ОДНОМ блоке. Раньше значение перезаписывалось,
      // и от многострочного вывода оставалась только последняя (пустая) строка —
      // поэтому `pjsip show channelstats` всегда возвращал 0 строк.
      if (Object.prototype.hasOwnProperty.call(msg, key)) {
        if (Array.isArray(msg[key])) msg[key].push(val);
        else msg[key] = [msg[key], val];
      } else {
        msg[key] = val;
      }
    }
    if (msg.Event) {
      this.emit('event', msg);
      return;
    }
    if (msg.Response) {
      const id = msg.ActionID;
      if (id && this._pending.has(id)) {
        const { resolve, reject } = this._pending.get(id);
        this._pending.delete(id);
        if (msg.Response === 'Success' || msg.Response === 'Follows') resolve(msg);
        else reject(new Error(msg.Message || 'AMI action failed'));
      }
      return;
    }
    // ПРОДОЛЖЕНИЕ МНОГОСТРОЧНОГО ОТВЕТА (25.11.2026).
    // `Action: Command` отвечает `Response: Follows`, а сами строки вывода
    // Asterisk шлёт ОТДЕЛЬНЫМИ блоками без Event/Response — только Output и
    // ActionID. Раньше такие блоки молча выбрасывались, поэтому вывод
    // `pjsip show channelstats` всегда был пустым.
    if (Object.keys(msg).length) {
      this.emit('event', { Event: 'AmiOutput', ...msg });
    }
  }

  _write(lines) {
    if (!this.socket) throw new Error('AMI socket not connected');
    const payload = lines.join('\r\n') + '\r\n\r\n';
    this.socket.write(payload);
  }

  async _login() {
    const actionId = String(++this._actionId);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(actionId);
        reject(new Error('AMI login timeout'));
      }, 5000);
      this._pending.set(actionId, {
        resolve: (msg) => {
          clearTimeout(timer);
          this.loggedIn = true;
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this._write([
        'Action: Login',
        `Username: ${this.user}`,
        `Secret: ${this.secret}`,
        'Events: on',
        `ActionID: ${actionId}`,
      ]);
    });
  }

  async action(fields) {
    await this.connect();
    const actionId = String(++this._actionId);
    const lines = ['Action: ' + fields.Action, 'ActionID: ' + actionId];
    for (const [k, v] of Object.entries(fields)) {
      if (k === 'Action') continue;
      lines.push(`${k}: ${v}`);
    }
    return new Promise((resolve, reject) => {
      this._pending.set(actionId, { resolve, reject });
      this._write(lines);
      setTimeout(() => {
        if (this._pending.has(actionId)) {
          this._pending.delete(actionId);
          reject(new Error('AMI action timeout'));
        }
      }, 15000);
    });
  }

  async originate({ channel, context, exten, priority, callerId, variable, timeout, async }) {
    const fields = {
      Action: 'Originate',
      Channel: channel,
      Context: context,
      Exten: exten,
      Priority: String(priority ?? 1),
      CallerID: callerId || '',
      Timeout: String(timeout ?? 30000),
      Async: async ? 'true' : 'false',
    };
    if (variable) fields.Variable = variable;
    return this.action(fields);
  }

  async redirect(channel, context, exten, priority = 1) {
    return this.action({
      Action: 'Redirect',
      Channel: channel,
      Context: context,
      Exten: exten,
      Priority: String(priority),
    });
  }

  async hangup(channel) {
    return this.action({ Action: 'Hangup', Channel: channel });
  }

  /**
   * Список активных каналов (для снятия всех плеч звонка по Linkedid/Uniqueid).
   *
   * Важно: AMI на CoreShowChannels отвечает `Response: Follows` (без списка),
   * а сами каналы приходят отдельными событиями `CoreShowChannel`, завершает
   * поток `CoreShowChannelsComplete`. Раньше возвращался только Follows-ответ,
   * поэтому список всегда был пуст и «Сбросить» не рвал звонок (баг 09.10).
   */
  /**
   * Выполнить CLI-команду Asterisk через AMI Action: Command.
   * Ответ приходит блоком `Response: Success` с несколькими `Output:` —
   * наш парсер собирает их в массив.
   * @returns {Promise<string[]>} строки вывода (пустой массив при ошибке)
   */
  async cliCommand(command, { timeoutMs = 4000 } = {}) {
    await this.connect();
    let resp;
    try {
      resp = await Promise.race([
        this.action({ Action: 'Command', Command: command }),
        new Promise((res) => setTimeout(() => res(null), timeoutMs)),
      ]);
    } catch (_) {
      return [];
    }
    if (!resp || !resp.Output) return [];
    const out = resp.Output;
    return (Array.isArray(out) ? out : [out])
      .map((v) => String(v || '').replace(/\s+$/, ''))
      .filter((v, i, arr) => !(v === '' && i === arr.length - 1));
  }

  async coreShowChannels({ timeoutMs = 5000 } = {}) {
    await this.connect();
    const actionId = String(++this._actionId);
    const list = [];
    const events = this;
    let done = false;
    return new Promise((resolve) => {
      const finish = () => {
        if (done) return;
        done = true;
        events.removeListener('event', onEvent);
        clearTimeout(timer);
        resolve({ List: list });
      };
      const onEvent = (msg) => {
        if (msg.Event === 'CoreShowChannel') list.push(msg);
        else if (msg.Event === 'CoreShowChannelsComplete') finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      events.on('event', onEvent);
      // Follows-ответ по ActionID закрывает _pending; отдельный ACK нам не нужен.
      this.action({ Action: 'CoreShowChannels' }).catch(() => finish());
    });
  }

  async setVar(channel, variable, value) {
    return this.action({
      Action: 'Setvar',
      Channel: channel,
      Variable: variable,
      Value: value,
    });
  }

  /**
   * ЗАНЯТОСТЬ ЭНДПОИНТА (23.11.2026).
   *
   * Жалоба заказчика: «если один разговаривает и приходит ещё один звонок —
   * тому, кто говорит, звонок не поступает, его пропускают. То же самое, если
   * он звонит кому-то: входящий ему не звонит».
   *
   * isEndpointAvailable проверяет только РЕГИСТРАЦИЮ контакта, не занятость.
   * Поэтому buildRingPlan включал в Dial() и того, кто уже в разговоре:
   * Asterisk пытался набрать занятого, тот получал вторую линию или
   * CHANUNAVAIL, а остальные ждали в том же Dial.
   *
   * Здесь спрашиваем у Asterisk состояние каналов (DeviceState):
   *   Not in use / Idle / Unavailable → свободен или выключен
   *   In use / Busy / Ringing        → занят
   *
   * @param {string} endpoint — SIP-эндпоинт (u3474) или номер
   * @returns {Promise<{state:string, inCall:boolean, raw:string|null}>}
   */
  async getEndpointState(endpoint) {
    const want = String(endpoint || '').trim();
    if (!want) return { state: 'unknown', inCall: false, raw: null };
    await this.connect();

    const list = [];
    const events = this;
    let done = false;
    return new Promise((resolve) => {
      const finish = () => {
        if (done) return;
        done = true;
        events.removeListener('event', onEvent);
        clearTimeout(timer);

        // Ищем запись по эндпоинту. Имена бывают:
        //   PJSIP/u3474, u3474, Custom:u3474, PJSIP/u3474-0000001a
        const wantRe = new RegExp(
          '(^|[:/])' + want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[-:])',
          'i'
        );
        const hit = list.find((e) => wantRe.test(String(e.Device || e.State || '')));
        const raw = hit ? String(hit.State || '') : null;
        if (!raw) return resolve({ state: 'unknown', inCall: false, raw: null });

        // ВАЖНО (23.11.2026): «NOT_INUSE» СОДЕРЖИТ подстроку «INUSE», и
        // простая проверка /INUSE/ давала ложное «в разговоре» на свободном
        // эндпоинте. Проверено на живом Asterisk: u3474 отдавал NOT_INUSE,
        // а код показывал inCall=true. Поэтому NOT_INUSE проверяем ПЕРВЫМ и
        // исключаем его из признаков занятости.
        const upper = raw.toUpperCase().replace(/[\s_-]/g, '');
        let state;
        if (/^(NOTINUSE|IDLE|AVAILABLE|FREE)/.test(upper)) {
          state = 'idle';
        } else if (/^(INUSE|BUSY|RINGING|RING|HOLD)/.test(upper)) {
          state = 'in_call';
        } else if (/^(UNAVAILABLE|INVALID|UNKNOWN)/.test(upper)) {
          state = 'offline';
        } else {
          state = 'unknown';
        }
        const inCall = state === 'in_call';
        resolve({ state, inCall, raw });
      };

      // DeviceStateList отдаёт DeviceStateListComplete + по событию на устройство.
      // ВАЖНО (23.11.2026): DeviceStateList отдаёт события с именем
      // DeviceStateChange, а НЕ DeviceState. Первая версия парсера ждала
      // DeviceState и получала пустой список — занятость не определялась
      // вовсе. Проверено на живом Asterisk: типы событий
      //   {"DeviceStateChange":31,"DeviceStateListComplete":1}
      const onEvent = (msg) => {
        if (msg.Event === 'DeviceStateChange' || msg.Event === 'DeviceState') list.push(msg);
        else if (msg.Event === 'DeviceStateListComplete') finish();
      };

      const timer = setTimeout(finish, 3000);
      events.on('event', onEvent);
      this.action({ Action: 'DeviceStateList' }).catch(() => finish());
    });
  }

  /**
   * Кто из списка СЕЙЧАС в разговоре. Один вызов на всех — дешевле, чем
   * N отдельных запросов: DeviceStateList отдаёт все устройства разом.
   *
   * @param {string[]} endpoints — ['u3474', 'u3460', ...]
   * @returns {Promise<Set<string>>} те, кто занят
   */
  async getBusyEndpoints(endpoints) {
    const want = (endpoints || []).map((e) => String(e || '').trim()).filter(Boolean);
    if (!want.length) return new Set();
    await this.connect();

    const list = [];
    const events = this;
    let done = false;
    return new Promise((resolve) => {
      const finish = () => {
        if (done) return;
        done = true;
        events.removeListener('event', onEvent);
        clearTimeout(timer);

        const busy = new Set();
        for (const e of list) {
          const dev = String(e.Device || '');
          // NOT_INUSE содержит «INUSE» подстрокой — проверяем порядок как в
          // getEndpointState: сначала свободен, потом занят (23.11.2026).
          const upper = String(e.State || '').toUpperCase().replace(/[\s_-]/g, '');
          const isFree = /^(NOTINUSE|IDLE|AVAILABLE|FREE)/.test(upper);
          const isBusy = !isFree && /^(INUSE|BUSY|RINGING|RING|HOLD)/.test(upper);
          if (!isBusy) continue;
          for (const w of want) {
            const re = new RegExp('(^|[:/])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[-:])', 'i');
            if (re.test(dev)) { busy.add(w); break; }
          }
        }
        resolve(busy);
      };
      // Имя события — DeviceStateChange (см. комментарий выше).
      const onEvent = (msg) => {
        if (msg.Event === 'DeviceStateChange' || msg.Event === 'DeviceState') list.push(msg);
        else if (msg.Event === 'DeviceStateListComplete') finish();
      };
      const timer = setTimeout(finish, 3000);
      events.on('event', onEvent);
      this.action({ Action: 'DeviceStateList' }).catch(() => finish());
    });
  }

  /**
   * Доступен ли контакт PJSIP-эндпоинта (зарегистрирован ли оператор).
   * Нужно перед переводом: если цель выключила браузер, Dial(PJSIP/u<id>)
   * падает с «No route to destination» и рвёт звонок обоим (инцидент 11.10.2026).
   * Возвращает { available, contacts: [...] }.
   */
  async isEndpointAvailable(endpoint) {
    const want = String(endpoint || '').trim();
    if (!want) return { available: false, contacts: [] };
    await this.connect();
    const actionId = String(++this._actionId);
    const list = [];
    const events = this;
    let done = false;
    return new Promise((resolve) => {
      const finish = () => {
        if (done) return;
        done = true;
        events.removeListener('event', onEvent);
        clearTimeout(timer);
        const mine = list.filter((c) => {
          const aor = String(c.AOR || c.Aor || '');
          const re = new RegExp('(^|/)' + want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i');
          return re.test(aor) || new RegExp('\\b' + want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(String(c.ObjectName || ''));
        });
        const avail = mine.some((c) => /Avail|Reachable|Registered/i.test(String(c.Status || '')));
        resolve({ available: avail, contacts: mine.map((c) => String(c.URI || c.Contact || '')) });
      };
      const onEvent = (msg) => {
        if (msg.Event === 'ContactList') list.push(msg);
        else if (msg.Event === 'ContactListComplete') finish();
      };
      const timer = setTimeout(finish, 4000);
      events.on('event', onEvent);
      this.action({ Action: 'PJSIPShowContacts' }).catch(() => finish());
    });
  }

  async getVar(channel, variable) {
    const res = await this.action({
      Action: 'Getvar',
      Channel: channel,
      Variable: variable,
    });
    return res.Value;
  }

  async bridge(channel1, channel2) {
    return this.action({
      Action: 'Bridge',
      Channel1: channel1,
      Channel2: channel2,
    });
  }

  /**
   * Play DTMF and wait for digit (via channel variable polling — упрощённо для тестов).
   */
  async waitForDtmf(channel, digit, timeoutMs = 10000) {
    const want = String(digit);
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      let val;
      try {
        val = await this.getVar(channel, 'DTMF_DIGIT');
      } catch (_) {
        val = null;
      }
      if (val === want) return true;
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }

  async playDtmf(channel, digits) {
    return this.action({
      Action: 'PlayDTMF',
      Channel: channel,
      Digit: String(digits),
    });
  }

  close() {
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    if (this.socket) this.socket.end();
    this.socket = null;
  }
}

let singleton = null;

function getAmiClient() {
  if (!singleton) singleton = new AmiClient();
  return singleton;
}

module.exports = { AmiClient, getAmiClient, amiConfigured };
