'use strict';

/**
 * src/services/closing-request-ai.js
 *
 * V500: текст письма и сводка ответа контрагента.
 *
 * ЗАДАЧА (заказчик 17.11.2026): «письмо красивое и грамотное, за которое не
 * стыдно»; «когда приходит ответ с текстом вместо документов — ИИ сжимает его
 * в 1–2 строки и показывает баннером под счётом».
 *
 * ГЛАВНОЕ ПРАВИЛО: ИИ НЕ ПРИДУМЫВАЕТ ФАКТЫ.
 * Номера, даты, суммы и наименования берутся ТОЛЬКО из переданных документов.
 * Модель — редактор, а не источник данных. Поэтому:
 *   • документы передаются в структурированном виде, а не «как получилось»;
 *   • промпт запрещает добавлять счета, которых нет во входе;
 *   • ответ проходит проверку: каждое «№ …» и каждая сумма должны найтись во
 *     входных данных, иначе текст отбрасывается и собирается шаблоном.
 *
 * Фолбэк обязателен: если ИИ недоступен, письмо всё равно должно быть. Молча
 * остаться без письма хуже, чем письмо чуть менее «литературное».
 */

/** Стадии контура — они же темы писем. */
const STAGES = {
  1: {
    kind: 'email',
    subject: (ctx) => `Закрывающие документы по счетам — ${ctx.company_short}`,
  },
  2: {
    kind: 'letter',
    subject: (ctx) => `О предоставлении первичных документов по счетам — ${ctx.company_short}`,
  },
  3: {
    kind: 'claim',
    subject: (ctx) => `Претензия о непредоставлении первичных документов — ${ctx.company_short}`,
  },
};

/**
 * Деньги в формате «12 345,67 ₽».
 *
 * Своя функция, а не импорт: в проекте деньги форматируются в пяти местах
 * по-разному (`pdf-generator`, `tkp-ai-draft`, `payment-mail`), и общего
 * модуля нет. Заводить шестую зависимость ради двух строк незачем —
 * формат фиксируем здесь, чтобы письмо и счёт выглядели одинаково.
 */
function shortMoney(n) {
  const v = Number(n);
  const safe = Number.isFinite(v) ? v : 0;
  return safe.toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }) + ' ₽';
}

function fmtDate(iso) {
  if (!iso) return '';
  const [y, m, d] = String(iso).slice(0, 10).split('-');
  return (y && m && d) ? `${d}.${m}.${y}` : String(iso);
}

/**
 * Контекст для промпта. Собирается из фактов, ничего не досочиняется.
 *
 * @param {object} args — { group, stage, company, stage1, stage2 }
 */
function buildContext(args) {
  const g = args.group || {};
  const docs = (g.docs || []).map((d) => ({
    number: d.invoice_number || `#${d.id}`,
    date: fmtDate(d.invoice_date),
    amount: shortMoney(d.amount),
    amount_num: Number(d.amount) || 0,
    quarter: d.quarter_label || null,
    overdue_days: d.overdue_days || 0,
  }));
  return {
    stage: args.stage || 1,
    counterparty: {
      name: g.canonical_name || '',
      inn: g.inn || '',
      email: g.email || '',
      contact_person: g.contact_person || '',
      closing_delivery: g.closing_delivery || null,
    },
    docs,
    docs_count: docs.length,
    total: shortMoney(g.amount || docs.reduce((s, d) => s + d.amount_num, 0)),
    total_num: Number(g.amount) || docs.reduce((s, d) => s + d.amount_num, 0),
    company: args.company || {},
    previous: {
      stage1: args.stage1 || null,   // { number, date }
      stage2: args.stage2 || null,
    },
  };
}

const SYSTEM = `Ты — деловой помощник российской подрядной организации «Асгард-Сервис».
Ты пишешь письма контрагентам с просьбой прислать закрывающие документы (УПД, акт, счёт-фактуру) по уже оплаченным или выставленным счетам.

ЖЁСТКИЕ ПРАВИЛА:
1. НЕ придумывай номера счетов, даты, суммы и наименования. Используй ТОЛЬКО переданные данные.
2. Не добавляй счета, которых нет в списке. Не меняй суммы и даты.
3. Пиши по-русски, деловым языком, без канцелярита и без воды.
4. Не используй обороты: «важно отметить», «следует отметить», «таким образом», «в рамках», «осуществлять», «является», «данный», «в целях».
5. Не обещай от имени контрагента и не угрожай, если это не третий этап (претензия).
6. Обращение — по имени и отчеству, если они есть в данных; иначе «Уважаемые коллеги».
7. Никакой рекламы и оценок («качественно», «оперативно», «в кратчайшие сроки»).
8. Верни СТРОГО JSON без markdown-обёртки.`;

