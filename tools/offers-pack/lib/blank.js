'use strict';

const fs = require('fs');
const {
  Document, Packer, Paragraph, TextRun, ImageRun, Header, Footer,
  AlignmentType, BorderStyle, PageNumber, LevelFormat, HeadingLevel,
} = require('docx');
const C = require('./company');

const A4 = { width: 11906, height: 16838 };
const MARGIN = { top: 720, right: 850, bottom: 850, left: 1134 };
const CONTENT_W = A4.width - MARGIN.left - MARGIN.right; // ~9922

const thin = { style: BorderStyle.SINGLE, size: 6, color: '1B3A6B' };
const noBorder = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };

function logoRun() {
  const buf = fs.readFileSync(C.LOGO_PATH);
  return new ImageRun({
    type: 'png',
    data: buf,
    transformation: { width: 160, height: 78 },
    altText: { title: 'АСГАРД СЕРВИС', description: 'Логотип ООО Асгард-Сервис', name: 'logo' },
  });
}

function requisitesLine() {
  return `${C.SHORT_NAME}  ·  ${C.ADDRESS}  ·  ИНН/КПП ${C.INN}/${C.KPP}  ·  ОГРН ${C.OGRN}  ·  ${C.PHONE}  ·  ${C.EMAIL}`;
}

function header() {
  return new Header({
    children: [
      new Paragraph({
        alignment: AlignmentType.LEFT,
        spacing: { after: 60 },
        children: [logoRun()],
      }),
      new Paragraph({
        spacing: { after: 40 },
        border: { bottom: thin },
        children: [
          new TextRun({ text: requisitesLine(), font: 'Arial', size: 14, color: '444444' }),
        ],
      }),
      new Paragraph({
        spacing: { after: 120 },
        children: [
          new TextRun({
            text: `КОНФИДЕНЦИАЛЬНО · ${C.DRAFT_MARK} · ${C.VERSION}`,
            font: 'Arial', size: 14, bold: true, color: '8B0000',
          }),
        ],
      }),
    ],
  });
}

function footer() {
  return new Footer({
    children: [
      new Paragraph({
        border: { top: { style: BorderStyle.SINGLE, size: 4, color: 'CCCCCC' } },
        spacing: { before: 80 },
        children: [
          new TextRun({
            text: `${C.SHORT_NAME} · ${C.VERSION} · стр. `,
            font: 'Arial', size: 14, color: '666666',
          }),
          new TextRun({ children: [PageNumber.CURRENT], font: 'Arial', size: 14, color: '666666' }),
          new TextRun({ text: ' из ', font: 'Arial', size: 14, color: '666666' }),
          new TextRun({ children: [PageNumber.TOTAL_PAGES], font: 'Arial', size: 14, color: '666666' }),
        ],
      }),
    ],
  });
}

function resolveAlign(align) {
  if (!align || align === 'justify' || align === AlignmentType.JUSTIFIED) return AlignmentType.JUSTIFIED;
  if (align === 'left' || align === AlignmentType.LEFT) return AlignmentType.LEFT;
  if (align === 'center' || align === AlignmentType.CENTER) return AlignmentType.CENTER;
  if (align === 'right' || align === AlignmentType.RIGHT) return AlignmentType.RIGHT;
  return AlignmentType.JUSTIFIED;
}

function p(text, opts = {}) {
  return new Paragraph({
    spacing: { after: opts.after ?? 120, before: opts.before ?? 0, line: 276 },
    alignment: resolveAlign(opts.align),
    children: [
      new TextRun({
        text: String(text ?? ''),
        font: 'Arial',
        size: opts.size || 22,
        bold: !!opts.bold,
        italics: !!opts.italics,
        color: opts.color || '000000',
      }),
    ],
  });
}

function h1(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_1,
    spacing: { before: 200, after: 200 },
    alignment: AlignmentType.CENTER,
    children: [new TextRun({ text, font: 'Arial', size: 28, bold: true })],
  });
}

function h2(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_2,
    spacing: { before: 200, after: 100 },
    children: [new TextRun({ text, font: 'Arial', size: 24, bold: true, color: '1B3A6B' })],
  });
}

function note(text) {
  return p(text, { italics: true, size: 20, color: '333333', after: 140 });
}

function metaBlock(docCode, docTitle) {
  return [
    p(`Код документа: ${docCode}`, { align: AlignmentType.LEFT, size: 18, after: 40 }),
    p(`Версия текста: ${C.PLACEHOLDERS.VERSION}  ·  Дата: [ДАТА]`, {
      align: AlignmentType.LEFT, size: 18, after: 160,
    }),
    h1(docTitle),
  ];
}

function signBlock(extra = []) {
  const P = C.PLACEHOLDERS;
  return [
    h2('Подписание'),
    p(`Подписант: ${P.FIO}, телефон ${P.PHONE}.`),
    p('Способ: простая электронная подпись (SMS-код), направленный на указанный номер телефона.'),
    p('Фиксируются: дата и время отправки/ввода кода, идентификатор SMS, IP-адрес устройства, версия и хеш текста документа, результат подписания.'),
    p(`Версия текста: ${P.VERSION}.`),
    ...extra.map((t) => p(t)),
    p(''),
    p('Подпись Общества: ________________________________ / Кудряшов О.С. /', {
      align: AlignmentType.LEFT,
    }),
    p('М.П. (при наличии)', { align: AlignmentType.LEFT, size: 18 }),
  ];
}

function numberingConfigs(ids) {
  const config = [];
  for (const id of ids) {
    config.push({
      reference: id,
      levels: [{
        level: 0,
        format: id.startsWith('num') ? LevelFormat.DECIMAL : LevelFormat.BULLET,
        text: id.startsWith('num') ? '%1.' : '•',
        alignment: AlignmentType.LEFT,
        style: { paragraph: { indent: { left: 720, hanging: 360 } } },
      }],
    });
  }
  return config;
}

function bullet(ref, text) {
  return new Paragraph({
    numbering: { reference: ref, level: 0 },
    spacing: { after: 80, line: 276 },
    children: [new TextRun({ text, font: 'Arial', size: 22 })],
  });
}

async function buildDoc({ code, title, numbering = ['bullets', 'num1', 'num2', 'num3'], children }) {
  const doc = new Document({
    styles: {
      default: { document: { run: { font: 'Arial', size: 22 } } },
      paragraphStyles: [
        {
          id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal', quickFormat: true,
          run: { size: 28, bold: true, font: 'Arial' },
          paragraph: { spacing: { before: 200, after: 200 }, outlineLevel: 0 },
        },
        {
          id: 'Heading2', name: 'Heading 2', basedOn: 'Normal', next: 'Normal', quickFormat: true,
          run: { size: 24, bold: true, font: 'Arial', color: '1B3A6B' },
          paragraph: { spacing: { before: 200, after: 100 }, outlineLevel: 1 },
        },
      ],
    },
    numbering: { config: numberingConfigs(numbering) },
    sections: [{
      properties: {
        page: { size: A4, margin: MARGIN },
      },
      headers: { default: header() },
      footers: { default: footer() },
      children: [...metaBlock(code, title), ...children],
    }],
  });
  return Packer.toBuffer(doc);
}

module.exports = {
  C, A4, MARGIN, CONTENT_W, thin, noBorder,
  p, h1, h2, note, bullet, signBlock, metaBlock, buildDoc, header, footer,
};
