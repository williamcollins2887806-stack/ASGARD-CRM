/**
 * Мост к SMB-серверу офиса через долгоживущий Python-процесс.
 *
 * Зачем: ядро CIFS на проде не умеет кириллицу (нет nls_utf8), а FUSE-мост
 * на каждый файл делает отдельный stat — 45 записей давали 87 секунд.
 * Один SMB2 QUERY_DIRECTORY возвращает имена, размеры и даты сразу: 0.06 с.
 *
 * Процесс держит TCP-соединение, общение — JSON построчно по stdio.
 * Упал — перезапускаем с backoff, запросы в очереди.
 */
const { spawn } = require('child_process');
const path = require('path');
const readline = require('readline');

const PY = process.env.SMB_BRIDGE_PYTHON || '/usr/bin/python3';
const SCRIPT = process.env.SMB_BRIDGE_SCRIPT || path.join(__dirname, '..', '..', 'tools', 'asgard-smb', 'smb_bridge.py');

class SmbBridge {
  constructor() {
    this.proc = null;
    this.rl = null;
    this.pending = new Map();
    this.seq = 0;
    this.ready = false;
    this.starting = null;
    this.restartTimer = null;
    this.backoff = 1000;
    this.lastError = null;
  }

  /** Запускает процесс один раз; повторные вызовы ждут тот же старт. */
  start() {
    if (this.proc && this.ready) return Promise.resolve();
    if (this.starting) return this.starting;

    this.starting = new Promise((resolve, reject) => {
      const env = {
        ...process.env,
        SMB_HOST: process.env.SMB_HOST || '192.168.22.10',
        SMB_SHARE: process.env.SMB_SHARE || 'WorkFolder',
        // Логин с доменом: сервер принимает только бэкслэш. В .env он записан
        // двойным (bash съедает escape), здесь — обычная JS-строка с одним.
        SMB_USER: process.env.SMB_USER || 'asgard\\userfolder',
        SMB_PASSWORD: process.env.SMB_PASSWORD || '',
      };

      const proc = spawn(PY, [SCRIPT], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      this.proc = proc;

      const rl = readline.createInterface({ input: proc.stdout });
      this.rl = rl;

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('SMB-мост не ответил за 20 с'));
      }, 20000);

      rl.on('line', (line) => {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (_) {
          return;
        }

        // Первое сообщение — «готов» после рукопожатия
        if (msg.ready !== undefined && !settled) {
          settled = true;
          clearTimeout(timer);
          this.ready = !!msg.ready;
          if (msg.ready) {
            this.backoff = 1000;
            resolve();
          } else {
            this.lastError = msg.error || 'мост не подключился';
            // Процесс уже завершится сам (main() делает return), но на случай
            // зависшего — убиваем, чтобы не копить зомби в памяти.
            try { proc.kill(); } catch (_) { /* уже мёртв */ }
            reject(new Error(this.lastError));
          }
          return;
        }

        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg);
        else entry.reject(new Error(msg.error || 'ошибка моста'));
      });

      proc.stderr.on('data', (d) => {
        const s = String(d).trim();
        if (s) this.lastError = s.slice(0, 500);
      });

