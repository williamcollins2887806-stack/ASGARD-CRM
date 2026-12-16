/**
 * Финальная сборка: сплошные «Люди» и «Чат» с обводкой правого торса.
 *
 * Люди — 4 внешних подпути:
 *   1 голова левая, 2 тело левое, 3 торс правый (незамкнутая дуга),
 *   4 голова правая.
 * Подпуть 3 заливается + обводка 1.1: fill не закрывает дугу, stroke
 * утолщает полосу вдоль её геометрии, не меняя форму.
 * Остальные — только fill (они замкнуты).
 *
 * Пишет финальные строки в _solid_variants.json для внедрения.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', 'tests', 'reports', 'ting_desktop_clean');

const solid = JSON.parse(readFileSync(join(dir, '_solid_paths.json'), 'utf8'));
const stroke = JSON.parse(readFileSync(join(dir, '_solid_stroke.json'), 'utf8'));

const torso = stroke.torso;
const W = stroke.width;

const people = solid.people.map((p) => (p === torso || p.startsWith('M16.995')
  ? `<path fill="currentColor" stroke="currentColor" stroke-width="${W}" stroke-linejoin="round" d="${p}"/>`
  : `<path fill="currentColor" d="${p}"/>`)).join('');

const chat = solid.chat.map((p) => `<path fill="currentColor" d="${p}"/>`).join('');

const out = { people_solid: people, chat_solid: chat };
writeFileSync(join(dir, '_solid_variants.json'), JSON.stringify(out, null, 2), 'utf8');

console.log('people paths:', solid.people.length, 'длина html:', people.length);
console.log('chat paths:', solid.chat.length, 'длина html:', chat.length);
console.log('торс со stroke:', people.includes('stroke-width="' + W + '"'));
console.log('записано: _solid_variants.json');
