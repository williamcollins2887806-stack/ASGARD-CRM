#!/usr/bin/env node
/* Проверить, какие константы топологии отдаёт @mediapipe/tasks-vision. */
const fs = require('fs');
const path = require('path');

const mjs = path.join(__dirname, '..', 'web', 'mp_vision.mjs');
const src = fs.readFileSync(mjs, 'utf8');

// ищем имена статических констант топологии в бандле
const names = new Set();
for (const m of src.matchAll(/FACE_LANDMARKS_[A-Z_]+/g)) names.add(m[0]);
for (const m of src.matchAll(/FACE_[A-Z_]+/g)) names.add(m[0]);

console.log('найдено в бандле:');
[...names].sort().forEach((n) => console.log('  ' + n));

// хотя бы одно упоминание tesselation = топология триангуляции есть
const hasTess = [...names].some((n) => /TESSELATION/.test(n));
console.log('\nTESSELATION доступна:', hasTess);