      proc.on('exit', (code, signal) => {
        this.ready = false;
        this.proc = null;
        if (this.rl) { this.rl.close(); this.rl = null; }
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error('SMB-мост остановился'));
        }
        this.pending.clear();
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`SMB-мост упал: code=${code} signal=${signal}`));
        }
        // Перезапуск с нарастающей паузой, но не бесконечно быстро
        if (this.restartTimer) clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => {
          this.starting = null;
          this.start().catch(() => {});
        }, this.backoff);
        this.backoff = Math.min(this.backoff * 2, 30000);
      });

      proc.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    }).finally(() => {
      this.starting = null;
    });

    return this.starting;
  }

  /** Отправляет команду, ждёт ответа с таймаутом. */
  async call(op, payload, timeoutMs = 30000) {
    await this.start();
    if (!this.proc || !this.ready) throw new Error(this.lastError || 'SMB-мост недоступен');

    const id = ++this.seq;
    const req = JSON.stringify({ id, op, ...(payload || {}) }) + '\n';

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('SMB-мост: таймаут запроса'));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      try {
        this.proc.stdin.write(req);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  async list(relPath) {
    const res = await this.call('list', { path: relPath || '' }, 60000);
    return res.items || [];
  }

  /**
   * Размер и mtime файла по SMB2 (в обход FUSE).
   *
   * FUSE smbnetfs на проде отдаёт stat за 3–7 секунд (17.12.2026: джиттер
   * VPN 63–219 мс, каждый stat = сетевой roundtrip). На этом висели и
   * скачивание, и превью, и листинг. SMB2 stat — миллисекунды.
   *
   * Открываем файл 0x80 (FILE_READ_ATTRIBUTES) и читаем AllInformation:
   * размер в поле end_of_file. Если файла нет — вернём null.
   */
  async stat(relPath) {
    try {
      const res = await this.call('stat', { path: relPath || '' }, 15000);
      // Важно различать «файла нет» (res.exists=false) и «SMB не ответил»
      // (null): иначе роут уходил в медленный FUSE-stat на несуществующем пути.
      if (res && res.ok === false) return null;
      return res || null;
    } catch (_) {
      return null;
    }
  }

  /**
   * Потоковое чтение файла по SMB2 (в обход FUSE).
   *
   * Зачем (17.12.2026): smbnetfs отдавал ~9 КБ/с — видео 158 КБ читалось
   * 17 секунд, скачивание xlsx 2 с, глубокие папки «зависали». Прямой SMB2
   * даёт ~400 КБ/с. Стрим отдаём через отдельный python-процесс, чтобы не
   * блокировать общий SMB-мост (листинги идут своим процессом).
   *
   * @param {string} rel  путь внутри шары (Относительный)
   * @param {number} start  смещение (для Range/видео)
   * @param {number} length  сколько байт (0 = до конца)
   * @returns {import('stream').Readable}
   */
  stream(rel, start = 0, length = 0) {
    const { spawn } = require('child_process');
    const py = process.env.SMB_BRIDGE_PYTHON || '/usr/bin/python3';
    const script = process.env.SMB_STREAM_SCRIPT
      || path.join(__dirname, '..', '..', 'tools', 'asgard-smb', 'smb_stream.py');
    const env = {
      ...process.env,
      SMB_HOST: process.env.SMB_HOST || '192.168.22.10',
      SMB_SHARE: process.env.SMB_SHARE || 'WorkFolder',
      SMB_USER: process.env.SMB_USER || 'asgard\\userfolder',
      SMB_PASSWORD: process.env.SMB_PASSWORD || '',
    };
    const proc = spawn(py, [script, rel, String(start), String(length)], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Ошибки чтения — в поток ошибок, чтобы download завершился with error.
    proc.stderr.on('data', (d) => {
      const s = String(d).trim();
      if (s) proc.emit('smb-error', s.slice(0, 300));
    });
    proc.on('error', (err) => proc.emit('smb-error', err.message));
    return proc.stdout;
  }

  /**
   * Переименование файла по SMB2 (в обход FUSE).
   * FUSE-rename падал с EIO и занимал 7+ секунд (18.12.2026).
   */
  async rename(fromRel, toRel) {
    return this.call('rename', { from: fromRel || '', to: toRel || '' }, 20000);
  }

  /**
   * Потоковая запись файла по SMB2 (загрузка в общую папку).
   *
   * FUSE-запись на проде зависала (17.12.2026: dd 1 МиБ не завершился за
   * 180 с). Пишем через отдельный python-процесс: stdin → SMB2.
   *
   * @param {string} rel  путь внутри шары
   * @param {import('stream').Readable} input  поток данных
   * @returns {Promise<void>}
   */
  write(rel, input) {
    const { spawn } = require('child_process');
    const py = process.env.SMB_BRIDGE_PYTHON || '/usr/bin/python3';
    const script = process.env.SMB_STREAM_SCRIPT
      || path.join(__dirname, '..', '..', 'tools', 'asgard-smb', 'smb_stream.py');
    const env = {
      ...process.env,
      SMB_HOST: process.env.SMB_HOST || '192.168.22.10',
      SMB_SHARE: process.env.SMB_SHARE || 'WorkFolder',
      SMB_USER: process.env.SMB_USER || 'asgard\\userfolder',
      SMB_PASSWORD: process.env.SMB_PASSWORD || '',
    };
    return new Promise((resolve, reject) => {
      const proc = spawn(py, [script, '--write', rel], {
        env,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      let errText = '';
      proc.stderr.on('data', (d) => { errText += String(d); });
      proc.on('error', (e) => reject(e));
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error('SMB-запись: ' + (errText.trim() || ('код ' + code))));
      });
      input.on('error', (e) => { try { proc.kill(); } catch (_) {} reject(e); });
      input.pipe(proc.stdin);
      proc.stdin.on('error', () => { /* пайп закрыт — код возврата скажет */ });
    });
  }

  stop() {
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    if (this.proc) {
      try { this.proc.stdin.write(JSON.stringify({ op: 'quit' }) + '\n'); } catch (_) {}
      try { this.proc.kill(); } catch (_) {}
    }
    this.proc = null;
    this.ready = false;
  }

  status() {
    return { running: !!this.proc, ready: this.ready, last_error: this.lastError };
  }
}

module.exports = new SmbBridge();
module.exports.SmbBridge = SmbBridge;
