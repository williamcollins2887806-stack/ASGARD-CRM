/**
 * Индексатор общей папки офиса для поиска по всему диску.
 *
 * Обход идёт через SMB-мост (src/services/smb-bridge.js), а не по FUSE:
 * один запрос отдаёт 3000 записей за 1 секунду, тогда как stat по FUSE
 * на каждый файл занял бы часы.
 *
 * Свойства:
 *  - курсорное состояние в БД (shared_drive_index_state), поэтому прерванный
 *    прогон продолжается, а не начинается заново;
 *  - конкурентность 1: канал в офис один, параллельные обходы только мешают;
 *  - пауза 30 мс между каталогами, чтобы не задавить VPN;
 *  - удаляет из индекса то, чего больше нет на диске.
 */
const smbBridge = require('./smb-bridge');

const DEFAULT_ROOTS = ['ObshayaAsgard', 'Асгард', 'scan'];
const SKIP_DIRS = new Set(['_crm_trash', '$RECYCLE.BIN', 'System Volume Information']);

class SharedDriveIndexer {
  constructor(db, log) {
    this.db = db;
    this.log = log;
    this.running = false;
    this.shouldStop = false;
    this.stats = { scanned: 0, dirs: 0, errors: 0, startedAt: null };
  }

  async ensureTable() {
    // Миграция V569 создаёт таблицы; здесь лишь проверяем, что они есть.
    const r = await this.db.query("SELECT to_regclass('public.shared_drive_index') AS t");
    if (!r.rows[0].t) {
      throw new Error('Нет таблицы shared_drive_index — примените миграцию V569');
    }
  }

  async state() {
    const r = await this.db.query('SELECT * FROM shared_drive_index_state WHERE id = 1');
    return r.rows[0] || null;
  }

  async setState(fields) {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    const sets = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
    const vals = keys.map((k) => fields[k]);
    await this.db.query(`UPDATE shared_drive_index_state SET ${sets} WHERE id = 1`, vals);
  }

  async count() {
    const r = await this.db.query('SELECT COUNT(*)::int AS n FROM shared_drive_index');
    return r.rows[0].n;
  }

  /** Полная переиндексация. Возвращает статистику. */
  async run(options = {}) {
    if (this.running) return { skipped: true, reason: 'уже идёт' };

    this.running = true;
    this.shouldStop = false;
    this.stats = { scanned: 0, dirs: 0, errors: 0, startedAt: new Date() };

    const roots = options.roots || DEFAULT_ROOTS;

    try {
      await this.ensureTable();
      await this.setState({ running: true, scanned: 0, started_at: new Date(), last_error: null, finished_at: null });

      for (const root of roots) {
        if (this.shouldStop) break;
        await this.walk(root, 0);
      }

      // Чистка: то, что не встретилось в этом прогоне, с диска удалено
      const cleaned = await this.prune();
      await this.setState({
        running: false,
        scanned: this.stats.scanned,
        finished_at: new Date(),
      });

      this.log.info({
        scanned: this.stats.scanned,
        dirs: this.stats.dirs,
        errors: this.stats.errors,
        pruned: cleaned,
        seconds: Math.round((Date.now() - this.stats.startedAt) / 1000),
      }, '[shared-drive-index] прогон завершён');

      return { ...this.stats, pruned: cleaned, ok: true };
    } catch (e) {
      await this.setState({ running: false, last_error: String(e.message || e).slice(0, 500), finished_at: new Date() });
      this.log.error({ err: e.message }, '[shared-drive-index] прогон упал');
      return { ok: false, error: String(e.message || e) };
    } finally {
      this.running = false;
    }
  }

  /** Обход одного каталога и рекурсия по подпапкам. */
  async walk(relPath, depth) {
    if (this.shouldStop) return;

    let items;
    try {
      items = await smbBridge.list(relPath);
    } catch (e) {
      this.stats.errors++;
      this.log.warn({ path: relPath, err: e.message }, '[shared-drive-index] не прочитать каталог');
      return;
    }

    this.stats.dirs++;

    const rows = items.map((i) => ({
      rel_path: relPath ? `${relPath}/${i.name}` : i.name,
      name: i.name,
      is_dir: !!i.is_dir,
      size_bytes: i.is_dir ? null : i.size,
      mtime: i.mtime || null,
      ext: i.ext || null,
      depth,
    }));

    if (rows.length) await this.upsert(rows);
    this.stats.scanned += rows.length;

    if (this.stats.dirs % 25 === 0) {
      await this.setState({ scanned: this.stats.scanned });
    }

    for (const it of items) {
      if (this.shouldStop) break;
      if (!it.is_dir) continue;
      if (SKIP_DIRS.has(it.name)) continue;
      // не уходим вглубь корзины CRM
      if (relPath === '' && it.name.startsWith('_')) continue;

      const child = relPath ? `${relPath}/${it.name}` : it.name;
      try {
        await this.walk(child, depth + 1);
      } catch (e) {
        this.stats.errors++;
        this.log.warn({ path: child, err: e.message }, '[shared-drive-index] ошибка в подпапке');
      }
      // пауза: канал в офис общий, не выжимаем его досуха
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  /** Батчевая запись: 500 строк за раз, обновление при изменении mtime/size. */
  async upsert(rows) {
    const CHUNK = 500;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const slice = rows.slice(i, i + CHUNK);
      const values = [];
      const params = [];
      let p = 1;

      for (const r of slice) {
        values.push(`($${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, NOW())`);
        params.push(r.rel_path, r.name, r.is_dir, r.size_bytes, r.mtime, r.ext, r.depth);
      }

      await this.db.query(
        `INSERT INTO shared_drive_index (rel_path, name, is_dir, size_bytes, mtime, ext, depth, indexed_at)
         VALUES ${values.join(', ')}
         ON CONFLICT (rel_path) DO UPDATE SET
           name = EXCLUDED.name,
           is_dir = EXCLUDED.is_dir,
           size_bytes = EXCLUDED.size_bytes,
           mtime = EXCLUDED.mtime,
           ext = EXCLUDED.ext,
           depth = EXCLUDED.depth,
           indexed_at = NOW()
         WHERE shared_drive_index.mtime IS DISTINCT FROM EXCLUDED.mtime
            OR shared_drive_index.size_bytes IS DISTINCT FROM EXCLUDED.size_bytes
            OR shared_drive_index.name IS DISTINCT FROM EXCLUDED.name`,
        params
      );
    }
  }

  /** Удаляет записи, которых не было в текущем прогоне. */
  async prune() {
    const r = await this.db.query(
      `DELETE FROM shared_drive_index
        WHERE indexed_at < (SELECT started_at FROM shared_drive_index_state WHERE id = 1)`
    );
    return r.rowCount || 0;
  }

  stop() {
    this.shouldStop = true;
  }
}

module.exports = { SharedDriveIndexer, DEFAULT_ROOTS };
