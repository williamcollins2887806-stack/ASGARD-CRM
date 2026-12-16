/**
 * Измеряет РЕАЛЬНЫЙ предел ответа провайдера на нашей модели.
 *
 * Ступени max_tokens: просим модель вернуть длинный JSON и смотрим
 * stopReason + длину. Там, где stopReason=length и длина упирается в
 * одно и то же число, — фактический предел.
 *
 * Запуск на проде: cd /var/www/asgard-crm && node /tmp/probe-limit.js
 */
const APP = '/var/www/asgard-crm';
process.chdir(APP);

const aiProvider = require(APP + '/src/services/ai-provider');
const { Pool } = require(APP + '/node_modules/pg');

const pool = new Pool({
  host: 'localhost', user: 'asgard', password: '123456789',
  database: 'asgard_crm', max: 2
});

// Просим ровно то, на чём валится разбор: длинный массив JSON.
function promptFor(tokens) {
  const n = Math.max(50, Math.round(tokens / 18));
  return 'Верни только JSON: {"items":[{"i":1,"name":"аппарат теплообменник номер один","vol":123.45,"unit":"п.м"}]} '
    + `Ровно ${n} элементов в массиве items, i от 1 до ${n}. Без пояснений, только JSON.`;
}

(async () => {
  const steps = [8000, 16000, 21000, 32000, 48000, 64000];
  for (const t of steps) {
    let res;
    const started = Date.now();
    try {
      res = await aiProvider.complete({
        system: 'Ты возвращаешь только компактный JSON.',
        messages: [{ role: 'user', content: promptFor(t) }],
        maxTokens: t,
        temperature: 0
      });
    } catch (e) {
      console.log(`max_tokens=${t}: ОШИБКА ${e.message.slice(0, 120)}`);
      continue;
    }
    const text = String((res && res.text) || '');
    const reason = String((res && res.stopReason) || '?');
    const out = Number(res && res.usage && res.usage.outputTokens) || 0;
    const secs = ((Date.now() - started) / 1000).toFixed(0);
    console.log(`max_tokens=${t}: stopReason=${reason} | outputTokens=${out} | симв=${text.length} | ${secs}s`);
  }
  await pool.end();
})().catch(async (e) => {
  console.log('FAIL', e.message);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