/**
 * Промпт под конкретный этап. Тексты разные по смыслу, не только по тону:
 *   1 — просьба с почты, мягко, с адресом для оригиналов;
 *   2 — официальное письмо на бланке, со ссылкой на первое;
 *   3 — претензия, со ссылкой на оба письма и сроком.
 */
function buildPrompt(ctx) {
  const stage = Number(ctx.stage) || 1;
  const common = `КОНТРАГЕНТ: ${ctx.counterparty.name}
ИНН: ${ctx.counterparty.inn || 'не указан'}
Всего счетов: ${ctx.docs_count}
Общая сумма: ${ctx.total}

СЧЕТА (использовать только эти):
${ctx.docs.map((d, i) => `${i + 1}. № ${d.number} от ${d.date} на ${d.amount}${d.quarter ? ` (${d.quarter})` : ''}`).join('\n')}

НАША КОМПАНИЯ: ${ctx.company.name_short || 'ООО «Асгард-Сервис»'}
Адрес для оригиналов: ${ctx.company.legal_address || ''}
Контакт офис-менеджера: ${ctx.company.office_manager || 'Тумаева Виктория'}, ${ctx.company.office_phone || ''}, ${ctx.company.office_email || ''}`;

  if (stage === 1) {
    return `${common}

ЗАДАЧА: письмо по электронной почте (этап 1).
Смысл: вежливо попросить прислать сканы закрывающих документов, объяснить, зачем (закрытие периода, сверка), дать адрес для оригиналов и контакт офис-менеджера. Добавить: «если документы уже отправлены — сообщите, когда и куда».
Тон: спокойный, партнёрский. Не претензия.

Верни JSON:
{"greeting":"обращение одной строкой","paragraphs":["абзац 1","абзац 2"],"closing":"завершающая фраза","signature_role":"должность подписанта"}`;
  }

  if (stage === 2) {
    const prev = ctx.previous.stage1
      ? `Ранее направлено письмо № ${ctx.previous.stage1.number || '—'} от ${ctx.previous.stage1.date || '—'}.`
      : 'Ранее направлялось письмо по электронной почте.';
    return `${common}

${prev}

ЗАДАЧА: официальное письмо на бланке организации (этап 2).
Смысл: сослаться на предыдущее обращение, сообщить, что документы не получены, попросить предоставить в установленный договором срок, предупредить, что при отсутствии ответа обращение будет переведено в претензионный порядок.
Тон: официальный, без эмоций и угроз.

Верни JSON:
{"greeting":"обращение одной строкой","paragraphs":["абзац 1","абзац 2","абзац 3"],"closing":"завершающая фраза","signature_role":"должность подписанта"}`;
  }

  const p1 = ctx.previous.stage1 ? `№ ${ctx.previous.stage1.number || '—'} от ${ctx.previous.stage1.date || '—'}` : null;
  const p2 = ctx.previous.stage2 ? `№ ${ctx.previous.stage2.number || '—'} от ${ctx.previous.stage2.date || '—'}` : null;
  const refs = [p1 && `письмо ${p1}`, p2 && `письмо ${p2}`].filter(Boolean).join(' и ');

  return `${common}

${refs ? `Ранее направлены: ${refs}.` : 'Ранее направлялись письма с требованием предоставить документы.'}
Документы до настоящего времени не предоставлены.

ЗАДАЧА: досудебная претензия (этап 3).
Смысл: указать на обязанность передать первичные документы, сослаться на предыдущие обращения, потребовать предоставить документы в срок, предупредить о последствиях (обращение в суд, взыскание убытков).
Тон: строгий, юридически точный. Не оскорблять. Не выдумывать номера договоров — если номера нет в данных, писать «договор».

Верни JSON:
{"greeting":"обращение одной строкой","paragraphs":["абзац 1","абзац 2","абзац 3","абзац 4"],"closing":"завершающая фраза","signature_role":"должность подписанта"}`;
}

/**
 * Проверка фактов в сгенерированном тексте.
 *
 * Ловит самый дорогой класс ошибок: модель «дописала» счёт, которого нет, или
 * переврала сумму. Такой текст нельзя отправлять контрагенту.
 *
 * @returns {{ok:boolean, problems:string[]}}
 */
