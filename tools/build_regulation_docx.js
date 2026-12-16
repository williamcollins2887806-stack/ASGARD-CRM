'use strict';
/**
 * Регламент в .docx на бланке АСГАРД-СЕРВИС.
 *
 * Текст — заказчика, дословно. Добавлена только блок-схема (картинкой)
 * между правилом и таблицей шагов: её просили отдельно.
 */
const fs = require('fs');
const path = require('path');
const {
  Document, Paragraph, TextRun, Table, TableRow, TableCell,
  ImageRun, Header, Footer, AlignmentType, BorderStyle, WidthType,
  Packer, VerticalAlign, ShadingType, PageNumber
} = require('docx');

const ROOT = path.resolve(__dirname, '..');
const BADGE = path.join(ROOT, 'tmp', 'logo-badge.png');
const FLOW = path.join(ROOT, 'tmp', 'reg-flow.png');
const OUT_DIR = 'C:\\Users\\Nikita-ASGARD\\Desktop';
const OUT = path.join(OUT_DIR, 'Регламент разбора тендера — АСГАРД-СЕРВИС.docx');

const GREEN = '0B3D2E';
const GREEN_DARK = '06261C';
const GOLD = 'B08D3F';
const GREY = '4A5663';
const INK = '14181D';

const logoBuf = fs.readFileSync(BADGE);
const flowBuf = fs.readFileSync(FLOW);
const flowSize = (() => {
  // Схема 820x689. При ширине 700 px высота 588 px = 155 мм — влезает
  // на первую страницу вместе с заголовком и правилом.
  const w = 700;
  return { width: w, height: Math.round(w * (689 / 820)) };
})();

const today = new Date();
const dateRu = String(today.getDate()).padStart(2, '0') + '.'
  + String(today.getMonth() + 1).padStart(2, '0') + '.' + today.getFullYear();

const noBorder = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
const NO_BORDERS = {
  top: noBorder, bottom: noBorder, left: noBorder, right: noBorder,
  insideHorizontal: noBorder, insideVertical: noBorder
};
const THIN = {
  top: { style: BorderStyle.SINGLE, size: 2, color: 'DDD8CB' },
  bottom: { style: BorderStyle.SINGLE, size: 2, color: 'DDD8CB' },
  left: noBorder, right: noBorder,
  insideHorizontal: { style: BorderStyle.SINGLE, size: 2, color: 'EAE5D8' },
  insideVertical: noBorder
};

function R(text, o) {
  const opts = o || {};
  return new TextRun({
    text: text,
    size: opts.size || 20,
    bold: !!opts.bold,
    italics: !!opts.italics,
    color: opts.color || INK,
    font: 'Times New Roman'
  });
}

function P(text, o) {
  const opts = o || {};
  return new Paragraph({
    alignment: opts.align || AlignmentType.LEFT,
    spacing: {
      before: opts.before || 0,
      after: opts.after == null ? 60 : opts.after,
      line: opts.line || 252
    },
    children: opts.children || [R(text, opts)]
  });
}

const pad = { top: 38, bottom: 38, left: 90, right: 90 };

function cell(children, o) {
  const opts = o || {};
  return new TableCell({
    children: Array.isArray(children) ? children : [children],
    width: opts.width ? { size: opts.width, type: WidthType.DXA } : undefined,
    shading: opts.fill ? { type: ShadingType.CLEAR, fill: opts.fill, color: 'auto' } : undefined,
    borders: opts.borders || NO_BORDERS,
    columnSpan: opts.span || 1,
    verticalAlign: opts.valign || VerticalAlign.CENTER,
    margins: pad
  });
}

