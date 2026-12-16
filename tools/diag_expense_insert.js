/**
 * Диагностика: почему insertWorkExpense печатает успех, а записи нет.
 * Проверяем внутри той же транзакции и после COMMIT.
 */
const path = require('path');
const { Pool } = require(path.resolve(__dirname, '..', 'node_modules', 'pg'));
const { insertWorkExpense } = require(path.resolve(__dirname, '..', 'src/services/work-expense-writer'));

const pool = new Pool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: process.env.DB_NAME || 'asgard_crm',
});

(async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    console.log('BEGIN ok');

    const exp = await insertWorkExpense(client, {
      work_id: 417,
      category: 'materials',
      subcategory: 'other',
      amount: 1.01,
      date: '2026-11-22',
      description: 'DIAG probe — удалить',
      supplier: 'DIAG',
      doc_number: 'DIAG',
      payment_method: 'bank',
      status: 'pending',
    });
    console.log('insertWorkExpense вернул:', JSON.stringify(exp));

    const inside = await client.query('SELECT id, amount FROM work_expenses WHERE id = $1', [exp.id]);
    console.log('видно внутри транзакции:', inside.rowCount, inside.rows);

    await client.query('ROLLBACK');
    console.log('ROLLBACK (пробная запись отменена)');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.log('ОШИБКА:', e.message);
    console.log('stack:', String(e.stack).split('\n').slice(0, 4).join('\n'));
  } finally {
    client.release();
  }
  await pool.end();
})();