function verifyFacts(text, ctx) {
  const problems = [];
  const t = String(text || '');
  if (!t.trim()) return { ok: false, problems: ['empty'] };

  // Все суммы из контекста — нормализованные.
  const allowed = new Set();
  for (const d of ctx.docs) {
    allowed.add(String(Math.round(d.amount_num)));
    allowed.add(String(d.amount_num).replace('.', ','));
  }
  allowed.add(String(Math.round(ctx.total_num)));
  allowed.add(String(ctx.total_num).replace('.', ','));

  // Любая сумма с ₽ должна быть из списка.
  for (const m of t.matchAll(/(\d[\d\s\u00a0]*(?:[.,]\d{2})?)\s*(?:₽|руб)/gi)) {
    const raw = m[1].replace(/[\s\u00a0]/g, '');
    const num = Number(raw.replace(',', '.'));
    if (!Number.isFinite(num)) continue;
    const asInt = String(Math.round(num));
    if (!allowed.has(asInt) && !allowed.has(raw)) {
      problems.push(`сумма не из документов: ${m[0].trim()}`);
    }
  }

  // Номера счетов: «№ X» должно встречаться среди номеров документов или быть
  // ссылкой на исходящее письмо из previous (там свои номера).
  const known = new Set(ctx.docs.map((d) => String(d.number).toLowerCase().trim()));
  for (const p of [ctx.previous.stage1, ctx.previous.stage2]) {
    if (p && p.number) known.add(String(p.number).toLowerCase().trim());
  }
  for (const m of t.matchAll(/№\s*([A-Za-zА-Яа-я0-9][\wА-Яа-я./\-]*)/g)) {
    const v = m[1].toLowerCase().replace(/[.,;]+$/, '');
    // «№ 1», «№ 2» — это нумерация абзацев, не счёт: пропускаем чистые числа ≤ 20.
    if (/^\d{1,2}$/.test(v) && Number(v) <= 20) continue;
    if (!known.has(v)) problems.push(`номер не из документов: № ${m[1]}`);
  }

  // Дат не проверяем по формату — они могут быть перечислены словами.
  return { ok: problems.length === 0, problems };
}

/**
 * Собрать письмо через ИИ. При любой проблеме — фолбэк на шаблон.
 *
 * @param {object} ctx — из buildContext
 * @param {object} [opts] — { model, skipAi }
 */
async function composeLetter(ctx, opts) {
  const o = opts || {};
  const stage = Number(ctx.stage) || 1;

  if (!o.skipAi) {
    try {
      const ai = require('./ai-provider');
      const { MODEL_DEFAULT } = require('./ai-models');
      const r = await ai.complete({
        model: o.model || MODEL_DEFAULT,
        reasoning: { enabled: false },
        system: SYSTEM,
        messages: [{ role: 'user', content: buildPrompt(ctx) }],
        maxTokens: 2000,
        temperature: 0.25,
        responseFormat: { type: 'json_object' },
      });
      const raw = String((r && r.text) || '');
      const m = raw.match(/\{[\s\S]*\}/);
      if (m) {
        const parsed = JSON.parse(m[0]);
        const draft = {
          greeting: String(parsed.greeting || '').trim(),
          paragraphs: (Array.isArray(parsed.paragraphs) ? parsed.paragraphs : [])
            .map((p) => String(p || '').trim()).filter(Boolean),
          closing: String(parsed.closing || '').trim(),
          signature_role: String(parsed.signature_role || '').trim() || 'Генеральный директор',
        };
        // Проверяем только прозу — обращение и подпись фактов не несут.
        const v = verifyFacts(draft.paragraphs.join('\n'), ctx);
        if (draft.paragraphs.length && v.ok) {
          return { ...draft, source: 'ai', model: r && r.model, verified: true };
        }
        if (!v.ok) {
          return { ...fallbackLetter(ctx), source: 'template', reason: 'facts_mismatch', problems: v.problems };
        }
      }
      return { ...fallbackLetter(ctx), source: 'template', reason: 'bad_ai_response' };
    } catch (e) {
      return { ...fallbackLetter(ctx), source: 'template', reason: (e && e.message) || 'ai_failed' };
    }
  }
  return { ...fallbackLetter(ctx), source: 'template', reason: 'skipped' };
}

/**
 * Шаблон без ИИ. Всегда доступен, факты подставляются из документов.
 * Именно поэтому письмо не может «не собраться».
 */