// ─── Шаги (текст заказчика) ──────────────────────────────────────────────
const STEPS = [
  ['Откройте карточку тендера и все документы.',
    'Дежурная очередь → свой тендер → «Отчёт». Документы — вкладка «Тендер». Просматривайте весь комплект, а не только ТЗ: нужные цифры часто лежат в других файлах.',
    'Список файлов просмотрен целиком.'],
  ['Найдите ведомость объёмов.',
    'Ищите файл с названием на «ВД» (ведомость дефектов), «ВОР», «Список позиций» или «Содержание услуг». Если такого файла нет — переходите к шагу 3.',
    'В документе есть числа и единицы: т, м³, м², шт, компл.'],
  ['Если ведомости нет — найдите её или загрузите.',
    'Проверьте комплект ещё раз. Файла нет — нажмите «Догрузить документы» в карточке. Если и у нас нет — запишите вопрос заказчику.',
    'Документ загружен либо в вопросах есть запрос на него.'],
  ['Найдите сроки.',
    'Смотрите ТЗ, проект договора, Приложение 1 «Состав и сроки», календарный график. Дата закона или постановления — это не срок выполнения работ.',
    'Есть дата начала и конца работ либо вопрос «когда работы?».'],
  ['Определите, кто даёт материалы.',
    'В ТЗ и договоре смотрите формулировки: «материалы Подрядчика» или «материалы Заказчика».',
    'Понятно, что закупаем мы, а что предоставляет заказчик.'],
  ['Выпишите допуски и лицензии.',
    'Смотрите ТЗ, требования ОТиТБ, приложения 6.х. Учитывайте НАКС, работу на высоте, газ, Росприроднадзор.',
    'Список допусков записан в вопросах или рисках.'],
  ['Заполните объёмы.',
    'На каждую работу нажмите «+ Добавить строку» и укажите: что делаем, вид работ, как выполняем, количество, единицу, загрязнение, две даты.',
    'У каждой строки есть объём и единица.'],
  ['Проставьте часы.',
    'Три способа: по норме (часы подставляются автоматически), люди × дни (чел × дн × 9,25) или вручную. Трудоёмкость считайте только по исполнителям: слесарь, сварщик, монтажник, изолировщик, химик.',
    'У каждой строки есть часы.'],
  ['Если нормы нет — впишите часы вручную и отметьте это.',
    'Напишите в рисках, что часы — оценочные.',
    'В рисках указано, что часы — оценка.'],
  ['Заполните сроки и заезды.',
    'Укажите дату начала, рабочих дней, заездов, смен в сутки, часов в смене. Проверьте вердикт: «сходятся» или «не успеваем».',
    'Вердикт не «не успеваем» либо причина объяснена.'],
  ['Проверьте бригаду.',
    'Состав по ролям, люди, срок. Сумма часов по строкам должна совпадать с итогом.',
    'Сумма строк равна итогу.'],
  ['Заполните материалы.',
    'Нажмите «+ позиция» и укажите: название, количество, единицу, источник, цену. Для материалов заказчика цена 0, для покупных — обязательно с ценой.',
    'У всех закупок есть цена.'],
  ['Запишите вывод и вопросы.',
    'Отразите суть, объём (откуда цифры), риски, рекомендацию. Отдельно перечислите вопросы заказчику.',
    'Все четыре поля заполнены, вопросы записаны.'],
  ['Прогоните самопроверку и закройте анализ.',
    'Пройдите чек-лист вкладки «Чек-лист». Кнопка «Закрыть анализ» доступна только после отметки всех пунктов.',
    'Все пункты чек-листа отмечены.']
];

const stepsTable = new Table({
  rows: [
    new TableRow({
      tableHeader: true,
      children: [
        cell([P('№', { bold: true, size: 16, color: 'FFFFFF', align: AlignmentType.CENTER })],
          { width: 600, fill: GREEN }),
        cell([P('Что сделать', { bold: true, size: 16, color: 'FFFFFF' })], { width: 5560, fill: GREEN }),
        cell([P('Готово, если', { bold: true, size: 16, color: 'FFFFFF' })], { width: 3340, fill: GREEN })
      ]
    })
  ].concat(STEPS.map((row, i) => new TableRow({
    children: [
      cell([P(String(i + 1), { bold: true, size: 21, color: GREEN, align: AlignmentType.CENTER })],
        { width: 600, valign: VerticalAlign.TOP }),
      cell([
        P(row[0], { bold: true, size: 19, after: 24, line: 232 }),
        P(row[1], { size: 17, color: GREY, line: 232 })
      ], { width: 5560, valign: VerticalAlign.TOP }),
      cell([P(row[2], { size: 17, color: GREY, line: 232 })], { width: 3340, valign: VerticalAlign.TOP })
    ]
  }))),
  width: { size: 9500, type: WidthType.DXA },
  borders: THIN
});

// ─── Частые ошибки (текст заказчика) ─────────────────────────────────────
const ERRORS = [
  ['Тонны вместо м³', 'Разные нормы, цена отличается в разы'],
  ['«Шт» вместо «аппарат»', 'Норма на трубки применена к аппарату'],
  ['Оценка без пометки', 'Через месяц никто не вспомнит, откуда цифра'],
  ['Объём «из воздуха»', 'Цена не имеет отношения к факту'],
  ['Забыты материалы', 'Себестоимость занижена: химия, абразив, леса'],
  ['Дата закона как срок работ', 'Сроком становится дата постановления'],
  ['Календарное окно как срок', 'Бригада «работает» месяц вместо недели']
];

const errTable = new Table({
  rows: [
    new TableRow({
      tableHeader: true,
      children: [
        cell([P('Ошибка', { bold: true, size: 16, color: 'FFFFFF' })], { width: 3900, fill: GREEN }),
        cell([P('Чем плохо', { bold: true, size: 16, color: 'FFFFFF' })], { width: 5600, fill: GREEN })
      ]
    })
  ].concat(ERRORS.map((row) => new TableRow({
    children: [
      cell([P(row[0], { bold: true, size: 19 })], { width: 3900, valign: VerticalAlign.TOP }),
      cell([P(row[1], { size: 19, color: GREY })], { width: 5600, valign: VerticalAlign.TOP })
    ]
  }))),
  width: { size: 9500, type: WidthType.DXA },
  borders: THIN
});

