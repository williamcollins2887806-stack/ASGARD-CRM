'use strict';
/**
 * Живые реплики для few-shot сценария hr-offer.
 *
 * Дообучить speech-realtime-max-tts-live нельзя: Realtime API не принимает
 * датасет, создание новых fine-tuning jobs в Yandex AI Studio SDK помечено
 * как unavailable. Ритм берём из открытых расшифровок устной речи и кладём
 * короткие выдержки в инструкции сессии.
 *
 * Источники:
 * - DataHive Russian Conversations, CC BY 4.0
 *   https://huggingface.co/datasets/datahiveai/russian-conversations-sample
 *   свои расшифровки Whisper по preview ru_000002 и ru_000013 (work_career)
 * - НКРЯ, устный корпус, телефонные разговоры — короткие цитаты из
 *   опубликованных научных разборов (Колядов, 2024; разбор «ага»)
 * - OpenSTT asr_public_phone_calls, CC BY-NC 4.0, разметка Balalaika
 *   https://huggingface.co/datasets/lab260/openstt_balalaika
 *
 * Toloka Persona Chat Rus в промпт больше не кладём: это письменный чат
 * краудсорсеров, из-за него модель говорила анкетой.
 * MTS RESON в few-shot не кладём: там жалобы оператору связи.
 *
 * Это чужие реплики про ритм, не сценарий звонка. Модель не должна
 * читать их вслух и не должна тащить чужие темы.
 */

const SOURCES = [
  {
    id: 'datahive-russian-conversations',
    title: 'DataHive Russian Conversations',
    license: 'CC BY 4.0',
    url: 'https://huggingface.co/datasets/datahiveai/russian-conversations-sample',
  },
  {
    id: 'nkrya-spoken-phone',
    title: 'НКРЯ, устный корпус, телефонные разговоры',
    license: 'цитаты из опубликованных научных разборов',
    url: 'https://ruscorpora.ru/corpus/spoken',
  },
  {
    id: 'openstt-phone-calls',
    title: 'OpenSTT public phone calls',
    license: 'CC BY-NC 4.0',
    url: 'https://github.com/snakers4/open_stt',
  },
];

/** Короткие куски: как люди реально отвечают по телефону. */
const DIALOGUES = [
  {
    source: 'datahive-russian-conversations',
    lines: [
      'Алло.',
      'Алло.',
      'Чё? Чё делаем?',
      'Ага, это ты.',
      'Слышно?',
      'Кто? Ты? В смысле?',
      'Я дома сидел вчера. Ага.',
      'Сейчас погоди.',
      'Ясно, ладно.',
      'Ну давай. Давай.',
    ],
  },
  {
    source: 'datahive-russian-conversations',
    lines: [
      'Нет, нет, я слышал.',
      'Да ладно.',
      'Угу.',
      'А, ну да.',
      'Слушай.',
      'Ты нормально?',
      'Ага.',
      'Ну ладно, все давай.',
    ],
  },
  {
    source: 'nkrya-spoken-phone',
    lines: [
      'Алло.',
      'Лёх, привет!',
      'Привет, Диман!',
      'Как дела у тебя?',
      'Так, хорошо.',
      'Понятно.',
    ],
  },
  {
    source: 'nkrya-spoken-phone',
    lines: [
      'Ладно. Ну так слушай, рассказать тебе?',
      'Ну давай.',
      'Да ты что!',
      'Ты не представляешь.',
    ],
  },
  {
    source: 'nkrya-spoken-phone',
    lines: [
      'Ну всё, я понял. А давайте тогда так и посчитаем.',
      'Давайте.',
    ],
  },
  {
    source: 'openstt-phone-calls',
    lines: [
      'Я же тебе сказал, я в четверг буду. Я тебя наберу, как приеду.',
      'Ладно, хорошо. Или второй вариант еще есть — такой можно.',
      'Ну нет, я его не видел. Я просто слышал от ребят.',
      'Подождите секундочку.',
    ],
  },
];

function fewShotBlock() {
  const chunks = DIALOGUES.map((d, i) => {
    const src = SOURCES.find(s => s.id === d.source);
    return `Пример ${i + 1} (${src ? src.title : d.source}):\n` + d.lines.map(l => `  ${l}`).join('\n');
  });
  return [
    'ЖИВЫЕ РЕПЛИКИ ИЗ РАСШИФРОВОК УСТНОЙ РЕЧИ (только ритм, не текст для зачитки):',
    'Люди на телефоне говорят обрывками: «алло», «ага», «ясно», «погоди», «в смысле?». Часто без вопроса. Часто одна-две короткие фразы.',
    'Не копируй эти фразы. Не тащи чужие темы: база, ворота, Миша, куртка, икра.',
    ...chunks,
  ].join('\n');
}

module.exports = { SOURCES, DIALOGUES, fewShotBlock };
