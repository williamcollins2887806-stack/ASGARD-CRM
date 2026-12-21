'use strict';
/**
 * Определение конца реплики по русскому синтаксису (без сети и GPU).
 *
 * Яндекс отдаёт промежуточный текст `input_audio_transcription.delta` не всегда,
 * поэтому детектор используется:
 *   - по частичному тексту, если он приходит, чтобы подстроить `silence_duration_ms`
 *     до завершения реплики;
 *   - при запросе диктовки (номер, сумма, реквизиты) — поднять порог ожидания.
 *
 * Решение: `done` — фраза закончена (можно отвечать быстрее),
 * `continues` — человек явно продолжает (ждём дольше),
 * `unclear` — по тексту не понять (средний таймер).
 */

const DEFAULT_MS = Object.freeze({ done: 250, unclear: 700, continues: 1400, dictation: 2200 });

const norm = text => String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/[^а-яa-z0-9]+/g, ' ').trim();

// Фразы, которые сами по себе не завершают реплику: человек ещё не сказал главное.
const DANGLING = [
  'и', 'а', 'но', 'или', 'что', 'чтобы', 'если', 'когда', 'потому', 'поэтому', 'также', 'тоже',
  'в', 'на', 'за', 'для', 'до', 'от', 'из', 'с', 'со', 'по', 'у', 'к', 'о', 'об', 'при', 'через', 'между', 'под', 'над',
  'не', 'ни', 'же', 'ли', 'бы', 'ведь', 'вот', 'ну', 'эм', 'ээ', 'это', 'этот', 'эта', 'эти', 'тот', 'та', 'те',
  'как', 'чем', 'который', 'которая', 'которое', 'которые', 'которого', 'которой', 'которых',
  'или', 'либо', 'потом', 'затем', 'сначала', 'во-первых', 'во-вторых',
];

// Зачины, после которых явно ждут продолжения.
const OPENERS = [
  'здравствуйте', 'добрый день', 'добрый вечер', 'доброе утро', 'привет',
  'скажите пожалуйста', 'скажите', 'подскажите', 'послушайте', 'смотрите',
  'у меня вопрос', 'я хотел спросить', 'я хотела спросить', 'я звоню по поводу', 'я по поводу',
  'хочу сказать', 'надо обсудить', 'давайте', 'дай подумать', 'значит так', 'так вот',
];

// Заминки и заполнители — человек собирается продолжить.
const HESITATIONS = [
  'ну это самое', 'как бы вам сказать', 'как бы сказать', 'ээ', 'эм', 'ну', 'вот', 'значит',
  'сейчас подумаю', 'дай вспомнить', 'минутку', 'секундочку', 'погодите', 'подождите',
];

// Хвосты, которые делают фразу вопросом (завершённым).
const QUESTION_TAILS = ['что ли', 'а что', 'или как', 'так ведь', 'правда', 'да', 'нет', 'хорошо', 'ладно'];

// Глаголы-инфинитивы, которые обычно требуют дополнения (не самодостаточны).
const NEEDS_OBJECT = ['согласовать', 'вернуть', 'отправить', 'передать', 'оплатить', 'проверить', 'уточнить', 'посмотреть', 'сказать', 'спросить', 'написать', 'сделать', 'перезвонить', 'позвонить', 'записать', 'поставить', 'поменять'];
// Инфинитивы, самодостаточные в конце реплики.
const SELF_SUFFICIENT = ['спасибо', 'понятно', 'ясно', 'хорошо', 'ладно', 'договорились', 'согласен', 'согласна', 'подтверждаю', 'нет', 'да', 'всё', 'все'];

// Висячие глаголы и модальные слова, после которых ждут дополнения.
const DANGLING_VERBS = [
  'хочу', 'хочет', 'хотим', 'хотите', 'нужно', 'надо', 'можно', 'бы', 'хотел', 'хотела', 'хотелось',
  'нужен', 'нужна', 'нужны', 'можно ли', 'могу', 'можете', 'будет', 'буду', 'будем',
];

// Императивы без дополнения: «согласуй», «верни», «оплати» — человек ещё назовёт объект.
const IMPERATIVES = [
  'согласуй', 'верни', 'отзови', 'отправь', 'передай', 'оплати', 'проверь', 'уточни', 'посмотри',
  'скажи', 'спроси', 'напиши', 'сделай', 'перезвони', 'позвони', 'запиши', 'поставь', 'поменяй',
  'покажи', 'открой', 'закрой', 'сообщи', 'подтверди', 'отмени', 'назначь',
];

// Слова, с которых начинается вопрос; «Когда оплата» — законченная реплика.
const QUESTION_STARTS = ['какой', 'какая', 'какие', 'кто', 'что', 'где', 'когда', 'почему', 'зачем', 'как', 'сколько', 'можно', 'правда', 'куда', 'откуда', 'чей', 'чья'];

