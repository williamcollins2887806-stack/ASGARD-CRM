'use strict';

/**
 * seed-cash-permissions.js — права модулей кассы для КЛОНА.
 *
 * ЗАЧЕМ. `requirePermission()` в src/index.js сначала смотрит `user_permissions`,
 * затем `role_presets`, и если не нашёл — отдаёт 403. На проде эти таблицы
 * заполнены, а на чистом клоне `role_presets` пуст, поэтому BUH/DIRECTOR/PM
 * получают 403 на `/api/cash/*` и тест «зелёный» только у ADMIN.
 *
 * Это стенд, а не продукт: сид пишет ТОЛЬКО в тестовую БД и не трогает `src`.
 * Скрипт идемпотентен (ON CONFLICT).
 */

const { Pool } = require('pg');

const MODULE_KEYS = ['cash', 'cash_admin'];

// Кто какие права должен иметь по канону ролей (V276/V336 + D-457).
const MATRIX = {
  PM:               { cash: ['r', 'w'], cash_admin: [] },
  HEAD_PM:          { cash: ['r', 'w'], cash_admin: [] },
  HEAD_TO:          { cash: ['r', 'w'], cash_admin: [] },
  TO:               { cash: ['r', 'w'], cash_admin: [] },
  OFFICE_MANAGER:   { cash: ['r', 'w'], cash_admin: [] },
  HR:               { cash: ['r', 'w'], cash_admin: [] },
  PROC:             { cash: ['r', 'w'], cash_admin: [] },
  WAREHOUSE:        { cash: ['r', 'w'], cash_admin: [] },
  BUH:              { cash: ['r', 'w'], cash_admin: ['r', 'w'] },
  DIRECTOR_GEN:     { cash: ['r', 'w'], cash_admin: ['r', 'w'] },
  DIRECTOR_COMM:    { cash: ['r', 'w'], cash_admin: ['r', 'w'] },
  DIRECTOR_DEV:     { cash: ['r', 'w'], cash_admin: ['r', 'w'] },
  ADMIN:            { cash: ['r', 'w'], cash_admin: ['r', 'w'] },
};

function pool() {
  return new Pool({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database: process.env.DB_NAME || 'asgard_crm_test',
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || '123456789',
  });
}

/**
 * Записать права в role_presets и user_permissions для всех тестовых юзеров.
 * @returns {Promise<{presets:number, users:number}>}
 */
async function seedCashPermissions(client) {
  let presetCount = 0;
  for (const [role, mods] of Object.entries(MATRIX)) {
    for (const moduleKey of MODULE_KEYS) {
      const perms = mods[moduleKey] || [];
      const canRead = perms.includes('r');
      const canWrite = perms.includes('w');
      // Пустые права тоже пишем явным false: иначе роль провалится в
      // fallback-поиск по наследованию и получит не то, что задумано.
      await client.query(`
        INSERT INTO role_presets (role, module_key, can_read, can_write, can_delete)
        VALUES ($1, $2, $3, $4, false)
        ON CONFLICT (role, module_key)
        DO UPDATE SET can_read = EXCLUDED.can_read, can_write = EXCLUDED.can_write
      `, [role, moduleKey, canRead, canWrite]);
      presetCount++;
    }
  }

  // Добавить права конкретным тестовым пользователям (user_permissions
  // приоритетнее presets — это и есть «выдали доступ человеку»).
  let userCount = 0;
  const { rows: users } = await client.query(`
    SELECT id, role FROM users
    WHERE login LIKE 'test\\_%' OR COALESCE(name, '') LIKE 'SENTINEL%'
  `);
  for (const u of users) {
    const mods = MATRIX[u.role];
    if (!mods) continue;
    for (const moduleKey of MODULE_KEYS) {
      const perms = mods[moduleKey] || [];
      await client.query(`
        INSERT INTO user_permissions (user_id, module_key, can_read, can_write, can_delete)
        VALUES ($1, $2, $3, $4, false)
        ON CONFLICT (user_id, module_key)
        DO UPDATE SET can_read = EXCLUDED.can_read, can_write = EXCLUDED.can_write
      `, [u.id, moduleKey, perms.includes('r'), perms.includes('w')]);
      userCount++;
    }
  }
  return { presets: presetCount, users: userCount };
}

async function main() {
  const db = pool();
  const client = await db.connect();
  try {
    const res = await seedCashPermissions(client);
    console.log(`✅ права кассы: ${res.presets} presets, ${res.users} user_permissions`);
  } finally {
    client.release();
    await db.end();
  }
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { seedCashPermissions, MATRIX };