// ─── Шапка и подпись ─────────────────────────────────────────────────────
const headerBand = new Table({
  rows: [new TableRow({
    children: [
      cell([new Paragraph({
        spacing: { before: 0, after: 0 },
        children: [new ImageRun({
          type: 'png', data: logoBuf,
          transformation: { width: 54, height: 54 }
        })]
      })], { width: 1300, fill: GREEN }),
      cell([
        new Paragraph({
          spacing: { before: 0, after: 20 },
          children: [R('АСГАРД-СЕРВИС', { size: 30, bold: true, color: 'FFFFFF' })]
        }),
        new Paragraph({
          spacing: { before: 0, after: 0 },
          children: [R('105082, г. Москва, ул. Большая Почтовая, д. 55/59, стр. 1, пом. 37 · +7 (499) 322-30-62 · asgard-service.com',
            { size: 13, color: 'D9BD75' })]
        }),
        new Paragraph({
          spacing: { before: 0, after: 0 },
          children: [R('ООО «Асгард-Сервис» · ИНН 7736244785 · КПП 770101001 · ОГРН 1157746388128',
            { size: 13, color: 'D9BD75' })]
        })
      ], { width: 8200, fill: GREEN })
    ]
  })],
  width: { size: 9500, type: WidthType.DXA },
  borders: NO_BORDERS
});

const signTable = new Table({
  rows: [new TableRow({
    children: [
      cell([
        P('Генеральный директор', { size: 19, color: GREY, after: 150 }),
        new Paragraph({
          spacing: { before: 60, after: 0 },
          children: [R('_______________________   Кудряшов О.С.', { size: 19 })]
        })
      ], { width: 5600, valign: VerticalAlign.BOTTOM }),
      cell([
        P('Дата введения', { size: 19, color: GREY, after: 150 }),
        new Paragraph({
          spacing: { before: 60, after: 0 },
          children: [R('_______________________   ' + dateRu, { size: 19 })]
        })
      ], { width: 3900, valign: VerticalAlign.BOTTOM })
    ]
  })],
  width: { size: 9500, type: WidthType.DXA },
  borders: NO_BORDERS
});

const doc = new Document({
  creator: 'ООО «Асгард-Сервис»',
  title: 'Регламент разбора тендера на этапе анализа',
  styles: {
    default: {
      document: {
        run: { font: 'Times New Roman', size: 20, color: INK },
        paragraph: { spacing: { line: 252 } }
      }
    }
  },
  sections: [{
    properties: {
      page: {
        size: { width: 11906, height: 16838 },
        margin: { top: 680, right: 680, bottom: 680, left: 680 }
      }
    },
    headers: {
      default: new Header({
        children: [
          headerBand,
          new Paragraph({
            spacing: { before: 0, after: 0 },
            border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: GOLD, space: 1 } },
            children: [R('', { size: 2 })]
          })
        ]
      })
    },
    footers: {
      default: new Footer({
        children: [new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { before: 80, after: 0 },
          border: { top: { style: BorderStyle.SINGLE, size: 4, color: 'D8D2C4', space: 4 } },
          children: [
            R('Регламент разбора тендера · АС-РП-' + today.getFullYear() + '-01 · стр. ',
              { size: 15, color: '8B95A1' }),
            new TextRun({ children: [PageNumber.CURRENT], size: 15, color: '8B95A1', font: 'Times New Roman' }),
            R(' из ', { size: 15, color: '8B95A1' }),
            new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 15, color: '8B95A1', font: 'Times New Roman' })
          ]
        })]
      })
    },
    children: [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 0, after: 40 },
        children: [R('РЕГЛАМЕНТ', { size: 40, bold: true, color: GREEN_DARK })]
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 0, after: 30 },
        children: [R('разбора тендера на этапе анализа', { size: 26, color: GREEN })]
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 0, after: 170 },
        border: { bottom: { style: BorderStyle.SINGLE, size: 12, color: GOLD, space: 6 } },
        children: [R('(обязателен для расчётчиков и дежурных РП)', { size: 18, italics: true, color: GREY })]
      }),

      P('Если данных нет — это не повод придумывать цифру. Это повод задать вопрос заказчику. '
        + 'Вопрос фиксируется в поле «Вопросы». Объём «из головы» не берётся.',
        { size: 21, after: 170 }),

      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 0, after: 50 },
        children: [new ImageRun({
          type: 'png', data: flowBuf,
          transformation: flowSize
        })]
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 0, after: 120 },
        children: [R('Схема порядка работы. Пунктиром — шаги, которые зависят от документов заказчика.',
          { size: 16, italics: true, color: GREY })]
      }),

      new Paragraph({
        spacing: { before: 0, after: 90 },
        pageBreakBefore: true,
        children: [R('ПОРЯДОК РАБОТЫ', { size: 20, bold: true, color: GREEN })]
      }),
      stepsTable,

      new Paragraph({
        spacing: { before: 260, after: 90 },
        pageBreakBefore: true,
        children: [R('ЧАСТЫЕ ОШИБКИ', { size: 20, bold: true, color: GREEN })]
      }),
      errTable,

      new Paragraph({ spacing: { before: 320, after: 80 }, children: [R('', { size: 2 })] }),
      signTable
    ]
  }]
});

Packer.toBuffer(doc).then((buf) => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT, buf);
  console.log('DOCX: ' + OUT + ' (' + Math.round(buf.length / 1024) + ' КБ)');
}).catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