// Числительные для диктовки номера/суммы.
const NUM_WORDS = new Set(['ноль', 'один', 'одна', 'два', 'две', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять', 'десять',
  'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать',
  'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'тысяч', 'миллион', 'рублей', 'копеек']);

// Команды из двух слов, которые сами по себе завершают реплику.
const SHORT_COMMANDS = ['верни', 'отзови', 'согласуй', 'подтверждаю', 'согласен', 'согласна', 'перезвоните', 'позвоните'];

function endsWithDangling(words) {
  if (!words.length) return false;
  const last = words[words.length - 1];
  return DANGLING.includes(last);
}
function isOpener(text) {
  return OPENERS.some(o => text === o || text.startsWith(o + ' ') && text.split(' ').length <= o.split(' ').length + 2);
}
function isHesitation(text) {
  return HESITATIONS.some(h => text === h || text.endsWith(' ' + h));
}
function looksLikeDictation(words) {
  if (words.length < 2) return false;
  // Считаем числительные с конца: «... пять шесть семь» — человек диктует цифры.
  let count = 0;
  for (let i = words.length - 1; i >= 0 && count < 6; i--) {
    if (NUM_WORDS.has(words[i]) || /^\d+$/.test(words[i])) count++;
    else break;
  }
  return count >= 2;
}
function isQuestion(text) {
  return QUESTION_TAILS.some(t => text === t || text.endsWith(' ' + t)) || /^(?:какой|какая|какие|кто|что|где|когда|почему|зачем|как|сколько|можно ли|правда ли)\b/.test(text);
}

/**
 * @param {string} text — распознанный (частичный или финальный) текст
 * @param {{dictation?: boolean, ms?: object}} opts
 * @returns {{decision:'done'|'continues'|'unclear', silenceMs:number, reason:string}}
 */
function classify(text, opts = {}) {
  const ms = Object.assign({}, DEFAULT_MS, opts.ms || {});
  const t = norm(text);
  if (opts.dictation) return { decision: 'continues', silenceMs: ms.dictation, reason: 'dictation' };
  if (!t) return { decision: 'unclear', silenceMs: ms.unclear, reason: 'empty' };
  const words = t.split(' ');
  if (looksLikeDictation(words)) return { decision: 'continues', silenceMs: ms.dictation, reason: 'digits' };
  if (endsWithDangling(words)) return { decision: 'continues', silenceMs: ms.continues, reason: 'dangling' };
  if (isHesitation(t)) return { decision: 'continues', silenceMs: ms.continues, reason: 'hesitation' };
  if (isOpener(t)) return { decision: 'continues', silenceMs: ms.continues, reason: 'opener' };
  if (/^(?:я бы|я хотел|я хотела|мне бы|хотелось бы)(?: |$)/.test(t)) {
    return { decision: 'continues', silenceMs: ms.continues, reason: 'dangling-verb' };
  }
  const last = words[words.length - 1];
  if (NEEDS_OBJECT.includes(last) && !SELF_SUFFICIENT.includes(last)) {
    return { decision: 'continues', silenceMs: ms.continues, reason: 'infinitive' };
  }
  if (isQuestion(t) || words.length >= 3) return { decision: 'done', silenceMs: ms.done, reason: 'complete' };
  if (/^(?:да|нет|ага|угу|подтверждаю|согласен|согласна|согласны)$/.test(t)) return { decision: 'done', silenceMs: ms.done, reason: 'yes-no' };
  if (words.length === 2 && SHORT_COMMANDS.includes(words[0])) return { decision: 'done', silenceMs: ms.done, reason: 'command' };
  if (words.length === 1 && (IMPERATIVES.includes(words[0]) || DANGLING_VERBS.includes(words[0]))) {
    return { decision: 'continues', silenceMs: ms.continues, reason: 'dangling-verb' };
  }
  if (words.length <= 2 && words.some(w => DANGLING_VERBS.includes(w))) {
    return { decision: 'continues', silenceMs: ms.continues, reason: 'dangling-verb' };
  }
  if (words.length === 2 && (IMPERATIVES.includes(words[0]) || IMPERATIVES.includes(words[1]))) {
    return { decision: 'continues', silenceMs: ms.continues, reason: 'imperative' };
  }
  // Вопрос из двух слов («Когда оплата», «Какой счёт») — законченная реплика.
  if (words.length === 2 && QUESTION_STARTS.includes(words[0])) return { decision: 'done', silenceMs: ms.done, reason: 'question' };
  if (SELF_SUFFICIENT.includes(last) || (SELF_SUFFICIENT.includes(words[0]) && words.length <= 3)) return { decision: 'done', silenceMs: ms.done, reason: 'short-complete' };
  return { decision: 'unclear', silenceMs: ms.unclear, reason: 'short' };
}

module.exports = { classify, DEFAULT_MS, norm };
