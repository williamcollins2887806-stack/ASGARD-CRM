import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import {
  Plus, Zap, Send, Paperclip, X, ArrowLeft, ChevronDown, Search,
  FileText, RefreshCw, AlertCircle, Sparkles, Copy, Download,
} from 'lucide-react';
import { api } from '@/api/client';
import { useHaptic } from '@/hooks/useHaptic';
import { sanitizeMermaidSvg } from '@/lib/mermaidSanitize';
import { MimirWelcome } from '@/components/chat/MimirWelcome';
import MimirKeyboard from '@/components/chat/MimirKeyboard';
import SendIcon from '@/components/chat/SendIcon';
import MimirLiveSheet from '@/components/chat/MimirLiveSheet';
import MimirMemorySheet from '@/components/chat/MimirMemorySheet';
import MimirSubagentSheet from '@/components/chat/MimirSubagentSheet';
import MimirResearchJobSheet from '@/components/chat/MimirResearchJobSheet';
import { PrintButton } from '@/components/shared/PrintButton';
import { relativeTime } from '@/lib/utils';

/**
 * Мимир — мобильный чат с агентом (паритет с десктопом /assets/js/mimir_chat_app.js).
 *
 * Что важно понимать про контракт (src/routes/mimir_chat_api.js):
 *   • список чатов — по ОБЪЕКТАМ (тендер/заявка/личный), беседа появляется
 *     только после первого сообщения, поэтому has_chat/conversation_id могут быть null;
 *   • ответ идёт POST-ом и приходит SSE-потоком, поэтому EventSource не годится:
 *     нужен POST, JSON-тело и заголовок Authorization. Читаем через ReadableStream;
 *   • поток шлёт не только текст: reasoning (мысли), tool (шаги инструментов),
 *     confirm (остановка перед записью), compacted (сжатие контекста), done, error.
 *
 * Экран один: список объектов ⇄ лента. На узком экране шторка-список поверх ленты
 * читается хуже, чем два отдельных экрана, поэтому переключаем экраны (кнопка
 * «назад» в шапке чата и аппаратная «назад» через history).
 */

const API = '/api/mimir-chat';
const MAX_FILE_BYTES = 60 * 1024 * 1024;

/**
 * Имя файла из адреса артефакта: `/uploads/mimir-images/4705/img_1.png`
 * или `/api/mimir-chat/agent-file?name=отчёт.xlsx`. Ставим в оверлей превью
 * и в имя скачиваемого файла.
 */
function fileNameFromTarget(target) {
  const t = String(target || '');
  const q = t.match(/[?&](?:name|path)=([^&]+)/);
  if (q) {
    try { return decodeURIComponent(q[1]).split('/').pop(); } catch (_) { /* ниже */ }
  }
  const clean = t.split('?')[0].split('#')[0];
  try { return decodeURIComponent(clean.split('/').filter(Boolean).pop() || 'файл'); } catch (_) {
    return clean.split('/').filter(Boolean).pop() || 'файл';
  }
}

/** Ошибка с HTTP-статусом: по нему отличаем «нет авторизации» от «нет связи». */
class ChatError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'ChatError';
    this.status = status;
    this.code = code || '';
  }
}

/** Запрос к чату напрямую: api-клиент на 401 уводит на /m/welcome, а нам нужен текст ошибки. */
async function chatFetch(path, { method = 'GET', body, signal } = {}) {
  const token = api.getToken();
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  if (body !== undefined && !isForm) headers['Content-Type'] = 'application/json';
  return fetch(API + path, {
    method,
    headers,
    signal,
    body: body === undefined ? undefined : (isForm ? body : JSON.stringify(body)),
  });
}

async function readJson(resp) {
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.ok === false) {
    throw new ChatError(
      data.error || data.message || `Ошибка запроса (${resp.status})`,
      resp.status,
    );
  }
  return data;
}

/** Текст ошибки для человека: «Требуется авторизация» / «Нет связи» / причина сервера. */
function errorText(e) {
  if (!e) return 'Неизвестная ошибка';
  if (e.status === 401) return 'Требуется авторизация';
  if (e.status === 403) return e.message || 'Нет доступа';
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'Нет связи';
  const msg = String(e.message || '');
  if (/Failed to fetch|NetworkError|ERR_CONNECTION|network error|Load failed/i.test(msg)) {
    return 'Нет связи';
  }
  return msg || 'Не удалось загрузить';
}

function timeLabel(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }
  const days = (now.getTime() - d.getTime()) / 86400000;
  if (days < 7) return relativeTime(iso);
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
}