function fallbackLetter(ctx) {
  const stage = Number(ctx.stage) || 1;
  // Обращение: контактное лицо, если оно известно. Восклицательный знак
  // обязателен — без него в PDF выходило «Уважаемые коллеги» и выглядело
  // как обрывок, а не как обращение.
  let greeting = 'Уважаемые коллеги!';
  if (ctx.counterparty.contact_person) {
    try {
      const { buildGreeting } = require('./counterparty-contacts');
      greeting = buildGreeting(ctx.counterparty.contact_person);
    } catch (_) {
      greeting = `Уважаемый(ая) ${ctx.counterparty.contact_person}!`;
    }
  }

  const list = ctx.docs.map((d) => `№ ${d.number} от ${d.date} на сумму ${d.amount}`).join('; ');
  const tail = ctx.company.legal_address
    ? `Оригиналы просим направить по адресу: ${ctx.company.legal_address}.`
    : '';
  const office = `${ctx.company.office_manager || 'Тумаева Виктория'}${ctx.company.office_phone ? ', ' + ctx.company.office_phone : ''}${ctx.company.office_email ? ', ' + ctx.company.office_email : ''}`;

  if (stage === 1) {
    return {
      greeting,
      paragraphs: [
        `Просим направить закрывающие документы (УПД, акт, счёт-фактуру) по следующим счетам: ${list}.`,
        `Общая сумма — ${ctx.total}. Сканы просим прислать в ответ на это письмо. ${tail}`.trim(),
        `Если документы уже направлены, сообщите, пожалуйста, когда и на какой адрес — проверим получение. По вопросам документооборота: ${office}.`,
      ],
      closing: 'Заранее благодарим за содействие.',
      signature_role: 'Генеральный директор',
    };
  }

  if (stage === 2) {
    return {
      greeting,
      paragraphs: [
        `Ранее мы обращались к вам с просьбой предоставить закрывающие документы по счетам: ${list}.`,
        `Документы до настоящего времени не поступили, что не позволяет нам закрыть отчётный период. Общая сумма по указанным счетам — ${ctx.total}.`,
        `Просим предоставить первичные документы в срок, установленный договором. ${tail}`.trim(),
        `При отсутствии ответа обращение будет переведено в претензионный порядок. Контакт для связи: ${office}.`,
      ],
      closing: 'С уважением,',
      signature_role: 'Генеральный директор',
    };
  }

  return {
    greeting,
    paragraphs: [
      `Настоящим уведомляем, что по счетам ${list} на общую сумму ${ctx.total} первичные документы не предоставлены.`,
      `Ранее вам направлялись письма с требованием предоставить закрывающие документы. Ответа и документов не поступило.`,
      `Требуем предоставить УПД, акт и счёт-фактуру по указанным счетам в течение 10 календарных дней с даты получения настоящей претензии. ${tail}`.trim(),
      `При неисполнении требования мы будем вынуждены обратиться в суд с требованием о взыскании убытков, вызванных отсутствием первичных документов, а также отнести на ваш счёт судебные расходы.`,
    ],
    closing: 'С уважением,',
    signature_role: 'Генеральный директор',
  };
}

/**
 * Сводка ответа контрагента в 1–2 строки для баннера.
 *
 * Заказчик 17.11.2026: «ИИ должен понять, что ответ — это не документы, а
 * текст, и сжать в 1–2 строки: “в отпуске до 25.11”, “просят номер счёта”».
 *
 * @param {object} args — { subject, from, body }
 * @returns {Promise<{kind:string, summary:string, action_needed:string|null, source:string}>}
 */
async function summarizeReply(args) {
  const a = args || {};
  const body = String(a.body || '').replace(/\s+/g, ' ').trim().slice(0, 6000);
  if (!body) {
    return { kind: 'other', summary: 'Пустой ответ от контрагента', action_needed: null, source: 'rule' };
  }

  // Правила работают без ИИ и дают стабильный результат на типовых ответах.
  const rule = classifyByRules(a.subject, body);
  if (rule.confident) return { ...rule, source: 'rule' };

  try {
    const ai = require('./ai-provider');
    const { MODEL_DEFAULT } = require('./ai-models');
    const r = await ai.complete({
      model: MODEL_DEFAULT,
      reasoning: { enabled: false },
      system: `Ты разбираешь ответы контрагентов на запрос закрывающих документов (УПД, акт, счёт-фактура).
Верни СТРОГО JSON: {"kind":"docs|promise|question|refusal|autoreply|other","summary":"до 140 символов, по-русски, по делу","action_needed":"что сделать ответственному или null"}
Правила: если документы приложены/обещаны — docs или promise. Если просят уточнить/переслать счёт — question. Если отказываются — refusal. Автоответ (отпуск, «письмо получено автоматически») — autoreply.
Не выдумывай факты. Пиши коротко.`,
      messages: [{ role: 'user', content: `Тема: ${a.subject || ''}\nОт: ${a.from || ''}\n\n${body}` }],
      maxTokens: 400,
      temperature: 0.1,
      responseFormat: { type: 'json_object' },
    });
    const raw = String((r && r.text) || '');
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) {
      const j = JSON.parse(m[0]);
      const kind = ['docs', 'promise', 'question', 'refusal', 'autoreply', 'other'].includes(j.kind) ? j.kind : 'other';
      return {
        kind,
        summary: String(j.summary || '').trim().slice(0, 200) || rule.summary,
        action_needed: j.action_needed ? String(j.action_needed).slice(0, 200) : null,
        source: 'ai',
      };
    }
  } catch (_) { /* падать из-за ИИ нельзя — есть правило */ }

  return { ...rule, source: 'rule' };
}

