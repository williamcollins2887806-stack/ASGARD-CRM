'use strict';
/**
 * Идемпотентный сидер шаблонов опросных листов.
 *
 * Читает config/questionnaires/sheets.json и раскладывает в
 * questionnaire_templates по коду листа. Повторный запуск ничего не
 * дублирует: обновляет существующую строку.
 *
 * Версия растёт только при изменении СТРУКТУРЫ (structure_sha256).
 * Правка текста вопроса версию не двигает — ответы по qid остаются живыми.
 *
 * ДЕФОЛТНЫЕ СПРАВОЧНИКИ: таблицы (`table`-поля) заполняются вручную,
 * их состав здесь не описан — при необходимости добавляется отдельно.
 */

const fs = require('fs');
const path = require('path');

// __dirname = <root>/src/services → до корня два уровня вверх.
// Раньше здесь стоял один ('..'), из-за чего путь получался
// <root>/src/config/... и сборка падала с «нет sheets.json».
const SHEETS_PATH = path.join(__dirname, '..', '..', 'config', 'questionnaires', 'sheets.json');

async function seedTemplates(db, log = console) {
  if (!fs.existsSync(SHEETS_PATH)) {
    throw new Error('Нет config/questionnaires/sheets.json — запустите node tools/build_questionnaires.js');
  }
  const data = JSON.parse(fs.readFileSync(SHEETS_PATH, 'utf8'));
  const sha = data.structure_sha256 || null;

  let inserted = 0, updated = 0, skipped = 0;
  for (const s of data.sheets) {
    const { rows } = await db.query(
      'SELECT id, structure_sha256 FROM questionnaire_templates WHERE code = $1',
      [s.code]
    );
    const blocksJson = JSON.stringify(s.blocks || []);
    if (!rows.length) {
      await db.query(
        `INSERT INTO questionnaire_templates (code, title, purpose, blocks, version, structure_sha256, is_active)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, true)`,
        [s.code, s.title, s.purpose || null, blocksJson, 1, sha]
      );
      inserted++;
    } else if (rows[0].structure_sha256 !== sha) {
      // Структура изменилась — поднимаем версию. Старые заполнения
      // сохраняют свою template_version и не ломаются.
      await db.query(
        `UPDATE questionnaire_templates
            SET title = $2, purpose = $3, blocks = $4::jsonb,
                version = version + 1, structure_sha256 = $5, updated_at = NOW()
          WHERE code = $1`,
        [s.code, s.title, s.purpose || null, blocksJson, sha]
      );
      updated++;
    } else {
      // Структура та же — обновляем только тексты (правки формулировок).
      await db.query(
        `UPDATE questionnaire_templates
            SET title = $2, purpose = $3, blocks = $4::jsonb, updated_at = NOW()
          WHERE code = $1`,
        [s.code, s.title, s.purpose || null, blocksJson]
      );
      skipped++;
    }
  }

  log.log(`[questionnaire-seed] вставлено ${inserted}, обновлено ${updated}, без изменений ${skipped}`);
  return { inserted, updated, skipped, total: data.sheets.length };
}

module.exports = { seedTemplates, SHEETS_PATH };
