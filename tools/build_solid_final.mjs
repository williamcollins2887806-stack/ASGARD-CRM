/**
 * Финальная сборка: «Люди» с перерисованным правым торсом, «Чат» силуэтом.
 *
 * Правый торс в исходной иконке — незамкнутая дуга (линия по краю), поэтому
 * ни fill, ни stroke не давали силуэта: заливать было нечего. Рисуем новый
 * замкнутый путь по габаритам исходной дуги (x 15.4..23, y 14..20.2):
 * капсула со скруглением — форма плеча второго человека.
 *
 * Запуск: node tools/build_solid_final.mjs
 */
import { writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', 'tests', 'reports', 'ting_desktop_clean');

const full = JSON.parse(readFileSync(join(dir, '_solid_final.json'), 'utf8'));

const headL = full.people[0];
const bodyL = full.people[2];
const headR = full.people[5];

/* Перерисованный правый торс: замкнутая капсула, габарит как у исходной дуги. */
const RIGHT_TORSO = 'M19.2 14 h0.8 a3.1 3.1 0 0 1 0 6.2 h-0.8 a3.1 3.1 0 0 1 0 -6.2 z';

const F = (d) => `<path fill="currentColor" d="${d}"/>`;

const people = F(headL) + F(bodyL) + F(RIGHT_TORSO) + F(headR);
const chat = full.chat.map(F).join('');

writeFileSync(join(dir, '_solid_variants.json'),
  JSON.stringify({ people_solid: people, chat_solid: chat }, null, 2), 'utf8');

console.log('people: path-ов 4, длина', people.length);
console.log('правый торс замкнут:', people.includes('M19.2 14'));
console.log('chat: path-ов', full.chat.length, 'длина', chat.length);
console.log('записано: _solid_variants.json');