/** Классификация без ИИ: покрывает большинство реальных ответов. */
function classifyByRules(subject, body) {
  const t = `${subject || ''} ${body || ''}`.toLowerCase();

  // Автоответы: почтовые роботы.
  if (/автоматическ|auto-?reply|autoreply|не могу ответить|в отпуске|отпуск[еа]?\s+до|нахожусь в командировке|письмо получено/i.test(t)
    && !/прилага|направля|во вложении/i.test(t)) {
    return {
      confident: true, kind: 'autoreply',
      summary: clip(`Автоответ: ${firstSentence(body)}`),
      action_needed: 'Дождаться возвращения, таймер этапа не сбрасывать',
    };
  }

  // Документы приложены или отправлены.
  if (/прилага|во вложении|направля[ею]м|отправили|выслали|прикреп/i.test(t)
    && /упд|акт|сч[её]т[- ]?фактур|чек|документ|закрывающ/i.test(t)) {
    return {
      confident: true, kind: 'docs',
      summary: clip(`Контрагент сообщает об отправке документов: ${firstSentence(body)}`),
      action_needed: 'Проверить поступление вложений и приложить к счетам',
    };
  }

  // Обещали позже.
  if (/(сделаем|подготовим|направим|выставим|будет|сможем)\s+(чуть\s+)?(позже|завтра|на\s+следующей|в\s+течение|до\s)/i.test(t)
    || /обеща|как только|после\s+(согласования|подписания|возвращения)/i.test(t)) {
    return {
      confident: true, kind: 'promise',
      summary: clip(`Обещали предоставить позже: ${firstSentence(body)}`),
      action_needed: 'Проверить в указанный срок',
    };
  }

  // Просят уточнить.
  if (/уточн|не\s+нашли|пришлите|повторите|какой\s+сч[её]т|номер\s+сч[её]та|уточните/i.test(t)) {
    return {
      confident: true, kind: 'question',
      summary: clip(`Просят уточнить: ${firstSentence(body)}`),
      action_needed: 'Ответить и приложить счёт повторно',
    };
  }

  // Отказ.
  if (/не\s+предоставл|не\s+можем|отказ|не\s+обязан|не\s+будем/i.test(t)) {
    return {
      confident: true, kind: 'refusal',
      summary: clip(`Контрагент отказывает: ${firstSentence(body)}`),
      action_needed: 'Разобрать причину, при упорном отказе — этап 2',
    };
  }

  return {
    confident: false, kind: 'other',
    summary: clip(firstSentence(body) || 'Ответ без документов'),
    action_needed: null,
  };
}

function clip(s, n) {
  const v = String(s || '').replace(/\s+/g, ' ').trim();
  const max = n || 140;
  return v.length <= max ? v : v.slice(0, max - 1).trimEnd() + '…';
}

function firstSentence(body) {
  const v = String(body || '').replace(/\s+/g, ' ').trim();
  if (!v) return '';
  // Приветствия не несут смысла — начинаем со второго предложения, если первое
  // из них состоит только из «Здравствуйте! Добрый день».
  const parts = v.split(/(?<=[.!?])\s+/);
  const useful = parts.find((p) => !/^(здравствуйте|добрый\s+(день|вечер)|доброе\s+утро|коллеги)[!.,\s]*$/i.test(p.trim()));
  const s = (useful || parts[0] || '').trim();
  return s.length > 160 ? s.slice(0, 159) + '…' : s;
}

module.exports = {
  STAGES,
  buildContext,
  buildPrompt,
  composeLetter,
  fallbackLetter,
  verifyFacts,
  summarizeReply,
  classifyByRules,
};