function clockLabel(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function kindLabel(kind) {
  if (kind === 'tender') return 'Тендер';
  if (kind === 'request') return 'Заявка';
  return 'Личный';
}

/* ─── Минимальный markdown на токенах темы ────────────────────────────────
   Общий `MarkdownText` заливает код сплошным светлым `rgba(255,255,255,.08)`
   и красит текст в `#e6edf3` — на белом фоне светлой темы это нечитаемо.
   Здесь тот же набор разметки (жирный, курсив, инлайн-код, блоки кода,
   заголовки, списки), но цвета берутся из переменных проекта, поэтому
   светлая и тёмная темы работают без отдельных правок. */

const MD_CODE_BLOCK = {
  display: 'block',
  background: 'color-mix(in srgb, var(--text-primary) 7%, var(--bg-surface))',
  border: '0.5px solid var(--border-norse)',
  borderRadius: 8,
  padding: '8px 10px',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  fontSize: 12,
  lineHeight: 1.5,
  overflowX: 'auto',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  margin: '6px 0',
  color: 'var(--text-primary)',
};

const MD_INLINE_CODE = {
  background: 'color-mix(in srgb, var(--text-primary) 9%, transparent)',
  borderRadius: 4,
  padding: '1px 5px',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  fontSize: 13,
  color: 'var(--text-primary)',
};

/**
 * Стили ответа Мимира на мобильном (02.12.2026).
 *
 * ── Почему одним блоком ───────────────────────────────────────────────────
 * Таблицы и типографика нужны здесь же: раньше таблиц не было вовсе, а текст
 * шёл в пузыре и потому был сжат. Теперь ответ — обычный текст на фоне чата,
 * как на десктопе, с читаемыми интервалами.
 */
const MIMIR_ANSWER_CSS = `
/* Ход агента — не ответ: панель + приглушённый текст (08.12.2026) */
/* D-585 (21.12.2026): поток мыслей ограничен по высоте и скроллится САМ,
   чтобы основной ответ не уезжал вниз, пока мысли идут. */
.mimir-think-panel{border-radius:12px;padding:10px 12px;margin-top:4px;
  background:var(--bg-surface-alt);
  border:0.5px solid var(--border-norse);
  border-left:2px solid color-mix(in srgb, var(--gold) 50%, var(--border-norse));
  max-height:30vh;overflow-y:auto;overscroll-behavior:contain;
  -webkit-overflow-scrolling:touch}
.mimir-think-say{font-size:12.5px;line-height:1.58;margin:0 0 6px;
  font-family:Georgia,"Iowan Old Style","Palatino Linotype",serif;
  font-style:italic;font-weight:400;color:var(--text-tertiary)}
.mimir-think-say:last-child{margin-bottom:0}
.mimir-answer-start{display:flex;align-items:center;gap:10px;margin:12px 0 10px}
.mimir-answer-start::before,.mimir-answer-start::after{content:'';flex:1;height:0.5px;
  background:var(--border-norse)}
.mimir-answer-start span{font-size:10.5px;font-weight:650;letter-spacing:.06em;
  text-transform:uppercase;color:var(--text-tertiary)}
.mimir-answer{font-size:15px;line-height:1.62;letter-spacing:-.008em;
  font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
  font-style:normal;font-weight:400;color:var(--text-primary);
  overflow-wrap:break-word}
.mimir-answer p{margin:0 0 8px}
.mimir-answer p:last-child{margin-bottom:0}
.mimir-answer strong{font-weight:650;color:var(--text-primary)}
.mimir-table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch;
  margin:10px 0;border:1px solid var(--border-norse);border-radius:10px;
  background:var(--bg-surface-alt)}
.mimir-table{border-collapse:collapse;width:100%;font-size:12.5px;
  min-width:100%}
.mimir-table th{background:var(--bg-elevated);font-weight:650;text-align:left;
  padding:8px 10px;white-space:nowrap;border-bottom:1px solid var(--border-norse);
  color:var(--text-primary)}
.mimir-table td{padding:7px 10px;border-bottom:1px solid var(--border-norse);
  vertical-align:top;color:var(--text-primary)}
.mimir-table tbody tr:last-child td{border-bottom:none}
.mimir-table td:first-child{white-space:nowrap;color:var(--text-secondary)}
.mimir-table td.is-num,.mimir-table th.is-num{text-align:right;
  font-variant-numeric:tabular-nums}
.mimir-copy{display:inline-flex;align-items:center;gap:4px;padding:3px 8px;
  border-radius:7px;border:1px solid var(--border-norse);background:transparent;
  color:var(--text-tertiary);font-size:10.5px;cursor:pointer}
.mimir-copy:hover{background:var(--bg-surface-alt);color:var(--text-secondary)}
.mimir-block{margin:10px 0;border:1px solid var(--border-norse);border-radius:10px;
  background:var(--bg-elevated);padding:10px 12px;overflow:hidden}
.mimir-block-h{font-size:12.5px;font-weight:650;color:var(--text-primary);margin:0 0 8px}
.mimir-block .mimir-table-wrap{margin:0}
.mimir-mermaid{margin:0;padding:10px;border-radius:8px;background:var(--bg-surface-alt);
  border:1px solid var(--border-norse);font-family:ui-monospace,Menlo,Consolas,monospace;
  font-size:11.5px;line-height:1.5;white-space:pre-wrap;overflow-x:auto;
  color:var(--text-secondary)}
.mimir-mermaid-src{margin:0}
.mimir-mermaid-busy{padding:12px 10px;border-radius:8px;background:var(--bg-surface-alt);
  border:1px dashed var(--border-norse);color:var(--text-tertiary);font-size:11.5px}
.mimir-mermaid-view{overflow-x:auto;padding:2px 0}
.mimir-mermaid-view svg{max-width:none!important;height:auto;display:block}
.mimir-mermaid-bar{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.mimir-mermaid-btn{display:inline-flex;align-items:center;gap:4px;padding:4px 9px;
  border-radius:7px;border:1px solid var(--border-norse);background:transparent;
  color:var(--text-tertiary);font-size:10.5px;cursor:pointer}
.mimir-mermaid-btn:active{background:var(--bg-surface-alt);color:var(--text-secondary)}
.mimir-mermaid-note{font-size:10.5px;color:var(--text-tertiary);margin-top:6px}
.mimir-chart{display:block;width:100%;height:auto;max-height:200px}
.mimir-chart-legend{display:flex;flex-wrap:wrap;gap:6px 12px;margin-top:8px;
  font-size:11px;color:var(--text-secondary)}
.mimir-gantt{display:flex;flex-direction:column;gap:6px}
.mimir-gantt-row{display:grid;grid-template-columns:minmax(64px,30%) 1fr;gap:8px;
  align-items:center;font-size:12px}
.mimir-gantt-name{color:var(--text-primary);overflow:hidden;text-overflow:ellipsis;
  white-space:nowrap}
.mimir-gantt-track{position:relative;height:16px;border-radius:5px;
  background:var(--bg-surface-alt);border:1px solid var(--border-norse);overflow:hidden}
.mimir-gantt-bar{position:absolute;top:1px;bottom:1px;border-radius:4px;
  background:var(--gold);min-width:4px}
.mimir-gantt-dates{font-size:10px;color:var(--text-tertiary);margin-top:2px}
`;

const CHART_COLORS = ['#d4a843', '#5b8def', '#3dba7a', '#e07a5f', '#9b7ede', '#6bb3b3'];

function isNumCell(s) {
  return /^-?\d[\d\s]*([.,]\d+)?%?$/.test(String(s || '').trim());
}

function parseLooseDate(s) {
  const t = String(s || '').trim();
  if (!t) return null;
  const m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const m2 = t.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (m2) return Date.UTC(+m2[3], +m2[2] - 1, +m2[1]);
  const n = Date.parse(t);
  return Number.isFinite(n) ? n : null;
}

/** JSON-блоки пакета D → React (без raw HTML от модели). */
function RichBlocks({ blocks }) {
  if (!Array.isArray(blocks) || !blocks.length) return null;
  const seen = new Set();
  return (
    <div className="flex flex-col gap-2 mb-2">
      {blocks.map((b, i) => {
        if (!b || !b.type) return null;
        const key = `${b.type}|${b.title || ''}|${i}|${(b.columns || []).join(',')}|${(b.code || '').slice(0, 24)}`;
        if (seen.has(key)) return null;
        seen.add(key);
        return (
          <div key={key} className="mimir-block" data-mimir-block={b.type}>
            {b.title ? <div className="mimir-block-h">{b.title}</div> : null}
            {b.type === 'table' ? <RichTable block={b} /> : null}
            {b.type === 'chart' ? <RichChart block={b} /> : null}
            {b.type === 'gantt' ? <RichGantt block={b} /> : null}
            {(b.type === 'diagram' || b.type === 'mermaid') ? (
              <MermaidDiagram code={b.code} />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function RichTable({ block }) {
  const cols = Array.isArray(block.columns) ? block.columns : [];
  const rows = Array.isArray(block.rows) ? block.rows : [];
  if (!cols.length || !rows.length) return null;
  return (
    <div className="mimir-table-wrap">
      <table className="mimir-table">
        <thead>
          <tr>
            {cols.map((c, ci) => (
              <th key={`h${ci}`} className={isNumCell(c) ? 'is-num' : undefined}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, ri) => (
            <tr key={`r${ri}`}>
              {cols.map((_, ci) => {
                const v = Array.isArray(r) && r[ci] != null ? String(r[ci]) : '';
                return (
                  <td key={`c${ri}_${ci}`} className={isNumCell(v) ? 'is-num' : undefined}>{v}</td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RichChart({ block }) {
  const labels = Array.isArray(block.labels) ? block.labels : [];
  const series = Array.isArray(block.series) ? block.series : [];
  if (!labels.length || !series.length) return null;
  const W = 560;
  const H = 180;
  const padL = 36;
  const padR = 12;
  const padT = 14;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  let maxV = 0;
  series.forEach((s) => {
    (s.values || []).forEach((v) => { if (Number(v) > maxV) maxV = Number(v); });
  });
  if (maxV <= 0) maxV = 1;
  const n = labels.length;
  const kind = block.chartType === 'line' ? 'line' : 'bar';
  const shapes = [];
  if (kind === 'bar') {
    const groupW = plotW / Math.max(n, 1);
    const barW = Math.max(3, (groupW * 0.7) / Math.max(series.length, 1));
    series.forEach((s, si) => {
      const color = CHART_COLORS[si % CHART_COLORS.length];
      (s.values || []).forEach((v, i) => {
        if (i >= n) return;
        const h = (Number(v) / maxV) * plotH;
        const x = padL + i * groupW + (groupW - barW * series.length) / 2 + si * barW;
        const y = padT + plotH - h;
        shapes.push(
          <rect
            key={`b${si}_${i}`}
            x={x}
            y={y}
            width={barW}
            height={Math.max(1, h)}
            fill={color}
            rx={2}
          />,
        );
      });
    });
  } else {
    series.forEach((s, si) => {
      const color = CHART_COLORS[si % CHART_COLORS.length];
      const pts = (s.values || []).map((v, i) => {
        if (i >= n) return null;
        const x = padL + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
        const y = padT + plotH - (Number(v) / maxV) * plotH;
        return `${x},${y}`;
      }).filter(Boolean).join(' ');
      if (pts) {
        shapes.push(
          <polyline key={`l${si}`} fill="none" stroke={color} strokeWidth="2" points={pts} />,
        );
      }
    });
  }
  const step = Math.max(1, Math.ceil(n / 6));
  const ticks = [];
  for (let li = 0; li < n; li += step) {
    const lx = padL + (n <= 1 ? plotW / 2 : (li / (n - 1)) * plotW);
    ticks.push(
      <text
        key={`t${li}`}
        x={lx}
        y={H - 8}
        textAnchor="middle"
        fontSize="10"
        fill="currentColor"
        fillOpacity="0.55"
      >
        {String(labels[li]).slice(0, 12)}
      </text>,
    );
  }
  return (
    <>
      <svg className="mimir-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={block.title || 'график'}>
        <line
          x1={padL}
          y1={padT + plotH}
          x2={padL + plotW}
          y2={padT + plotH}
          stroke="currentColor"
          strokeOpacity="0.25"
        />
        {shapes}
        {ticks}
      </svg>
      {(series.length > 1 || (series[0] && series[0].name)) && (
        <div className="mimir-chart-legend">
          {series.map((s, si) => (
            <span key={`leg${si}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <span
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: 2,
                  background: CHART_COLORS[si % CHART_COLORS.length],
                  flexShrink: 0,
                }}
              />
              {s.name || `ряд ${si + 1}`}
            </span>
          ))}
        </div>
      )}
    </>
  );
}

/**
 * Схема mermaid: реальный SVG вместо `<pre>` с кодом (пакет «схемы в чате»).
 *
 * Библиотека грузится лениво (`import('mermaid')` → отдельный чанк), поэтому
 * 3.5 МБ не попадают в основной бандл и качаются только при первой схеме.
 * `securityLevel: 'strict'` выключает HTML-лейблы и клики — схему рисует
 * библиотека, а не текст модели.
 */
function MermaidDiagram({ code, title }) {
  const [svg, setSvg] = useState('');
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const [showSrc, setShowSrc] = useState(false);
  const hostRef = useRef(null);
  const haptic = useHaptic();
  const raw = String(code || '');

  useEffect(() => {
    let cancelled = false;
    setErr('');
    setSvg('');
    if (!raw.trim()) { setErr('пустая схема'); return undefined; }
    (async () => {
      try {
        const mod = await import('mermaid');
        const mermaid = mod.default || mod;
        if (cancelled) return;
        if (!mermaid.__asgardInit) {
          const css = getComputedStyle(document.documentElement);
          const v = (n, fb) => (css.getPropertyValue(n) || '').trim() || fb;
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            // strict не выключает HTML-подписи сам по себе (проверено гейтом
            // M3): `<img onerror>` из текста модели иначе стал бы тегом.
            flowchart: { htmlLabels: false, useMaxWidth: true },
            theme: 'base',
            themeVariables: {
              background: v('--bg-surface', '#ffffff'),
              primaryColor: v('--bg-surface-alt', '#eef1f6'),
              primaryTextColor: v('--text-primary', '#101828'),
              primaryBorderColor: v('--border-norse', '#cbd5e1'),
              lineColor: v('--text-tertiary', '#94a3b8'),
              fontSize: '12px',
            },
          });
          mermaid.__asgardInit = true;
        }
        const id = `mmd-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
        const out = await mermaid.render(id, raw);
        if (cancelled) return;
        const next = (out && (out.svg || out)) || '';
        if (!next || next.indexOf('<svg') < 0) throw new Error('пустой SVG');
        // securityLevel 'strict' не гарантирует отсутствие HTML в подписи
        // (проверено гейтом M3) — SVG проходит whitelist перед вставкой.
        setSvg(sanitizeMermaidSvg(next) || next);
      } catch (e) {
        if (!cancelled) setErr((e && e.message) || 'схема не построилась');
      }
    })();
    return () => { cancelled = true; };
  }, [raw]);

  /** SVG схемы → PNG-блob: множитель 2 для Retina, фон из темы. */
  const toPng = () => new Promise((resolve, reject) => {
    const svgEl = hostRef.current ? hostRef.current.querySelector('svg') : null;
    if (!svgEl) { reject(new Error('нет схемы')); return; }
    const box = svgEl.viewBox && svgEl.viewBox.baseVal;
    const w = (box && box.width) || svgEl.getBoundingClientRect().width || 800;
    const h = (box && box.height) || svgEl.getBoundingClientRect().height || 600;
    const clone = svgEl.cloneNode(true);
    clone.setAttribute('width', w);
    clone.setAttribute('height', h);
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    const css = getComputedStyle(document.documentElement);
    const bg = (css.getPropertyValue('--bg-surface') || '').trim() || '#ffffff';
    const data = new window.XMLSerializer().serializeToString(clone);
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(w * 2);
        canvas.height = Math.round(h * 2);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((blob) => {
          if (blob) resolve(blob); else reject(new Error('canvas пуст'));
        }, 'image/png');
      } catch (e) { reject(e); }
    };
    img.onerror = () => reject(new Error('SVG не отрисовался'));
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(data)}`;
  });

  const downloadPng = async () => {
    try {
      const blob = await toPng();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `схема-${Date.now()}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      haptic.light?.();
    } catch (e) { setNote(`PNG: ${e.message || 'ошибка'}`); }
  };

  const copyDiagram = async () => {
    try {
      if (window.ClipboardItem && navigator.clipboard && navigator.clipboard.write) {
        const blob = await toPng();
        await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': blob })]);
        setNote('Схема скопирована картинкой');
      } else {
        await navigator.clipboard.writeText(raw);
        setNote('Код схемы скопирован');
      }
      haptic.light?.();
    } catch (_) { setNote('Копирование недоступно — выделите схему вручную'); }
  };

  useEffect(() => {
    if (!svg) return;
    // ── Натуральный размер вместо сжатия под колонку ─────────────────────
    // mermaid отдаёт `width="100%"`, поэтому широкая блок-схема сжималась
    // до ширины чата: подписи становились ~7 px и не читались. Ставим
    // размеры из viewBox, контейнер прокручивается горизонтально.
    const el = hostRef.current ? hostRef.current.querySelector('svg') : null;
    if (!el) return;
    const vb = el.viewBox && el.viewBox.baseVal;
    if (vb && vb.width > 0 && vb.height > 0) {
      el.setAttribute('width', String(Math.round(vb.width)));
      el.setAttribute('height', String(Math.round(vb.height)));
    }
    el.removeAttribute('style');
  }, [svg]);

  return (
    <div className="mimir-mermaid-src">
      {title ? <div className="mimir-block-h">{title}</div> : null}
      {!svg && !err ? <div className="mimir-mermaid-busy">Строю схему…</div> : null}
      {svg ? (
        <div
          ref={hostRef}
          className="mimir-mermaid-view"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : null}
      {err ? (
        <>
          <pre className="mimir-mermaid">{raw}</pre>
          <div className="mimir-mermaid-note">Схема не построилась — показываю код. {err}</div>
        </>
      ) : null}
      {svg ? (
        <div className="mimir-mermaid-bar">
          <button type="button" className="mimir-mermaid-btn" onClick={downloadPng}>
            <Download size={12} /> PNG
          </button>
          <button type="button" className="mimir-mermaid-btn" onClick={copyDiagram}>
            <Copy size={12} /> Копировать
          </button>
          <button type="button" className="mimir-mermaid-btn" onClick={() => setShowSrc((v) => !v)}>
            Код
          </button>
        </div>
      ) : null}
      {showSrc && svg ? <pre className="mimir-mermaid">{raw}</pre> : null}
      {note ? <div className="mimir-mermaid-note">{note}</div> : null}
    </div>
  );
}

function RichGantt({ block }) {
  const tasks = Array.isArray(block.tasks) ? block.tasks : [];
  if (!tasks.length) return null;
  const times = [];
  tasks.forEach((t) => {
    const a = parseLooseDate(t.start);
    const c = parseLooseDate(t.end);
    if (a != null) times.push(a);
    if (c != null) times.push(c);
  });
  let minT = times.length ? Math.min(...times) : 0;
  let maxT = times.length ? Math.max(...times) : 1;
  if (maxT <= minT) maxT = minT + 86400000;
  const span = maxT - minT;
  return (
    <div className="mimir-gantt">
      {tasks.map((t, i) => {
        const a = parseLooseDate(t.start);
        const c = parseLooseDate(t.end);
        let left = 0;
        let width = 100;
        if (a != null && c != null) {
          left = ((a - minT) / span) * 100;
          width = Math.max(2, ((c - a) / span) * 100);
        }
        return (
          <div key={`g${i}`} className="mimir-gantt-row">
            <div className="mimir-gantt-name" title={t.name}>{t.name}</div>
            <div>
              <div className="mimir-gantt-track">
                <div className="mimir-gantt-bar" style={{ left: `${left}%`, width: `${width}%` }} />
              </div>
              <div className="mimir-gantt-dates">
                {(t.start || '') + (t.end ? ` → ${t.end}` : '')}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

const MD_HEAD = {
  1: { fontWeight: 700, fontSize: 17, margin: '8px 0 4px' },
  2: { fontWeight: 700, fontSize: 16, margin: '6px 0 3px' },  3: { fontWeight: 600, fontSize: 15, margin: '4px 0 2px' },
};

/** Инлайн-разметка строки: **жирный**, _курсив_, ~~зачёркнутый~~, `код`, ссылки. */
function renderInline(text, prefix = '') {
  const re = /(https?:\/\/[^\s<>"']+)|(\*\*(.+?)\*\*)|(__(.+?)__)|(_(.+?)_)|(~~(.+?)~~)|(`(.+?)`)/g;
  const out = [];
  let last = 0;
  let m;
  let i = 0;

  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = `${prefix}i${i}`;
    i += 1;
    if (m[1]) {
      out.push(
        <a key={key} href={m[1]} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--acc)', textDecoration: 'underline' }}>
          {m[1]}
        </a>,
      );
    } else if (m[2]) {
      out.push(<strong key={key}>{m[3]}</strong>);
    } else if (m[4]) {
      out.push(<strong key={key}>{m[5]}</strong>);
    } else if (m[6]) {
      out.push(<em key={key}>{m[7]}</em>);
    } else if (m[8]) {
      out.push(<del key={key}>{m[9]}</del>);
    } else if (m[10]) {
      out.push(<code key={key} style={MD_INLINE_CODE}>{m[11]}</code>);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out.length === 1 && typeof out[0] === 'string' ? out[0] : out;
}

/** Блок без кода: таблицы, заголовки, списки, абзацы. */
function renderBlock(text, prefix = '') {
  const lines = String(text).split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const key = `${prefix}b${i}`;

    // ── Таблицы (02.12.2026, мобильный паритет) ────────────────────────────
    // ДЕФЕКТ: мобильный renderBlock таблиц не умел ВООБЩЕ, поэтому разбор
    // расходов и ведомости вываливались сырым текстом `| Дата | Сумма |`.
    // На десктопе таблицы есть со скроллом — здесь тот же вид.
    if (/^\s*\|.*\|\s*$/.test(line)) {
      // Собираем все подряд идущие строки таблицы.
      const block = [];
      let j = i;
      while (j < lines.length && /^\s*\|.*\|\s*$/.test(lines[j])) {
        block.push(lines[j]);
        j += 1;
      }
      // Разделитель `|---|---|` отделяет шапку; без него таблица как есть.
      const isSep = (s) => /^\s*\|[\s:|-]+\|\s*$/.test(s) && s.includes('-');
      const rows = block.map((s) => s.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
      const headRow = rows.length && !isSep(block[0]) ? rows[0] : null;
      const body = rows.filter((r, idx) => (headRow ? idx > 0 : true)
        && !isSep(block[idx]));
      out.push(
        <div key={key} className="mimir-table-wrap">
          <table className="mimir-table">
            {headRow && (
              <thead>
                <tr>
                  {headRow.map((c, ci) => (
                    <th key={`${key}h${ci}`}>{renderInline(c, `${key}h${ci}`)}</th>
                  ))}
                </tr>
              </thead>
            )}
            <tbody>
              {body.map((r, ri) => (
                <tr key={`${key}r${ri}`}>
                  {r.map((c, ci) => (
                    <td key={`${key}c${ri}_${ci}`}>{renderInline(c, `${key}c${ri}_${ci}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      i = j - 1;
      continue;
    }

    const head = line.match(/^(#{1,3})\s+(.+)$/);
    if (head) {
      out.push(<div key={key} style={MD_HEAD[head[1].length]}>{renderInline(head[2], key)}</div>);
      continue;
    }

    const bullet = line.match(/^\s*[-*]\s+(.+)$/);
    if (bullet) {
      out.push(
        <div key={key} style={{ paddingLeft: 12, margin: '2px 0' }}>
          {'\u2022 '}
          {renderInline(bullet[1], key)}
        </div>,
      );
      continue;
    }

    const numbered = line.match(/^\s*(\d+)\.\s+(.+)$/);
    if (numbered) {
      out.push(
        <div key={key} style={{ paddingLeft: 12, margin: '2px 0' }}>
          {`${numbered[1]}. `}
          {renderInline(numbered[2], key)}
        </div>,
      );
      continue;
    }

    if (line.trim()) out.push(<span key={key}>{renderInline(line, key)}</span>);
    if (i < lines.length - 1) out.push(<br key={`${key}br`} />);
  }
  return out;
}

/**
 * Убрать служебный JSON из ответа (02.12.2026, мобильный паритет).
 *
 * Заказчик: «никаких системных фраз и символов во фронт» — в ленту попадало
 * `{"ok":true,"path":"проверка_чата.txt","size":93,"url":"/api/..."}`.
 * Логика живёт в общем модуле `public/assets/js/mimir_service_json.js`, чтобы
 * десктоп, мобильный и тест использовали ОДНУ реализацию.
 *
 * Модуль подключается глобалом в десктопной оболочке; в мобильном бандле его
 * может не быть, поэтому ниже оставлена локальная копия минимальной логики —
 * она повторяет общий модуль один в один.
 */
function stripServiceJson(text) {
  if (typeof window !== 'undefined' && window.AsgardMimirJson
    && typeof window.AsgardMimirJson.stripServiceJson === 'function') {
    return window.AsgardMimirJson.stripServiceJson(text);
  }
  let s = String(text || '');
  if (!s) return s;
  const SERVICE = /"(ok|path|url|download_url|size|mime|ext|status|error|files|attached_to_card|message)"\s*:/;
  s = s.replace(/```(?:json)?\s*([\s\S]*?)```/g, (m, body) => (SERVICE.test(body) ? '' : m));
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (s[i] !== '{') { out += s[i]; i += 1; continue; }
    let depth = 0;
    let j = i;
    let inStr = false;
    let esc = false;
    for (; j < s.length; j += 1) {
      const ch = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') { depth -= 1; if (depth === 0) { j += 1; break; } }
    }
    const candidate = s.slice(i, j);
    if (!SERVICE.test(candidate)) out += candidate;
    i = j;
  }
  return out.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

/** Ответ Мимира: заливка кода и списков «как в чате», цвета — из темы. */
function MimirMarkdown({ text }) {
  if (!text) return null;
  // Служебный JSON вырезаем ДО разметки: иначе он отрисуется как текст.
  const parts = String(stripServiceJson(text)).split(/(```[\s\S]*?```)/g);
  const out = [];

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part.startsWith('```') && part.endsWith('```') && part.length > 6) {
      let code = part.slice(3, -3);
      // Снять языковой идентификатор в первой строке (```js).
      const nl = code.indexOf('\n');
      const lang = nl >= 0 ? code.slice(0, nl).trim().toLowerCase() : '';
      if (nl >= 0 && nl < 20 && /^[a-zA-Z]*$/.test(lang)) {
        code = code.slice(nl + 1);
      }
      // ```mermaid — это схема, а не код: рисуем её, а не показываем текстом.
      if (lang === 'mermaid') {
        out.push(<MermaidDiagram key={`c${i}`} code={code} />);
      } else {
        out.push(<pre key={`c${i}`} style={MD_CODE_BLOCK}><code>{code}</code></pre>);
      }
    } else if (part) {
      out.push(...renderBlock(part, `p${i}`));
    }
  }
  return <>{out}</>;
}

/** Сколько секунд «думал». Округляем вверх: 0,4 с тоже показывать как 1. */
function thoughtSeconds(think) {
  const ms = think.done ? (think.ms || 0) : Date.now() - (think.t0 || Date.now());
  return Math.max(1, Math.round(ms / 1000));
}

/**
 * Разбор накопленного буфера SSE.
 *
 * События разделены пустой строкой, но сеть режет поток где угодно — кадр
 * может прийти половинкой. Поэтому буфер не «парсим и забываем», а режем по
 * последнему разделителю: незавершённый хвост возвращаем как `rest` и
 * дописываем к следующему чтению.
 *
 * Битый кадр пропускаем молча: один испорченный JSON не должен ронять весь
 * ответ (провайдер может прислать служебную строку без data:).
 *
 * @param {string} buffer
 * @returns {{ events: object[], rest: string }}
 */
function drainSseBuffer(buffer) {
  const parts = String(buffer || '').split('\n\n');
  const rest = parts.pop() ?? '';
  const events = [];
  for (const raw of parts) {
    const line = raw.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    try {
      events.push(JSON.parse(payload));
    } catch {
      /* битый кадр — пропускаем */
    }
  }
  return { events, rest };
}

/* ─── Мелкие блоки ────────────────────────────────────────────────────────── */

/** Свернуть ход при первом токене ответа, если РП сам не раскрывал блок.
 *  17.12.2026: НЕ сворачиваем — РП просил видеть мысли до и во время ответа.
 *  Блок закроется в конце хода (finishThink). */
function collapseThinkOnAnswerStart(think, hadAnswerBefore) {
  if (!think || hadAnswerBefore || think.touched) return;
  // оставляем think.open как есть
}

/** Есть ли в сообщении видимый след работы агента (не пустой think). */
function thinkHasTrace(think) {
  if (!think) return false;
  if (Array.isArray(think.flow) && think.flow.length) return true;
  if (String(think.reasoning || '').trim()) return true;
  if (Array.isArray(think.tools) && think.tools.length) return true;
  if (Array.isArray(think.queries) && think.queries.length) return true;
  return false;
}

/** Маркер начала ответа: после хода агента, до основного текста. */
function AnswerStartMarker() {
  return (
    <div className="mimir-answer-start" aria-hidden>
      <span>Ответ</span>
    </div>
  );
}

function TypingDots() {
  return (
    <div
      className="flex items-center gap-1 px-3.5 py-3 rounded-2xl"
      style={{
        background: 'var(--bg-surface-alt)',
        border: '0.5px solid color-mix(in srgb, var(--gold) 18%, var(--border-norse))',
      }}
    >
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="inline-block rounded-full"
          style={{
            width: 6,
            height: 6,
            background: 'var(--gold)',
            animation: `dotBounce 1s ease-in-out ${i * 0.15}s infinite`,
          }}
        />
      ))}
    </div>
  );
}

/**
 * Блок «Думал N сек»: рассуждение и шаги инструментов.
 * Пока идёт ход — раскрыт и обновляется живьём; после `done` сворачивается сам.
 */
/**
 * Лента хода: реплики мыслей и строки действий (02.12.2026, мобильный паритет).
 *
 * ── Почему переписано ─────────────────────────────────────────────────────
 * Было: пузырь с шапкой «Думал N сек», внутри — сплошной `think.reasoning`
 * и сырой список `describe_schema · готово · 3021 симв.`. На скриншоте
 * заказчика это выглядело как технический лог, а не как работа агента.
 *
 * Стало как у Cursor: плоское чередование на одном уровне —
 *   реплика («Смотрю данные по сотруднику»)
 *   строка действия («Посмотрел ведомость объёмов · 12 тыс.»)
 *   реплика («Нашёл нужное, считаю»)
 * Названия действий — по-русски из общего словаря AsgardMimirStream.
 *
 * ── Сохранённое поведение ────────────────────────────────────────────────
 * Пока ход идёт — раскрыто и обновляется живьём; после `done` сворачивается
 * в одну строку «Работал N сек», раскрывается тапом.
 */
function ThinkBlock({ think, onToggle, live, onAnswerQuestion, customAnswer, setCustomAnswer, onOpenSubagent, onOpenResearchJob }) {
  const tools = think.tools || [];
  const queries = think.queries || [];
  // D-585 (21.12.2026): панель мыслей скроллится сама — держим её низ,
  // чтобы свежие мысли были видны, а основной ответ не уезжал.
  const panelRef = useRef(null);
  const flowLen = Array.isArray(think.flow) ? think.flow.length : 0;
  useEffect(() => {
    const el = panelRef.current;
    if (!el || !think.open) return;
    try { el.scrollTop = el.scrollHeight; } catch { /* не критично */ }
  }, [flowLen, think.open, think.done]);
  // Реплики: сервер и клиент кладут их в flow, но у старых сообщений есть
  // только reasoning — режем его так же, как на десктопе.
  const sayParts = Array.isArray(think.flow) && think.flow.length
    ? think.flow.filter((f) => f.kind === 'say').map((f) => f.text)
    : splitPhrases(think.reasoning || '');
  const hasBody = sayParts.length > 0 || tools.length > 0 || queries.length > 0
    || (Array.isArray(think.flow) && think.flow.some((f) => f && (f.kind === 'question' || f.kind === 'subagent' || f.kind === 'research_job')));
  const title = think.done ? `Работал ${thoughtSeconds(think)} сек` : 'Работаю…';

  if (think.done && !hasBody) return null;

  return (
    <div className="mb-2">
      <button
        type="button"
        onClick={onToggle}
        className="flex items-center gap-1.5 px-0 py-1 spring-tap"
        style={{ background: 'transparent', border: 'none', textAlign: 'left' }}
        aria-expanded={think.open}
      >
        <span
          className="inline-flex items-center justify-center rounded-full"
          style={{ width: 16, height: 16, background: 'var(--bg-elevated)' }}
        >
          <Zap size={9} style={{ color: 'var(--gold)' }} />
        </span>
        <span className="text-[12px] font-medium" style={{ color: 'var(--text-tertiary)' }}>
          {title}
        </span>
        {live && !think.done && (
          <span
            className="rounded-full ml-0.5"
            style={{
              width: 5, height: 5, background: 'var(--gold)',
              animation: 'dotBounce 1s ease-in-out infinite',
            }}
          />
        )}
        <ChevronDown
          size={13}
          style={{
            color: 'var(--text-tertiary)',
            transform: think.open ? 'rotate(180deg)' : 'none',
            transition: 'transform 160ms var(--ease-smooth-out)',
          }}
        />
      </button>

      {think.open && hasBody && (
        <div className="mimir-think-panel mt-1" ref={panelRef}>
          {/* Реплики и действия вперемешку, как приходят. */}
          {Array.isArray(think.flow) && think.flow.length
            ? think.flow.map((f, i) => (f.kind === 'say' ? (
              <p key={`s${i}`} className="mimir-think-say">
                {f.text}
              </p>
            ) : f.kind === 'subagent' ? (
              /* D-580 (WP8): карточка субагента — тап открывает модалку запрос/ответ. */
              <button
                key={`sb${i}`}
                type="button"
                onClick={() => onOpenSubagent && onOpenSubagent(f.id)}
                className="w-full text-left rounded-xl px-2.5 py-2 mb-1.5 flex items-center gap-2"
                style={{ border: '1px solid var(--border-norse)', background: 'var(--bg-surface-alt)' }}
              >
                <span className="rounded-full shrink-0" style={{ width: 6, height: 6, background: f.status === 'error' ? 'var(--danger, #e05555)' : 'var(--gold)' }} />
                <span className="flex-1 min-w-0 truncate text-[12px]" style={{ color: 'var(--text-primary)' }}>
                  Агент · {f.subtype || 'agent'} — {f.goal || ''}
                </span>
                <span className="shrink-0 text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                  {f.status === 'done' ? `готово${f.facts_count ? ` · ${f.facts_count} фактов` : ''} ›`
                    : (f.status === 'error' ? 'ошибка ›' : (f.status === 'cancelled' ? 'отменён ›' : 'работает…'))}
                </span>
              </button>
            ) : f.kind === 'research_job' ? (
              /* D-580 (WP10): карточка задания глубокого ресёрча. */
              <button
                key={`rj${i}`}
                type="button"
                onClick={() => onOpenResearchJob && onOpenResearchJob(f.id)}
                className="w-full text-left rounded-xl px-2.5 py-2 mb-1.5"
                style={{ border: '1px solid var(--border-norse)', background: 'var(--bg-surface-alt)' }}
              >
                <span className="block truncate text-[12px]" style={{ color: 'var(--text-primary)' }}>
                  🔍 Глубокий ресёрч #{f.id} — {f.topic || ''}
                </span>
                <span className="block text-[11px] mt-0.5" style={{ color: 'var(--text-tertiary)' }}>
                  {f.status === 'done' ? 'готово' : (f.status === 'error' ? 'ошибка' : (f.status === 'cancelled' ? 'отменено' : (f.phase || f.status)))}
                  {' · '}найдено {Number(f.sources_found) || 0} · прочитано {Number(f.sources_read) || 0} ›
                </span>
                <span className="block mt-1 rounded-full overflow-hidden" style={{ height: 3, background: 'var(--border-norse)' }}>
                  <span className="block h-full" style={{ width: `${Math.max(2, Math.min(100, Number(f.progress) || 0))}%`, background: 'var(--gold)' }} />
                </span>
              </button>
            ) : f.kind === 'question' ? (
              /* Вопрос карточкой (этап 30): варианты крупными кнопками,
                 удобными пальцем, плюс поле «свой вариант». */
              <div
                key={`q${i}`}
                className="rounded-xl p-3 mb-2"
                style={{
                  border: '1px solid var(--border-norse)',
                  background: 'var(--bg-elevated)',
                }}
              >
                <p className="text-[13px] font-semibold mb-2" style={{ color: 'var(--text-primary)' }}>
                  {f.question}
                </p>
                {f.answered ? (
                  <p className="text-[12px] italic" style={{ color: 'var(--text-tertiary)' }}>
                    Ответ принят: {f.answer}
                  </p>
                ) : (
                  <>
                    <div className="flex flex-col gap-1.5">
                      {(f.options || []).map((o, oi) => (
                        <button
                          key={oi}
                          type="button"
                          className="w-full text-left rounded-lg px-3 py-2.5"
                          style={{
                            border: '1px solid var(--border-norse)',
                            background: 'transparent',
                            color: 'var(--text-primary)',
                            fontSize: 12.5,
                          }}
                          onClick={() => onAnswerQuestion(o.value)}
                        >
                          <span className="block font-medium">{o.label}</span>
                          {o.hint ? (
                            <span className="block text-[11px]" style={{ color: 'var(--text-tertiary)' }}>
                              {o.hint}
                            </span>
                          ) : null}
                        </button>
                      ))}
                    </div>
                    {f.allow_custom !== false ? (
                      <div className="flex gap-1.5 mt-2">
                        <input
                          className="flex-1 min-w-0 rounded-lg px-2.5"
                          style={{
                            height: 34,
                            border: '1px solid var(--border-norse)',
                            background: 'var(--bg-base)',
                            color: 'var(--text-primary)',
                            fontSize: 12.5,
                          }}
                          placeholder="Свой вариант…"
                          value={customAnswer}
                          onChange={(e) => setCustomAnswer(e.target.value)}
                        />
                        <button
                          type="button"
                          className="rounded-lg px-3"
                          style={{
                            height: 34,
                            border: '1px solid var(--border-norse)',
                            background: 'transparent',
                            color: 'var(--text-secondary)',
                            fontSize: 12,
                          }}
                          onClick={() => {
                            const v = customAnswer.trim();
                            if (!v) return;
                            setCustomAnswer('');
                            onAnswerQuestion(v);
                          }}
                        >
                          Отправить
                        </button>
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            ) : (
              <div key={`a${i}`} className="flex items-center gap-1.5 mb-1">
                <span
                  className="rounded-full shrink-0"
                  style={{
                    width: 4, height: 4,
                    background: f.running ? 'var(--gold)' : 'var(--text-tertiary)',
                    opacity: f.running ? 1 : 0.55,
                  }}
                />
                <span className="text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                  {f.text || actionName(f.tool)}
                </span>
              </div>
            )))
            : sayParts.map((t, i) => (
              <p key={`p${i}`} className="mimir-think-say">{t}</p>
            ))}

          {queries.length > 0 && (
            <div className="flex items-start gap-1.5 mb-1">
              <Search size={10} style={{ color: 'var(--text-tertiary)', marginTop: 3, flexShrink: 0 }} />
              <span className="text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                Искал: {queries.map((q) => String(q).slice(0, 60)).join(' · ')}
              </span>
            </div>
          )}

          {/* Инструменты без flow (старые сообщения): русские названия. */}
          {(!Array.isArray(think.flow) || !think.flow.length) && tools.map((t, i) => (
            <div key={`t${i}`} className="flex items-center gap-1.5 mb-1">
              <span
                className="rounded-full shrink-0"
                style={{ width: 4, height: 4, background: 'var(--text-tertiary)', opacity: 0.55 }}
              />
              <span className="text-[11.5px]" style={{ color: 'var(--text-tertiary)' }}>
                {(t.status === 'done' ? doneActionName(t.name) : actionName(t.name))}
                {t.status === 'done' && t.chars ? ` · ${Math.round(t.chars / 1000) || ''}${t.chars >= 1000 ? ' тыс.' : ' симв.'}` : ''}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Русское название действия (процесс): из общего словаря десктопа. */
function actionName(tool) {
  const n = typeof window !== 'undefined' && window.AsgardMimirStream;
  if (n && typeof n.actionOf === 'function') return n.actionOf(tool);
  // Мобильный бандл не всегда видит десктопный словарь — минимальная копия,
  // чтобы в ленте не проступали `describe_schema` и `query_data`.
  return MOBILE_ACTIONS[tool] || 'Работаю';
}

/** Русское название в прошедшем времени: «Собрал отчёт». */
function doneActionName(tool, info) {
  const n = typeof window !== 'undefined' && window.AsgardMimirStream;
  if (n && typeof n.doneLine === 'function') return n.doneLine(tool, info || {});
  const base = MOBILE_ACTIONS[tool] || 'Работаю';
  return base
    .replace(/^Читаю/, 'Прочитал')
    .replace(/^Смотрю/, 'Посмотрел')
    .replace(/^Ищу/, 'Нашёл')
    .replace(/^Собираю/, 'Собрал')
    .replace(/^Считаю/, 'Посчитал')
    .replace(/^Делаю/, 'Сделал');
}

/** Минимальный словарь для мобильного (полный — в mimir_stream_names.js). */
const MOBILE_ACTIONS = {
  describe_schema: 'Смотрю структуру базы',
  query_data: 'Делаю выборку из базы',
  ask_options: 'Спрашиваю уточнение',
  get_analysis: 'Смотрю разбор',
  get_smeta: 'Смотрю смету',
  get_dv: 'Смотрю ведомость объёмов',
  get_mtr: 'Смотрю материалы и технику',
  get_finance: 'Смотрю финансы',
  get_work: 'Смотрю работу',
  get_fot: 'Считаю фонд оплаты труда',
  get_employee: 'Смотрю сотрудника',
  get_employee_earnings: 'Считаю заработок',
  get_employee_pay: 'Считаю начисления',
  list_documents: 'Смотрю документы',
  read_file: 'Читаю файл',
  search_products: 'Ищу в номенклатуре',
  get_stock: 'Смотрю остатки на складе',
  get_price_history: 'Смотрю историю закупок',
  compare_prices: 'Сравниваю цены',
  web_search: 'Ищу в интернете',
  make_excel: 'Собираю таблицу',
  make_report: 'Собираю отчёт',
  make_report_any: 'Собираю отчёт',
  make_tkp: 'Готовлю ТКП',
  send_letter: 'Отправляю письмо',
  write_agent_file: 'Создаю файл',
  generate_image: 'Рисую картинку',
  run_analysis: 'Разбираю документы',
  run_calc: 'Считаю смету',
  preview_calc: 'Считаю вариант без записи',
  diff_customer_xlsx: 'Сверяю ведомость с файлом заказчика',
  get_permits: 'Смотрю допуска',
  check_crew_ready: 'Проверяю готовность бригады',
  get_call_summary: 'Смотрю сводку звонков',
  reserve_stock: 'Резервирую МТР на складе',
  issue_stock: 'Выдаю МТР со склада',
  // Общая папка офиса (17.12.2026)
  list_shared_drive: 'Смотрю общую папку офиса',
  write_shared_file: 'Записываю файл в общую папку',
  edit_shared_file: 'Правлю файл в общей папке',
};

/**
 * Разбить рассуждение на фразы.
 *
 * DeepSeek отдаёт текст без точек, поэтому одной склейки «до точки» мало:
 * режем по переносам, по концам предложений и по 160 символов с границей
 * слова — иначе получается простыня, из-за которой блок и переделывали.
 */
function splitPhrases(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  const out = [];
  for (const chunk of s.split(/\n{2,}/)) {
    const sub = chunk.split(/(?<=[.!?])\s+/);
    for (const raw of sub) {
      const piece = raw.trim();
      if (!piece) continue;
      if (piece.length <= 160) { out.push(piece); continue; }
      let rest = piece;
      while (rest.length > 160) {
        let cut = rest.lastIndexOf(' ', 160);
        if (cut < 80) cut = 160;
        out.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      if (rest) out.push(rest);
      if (out.length > 40) return out;
    }
    if (out.length > 40) return out;
  }
  return out;
}

/**
 * Собрать ленту шагов из `mimir_messages.metadata` (этап 30.1).
 *
 * Сервер пишет `steps: [{kind:'say'|'act'|'question', …}]` и `ms`. Без этого
 * мобильный чат после возврата показывал только ответ: работа агента
 * исчезала. Формат приводим к тому же `think`, что и при живом стриме,
 * чтобы `ThinkBlock` рисовал историю тем же кодом.
 *
 * @param {object|null} md — metadata сообщения из /history
 * @returns {object|null} think или null, если шагов нет
 */
function stepsToThink(md) {
  if (!md || typeof md !== 'object') return null;
  const steps = Array.isArray(md.steps) ? md.steps : null;
  if (!steps || !steps.length) return null;
  const flow = [];
  for (const f of steps) {
    if (!f) continue;
    if (f.kind === 'say') {
      flow.push({ kind: 'say', text: f.text || '', closed: true });
    } else if (f.kind === 'question') {
      flow.push({
        kind: 'question',
        question: f.question || '',
        options: Array.isArray(f.options) ? f.options : [],
        allow_custom: f.allow_custom !== false,
        answered: !!f.answered,
        answer: f.answer || '',
      });
    } else if (f.tool) {
      flow.push({
        kind: 'act',
        tool: f.tool,
        running: false,
        text: doneActionName(f.tool),
        delta: Number(f.chars) > 0 ? `+${Math.round(Number(f.chars) / 1000)} тыс.` : null,
      });
    }
  }
  if (!flow.length) return null;
  return {
    open: false,
    done: true,
    touched: false,
    ms: Number(md.ms) || 0,
    reasoning: '',
    tools: [],
    queries: [],
    flow,
  };
}

/** Карточка подтверждения записи: модель остановилась и ждёт решения РП. */
function ConfirmCard({ confirm, busy, onAction }) {
  const actions = Array.isArray(confirm.actions) && confirm.actions.length
    ? confirm.actions
    : ['Создать', 'Отмена'];

  return (
    <div
      className="rounded-2xl px-3.5 py-3 mb-2"
      style={{
        background: 'color-mix(in srgb, var(--gold) 8%, var(--bg-surface-alt))',
        border: '1px solid color-mix(in srgb, var(--gold) 38%, var(--border-norse))',
      }}
    >
      <p className="text-[14px] font-semibold" style={{ color: 'var(--text-primary)' }}>
        {confirm.title || 'Подтвердите действие'}
      </p>
      {confirm.details && (
        <p
          className="text-[11.5px] mt-1 rounded-lg px-2 py-1.5"
          style={{
            color: 'var(--text-secondary)',
            background: 'color-mix(in srgb, var(--text-primary) 4%, transparent)',
            fontFamily: 'ui-monospace, monospace',
            wordBreak: 'break-word',
            maxHeight: 120,
            overflowY: 'auto',
          }}
        >
          {confirm.details}
        </p>
      )}
      <div className="flex gap-2 mt-2.5">
        {actions.map((label, i) => (
          <button
            key={`${label}-${i}`}
            type="button"
            disabled={busy}
            onClick={() => onAction(i)}
            className="flex-1 rounded-xl py-2 text-[13px] font-semibold spring-tap"
            style={
              i === 0
                ? {
                  background: 'var(--gold-gradient)',
                  color: 'var(--text-on-gold)',
                  border: 'none',
                  opacity: busy ? 0.6 : 1,
                }
                : {
                  background: 'transparent',
                  color: 'var(--text-secondary)',
                  border: '1px solid var(--border-norse)',
                  opacity: busy ? 0.6 : 1,
                }
            }
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

function ConfirmResolved({ resolved }) {
  const ok = resolved.action === 'ok';
  const err = resolved.action === 'error';
  const color = ok ? 'var(--ok)' : (err ? 'var(--danger)' : 'var(--text-tertiary)');
  return (
    <p className="text-[12px] mb-2" style={{ color }}>
      {ok ? '✓ ' : (err ? '! ' : '— ')}
      {resolved.text}
    </p>
  );
}

/**
 * Пилюли панели ввода: одна кнопка «Ресёрч».
 *
 * Глубина ответа, веб-поиск и уровень L1/L2/L3 выбирает сам Мимир.
 * «Ресёрч» — подсказка модели запустить start_research.
 *
 * Кнопки сделаны высотой 36 px по требованию пальца (меньше — промах),
 * иконки — SVG из lucide, а не эмодзи.
 */
const PILLS = [
  {
    key: 'research',
    label: 'Ресёрч',
    Icon: Sparkles,
    title: 'Глубокий ресёрч: CRM, общая папка и открытый интернет, отчёт с источниками',
  },
];

function PillRow({ pills, onToggle, disabled }) {
  return (
    <div className="flex items-center gap-1.5 flex-wrap px-3 pt-2">
      {PILLS.map((pill) => {
        const on = !!pills[pill.key];
        const Icon = pill.Icon;
        return (
          <button
            key={pill.key}
            type="button"
            onClick={() => onToggle(pill.key)}
            disabled={disabled}
            aria-pressed={on}
            title={pill.title}
            className="shrink-0 flex items-center gap-1.5 rounded-full spring-tap"
            style={{
              height: 36,
              padding: '0 12px',
              background: on
                ? 'var(--gold-bg, color-mix(in srgb, var(--gold) 14%, transparent))'
                : 'transparent',
              border: on
                ? '1px solid var(--gold)'
                : '0.5px solid var(--border-norse)',
              color: on ? 'var(--gold)' : 'var(--text-secondary)',
              fontSize: 12.5,
              fontWeight: on ? 600 : 500,
              opacity: disabled ? 0.55 : 1,
            }}
          >
            <Icon size={13} />
            <span>{pill.label}</span>
          </button>
        );
      })}
    </div>
  );
}

function ChatRow({ chat, active, onOpen }) {
  const isActive = active && active.key === chat.key;
  const preview = chat.has_chat
    ? (chat.preview || '')
    : 'переписки нет — начните с вопроса';

  return (
    <button
      type="button"
      onClick={() => onOpen(chat)}
      className="w-full text-left px-3 py-2.5 mb-1.5 rounded-xl spring-tap"
      style={{
        background: isActive
          ? 'color-mix(in srgb, var(--gold) 10%, var(--bg-surface-alt))'
          : 'var(--bg-surface-alt)',
        border: '0.5px solid var(--border-norse)',
        borderLeft: `3px solid ${isActive ? 'var(--gold)' : 'transparent'}`,
      }}
    >
      <div className="flex items-start gap-2">
        <span
          className="flex-1 text-[13.5px] font-semibold"
          style={{
            color: 'var(--text-primary)',
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
            lineHeight: 1.3,
          }}
        >
          {chat.title}
        </span>
        <span
          className="text-[11px] shrink-0"
          style={{ color: 'var(--text-tertiary)', marginTop: 1 }}
        >
          {chat.has_chat ? timeLabel(chat.last_message_at) : 'новый'}
        </span>
      </div>

      {chat.subtitle && (
        <p className="text-[11.5px] truncate mt-0.5" style={{ color: 'var(--text-secondary)' }}>
          {chat.subtitle}
        </p>
      )}

      <div className="flex items-center gap-1.5 mt-1">
        <span
          style={{
            fontSize: 10,
            fontWeight: 600,
            padding: '1px 5px',
            borderRadius: 4,
            color: chat.kind === 'tender' ? 'var(--gold)' : 'var(--text-secondary)',
            background: chat.kind === 'tender'
              ? 'color-mix(in srgb, var(--gold) 12%, transparent)'
              : 'color-mix(in srgb, var(--text-primary) 6%, transparent)',
            whiteSpace: 'nowrap',
          }}
        >
          {kindLabel(chat.kind)}
        </span>
        {chat.message_count > 0 && (
          <span className="text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
            {chat.message_count} сообщ.
          </span>
        )}
        {chat.has_chat && preview && (
          <span
            className="text-[11px] truncate flex-1"
            style={{ color: 'var(--text-tertiary)' }}
          >
            {preview}
          </span>
        )}
      </div>
    </button>
  );
}

/* ─── Экран ───────────────────────────────────────────────────────────────── */

export default function Mimir() {
  const haptic = useHaptic();
  // Состояние кнопки «Копировать»: ok / err / пусто (02.12.2026).
  const [copyState, setCopyState] = useState('');
  // Свой вариант ответа в карточке-вопросе (этап 30, чек-лист).
  const [customAnswer, setCustomAnswer] = useState('');

  // Список чатов
  const [chats, setChats] = useState([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState(null);
  const [onDuty, setOnDuty] = useState(false);
  const [query, setQuery] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  // Лента
  const [view, setView] = useState('list');
  const [active, setActive] = useState(null);
  const [messages, setMessages] = useState([]);
  const [createdFiles, setCreatedFiles] = useState([]);
  const [filesOpen, setFilesOpen] = useState(false);
  const [liveOpen, setLiveOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  // D-580 (WP8/WP10): модалки субагента и задания ресёрча.
  const [subagentOpen, setSubagentOpen] = useState(null);
  const [researchJobOpen, setResearchJobOpen] = useState(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [chatError, setChatError] = useState(null);

  // Ход
  const [streaming, setStreaming] = useState(false);
  // Плашка занятости (15.12.2026): второй клиент подхватывает чужой прогон
  // и должен видеть, что Мимир отвечает, а не пустоту. Индикатор отказался
  // бы от фразы «нет ответа» там, где ответ идёт.
  const [busyNote, setBusyNote] = useState(null);
  const [pendingConfirm, setPendingConfirm] = useState(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmResolved, setConfirmResolved] = useState(null);
  const [compactedNote, setCompactedNote] = useState('');

  // Ввод
  const [input, setInput] = useState('');
  /**
   * Своя клавиатура. Системная в чате Мимира разваливает композицию:
   * занимает пол-экрана, тянет свою тему и уводит «Отправить» под себя.
   * Пока флаг включён, textarea открывается с `inputMode="none"` и
   * `readOnly` — системная не всплывает, ввод идёт с наших клавиш.
   */
  const [kbOpen, setKbOpen] = useState(false);
  const [kbLayer, setKbLayer] = useState('ru');
  const [attached, setAttached] = useState(null);
  const [uploading, setUploading] = useState(false);
  /** Оверлей превью файла: iOS блокирует window.open без жеста. */
  const [filePreview, setFilePreview] = useState(null);
  /** Одна пилюля «Ресёрч»: подсказка модели, сбрасывается после отправки. */
  const [pills, setPills] = useState({ research: false });
  const researchPollRef = useRef({});
  const liveThinkRef = useRef(null);

  const feedRef = useRef(null);
  const textareaRef = useRef(null);
  const fileRef = useRef(null);
  const followRef = useRef(true);
  /** Номер текущего хода: ответ старого чата не должен попасть в новый. */
  const turnRef = useRef(0);
  /** AbortController текущего стрима: при смене чата поток закрываем. */
  const abortRef = useRef(null);
  /** Синхронный флаг «ход уже начат»: useState обновляется позже повторного тапа. */
  const sendingRef = useRef(false);
  /** Текущий экран в ref: обработчик popstate не должен зависеть от замыкания. */
  const viewRef = useRef('list');
  /** Делали ли pushState при входе в чат — чтобы «назад» не уводил из приложения. */
  const pushedRef = useRef(false);

  const refreshChats = useCallback(() => setReloadKey((k) => k + 1), []);

  const pollResearchJob = useCallback((jobId) => {
    const jid = Number(jobId) || 0;
    if (!jid || researchPollRef.current[jid]) return;
    researchPollRef.current[jid] = true;
    const startedAt = Date.now();
    const MAX_MS = 60 * 60 * 1000;
    const applyJob = (job) => {
      const live = liveThinkRef.current;
      if (live && Array.isArray(live.flow)) {
        for (let i = live.flow.length - 1; i >= 0; i -= 1) {
          if (live.flow[i] && live.flow[i].kind === 'research_job' && Number(live.flow[i].id) === jid) {
            live.flow[i] = {
              ...live.flow[i],
              status: job.status,
              phase: job.phase,
              progress: job.progress,
              sources_found: job.sources_found,
              sources_read: job.sources_read,
              sources_verified: job.sources_verified,
              report_md: job.report_md || live.flow[i].report_md,
            };
            break;
          }
        }
      }
      setMessages((prev) => prev.map((m) => {
        if (!m || !m.think || !Array.isArray(m.think.flow)) return m;
        let changed = false;
        const flow = m.think.flow.map((f) => {
          if (f && f.kind === 'research_job' && Number(f.id) === jid) {
            changed = true;
            return {
              ...f,
              status: job.status,
              phase: job.phase,
              progress: job.progress,
              sources_found: job.sources_found,
              sources_read: job.sources_read,
              sources_verified: job.sources_verified,
              report_md: job.report_md || f.report_md,
            };
          }
          return f;
        });
        return changed ? { ...m, think: { ...m.think, flow } } : m;
      }));
    };
    const tick = async () => {
      if (Date.now() - startedAt > MAX_MS) {
        delete researchPollRef.current[jid];
        return;
      }
      try {
        const token = api.getToken();
        const headers = {};
        if (token) headers.Authorization = `Bearer ${token}`;
        const r = await fetch(`/api/mimir/research/jobs/${encodeURIComponent(jid)}`, { headers });
        const d = await r.json().catch(() => ({}));
        const job = d && d.job;
        if (!job) {
          setTimeout(tick, 8000);
          return;
        }
        applyJob(job);
        if (!['done', 'error', 'cancelled', 'partial'].includes(job.status)) {
          setTimeout(tick, 5000);
        } else {
          delete researchPollRef.current[jid];
        }
      } catch (_) {
        setTimeout(tick, 8000);
      }
    };
    setTimeout(tick, 3000);
  }, []);

  /* ── Список ─────────────────────────────────────────────────────────────── */

  useEffect(() => {
    let cancelled = false;
    const delay = query.trim() ? 300 : 0;

    const timer = setTimeout(async () => {
      setListLoading(true);
      try {
        const q = query.trim();
        const resp = await chatFetch(`/chats?limit=50&offset=0${q ? `&q=${encodeURIComponent(q)}` : ''}`);
        const data = await readJson(resp);
        if (cancelled) return;
        const items = data.items || [];
        setChats(items);
        setOnDuty(!!data.on_duty);
        setListError(null);
        // Новый личный чат после первого сообщения появляется в списке под своим
        // ключом — подхватываем его, иначе подсветка останется на синтетическом.
        setActive((prev) => {
          if (!prev || !prev.conversation_id) return prev;
          const same = items.find((c) => c.key === prev.key);
          // id беседы не теряем: список обновляется после каждого хода, а
          // сервер отдаёт conversation_id только когда переписка уже есть.
          if (same) {
            return same.conversation_id
              ? same
              : { ...same, conversation_id: prev.conversation_id };
          }
          const byConv = items.find(
            (c) => Number(c.conversation_id) === Number(prev.conversation_id),
          );
          return byConv ? { ...byConv } : prev;
        });
      } catch (e) {
        if (!cancelled) setListError(errorText(e));
      } finally {
        if (!cancelled) setListLoading(false);
      }
    }, delay);

    return () => { cancelled = true; clearTimeout(timer); };
  }, [query, reloadKey]);

  /* ── Автоскролл: держим низ, пока РП сам не отлистнул вверх ─────────────── */

  const onFeedScroll = () => {
    const el = feedRef.current;
    if (!el) return;
    followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
  };

  useEffect(() => {
    if (!followRef.current) return;
    // Прямое присваивание scrollTop дешевле scrollIntoView: во время стриминга
    // эффект срабатывает на каждый кадр, и плавный скролл «догонял» бы сам себя.
    const el = feedRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, pendingConfirm, confirmResolved, compactedNote]);

  const leaveChat = () => {
    haptic.light();
    setView('list');
    // Уход в список закрывает поток: он писал в ленту чата, которую уже не
    // видно. При возврате история придёт из базы.
    turnRef.current += 1;
    if (abortRef.current) {
      try { abortRef.current.abort(); } catch { /* уже закрыт */ }
      abortRef.current = null;
    }
    sendingRef.current = false;
    setStreaming(false);
    // Если экран чата открывался с записью в history — возвращаемся штатной
    // «назад», чтобы аппаратная кнопка и жест не выкидывали из приложения.
    if (pushedRef.current && typeof window !== 'undefined') {
      pushedRef.current = false;
      window.history.back();
    }
  };

  /* ── Аппаратная «назад»: из чата в список, а не из приложения ───────────── */

  useEffect(() => { viewRef.current = view; }, [view]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onPop = () => {
      // popstate приходит и от нашего history.back(): экран уже 'list'.
      pushedRef.current = false;
      if (viewRef.current === 'chat') setView('list');
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  /* ── Открытие чата ──────────────────────────────────────────────────────── */

  const openChat = async (chat) => {
    haptic.light();
    // Новый чат — новый ход: незавершённый поток прошлого чата больше не
    // имеет права писать в ленту, а сам запрос закрываем, чтобы сервер не
    // продолжал стримить в пустоту.
    turnRef.current += 1;
    if (abortRef.current) {
      try { abortRef.current.abort(); } catch { /* уже закрыт */ }
      abortRef.current = null;
    }
    sendingRef.current = false;
    if (viewRef.current !== 'chat' && typeof window !== 'undefined') {
      window.history.pushState({ mimirChat: true }, '');
      pushedRef.current = true;
    }
    setView('chat');
    setActive(chat);
    setMessages([]);
    setChatError(null);
    setPendingConfirm(null);
    setConfirmResolved(null);
    setCompactedNote('');
    setAttached(null);
    setInput('');
    setStreaming(false);
    followRef.current = true;
    setCreatedFiles([]);
    setFilesOpen(false);

    if (!chat.conversation_id) {
      setHistoryLoading(false);
      return;
    }

    setHistoryLoading(true);
    try {
      const resp = await chatFetch(`/history?conversation_id=${chat.conversation_id}`);
      const data = await readJson(resp);
      setMessages(
        (data.messages || [])
          .filter((m) => {
            if (!m) return false;
            if (m.content) return true;
            const md = m.metadata || {};
            return (Array.isArray(md.files) && md.files.length)
              || (Array.isArray(md.blocks) && md.blocks.length)
              || (Array.isArray(md.steps) && md.steps.length);
          })
          .map((m) => ({
            id: `h-${m.id}`,
            role: m.role === 'user' ? 'user' : 'assistant',
            content: m.content,
            created_at: m.created_at,
            think: stepsToThink(m.metadata),
            files: (m.metadata && Array.isArray(m.metadata.files)) ? m.metadata.files : null,
            blocks: (m.metadata && Array.isArray(m.metadata.blocks)) ? m.metadata.blocks : null,
          })),
      );
      try {
        const fr = await chatFetch(`/created-files?conversation_id=${chat.conversation_id}`);
        const fj = await readJson(fr);
        setCreatedFiles(Array.isArray(fj.files) ? fj.files : []);
      } catch { /* полка необязательна */ }

      // ── Идущий прогон подхватываем при открытии (15.12.2026) ────────
      // РП закрыл чат или зашёл с другого устройства, а ответ дописывается
      // на сервере. Прежний клиент этот факт игнорировал и показывал пустую
      // ленту. Теперь подписываемся на результат.
      if (data && data.in_progress) {
        setBusyNote('Мимир отвечает…');
        pollRunning(chat.conversation_id);
      } else {
        setBusyNote(null);
      }
    } catch (e) {
      setChatError(errorText(e));
    } finally {
      setHistoryLoading(false);
    }
  };

  /**
   * Подхват идущего прогона: тянем историю, пока сервер говорит in_progress.
   *
   * `MAX_MS` 30 мин, а не 3: прогоны на проде идут 6–12 минут (беседа 1272 —
   * 694 с; Андросов — 2888 с). Короткий лимит обрывал подхват на середине,
   * и РП видел «ответа нет», хотя он дописывался.
   *
   * @param {number|string} conversationId
   */
  const pollRunning = (conversationId) => {
    const cid = Number(conversationId) || 0;
    if (!cid) return;
    const startedAt = Date.now();
    const MAX_MS = 30 * 60 * 1000;
    const tick = async () => {
      if (Date.now() - startedAt > MAX_MS) { setBusyNote(null); return; }
      try {
        const resp = await chatFetch(`/history?conversation_id=${cid}`);
        const data = await readJson(resp);
        const msgs = (data.messages || []).filter((m) => {
          if (!m) return false;
          if (m.content) return true;
          const md = m.metadata || {};
          return (Array.isArray(md.files) && md.files.length)
            || (Array.isArray(md.blocks) && md.blocks.length)
            || (Array.isArray(md.steps) && md.steps.length);
        }).map((m) => ({
          id: `h-${m.id}`,
          role: m.role === 'user' ? 'user' : 'assistant',
          content: m.content,
          created_at: m.created_at,
          think: stepsToThink(m.metadata),
          files: (m.metadata && Array.isArray(m.metadata.files)) ? m.metadata.files : null,
          blocks: (m.metadata && Array.isArray(m.metadata.blocks)) ? m.metadata.blocks : null,
        }));
        setMessages(msgs);
        if (data && data.in_progress) {
          setBusyNote('Мимир отвечает…');
          setTimeout(tick, document.hidden ? 10000 : 2500);
          return;
        }
        // Прогон закончился: плашку снимаем, ответ уже в ленте.
        setBusyNote(null);
      } catch {
        setTimeout(tick, 4000);
      }
    };
    setTimeout(tick, 1200);
  };

  const startNewChat = () => {
    openChat({
      key: `new:${Date.now()}`,
      conversation_id: null,
      kind: 'personal',
      title: 'Новый чат',
      subtitle: 'Личный чат',
      ref: { tender_id: null, pre_tender_id: null },
      has_chat: false,
      message_count: 0,
      last_message_at: null,
      preview: '',
    });
  };

  /* ── Ввод ───────────────────────────────────────────────────────────────── */

  const autosize = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 140)}px`;
  }, []);

  const onInputChange = (e) => {
    setInput(e.target.value);
    // Высота считается после перерисовки значения.
    requestAnimationFrame(autosize);
  };

  /* ── Своя клавиатура: вставка в позицию каретки ─────────────────────────── */

  /**
   * Вставить текст туда, где стоит курсор.
   *
   * `setRangeText` двигает каретку сама и не сбрасывает выделение — в отличие
   * от `value += ch`, который всегда дописывал в конец и ломал правку
   * середины сообщения.
   */
  const insertAtCaret = useCallback((chunk) => {
    const ta = textareaRef.current;
    if (!ta) {
      setInput((prev) => prev + chunk);
      return;
    }
    const start = ta.selectionStart != null ? ta.selectionStart : ta.value.length;
    const end = ta.selectionEnd != null ? ta.selectionEnd : ta.value.length;
    try {
      ta.setRangeText(chunk, start, end, 'end');
      setInput(ta.value);
    } catch (_) {
      setInput(ta.value + chunk);
    }
    requestAnimationFrame(autosize);
  }, [autosize]);

  /**
   * Вставка из системного буфера при открытой своей клавиатуре.
   *
   * ── Почему понадобился обработчик (жалоба 07.12.2026) ───────────────────
   * «В инпут нельзя вставить текст, нельзя скопировать». Причина была не в
   * обработчике, а в `readOnly={kbOpen}`: controlled-textarea в режиме
   * «только чтение» на iOS/Android не принимает ни вставку, ни выделение,
   * и системное меню «Вставить» просто не появляется.
   *
   * `readOnly` убран, но и нативный paste не отдаём браузеру: React
   * перерисовывает значение из state, и без явной вставки каретка уезжает
   * в конец. Ставим текст сами через `insertAtCaret` — там `setRangeText`,
   * он сохраняет позицию курсора и выделение.
   */
  const onPaste = useCallback((e) => {
    // При закрытой своей клавиатуре работает системная — не мешаем ей.
    if (!kbOpen) return;
    const dt = e.clipboardData;
    const text = dt ? dt.getData('text') : '';
    if (!text) return;
    e.preventDefault();
    insertAtCaret(text.replace(/\r\n/g, '\n'));
  }, [kbOpen, insertAtCaret]);

  const kbUndo = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) { setInput((p) => p.slice(0, -1)); return; }
    const start = ta.selectionStart || 0;
    const end = ta.selectionEnd || 0;
    try {
      if (start !== end) {
        ta.setRangeText('', start, end, 'end');
      } else if (start > 0) {
        ta.setRangeText('', start - 1, start, 'end');
      }
      setInput(ta.value);
    } catch (_) {
      setInput(ta.value.slice(0, -1));
    }
    requestAnimationFrame(autosize);
  }, [autosize]);

  /**
   * Фокус в поле ввода — печатает системная клавиатура iOS.
   *
   * Что важно для «штатной» встройки (07.12.2026):
   * 1. `haptic.light()` — тот же тактильный отклик, что при тапе по полю
   *    в iMessage: интерфейс не «оживает» молча.
   * 2. Прокручиваем ленту вниз: на iOS клавиатура поднимает низ экрана, и
   *    без скролла поле вместе с последним ответом уходит под панель.
   * 3. Своя клавиатура не монтируется — `kbOpen` оставлен как флаг для
   *    будущего возврата компонента.
   */
  const openKeyboard = useCallback(() => {
    haptic.light?.();
    setKbOpen(false);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const feed = feedRef.current;
        if (feed) {
          try { feed.scrollTop = feed.scrollHeight; } catch (_) { /* не критично */ }
        }
      });
    });
  }, [haptic]);

  const closeKeyboard = useCallback(() => {
    setKbOpen(false);
    setKbLayer('ru');
  }, []);

  /**
   * Текущее недописанное слово — то, что после последнего пробела/знака.
   * Из него строятся подсказки T9: подсказывать по всему сообщению
   * бессмысленно, а по слову — ровно то, что нужно.
   */
  const currentWord = useMemo(() => {
    const m = String(input || '').match(/[а-яёА-ЯЁ]{2,}$/);
    return m ? m[0].toLowerCase() : '';
  }, [input]);

  /**
   * Заменить недописанное слово подсказанным (тап по полосе T9).
   *
   * Меняем именно хвост поля, а не дописываем: «тенд» → «тендер», а не
   * «тендтендер». Каретку после замены ставим в конец — так палец сразу
   * продолжает набор.
   */
  const replaceCurrentWord = useCallback((word) => {
    const w = String(word || '');
    if (!w) return;
    const ta = textareaRef.current;
    setInput((prev) => {
      const src = String(prev || '');
      const m = src.match(/[а-яёА-ЯЁ]{2,}$/);
      if (!m) return src ? src + w : w;
      return src.slice(0, src.length - m[0].length) + w;
    });
    // Каретка в конец: после подстановки РП продолжает набор, а не ищет
    // место, куда встал курсор.
    requestAnimationFrame(() => {
      if (ta) {
        const end = ta.value.length;
        try { ta.setSelectionRange(end, end); } catch (_) { /* readonly */ }
        autosize();
      }
    });
  }, [autosize]);

  /**
   * Enter отправляет только при «мышином» указателе (значит есть клавиатура).
   * На телефоне Enter — перенос строки: отправить можно кнопкой. Иначе РП
   * случайно отправляет недописанный вопрос.
   */
  const onKeyDown = (e) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    const fine = typeof window !== 'undefined'
      && window.matchMedia
      && window.matchMedia('(pointer: fine)').matches;
    if (fine) {
      e.preventDefault();
      send();
    }
  };

  /* ── Вложения ───────────────────────────────────────────────────────────── */

  const pickFile = () => {
    if (uploading) return;
    fileRef.current?.click();
  };

  const onFileChange = async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      setAttached({ name: file.name, error: 'файл больше 60 МБ' });
      return;
    }
    haptic.light();
    setUploading(true);
    setAttached({ name: file.name, pending: true });
    try {
      const fd = new FormData();
      fd.append('file', file, file.name);
      const resp = await chatFetch('/upload', { method: 'POST', body: fd });
      const data = await readJson(resp);
      setAttached({
        name: data.name || file.name,
        chars: data.chars || 0,
        text: data.text || '',
      });
    } catch (err) {
      setAttached({
        name: file.name,
        error: err.status === 422 ? 'текст из файла не извлёкся' : errorText(err),
      });
    } finally {
      setUploading(false);
    }
  };

  /* ── Отправка и стриминг ────────────────────────────────────────────────── */

  const send = async (preset) => {
    // Двойной тап по «Отправить» приходит двумя вызовами до перерисовки:
    // состояние `streaming` ещё false, и вопрос ушёл бы дважды.
    if (sendingRef.current || uploading) return;

    const text = String(preset === undefined ? input : preset).trim();
    // Во время активного ответа сообщение всегда вклинивается (steer), как в Cursor.
    if (streaming) {
      if (!text) return;
      const convId = active?.conversation_id || null;
      if (!convId) return;
      const mode = 'steer';
      haptic.light();
      try {
        const resp = await chatFetch('/message', {
          method: 'POST',
          body: { text, conversation_id: convId, mode },
        });
        if (resp.status === 202) {
          const data = await resp.json().catch(() => ({}));
          setInput('');
          if (textareaRef.current) textareaRef.current.style.height = 'auto';
          setMessages((prev) => [...prev, {
            id: `u-${Date.now()}`,
            role: 'user',
            content: text,
            created_at: new Date().toISOString(),
            inbox: { id: data.id || null, mode, status: 'delivered' },
          }]);
          return;
        }
        const data = await resp.json().catch(() => ({}));
        if (resp.status === 409) {
          setBusyNote('Мимир ещё отвечает — подключаюсь…');
          pollRunning(convId);
          return;
        }
        setChatError(data.error || `Не удалось передать сообщение (${resp.status})`);
      } catch (e) {
        setChatError(errorText(e));
      }
      return;
    }
    const file = attached && !attached.error && !attached.pending ? attached : null;
    if (!text && !file) return;
    if (attached && attached.error) return;

    haptic.light();

    let aiId = `a-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const userMsg = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: text + (file ? `\n\n[вложение: ${file.name}]` : ''),
      created_at: new Date().toISOString(),
    };
    const think = {
      open: true, done: false, touched: false, t0: Date.now(), ms: 0,
      reasoning: '', tools: [], queries: [], flow: [],
    };
    liveThinkRef.current = think;
    const aiMsg = {
      id: aiId,
      role: 'assistant',
      content: '',
      created_at: new Date().toISOString(),
      streaming: true,
      think,
    };

    // История для модели — БЕЗ только что добавленного вопроса: он уйдёт
    // отдельным полем text. Иначе модель увидит его дважды.
    const history = messages
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content)
      .slice(-14)
      .map((m) => ({ role: m.role, content: m.content }));

    setMessages((prev) => [...prev, userMsg, aiMsg]);
    setInput('');
    setAttached(null);
    setConfirmResolved(null);
    setCompactedNote('');
    setChatError(null);
    setStreaming(true);
    sendingRef.current = true;
    followRef.current = true;
    if (textareaRef.current) textareaRef.current.style.height = 'auto';

    let acc = '';
    let frame = 0;
    // Номер хода фиксируем на старте: если РП уйдёт в другой чат, старый поток
    // не должен дописывать пузыри в новую ленту.
    const turn = turnRef.current;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    abortRef.current = controller;

    /** Отрисовка по кадрам: на каждый чанк пересобирать ленту незачем. */
    const paint = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (turn !== turnRef.current) return;
        setMessages((prev) => prev.map((m) => (
          m.id === aiId
            ? {
              ...m,
              content: acc,
              // `open` берём из состояния, а не из локального объекта: РП мог
              // свернуть блок «Думал» во время стрима, и кадр не должен его
              // раскрывать обратно.
              think: {
                ...think,
                open: (m.think && m.think.touched) ? m.think.open : think.open,
                touched: !!(m.think && m.think.touched) || !!think.touched,
                tools: think.tools.slice(),
              },
            }
            : m
        )));
      });
    };

    const finishThink = () => {
      think.done = true;
      think.ms = Date.now() - think.t0;
    };

    let streamError = null;
    let streamErrorCode = '';

    /** Разбор одного SSE-события. Возвращает true, если нужно дорисовать ленту. */
    const handleEvent = (obj) => {
      // РП ушёл в другой чат — поток старого чата больше не имеет права
      // трогать ни ленту, ни карточку подтверждения, ни id беседы.
      if (turn !== turnRef.current) return false;
      switch (obj.type) {
        case 'start': {
          // id беседы нужен для подтверждений и истории: без него карточка
          // уйдёт с conversation_id: null.
          if (obj.conversation_id) {
            setActive((prev) => (prev && !prev.conversation_id
              ? { ...prev, conversation_id: obj.conversation_id }
              : prev));
          }
          // D-580 (WP5): очередной ход в том же SSE (start turn:2) — новый
          // пузырь ассистента, сброс накопленного текста.
          if (obj.turn && obj.turn > 1) {
            acc = '';
            think.done = false;
            think.open = true;
            think.reasoning = '';
            think.tools = [];
            think.flow = [];
            think.t0 = Date.now();
            aiId = `a-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            setMessages((prev) => [...prev, {
              id: aiId,
              role: 'assistant',
              content: '',
              created_at: new Date().toISOString(),
              streaming: true,
              think: { ...think, flow: [] },
            }]);
            paint();
          }
          return false;
        }
        case 'say': {
          // D-580 (WP2-2.6): нарация (текст с tool_calls) — в блок «Думаю».
          if (obj.text) {
            if (!Array.isArray(think.flow)) think.flow = [];
            think.flow.push({ kind: 'say', text: obj.text });
            paint();
          }
          return false;
        }
        case 'subagent': {
          // D-580 (WP8): карточка субагента в ленте (running → done/error).
          if (!Array.isArray(think.flow)) think.flow = [];
          const sid = Number(obj.id) || 0;
          let found = null;
          for (let i = think.flow.length - 1; i >= 0; i -= 1) {
            if (think.flow[i] && think.flow[i].kind === 'subagent' && Number(think.flow[i].id) === sid) { found = think.flow[i]; break; }
          }
          if (found) {
            found.status = obj.status || found.status;
            found.summary_preview = obj.summary_preview || found.summary_preview;
            if (obj.facts_count != null) found.facts_count = obj.facts_count;
            found.error = obj.error || found.error;
            if (obj.ms != null) found.ms = obj.ms;
          } else {
            think.flow.push({
              kind: 'subagent', id: sid, subtype: obj.subtype || 'agent', status: obj.status || 'running',
              goal: obj.goal || '', summary_preview: obj.summary_preview || '', facts_count: obj.facts_count || 0,
              error: obj.error || '', ms: obj.ms || 0,
            });
          }
          paint();
          return true;
        }
        case 'research_job': {
          // D-580 (WP10): карточка задания глубокого ресёрча.
          if (!Array.isArray(think.flow)) think.flow = [];
          const jid = Number(obj.job_id) || 0;
          let found = null;
          for (let i = think.flow.length - 1; i >= 0; i -= 1) {
            if (think.flow[i] && think.flow[i].kind === 'research_job' && Number(think.flow[i].id) === jid) { found = think.flow[i]; break; }
          }
          if (found) {
            if (obj.status) found.status = obj.status;
            if (obj.phase) found.phase = obj.phase;
            if (obj.progress != null) found.progress = obj.progress;
            if (obj.sources_found != null) found.sources_found = obj.sources_found;
            if (obj.sources_read != null) found.sources_read = obj.sources_read;
            if (obj.sources_verified != null) found.sources_verified = obj.sources_verified;
          } else {
            think.flow.push({
              kind: 'research_job', id: jid, topic: obj.topic || '', status: obj.status || 'queued',
              phase: obj.phase || 'queued', progress: obj.progress || 0,
              sources_found: 0, sources_read: 0, sources_verified: 0,
            });
          }
          paint();
          try { pollResearchJob(jid); } catch (_) { /* опрос не валит ход */ }
          return true;
        }
        case 'memory': {
          // D-580 (WP7): Мимир запомнил факт — строка «Запомнил: …» в «Думаю».
          if (obj.text) {
            if (!Array.isArray(think.flow)) think.flow = [];
            think.flow.push({ kind: 'say', text: obj.text });
            paint();
          }
          return false;
        }
        case 'inbox': {
          // D-580 (WP5): статус входящего сообщения (steer/queue) доставлен.
          setMessages((prev) => prev.map((m) => (
            m && m.inbox && m.inbox.id && obj.id && m.inbox.id === obj.id
              ? { ...m, inbox: { ...m.inbox, status: obj.status || 'delivered' } }
              : m
          )));
          return true;
        }
        case 'reasoning': {
          if (obj.text) {
            think.reasoning += obj.text;
            // Лента репликами (02.12.2026): режем на фразы по мере прихода.
            // Без этого в чат шёл один кусок — «облако мыслей».
            if (!Array.isArray(think.flow)) think.flow = [];
            const phrases = splitPhrases(obj.text);
            for (const ph of phrases) {
              const last = think.flow.length ? think.flow[think.flow.length - 1] : null;
              // Куски reasoning стыкуются БЕЗ пробела: граница потока часто
              // проходит посреди слова, и «Собра» + «ть» давали «Собра ть».
              if (last && last.kind === 'say' && !last.closed) {
                last.text = `${last.text}${ph}`.replace(/[ \t]{2,}/g, ' ').trim();
                if (/[.!?]$/.test(last.text)) last.closed = true;
              } else {
                think.flow.push({ kind: 'say', text: ph, closed: /[.!?]$/.test(ph) });
              }
            }
            paint();
          }
          return false;
        }
        case 'question': {
          // Чек-лист вариантов (этап 30): вопрос карточкой, а не абзацем.
          // Сервер уже остановил ход, ответ РП уйдёт следующим сообщением.
          if (!Array.isArray(think.flow)) think.flow = [];
          think.flow.push({
            kind: 'question',
            question: obj.question || '',
            options: Array.isArray(obj.options) ? obj.options : [],
            allow_custom: obj.allow_custom !== false,
          });
          paint();
          return false;
        }
        case 'delta': {
          if (obj.text) {
            const hadAnswer = !!acc;
            acc += obj.text;
            collapseThinkOnAnswerStart(think, hadAnswer);
            paint();
          }
          return false;
        }
        case 'progress': {
          // Живой прогресс OCR скана (17.12.2026): «стр. N из M» в строке
          // действия, чтобы РП видел, что работа идёт, а не зависла.
          if (Array.isArray(think.flow)) {
            const done = Number(obj.done) || 0;
            const total = Number(obj.total) || 0;
            if (total > 0) {
              for (let i = think.flow.length - 1; i >= 0; i -= 1) {
                const f = think.flow[i];
                if (f && f.kind === 'act' && f.tool === obj.tool && f.running) {
                  f.text = obj.text || `Распознаю скан: стр. ${done} из ${total}`;
                  f.progress = { done, total };
                  break;
                }
              }
            }
          }
          paint();
          return true;
        }
        case 'research': {
          const done = Number(obj.checklist_done) || 0;
          const total = Number(obj.checklist_total) || 0;
          const rText = obj.text || `Конспект анализа: пункт ${done} из ${total}`;
          if (!Array.isArray(think.flow)) think.flow = [];
          think.flow.push({ kind: 'say', text: rText });
          think.research = { done, total, notes: Number(obj.notes) || 0, level: obj.level || 'L3', text: rText };
          paint();
          return true;
        }
        case 'tool': {
          if (!Array.isArray(think.flow)) think.flow = [];
          if (obj.status === 'running') {
            think.tools.push({ name: obj.name, status: 'running' });
            // Лента: строка действия по-русски сразу, как только началось.
            think.flow.push({
              kind: 'act', tool: obj.name, running: true,
              text: actionName(obj.name),
            });
          } else {
            // Закрываем последний незавершённый вызов с этим именем: инструмент
            // может вызываться дважды с разными аргументами.
            for (let i = think.tools.length - 1; i >= 0; i -= 1) {
              if (think.tools[i].name === obj.name && think.tools[i].status === 'running') {
                think.tools[i].status = 'done';
                if (obj.chars != null) think.tools[i].chars = obj.chars;
                break;
              }
            }
            // В ленте та же строка меняет текст на прошедшее время.
            for (let i = think.flow.length - 1; i >= 0; i -= 1) {
              const f = think.flow[i];
              if (f && f.kind === 'act' && f.tool === obj.name && f.running) {
                f.running = false;
                f.text = doneActionName(obj.name, { chars: obj.chars });
                break;
              }
            }
          }
          paint();
          return false;
        }
        case 'confirm': {
          setPendingConfirm({
            id: obj.id,
            tool: obj.tool,
            title: obj.title,
            details: obj.details,
            actions: obj.actions,
          });
          return true;
        }
        case 'file': {
          // Карточка файла + опциональные blocks в metadata файла.
          if (obj.file && obj.file.url) {
            setMessages((prev) => prev.map((m) => {
              if (m.id !== aiId) return m;
              const files = Array.isArray(m.files) ? m.files.slice() : [];
              if (!files.some((f) => f && f.url === obj.file.url)) files.push(obj.file);
              let blocks = Array.isArray(m.blocks) ? m.blocks.slice() : [];
              if (Array.isArray(obj.file.blocks) && obj.file.blocks.length) {
                blocks = blocks.concat(obj.file.blocks);
              }
              return { ...m, files, blocks: blocks.length ? blocks : m.blocks };
            }));
            setCreatedFiles((prev) => {
              if ((prev || []).some((f) => f && f.url === obj.file.url)) return prev;
              return [obj.file].concat(prev || []);
            });
            return true;
          }
          return false;
        }
        case 'artifact': {
          // Пакет D: table / chart / gantt / mermaid над текстом ответа.
          if (obj.artifact && obj.artifact.type) {
            setMessages((prev) => prev.map((m) => {
              if (m.id !== aiId) return m;
              const blocks = Array.isArray(m.blocks) ? m.blocks.slice() : [];
              blocks.push(obj.artifact);
              return { ...m, blocks };
            }));
            return true;
          }
          return false;
        }
        case 'compacted': {
          const saved = Math.round((obj.saved || 0) / 1000);
          setCompactedNote(`Контекст сжат, сэкономлено ~${saved} тыс. токенов`);
          return false;
        }
        case 'phase': {
          // Стадии веб-поиска. Пилюли «Поиск» на мобильном нет, но событие
          // приходит от агентского цикла — показываем запросы в блоке «Думал».
          if (obj.stage === 'search' && obj.query) {
            think.queries.push(obj.query);
            paint();
          }
          return false;
        }
        case 'done': {
          // done.text — полный ответ сервера: если часть чанков потерялась в
          // сети, он вытянет ленту. Карточку подтверждения `done` не трогает:
          // её присылает отдельное событие `confirm` с id и подписями кнопок.
          if (obj.text && obj.text.length > acc.length) {
            const hadAnswer = !!acc;
            acc = obj.text;
            collapseThinkOnAnswerStart(think, hadAnswer);
            paint();
          }
          // D-580 (WP5): done с more:true — текущий ответ завершён, но стрим
          // жив: следующий ход из очереди придёт в этом же соединении.
          if (obj.more === true) {
            finishThink();
            think.open = false;
            setMessages((prev) => prev.map((m) => (
              m && m.id === aiId ? { ...m, content: acc, streaming: false, think: { ...think } } : m
            )));
          }
          if (obj.research_job_id) {
            try { pollResearchJob(obj.research_job_id); } catch (_) { /* опрос не валит ход */ }
          }
          return false;
        }
        case 'error': {
          streamError = obj.error || 'провайдер не ответил';
          streamErrorCode = obj.code || '';
          return false;
        }
        default:
          return false;
      }
    };

    try {
      const payload = {
        text,
        conversation_id: active?.conversation_id || null,
        // D-585: «Новый чат» (без conversation_id) должен создать новую
        // личную беседу, а не продолжать последнюю (в ней был разбор 2272).
        new_chat: !active?.conversation_id,
        tender_id: active?.ref?.tender_id || null,
        pre_tender_id: active?.ref?.pre_tender_id || null,
        history,
        attached_document: file ? { name: file.name, text: file.text } : null,
        // Пилюли → сервер. Те же имена, что у десктопа
        // (`mimir_chat_app.js`): сервер читает их в POST /message.
        // А2: контекст объекта грузится ВСЕГДА, как проект в Cursor —
      // отдельного переключателя «Документы» нет (см. PILLS выше).
      include_documents: true,
        research_mode: !!pills.research,
      };
      if (pills.research) setPills((prev) => ({ ...prev, research: false }));

      const resp = await chatFetch('/message', {
        method: 'POST',
        body: payload,
        signal: controller ? controller.signal : undefined,
      });
      if (!resp.ok || !resp.body) {
        const data = await resp.json().catch(() => ({}));

        // ── Беседа занята (15.12.2026) ────────────────────────────────
        // На проде два клиента в одной беседе запустили два прогона, и
        // ответ одного затёр другой. Теперь сервер отвечает 409: не
        // показываем «Ошибка», а возвращаем текст в поле и подхватываем
        // идущий ответ — РП видит, что Мимир работает, а не тишину.
        if (resp.status === 409 && data && data.code === 'RUN_IN_PROGRESS') {
          setBusyNote('Мимир ещё отвечает — подключаюсь…');
          setAttached(attached);
          setInput(text);
          setStreaming(false);
          sendingRef.current = false;
          // Подхват: перечитываем историю, пока прогон не закончится.
          pollRunning(active?.conversation_id);
          return;
        }

        throw new ChatError(data.error || `Ошибка ${resp.status}`, resp.status);
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = drainSseBuffer(buffer);
        buffer = parsed.rest;
        for (const obj of parsed.events) handleEvent(obj);
        if (streamError) break;
      }

      if (streamError) throw new ChatError(streamError, 502, streamErrorCode);
    } catch (e) {
      // Отмена — это уход РП в другой чат, а не сбой: ленту нового чата
      // трогать нельзя и «ошибку связи» показывать тоже.
      if (e && e.name === 'AbortError') {
        finishThink();
        if (abortRef.current === controller) abortRef.current = null;
        sendingRef.current = false;
        return;
      }
      const offline = !navigator.onLine || /Failed to fetch|NetworkError|ERR_CONNECTION/i.test(String(e.message || ''));
      const treasuryEmpty = e.code === 'insufficient_funds'
        || /Один закрыл врата|манеты в казне|манеты кончились|казне роутера/i.test(String(e.message || ''));
      if (acc) {
        acc += offline
          ? '\n\n*Ответ прерван: связь потеряна. Вопрос сохранён.*'
          : `\n\n*Ответ прерван: ${errorText(e)}*`;
      } else if (treasuryEmpty) {
        acc = errorText(e);
      } else {
        acc = offline
          ? 'Нет связи. Вопрос сохранён на сервере — откройте чат заново, когда связь вернётся.'
          : `Ошибка: ${errorText(e)}`;
      }
      if (!offline && !treasuryEmpty && e.status !== 401 && e.status !== 403) setChatError(errorText(e));
    } finally {
      finishThink();
      if (turn === turnRef.current) {
        setMessages((prev) => prev.map((m) => (
          m.id === aiId
            ? {
              ...m,
              content: acc,
              streaming: false,
              think: {
                ...think,
                // Сворачиваем автоматически, но ручное раскрытие РП уважаем.
                open: m.think && m.think.touched ? m.think.open : false,
                tools: think.tools.slice(),
              },
            }
            : m
        )));
        setStreaming(false);
      }
      if (abortRef.current === controller) abortRef.current = null;
      sendingRef.current = false;
      refreshChats();
    }
  };

  /* ── Подтверждение ──────────────────────────────────────────────────────── */

  const submitConfirm = async (index) => {
    if (!pendingConfirm || confirmBusy) return;
    haptic.medium();
    const action = index === 0 ? 'ok' : 'cancel';
    const current = pendingConfirm;
    setConfirmBusy(true);

    // Карточку снимаем только когда решение реально записано. Сеть упала —
    // карточка остаётся, иначе РП решит, что запись прошла.
    let keepCard = false;
    try {
      const resp = await chatFetch('/confirm', {
        method: 'POST',
        body: {
          id: current.id,
          action,
          conversation_id: active?.conversation_id || null,
        },
      });
      const data = await readJson(resp);
      if (data.ok === false) throw new ChatError(data.error || 'не выполнено', resp.status);
      setConfirmResolved({
        action,
        text: action === 'ok' ? 'Подтверждено' : 'Отменено',
      });
      setPendingConfirm(null);
      haptic.success();
      refreshChats();

      // Сервер дописал факт решения в историю — лента должна совпадать с базой.
      if (active?.conversation_id) {
        try {
          const hr = await chatFetch(`/history?conversation_id=${active.conversation_id}`);
          const hd = await readJson(hr);
          setMessages(
            (hd.messages || [])
              .filter((m) => {
                if (!m) return false;
                if (m.content) return true;
                const md = m.metadata || {};
                return (Array.isArray(md.files) && md.files.length)
                  || (Array.isArray(md.blocks) && md.blocks.length)
                  || (Array.isArray(md.steps) && md.steps.length);
              })
              .map((m) => ({
                id: `h-${m.id}`,
                role: m.role === 'user' ? 'user' : 'assistant',
                content: m.content,
                created_at: m.created_at,
                think: stepsToThink(m.metadata),
                files: (m.metadata && Array.isArray(m.metadata.files)) ? m.metadata.files : null,
                blocks: (m.metadata && Array.isArray(m.metadata.blocks)) ? m.metadata.blocks : null,
              })),
          );
        } catch {
          /* истории нет — оставляем ленту как есть */
        }
      }
    } catch (e) {
      // 410 — подтверждение протухло (рестарт процесса), повторять нечего.
      keepCard = e.status !== 410;
      setConfirmResolved({
        action: 'error',
        text: `Не выполнено: ${errorText(e)}`,
      });
      haptic.error();
    } finally {
      setConfirmBusy(false);
      if (!keepCard) setPendingConfirm(null);
    }
  };

  const toggleThink = (id) => {
    setMessages((prev) => prev.map((m) => (
      m.id === id && m.think
        ? { ...m, think: { ...m.think, open: !m.think.open, touched: true } }
        : m
    )));
  };

  /**
   * Скопировать ответ (02.12.2026).
   *
   * Длинный разбор с таблицами пальцем не выделить: копирование должно быть
   * одной кнопкой под ответом. `navigator.clipboard` требует https или
   * localhost; если недоступен — падаем на скрытую textarea, иначе на телефоне
   * кнопка молча не работала бы.
   */
  /**
   * Открыть или скачать файл, созданный Мимиром.
   *
   * Файл отдаёт защищённый роут `/api/mimir-chat/agent-file`, он требует
   * токен. Голый `href` вернёт 401, поэтому идём через fetch с заголовком,
   * получаем blob и отдаём браузеру: `open` — новая вкладка, иначе скачать.
   *
   * @param {string} url — /api/mimir-chat/agent-file?name=…
   * @param {boolean} inline — открыть, а не качать
   */
  const openAgentFile = async (url, inline) => {
    const target = String(url || '');
    if (!target) return;
    try {
      haptic.light();
      // ── 404 из-за склейки путей (04.12.2026) ────────────────────────────
      // `chatFetch` приклеивает `/api/mimir-chat`, а артефакт картинки живёт
      // на `/uploads/mimir-images/...`: получалось
      // `/api/mimir-chat/uploads/mimir-images/...` → 404, и файл «не
      // открывался». Абсолютные пути и известные корни идём напрямую.
      const isAbsolute = /^https?:\/\//i.test(target);
      const isRootPath = target.startsWith('/uploads/')
        || target.startsWith('/api/tkp/')
        || target.startsWith('/api/mimir-chat/')
        || target.startsWith('/documents/');
      let resp;
      if (isRootPath || isAbsolute) {
        const token = api.getToken();
        const headers = token ? { Authorization: `Bearer ${token}` } : {};
        resp = await fetch(target, { headers });
      } else {
        resp = await chatFetch(target);
      }
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const blob = await resp.blob();
      const objUrl = URL.createObjectURL(blob);
      if (inline) {
        // Новая вкладка на iOS блокируется без прямого жеста, поэтому
        // показываем превью во внутреннем оверлее — он всегда срабатывает.
        setFilePreview({ url: objUrl, name: fileNameFromTarget(target), mime: blob.type });
      } else {
        const a = document.createElement('a');
        a.href = objUrl;
        // Имя берём из URL: сервер отдаёт его в Content-Disposition,
        // но браузеру для <a download> нужен явный атрибут.
        const m = target.match(/name=([^&]+)/);
        a.download = m ? decodeURIComponent(m[1]).split('/').pop() : 'файл';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }
      // Освобождаем память после того, как браузер забрал данные.
      setTimeout(() => URL.revokeObjectURL(objUrl), 30000);
    } catch (e) {
      setChatError(errorText(e));
      haptic.error();
    }
  };

  const copyAnswer = async (text) => {
    const s = String(text || '');
    if (!s) return;
    let ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(s);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = s;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {
        ok = false;
      }
    }
    haptic.light();
    // Тост-механизма на мобильном нет: показываем состояние на самой кнопке.
    // Это честнее молчания — РП видит, что нажатие сработало.
    copyFlash(ok);
  };

  /** Короткая вспышка «Скопировано» на кнопке копирования. */
  const copyFlash = (ok) => {
    setCopyState(ok ? 'ok' : 'err');
    setTimeout(() => setCopyState(''), 1600);
  };

  /**
   * Ответ на карточку-вопрос (этап 30, чек-лист).
   *
   * Отдельного протокола нет: выбранный вариант — обычная реплика РП.
   * Карточку помечаем отвеченной сразу, иначе можно нажать дважды и
   * получить два расчёта.
   *
   * @param {string} value — что выбрал РП
   */
  const answerQuestion = (value) => {
    const text = String(value || '').trim();
    if (!text) return;
    haptic.light();
    setCustomAnswer('');
    setMessages((prev) => {
      const next = prev.slice();
      for (let i = next.length - 1; i >= 0; i -= 1) {
        const th = next[i] && next[i].think;
        if (!th || !Array.isArray(th.flow)) continue;
        const flow = th.flow.slice();
        let hit = false;
        for (let j = flow.length - 1; j >= 0; j -= 1) {
          if (flow[j] && flow[j].kind === 'question' && !flow[j].answered) {
            flow[j] = { ...flow[j], answered: true, answer: text };
            hit = true;
            break;
          }
        }
        if (hit) {
          next[i] = { ...next[i], think: { ...th, flow } };
          break;
        }
      }
      return next;
    });
    // Не глотаем клик во время стрима: ждём конец хода, затем шлём ответ.
    const sendWhenIdle = () => {
      if (sendingRef.current || streaming) {
        setTimeout(sendWhenIdle, 200);
        return;
      }
      send(text);
    };
    sendWhenIdle();
  };

  /**
   * Переключатель пилюли. Лёгкий хаптик: на телефоне палец должен чувствовать,
   * что переключатель сработал — иначе РП тапает второй раз и выключает его.
   */
  const togglePill = (key) => {
    if (!PILLS.some((p) => p.key === key)) return;
    haptic.light();
    setPills((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  /* ── Производные данные ─────────────────────────────────────────────────── */

  const withChat = chats.filter((c) => c.has_chat);
  const withoutChat = chats.filter((c) => !c.has_chat);
  // D-580 (WP5): во время ответа ввод не блокируем — можно слать steer/queue.
  const canSend = !uploading && !busyNote
    && (!!input.trim() || !!(attached && !attached.error && !attached.pending));

  /* ── Экран списка ───────────────────────────────────────────────────────── */

  const renderList = () => (
    <div className="flex flex-col h-full bg-primary">
      <header
        className="shrink-0 flex items-center gap-2 px-3"
        style={{
          paddingTop: 'calc(var(--safe-top) + 8px)',
          paddingBottom: 8,
          background: 'var(--bg-primary)',
          borderBottom: '0.5px solid var(--border-norse)',
          zIndex: 10,
        }}
      >
        <div
          className="flex items-center justify-center rounded-full shrink-0"
          style={{ width: 34, height: 34, background: 'var(--gold-gradient)' }}
        >
          <Zap size={17} color="#fff" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-[16px] font-semibold c-gold">Мимир</p>
          <p className="text-[11px] c-tertiary truncate">
            AI-ассистент ASGARD{onDuty ? ' · дежурный РП' : ''}
          </p>
        </div>
        <button
          type="button"
          onClick={refreshChats}
          aria-label="Обновить список"
          className="btn-icon spring-tap"
          style={{ color: 'var(--text-secondary)' }}
        >
          <RefreshCw size={18} />
        </button>
      </header>

      <div className="shrink-0 px-3 pt-2 pb-1">
        <button
          type="button"
          onClick={startNewChat}
          className="w-full flex items-center justify-center gap-2 rounded-xl py-2.5 spring-tap"
          style={{
            background: 'var(--gold-gradient)',
            color: 'var(--text-on-gold)',
            border: 'none',
            fontSize: 14,
            fontWeight: 700,
          }}
        >
          <Plus size={17} />
          Новый чат
        </button>

        <div
          className="flex items-center gap-2 rounded-xl px-2.5 mt-2"
          style={{
            background: 'var(--bg-surface-alt)',
            border: '0.5px solid var(--border-norse)',
          }}
        >
          <Search size={15} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Поиск по объектам и сообщениям"
            className="flex-1 bg-transparent outline-none text-[13px] py-2 c-primary"
            style={{ border: 'none', minWidth: 0 }}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Очистить поиск"
              className="spring-tap"
              style={{ background: 'transparent', border: 'none', color: 'var(--text-tertiary)', padding: 2 }}
            >
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto scroll-container px-3 pt-1 pb-4">
        {listLoading && chats.length === 0 && (
          <div className="flex items-center justify-center py-10">
            <div
              className="h-6 w-6 rounded-full animate-spin"
              style={{ border: '2px solid var(--bg-elevated)', borderTopColor: 'var(--gold)' }}
            />
          </div>
        )}

        {listError && (
          <div
            className="flex items-start gap-2 rounded-xl px-3 py-2.5 mb-2"
            style={{
              background: 'color-mix(in srgb, var(--danger) 12%, transparent)',
              border: '0.5px solid color-mix(in srgb, var(--danger) 35%, transparent)',
            }}
          >
            <AlertCircle size={15} style={{ color: 'var(--danger)', flexShrink: 0, marginTop: 1 }} />
            <div className="flex-1 min-w-0">
              <p className="text-[12.5px]" style={{ color: 'var(--text-primary)' }}>{listError}</p>
              <button
                type="button"
                onClick={refreshChats}
                className="text-[12px] font-semibold mt-1 spring-tap"
                style={{ background: 'transparent', border: 'none', color: 'var(--gold)', padding: 0 }}
              >
                Повторить
              </button>
            </div>
          </div>
        )}

        {withChat.length > 0 && (
          <>
            <p className="text-[11px] font-semibold uppercase px-1 mb-1.5" style={{ color: 'var(--text-tertiary)', letterSpacing: '0.04em' }}>
              С перепиской
            </p>
            {withChat.map((c) => (
              <ChatRow key={c.key} chat={c} active={active} onOpen={openChat} />
            ))}
          </>
        )}

        {withoutChat.length > 0 && (
          <>
            <p className="text-[11px] font-semibold uppercase px-1 mb-1.5 mt-3" style={{ color: 'var(--text-tertiary)', letterSpacing: '0.04em' }}>
              Объекты без переписки
            </p>
            {withoutChat.map((c) => (
              <ChatRow key={c.key} chat={c} active={active} onOpen={openChat} />
            ))}
          </>
        )}

        {!listLoading && !listError && chats.length === 0 && (
          <div className="flex flex-col items-center text-center px-6 py-12">
            <Zap size={28} style={{ color: 'var(--text-tertiary)' }} />
            <p className="text-[14px] font-semibold mt-3" style={{ color: 'var(--text-primary)' }}>
              {query ? 'Ничего не найдено' : 'Нет доступных объектов'}
            </p>
            <p className="text-[12px] mt-1" style={{ color: 'var(--text-secondary)' }}>
              {query
                ? 'Попробуйте другой запрос или создайте новый чат.'
                : 'Начните личный чат — Мимир ответит по вашим данным.'}
            </p>
          </div>
        )}
      </div>
    </div>
  );

  /* ── Экран чата ─────────────────────────────────────────────────────────── */

  const renderChat = () => {
    // Подзаголовок шапки: для объекта — заказчик/статус, для личного чата
    // «Личный · Личный чат» читалось бы как опечатка.
    const subtitle = active?.kind === 'personal'
      ? 'Личный чат'
      : [kindLabel(active?.kind), active?.subtitle].filter(Boolean).join(' · ');

    return (
      <div className="flex flex-col h-full bg-primary">
        {/* Стили ответа: таблицы, интервалы, кнопка копирования (02.12.2026). */}
        <style>{MIMIR_ANSWER_CSS}</style>
        <header
          className="shrink-0 flex items-center gap-1 px-2"
          style={{
            paddingTop: 'calc(var(--safe-top) + 6px)',
            paddingBottom: 8,
            background: 'var(--bg-primary)',
            borderBottom: '0.5px solid var(--border-norse)',
            zIndex: 10,
          }}
        >
          <button
            type="button"
            onClick={leaveChat}
            aria-label="К списку чатов"
            className="btn-icon spring-tap"
            style={{ color: 'var(--text-primary)' }}
          >
            <ArrowLeft size={24} />
          </button>
          <div className="flex-1 min-w-0">
            <p className="text-[14px] font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
              {active?.title || 'Мимир'}
            </p>
            <p className="text-[11px] truncate" style={{ color: 'var(--text-tertiary)' }}>
              {subtitle || 'AI-ассистент ASGARD'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setMemoryOpen(true)}
            aria-label="Память Мимира"
            className="btn-icon spring-tap text-[11px] px-2"
            style={{ color: 'var(--text-secondary)', width: 'auto' }}
          >
            Память
          </button>
          <button
            type="button"
            onClick={() => setLiveOpen(true)}
            aria-label="Голосовой разговор"
            className="btn-icon spring-tap text-[11px] px-2"
            style={{ color: 'var(--gold)', width: 'auto' }}
          >
            Live
          </button>
          {createdFiles.length > 0 && (
            <button
              type="button"
              onClick={() => setFilesOpen((v) => !v)}
              aria-label="Созданные файлы"
              className="btn-icon spring-tap text-[11px] px-2"
              style={{ color: 'var(--text-secondary)', width: 'auto' }}
            >
              Файлы · {createdFiles.length}
            </button>
          )}
          <button
            type="button"
            onClick={refreshChats}
            aria-label="Обновить"
            className="btn-icon spring-tap"
            style={{ color: 'var(--text-secondary)' }}
          >
            <RefreshCw size={17} />
          </button>
        </header>

        {filesOpen && createdFiles.length > 0 && (
          <div
            className="shrink-0 px-3 py-2 overflow-x-auto"
            style={{ borderBottom: '0.5px solid var(--border-norse)', background: 'var(--bg-surface-alt)' }}
          >
            <p className="text-[11px] mb-1.5" style={{ color: 'var(--text-tertiary)' }}>Созданные в этом чате</p>
            <div className="flex gap-2">
              {createdFiles.map((f) => (
                <div
                  key={f.url}
                  className="shrink-0 rounded-xl px-3 py-2 text-left"
                  style={{
                    background: 'var(--bg-primary)',
                    border: '0.5px solid var(--border-norse)',
                    maxWidth: 180,
                  }}
                >
                  <button
                    type="button"
                    className="text-left spring-tap flex items-center gap-1.5 w-full"
                    onClick={() => openAgentFile(f.url, true)}
                  >
                    <FileText size={14} style={{ color: 'var(--gold)' }} />
                    <span className="text-[12px] truncate" style={{ color: 'var(--text-primary)' }}>
                      {f.download_name || f.name || 'файл'}
                    </span>
                  </button>
                  <div className="flex gap-1.5 mt-1">
                    <button
                      type="button"
                      className="text-[11px] px-2 py-0.5 rounded-md spring-tap"
                      style={{ color: 'var(--gold)', border: '0.5px solid var(--gold)' }}
                      onClick={() => openAgentFile(f.download_url || f.url, false)}
                    >
                      Скачать
                    </button>
                    <PrintButton
                      variant="icon"
                      label="Распечатать файл"
                      url={f.download_url || f.url}
                      fileName={f.download_name || f.name || 'файл'}
                      title={f.download_name || f.name || 'файл'}
                      style={{ width: 26, height: 24, color: 'var(--gold)' }}
                    />
                    <button
                      type="button"
                      className="text-[11px] px-2 py-0.5 rounded-md spring-tap"
                      style={{ color: 'var(--text-secondary)', border: '0.5px solid var(--border-norse)' }}
                      onClick={() => openAgentFile(f.url, true)}
                    >
                      Открыть
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <div
          ref={feedRef}
          onScroll={onFeedScroll}
          className="flex-1 overflow-y-auto scroll-container px-3 py-3"
        >
          {historyLoading ? (
            <div className="flex items-center justify-center py-10">
              <div
                className="h-6 w-6 rounded-full animate-spin"
                style={{ border: '2px solid var(--bg-elevated)', borderTopColor: 'var(--gold)' }}
              />
            </div>
          ) : (
            <>
              {messages.length === 0 && (
                <div className="flex flex-col min-h-[320px]">
                  <MimirWelcome onSuggest={(text) => send(text)} />
                </div>
              )}

              {messages.map((msg) => {
                const mine = msg.role === 'user';
                return (
                  <div key={msg.id} className={`flex ${mine ? 'justify-end' : 'justify-start'} mb-2`}>
                    {!mine && (
                      <div
                        className="flex items-center justify-center rounded-full shrink-0 mr-2 mt-1"
                        style={{ width: 26, height: 26, background: 'var(--gold-gradient)' }}
                      >
                        <Zap size={13} color="#fff" />
                      </div>
                    )}

                    {/* ── Ответ ИИ без пузыря (02.12.2026, мобильный) ──────
                        ДЕФЕКТ: ответ оборачивался в серый пузырь с рамкой.
                        Из-за него текст сжимался, таблицы ломались, по краям
                        оставались пустые поля. На десктопе пузыря давно нет —
                        здесь тот же вид: текст прямо на фоне чата.
                        Ширину не ограничиваем процентами: на телефоне она и
                        так узкая, а `maxWidth` только создавал поля. */}
                    <div style={{ maxWidth: mine ? '84%' : '100%', minWidth: 0, flex: mine ? undefined : 1 }}>
                      {!mine && msg.think && (
                        <ThinkBlock
                          think={msg.think}
                          live={!!msg.streaming}
                          onToggle={() => toggleThink(msg.id)}
                          onAnswerQuestion={answerQuestion}
                          customAnswer={customAnswer}
                          setCustomAnswer={setCustomAnswer}
                          onOpenSubagent={(id) => setSubagentOpen(id)}
                          onOpenResearchJob={(id) => setResearchJobOpen(id)}
                        />
                      )}

                      {/* Пустой пузырь не рисуем: ход мог закончиться карточкой
                          подтверждения, и «печатающие» точки навсегда застыли бы. */}
                      {!mine && !msg.content && msg.streaming && <TypingDots />}

                      {mine && (
                        <div
                          className="rounded-2xl px-3.5 py-2.5"
                          style={{
                            background: 'linear-gradient(135deg, var(--bubble-own-start), var(--bubble-own-end))',
                            border: 'none',
                            wordBreak: 'break-word',
                          }}
                        >
                          <p
                            className="text-[15px] leading-[1.4] whitespace-pre-wrap select-text"
                            style={{
                              color: '#fff',
                              // В standalone-режиме `body { user-select: none }`
                              // — без явного text текст своего сообщения не
                              // выделялся пальцем, и скопировать его было
                              // нельзя (жалоба 07.12.2026). Скопировать
                              // ответ Мимира было можно (там .selectable), а
                              // своё сообщение — нет.
                              userSelect: 'text',
                              WebkitUserSelect: 'text',
                            }}
                          >
                            {msg.content}
                          </p>
                          <p
                            className="text-[10px] text-right mt-1"
                            style={{ color: 'rgba(255,255,255,0.55)' }}
                          >
                            {clockLabel(msg.created_at)}
                          </p>
                        </div>
                      )}

                      {!mine && thinkHasTrace(msg.think) && (
                        msg.content || (Array.isArray(msg.files) && msg.files.length)
                        || (Array.isArray(msg.blocks) && msg.blocks.length)
                      ) && <AnswerStartMarker />}

                      {!mine && (msg.content || (Array.isArray(msg.files) && msg.files.length)
                        || (Array.isArray(msg.blocks) && msg.blocks.length)) && (
                        <div
                          className="mimir-answer selectable"
                          style={{
                            color: 'var(--text-primary)',
                            // Ответ Мимира копируют чаще всего: явное
                            // выделение, иначе standalone-user-select:none
                            // его глушит (жалоба 07.12.2026).
                            userSelect: 'text',
                            WebkitUserSelect: 'text',
                          }}
                        >
                          {/* ── Файлы этого ответа (02.12.2026) ────────────────
                              ДЕФЕКТ: мобильный чат не рисовал карточки файлов
                              вовсе — РП читал «Файл в чате», а файла не было.
                              Данные приходят в `metadata.files` из /history и в
                              `artifacts` из ответа /confirm. Рисуем иконку по
                              типу, имя, размер, кнопки «Открыть» и «Скачать». */}
                          {Array.isArray(msg.files) && msg.files.length > 0 && (
                            <div className="flex flex-col gap-2 mb-2">
                              {msg.files.map((f, fi) => (
                                <div
                                  key={`f${fi}`}
                                  className="rounded-xl px-3 py-2.5"
                                  style={{
                                    border: '1px solid var(--border-norse)',
                                    background: 'var(--bg-elevated)',
                                  }}
                                >
                                  <div className="flex items-center gap-2">
                                    <FileText size={16} style={{ color: 'var(--gold)', flexShrink: 0 }} />
                                    <span
                                      className="text-[12.5px] font-medium flex-1 min-w-0"
                                      style={{ color: 'var(--text-primary)', wordBreak: 'break-word' }}
                                    >
                                      {f.name || 'файл'}
                                    </span>
                                    {f.size ? (
                                      <span className="text-[10.5px]" style={{ color: 'var(--text-tertiary)' }}>
                                        {f.size >= 1024 * 1024
                                          ? `${(f.size / 1048576).toFixed(1)} МБ`
                                          : `${Math.max(1, Math.round(f.size / 1024))} КБ`}
                                      </span>
                                    ) : null}
                                  </div>
                                  <div className="flex gap-2 mt-2">
                                    {f.url && (
                                      <button
                                        type="button"
                                        className="rounded-lg px-2.5 py-1.5 text-[11.5px]"
                                        style={{
                                          border: '1px solid var(--border-norse)',
                                          background: 'transparent',
                                          color: 'var(--text-secondary)',
                                        }}
                                        onClick={() => openAgentFile(f.url, true)}
                                      >
                                        Открыть
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className="rounded-lg px-2.5 py-1.5 text-[11.5px]"
                                      style={{
                                        border: '1px solid var(--border-norse)',
                                        background: 'transparent',
                                        color: 'var(--text-secondary)',
                                      }}
                                      onClick={() => openAgentFile(f.download_url || f.url, false)}
                                    >
                                      Скачать
                                    </button>
                                    <PrintButton
                                      variant="icon"
                                      label="Распечатать файл"
                                      url={f.download_url || f.url}
                                      fileName={f.name || 'файл'}
                                      title={f.name || 'файл'}
                                      style={{ width: 30, height: 30, borderRadius: 8, border: '1px solid var(--border-norse)', color: 'var(--text-secondary)' }}
                                    />
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                          {/* Пакет D: table / chart / gantt / mermaid над текстом. */}
                          <RichBlocks blocks={msg.blocks} />
                          {msg.content ? <MimirMarkdown text={msg.content} /> : null}
                          <div className="flex items-center gap-2 mt-1.5">
                            <span className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
                              {clockLabel(msg.created_at)}
                            </span>
                            {msg.content ? (
                              <button
                                type="button"
                                className="mimir-copy"
                                title="Скопировать ответ"
                                onClick={() => copyAnswer(msg.content)}
                              >
                                <Copy size={12} />
                                <span>{copyState === 'ok' ? 'Скопировано'
                                  : copyState === 'err' ? 'Не вышло' : 'Копировать'}</span>
                              </button>
                            ) : null}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </>
          )}

          {compactedNote && (
            <p
              className="text-[11.5px] text-center my-2"
              style={{ color: 'var(--text-tertiary)' }}
            >
              {compactedNote}
            </p>
          )}

          {confirmResolved && <ConfirmResolved resolved={confirmResolved} />}

          {pendingConfirm && (
            <ConfirmCard
              confirm={pendingConfirm}
              busy={confirmBusy}
              onAction={submitConfirm}
            />
          )}

          {/* ── Плашка «Мимир отвечает» (15.12.2026) ───────────────────
              Второй клиент подхватывает чужой прогон: без плашки РП видел
              тишину и не понимал, идёт ли ответ после ответа на вопрос. */}
          {busyNote && !streaming && (
            <div
              className="flex items-center gap-2 mt-2 rounded-lg px-2.5 py-2"
              style={{
                border: '0.5px solid var(--border-norse)',
                background: 'var(--bg-surface-alt)',
              }}
            >
              <span
                style={{
                  width: 7, height: 7, borderRadius: '50%',
                  background: 'var(--gold, #d4a843)', flexShrink: 0,
                  animation: 'dotBounce 1.1s ease-in-out infinite',
                }}
              />
              <p className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>{busyNote}</p>
            </div>
          )}

          {chatError && (
            <div className="flex items-start gap-2 mt-2">
              <AlertCircle size={14} style={{ color: 'var(--danger)', flexShrink: 0, marginTop: 2 }} />
              <p className="text-[12px]" style={{ color: 'var(--danger)' }}>{chatError}</p>
            </div>
          )}
        </div>

        {/* ── Поле ввода ──────────────────────────────────────────────────── */}
        <div
          className="shrink-0"
          style={{
            borderTop: '0.5px solid var(--border-norse)',
            background: 'var(--bg-surface)',
            paddingBottom: 'calc(8px + var(--safe-bottom))',
          }}
        >
          {attached && (
            <div className="flex items-center gap-2 px-3 pt-2">
              <div
                className="flex items-center gap-1.5 rounded-lg px-2 py-1 min-w-0"
                style={{
                  background: attached.error
                    ? 'color-mix(in srgb, var(--danger) 12%, transparent)'
                    : 'var(--bg-surface-alt)',
                  border: `0.5px solid ${attached.error
                    ? 'color-mix(in srgb, var(--danger) 35%, transparent)'
                    : 'var(--border-norse)'}`,
                  maxWidth: '100%',
                }}
              >
                <FileText size={13} style={{ color: attached.error ? 'var(--danger)' : 'var(--gold)', flexShrink: 0 }} />
                <span className="text-[11.5px] truncate" style={{ color: 'var(--text-secondary)' }}>
                  {attached.name}
                  {attached.pending ? ' · читаю…' : ''}
                  {attached.error ? ` · ${attached.error}` : ''}
                  {!attached.pending && !attached.error && attached.chars
                    ? ` · ${attached.chars} симв.`
                    : ''}
                </span>
                <button
                  type="button"
                  onClick={() => setAttached(null)}
                  aria-label="Убрать вложение"
                  className="spring-tap"
                  style={{ background: 'transparent', border: 'none', color: 'var(--text-tertiary)', padding: 1, flexShrink: 0 }}
                >
                  <X size={13} />
                </button>
              </div>
            </div>
          )}

          {/* Пилюли — над полем ввода, как на десктопе. Стоят ВНЕ строки
              с textarea: в строке они отняли бы место у вопроса. */}
          <PillRow
            pills={pills}
            onToggle={togglePill}
            disabled={uploading}
          />

          <div className="flex items-end gap-2 px-3 pt-2">
            <button
              type="button"
              onClick={pickFile}
              disabled={uploading || streaming}
              aria-label="Прикрепить файл"
              className="shrink-0 flex items-center justify-center rounded-full spring-tap"
              style={{
                width: 34,
                height: 34,
                background: 'var(--bg-surface-alt)',
                border: '0.5px solid var(--border-norse)',
                color: uploading ? 'var(--text-tertiary)' : 'var(--text-secondary)',
                opacity: streaming ? 0.5 : 1,
              }}
            >
              <Paperclip size={17} />
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".pdf,.doc,.docx,.xls,.xlsx,.txt,.csv,.rtf,.odt,.ods"
              onChange={onFileChange}
              style={{ display: 'none' }}
            />

            <div
              className="flex-1 rounded-2xl overflow-hidden"
              style={{
                background: 'var(--bg-surface-alt)',
                border: '0.5px solid var(--border-norse)',
              }}
            >
              <textarea
                ref={textareaRef}
                value={input}
                onChange={onInputChange}
                onKeyDown={onKeyDown}
                onPaste={onPaste}
                placeholder="Спросите Мимира..."
                rows={1}
                className="w-full px-3 py-2 resize-none outline-none text-[15px] leading-[1.35] c-primary"
                // ── Системная клавиатура iOS (07.12.2026) ────────────────
                //
                // Своя клавиатура временно ВЫКЛЮЧЕНА: она была уже экрана,
                // у неё не было переключения на английский, и клавиши мельче
                // системных. Пока доводим её, РП печатает системной — она
                // привычная, с предиктивом, глобусом и своим набором знаков.
                //
                // `inputMode="text"` — единственное, что нужно от нас: iOS
                // сам поднимает свою панель и сам прячет её по blur.
                inputMode="text"
                enterKeyHint="send"
                autoComplete="off"
                autoCorrect="on"
                autoCapitalize="sentences"
                spellCheck={false}
                // Тап по полю: тактильный отклик + прокрутка ленты вниз,
                // чтобы поле не оказалось под поднявшейся панелью iOS.
                onClick={openKeyboard}
                onFocus={openKeyboard}
                style={{
                  background: 'transparent',
                  border: 'none',
                  caretColor: 'var(--gold)',
                  maxHeight: 140,
                  // Выделение и копирование — явно: глобальный `user-select`
                  // в standalone-режиме выключен, и без этого строка не
                  // выделялась пальцем.
                  userSelect: 'text',
                  WebkitUserSelect: 'text',
                  // Место под стрелку отправки внутри поля: иначе текст
                  // уезжает под кнопку на последней строке.
                  paddingRight: 42,
                }}
              />
            </div>

            {/* ── Отправка внутри поля ──────────────────────────────────
                Как в iMessage и ChatGPT: стрелка справа в самом поле.
                Иконка отцентрована без сдвигов: `marginLeft` сдвигал её
                вправо, и остриё вылезало за круг (видно на скриншоте). */}
            <button
              type="button"
              onClick={() => send()}
              disabled={!canSend}
              aria-label="Отправить"
              className="shrink-0 flex items-center justify-center spring-tap"
              style={{
                width: 32,
                height: 32,
                borderRadius: 16,
                border: 'none',
                padding: 0,
                lineHeight: 0,
                background: canSend ? 'var(--gold-fill, var(--gold))' : 'var(--bg-surface-alt)',
                color: canSend ? 'var(--text-on-gold, #1a1000)' : 'var(--text-tertiary)',
                transition: 'background .15s ease, color .15s ease',
              }}
            >
              {/* Стрелка нарисована под круг: глиф lucide вылезал за край
                  и обрезался. См. SendIcon.jsx. */}
              <SendIcon size={15} />
            </button>
          </div>
        </div>

        {/* ── Своя клавиатура Мимира — ВРЕМЕННО ОТКЛЮЧЕНА (07.12.2026) ──────
            Заказчик: «верни на системную клавиатуру эпл, но постарайся её
            встроить максимально штатно». Причины: раскладка была уже экрана,
            без переключения на английский, без глобуса и с клавишами мельче
            системных.

            Компонент оставлен в проекте и не удалён: когда доведём раскладку
            (английская, размер как у iOS, без пустых полей по краям), его
            можно вернуть одним флагом. Сейчас он не монтируется — на экране
            штатная панель iOS через `inputMode="text"`. */}
        {false && kbOpen && (
          <MimirKeyboard
            layer={kbLayer}
            onLayer={setKbLayer}
            onChar={insertAtCaret}
            onBackspace={kbUndo}
            onEnter={() => insertAtCaret('\n')}
            onClose={closeKeyboard}
            // T9: текущее недописанное слово и подстановка целиком.
            prefix={currentWord}
            onWord={(w) => replaceCurrentWord(w)}
            disabled={uploading}
          />
        )}

        {/* ── Превью файла во весь экран ──────────────────────────────────
            `window.open` на iOS блокируется, если вызов не в самом обработчике
            жеста (а у нас перед ним await fetch). Поэтому показываем свой
            оверлей: картинка/PDF открываются внутри приложения. */}
        {filePreview && (
          <div
            className="fixed inset-0 z-50 flex flex-col"
            style={{ background: 'rgba(0,0,0,.92)' }}
            role="dialog"
            aria-modal="true"
            aria-label={filePreview.name || 'Файл'}
          >
            <div
              className="flex items-center gap-2 px-3 py-2 shrink-0"
              style={{ paddingTop: 'calc(var(--safe-top) + 8px)', borderBottom: '0.5px solid var(--border-norse)' }}
            >
              <span className="text-[13px] truncate flex-1" style={{ color: 'var(--text-primary)' }}>
                {filePreview.name}
              </span>
              <a
                href={filePreview.url}
                download={filePreview.name}
                className="rounded-lg px-2.5 py-1.5 text-[12px]"
                style={{ background: 'var(--gold-fill)', color: 'var(--text-on-gold)', textDecoration: 'none' }}
              >
                Скачать
              </a>
              <button
                type="button"
                onClick={() => {
                  try { URL.revokeObjectURL(filePreview.url); } catch { /* уже освобождён */ }
                  setFilePreview(null);
                }}
                aria-label="Закрыть"
                className="rounded-lg px-2.5 py-1.5 text-[12px]"
                style={{ background: 'transparent', border: '0.5px solid var(--border-norse)', color: 'var(--text-secondary)' }}
              >
                Закрыть
              </button>
            </div>
            <div className="flex-1 overflow-auto flex items-center justify-center p-3">
              {String(filePreview.mime || '').indexOf('image/') === 0 ? (
                <img src={filePreview.url} alt={filePreview.name} style={{ maxWidth: '100%', height: 'auto' }} />
              ) : (
                <iframe src={filePreview.url} title={filePreview.name} style={{ width: '100%', height: '100%', border: 'none', background: '#fff' }} />
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      {view === 'chat' ? renderChat() : renderList()}
      {/* Мимир Live — отдельный экран поверх чата, в историю не пишется. */}
      <MimirLiveSheet open={liveOpen} onClose={() => setLiveOpen(false)} />
      <MimirMemorySheet open={memoryOpen} onClose={() => setMemoryOpen(false)} />
      <MimirSubagentSheet id={subagentOpen} onClose={() => setSubagentOpen(null)} />
      <MimirResearchJobSheet id={researchJobOpen} onClose={() => setResearchJobOpen(null)} />
    </>
  );
}
