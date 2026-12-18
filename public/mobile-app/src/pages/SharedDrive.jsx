import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useHaptic } from '@/hooks/useHaptic';
import { api } from '@/api/client';
import { PageShell } from '@/components/layout/PageShell';
import { EmptyState } from '@/components/shared/EmptyState';
import { SkeletonList } from '@/components/shared/SkeletonKit';
import { PullToRefresh } from '@/components/shared/PullToRefresh';
import { DocumentPreviewSheet } from '@/components/shared/DocumentPreviewSheet';
import {
  Folder, FolderOpen, ChevronRight, ChevronLeft, Search, X, Download,
  Eye, RefreshCw, FileText, FileSpreadsheet, FileImage, FileArchive, File,
} from 'lucide-react';

/**
 * SharedDrive — общая папка офиса на мобильном.
 *
 * API: /api/shared-drive/* (тот же, что у десктопной вкладки «Общая папка»).
 *   GET  /list?path=        — листинг (SMB-мост, 0.15 с)
 *   GET  /search?q=         — поиск по всему диску (индекс V569, 280 тыс. файлов)
 *   GET  /preview?path=&token= — PDF/картинка (inline)
 *   GET  /render?path=&token=  — DOCX/XLSX → PDF через LibreOffice
 *   GET  /download?path=&token= — оригинал
 *
 * Просмотр — через DocumentPreviewSheet: он тянет файл с Authorization и
 * отдаёт blob-URL (iOS Safari не отправит заголовок в <iframe src> сам).
 */

const JUNK_RE = /^(~\$|\.smbdelete|\._)/;
const JUNK = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '$RECYCLE.BIN', 'System Volume Information']);

function isJunk(name) {
  return !name || JUNK.has(name) || JUNK_RE.test(name);
}

function extOf(name) {
  const m = /(\.[^.\\/]+)$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

function kindOf(ext) {
  const e = String(ext || '').toLowerCase();
  if (e === '.pdf') return 'pdf';
  if (['.doc', '.docx', '.rtf', '.odt'].includes(e)) return 'doc';
  if (['.xls', '.xlsx', '.ods', '.csv'].includes(e)) return 'xls';
  if (['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp'].includes(e)) return 'img';
  if (['.zip', '.rar', '.7z', '.tar', '.gz'].includes(e)) return 'zip';
  return 'file';
}

const FOLDER_STEPS = [
  { key: 'ObshayaAsgard', label: 'ObshayaAsgard', hint: 'Общие документы' },
  { key: 'scan', label: 'Сканы принтера', hint: 'Последние сканы' },
  { key: 'Асгард', label: 'Асгард', hint: 'Папка Асгард' },
];

function sizeStr(b) {
  if (b == null) return '';
  if (b < 1024) return `${b} Б`;
  if (b < 1048576) return `${(b / 1024).toFixed(0)} КБ`;
  if (b < 1073741824) return `${(b / 1048576).toFixed(1).replace('.', ',')} МБ`;
  return `${(b / 1073741824).toFixed(2).replace('.', ',')} ГБ`;
}

function dateStr(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}`;
}

function iconForItem(it) {
  if (it.is_dir) return <Folder size={20} style={{ color: 'var(--gold)' }} />;
  const k = kindOf(it.ext || extOf(it.name));
  const props = { size: 20, style: { color: 'var(--text-secondary)' } };
  if (k === 'pdf' || k === 'doc') return <FileText {...props} style={{ color: 'var(--blue)' }} />;
  if (k === 'xls') return <FileSpreadsheet {...props} style={{ color: 'var(--ok, #3FB950)' }} />;
  if (k === 'img') return <FileImage {...props} style={{ color: 'var(--gold)' }} />;
  if (k === 'zip') return <FileArchive {...props} />;
  return <File {...props} />;
}

export default function SharedDrive() {
  const haptic = useHaptic();
  const navigate = useNavigate();

  const [path, setPath] = useState('');
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  const [searchMode, setSearchMode] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchResult, setSearchResult] = useState(null);
  const [previewItem, setPreviewItem] = useState(null);
  const [previewPath, setPreviewPath] = useState('');

  // История переходов для кнопки «назад» в шапке
  const [hist, setHist] = useState([]);

  const searchTimer = useRef(null);
  const fileInputRef = useRef(null);

  const token = () => api.getToken?.() || localStorage.getItem('asgard_token') || '';

  const load = useCallback(async (dir, opts = {}) => {
    setLoading(true);
    setError('');
    setSearchMode(false);
    setSearchResult(null);
    try {
      const data = await api.get(`/shared-drive/list${dir ? `?path=${encodeURIComponent(dir)}` : ''}`);
      setPath(data.path || '');
      setItems((data.items || []).filter((i) => !isJunk(i.name)));
    } catch (e) {
      setError(e.message || 'Не удалось открыть папку');
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load('', { push: false });
  }, [load]);

  const openFolder = useCallback((dir, opts = {}) => {
    haptic.light();
    const next = dir.replace(/^\/+|\/+$/g, '');
    setHist((h) => [...h, path]);
    setQ('');
    load(next, opts);
  }, [haptic, load, path]);

  const goBackFolder = useCallback(() => {
    if (searchMode) {
      setSearchMode(false);
      setSearchResult(null);
      setQ('');
      return;
    }
    if (!path) {
      navigate(-1);
      return;
    }
    haptic.light();
    const parts = path.split('/');
    parts.pop();
    setHist((h) => h.slice(0, -1));
    load(parts.join('/'));
  }, [haptic, load, navigate, path, searchMode]);

  const refresh = useCallback(async () => {
    if (searchMode && q.trim().length >= 2) return;
    await load(path);
  }, [load, path, searchMode, q]);

  /* ── Поиск по всему диску ───────────────────────────────────────── */
  const runSearch = useCallback(async (query) => {
    const s = query.trim();
    if (s.length < 2) {
      setSearchMode(false);
      setSearchResult(null);
      return;
    }
    setSearchMode(true);
    setSearching(true);
    try {
      const data = await api.get(`/shared-drive/search?q=${encodeURIComponent(s)}&limit=100`);
      setSearchResult(data);
    } catch (e) {
      setSearchResult({ error: e.message || 'Поиск недоступен', items: [] });
    } finally {
      setSearching(false);
    }
  }, []);

  const onSearchInput = (value) => {
    setQ(value);
    clearTimeout(searchTimer.current);
    if (value.trim().length < 2) {
      setSearchMode(false);
      setSearchResult(null);
      return;
    }
    searchTimer.current = setTimeout(() => runSearch(value), 350);
  };

  const clearSearch = () => {
    clearTimeout(searchTimer.current);
    setQ('');
    setSearchMode(false);
    setSearchResult(null);
  };

  /* ── Открытие файла ─────────────────────────────────────────────── */
  const openFile = useCallback((it, basePath) => {
    haptic.light();
    setPreviewItem(it);
    setPreviewPath(basePath || path);
  }, [haptic, path]);

  const closePreview = () => {
    setPreviewItem(null);
    setPreviewPath('');
  };

  /** Абсолютный путь к файлу для API. */
  const fullPath = (it, basePath) => {
    const b = (basePath ?? path).replace(/\/+$/, '');
    return b ? `${b}/${it.name}` : it.name;
  };

  const fileApiUrl = (it, basePath, kind) => {
    const fp = fullPath(it, basePath);
    const tk = encodeURIComponent(token());
    if (kind === 'render') return `/api/shared-drive/render?path=${encodeURIComponent(fp)}&token=${tk}`;
    return `/api/shared-drive/preview?path=${encodeURIComponent(fp)}&token=${tk}`;
  };

  const fileDownloadUrl = (it, basePath) => {
    const fp = fullPath(it, basePath);
    return `/api/shared-drive/download?path=${encodeURIComponent(fp)}&token=${encodeURIComponent(token())}`;
  };

  /** Какой эндпоинт показывать в просмотрщике. */
  const previewKind = useMemo(() => {
    if (!previewItem) return 'preview';
    const k = kindOf(previewItem.ext || extOf(previewItem.name));
    if (k === 'doc' || k === 'xls') return 'render'; // LibreOffice → PDF
    return 'preview';
  }, [previewItem]);

  /* ── Список файлов ──────────────────────────────────────────────── */
  const listItems = useMemo(() => {
    if (searchMode) {
      const res = (searchResult?.items || []).map((r) => ({
        ...r,
        is_dir: r.is_dir,
        _base: r.dir || '',
        _full: r.path,
      }));
      // поиск: свежие сверху
      res.sort((a, b) => new Date(b.mtime || 0) - new Date(a.mtime || 0));
      return res;
    }
    // Папки сверху, внутри — свежие сверху, старые снизу (решение 17.12.2026).
    const res = items.slice();
    res.sort((a, b) => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
      return new Date(b.mtime || 0) - new Date(a.mtime || 0);
    });
    return res;
  }, [items, searchMode, searchResult]);

  const currentBase = (it) => (searchMode ? (it._base || '') : path);

  const title = path ? path.split('/').pop() : 'Общая папка';
  const subtitleParts = path ? path.split('/') : [];

  return (
    <PageShell
      title={title}
      showBack
      onBack={!path && !searchMode ? () => navigate(-1) : goBackFolder}
      headerRight={
        <button
          type="button"
          onClick={() => { haptic.light(); refresh(); }}
          className="flex items-center justify-center spring-tap btn-icon"
          aria-label="Обновить"
        >
          <RefreshCw size={19} />
        </button>
      }
    >
      <PullToRefresh onRefresh={refresh}>
        {/* Поиск */}
        <div
          className="flex items-center gap-2 rounded-2xl px-3"
          style={{
            background: 'var(--bg-surface)',
            border: '0.5px solid var(--border-norse)',
            minHeight: 42,
            marginBottom: 10,
          }}
        >
          <Search size={17} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
          <input
            value={q}
            onChange={(e) => onSearchInput(e.target.value)}
            placeholder="Поиск по всему диску"
            style={{
              flex: 1,
              minWidth: 0,
              height: 40,
              background: 'transparent',
              border: 0,
              outline: 'none',
              color: 'var(--text-primary)',
              fontSize: 14,
            }}
          />
          {q ? (
            <button type="button" onClick={clearSearch} className="spring-tap" aria-label="Очистить" style={{ display: 'flex', padding: 4 }}>
              <X size={16} style={{ color: 'var(--text-tertiary)' }} />
            </button>
          ) : null}
        </div>

        {/* Быстрый доступ в корне */}
        {!path && !searchMode && (
          <div style={{ marginBottom: 12 }}>
            <p style={{ fontSize: 11, letterSpacing: '.6px', textTransform: 'uppercase', color: 'var(--text-tertiary)', marginBottom: 6, paddingLeft: 4 }}>
              Быстрый доступ
            </p>
            <div className="flex flex-col gap-1.5">
              {FOLDER_STEPS.map((f) => (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => openFolder(f.key)}
                  className="flex items-center gap-3 rounded-2xl px-3 py-3 spring-tap"
                  style={{ background: 'var(--bg-surface)', border: '0.5px solid var(--border-norse)', textAlign: 'left' }}
                >
                  <FolderOpen size={20} style={{ color: 'var(--gold)', flexShrink: 0 }} />
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: 'block', fontSize: 14, fontWeight: 600, color: 'var(--text-primary)' }}>{f.label}</span>
                    <span style={{ display: 'block', fontSize: 11.5, color: 'var(--text-tertiary)', marginTop: 1 }}>{f.hint}</span>
                  </span>
                  <ChevronRight size={18} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Путь (крошки) */}
        {path && !searchMode && (
          <p style={{ fontSize: 11.5, color: 'var(--text-tertiary)', marginBottom: 8, paddingLeft: 4, wordBreak: 'break-word' }}>
            Общая папка{subtitleParts.map((s) => ` › ${s}`).join('')}
          </p>
        )}

        {/* Заголовок результатов поиска */}
        {searchMode && (
          <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 8, paddingLeft: 4 }}>
            {searching ? 'Ищем…' : searchResult?.error ? searchResult.error : `Найдено: ${searchResult?.found ?? 0}`}
          </p>
        )}

        {/* Список */}
        {loading ? (
          <SkeletonList count={7} />
        ) : error ? (
          <EmptyState
            icon={Folder}
            title="Не удалось открыть папку"
            description={error}
          >
            <button
              type="button"
              onClick={refresh}
              className="spring-tap"
              style={{
                marginTop: 6, padding: '9px 18px', borderRadius: 12,
                background: 'var(--bg-elevated)', color: 'var(--text-primary)',
                border: '0.5px solid var(--border-norse)', fontSize: 13, fontWeight: 600,
              }}
            >
              Повторить
            </button>
          </EmptyState>
        ) : listItems.length === 0 ? (
          <EmptyState
            icon={Folder}
            title={searchMode ? 'Ничего не найдено' : 'Папка пуста'}
            description={searchMode ? 'Попробуйте другое слово' : 'Здесь нет файлов и подпапок'}
          />
        ) : (
          <div className="flex flex-col gap-1.5" style={{ paddingBottom: 16 }}>
            {listItems.map((it, i) => {
              const base = currentBase(it);
              return (
                <button
                  key={`${it.name}-${i}`}
                  type="button"
                  onClick={() => (it.is_dir ? openFolder(base ? `${base}/${it.name}` : it.name) : openFile(it, base))}
                  className="flex items-center gap-3 rounded-2xl px-3 py-2.5 spring-tap"
                  style={{
                    background: 'color-mix(in srgb, var(--bg-surface) 85%, transparent)',
                    border: '0.5px solid var(--border-norse)',
                    textAlign: 'left',
                    animation: `fadeInUp 220ms cubic-bezier(.2,.8,.2,1) ${Math.min(i, 12) * 22}ms both`,
                  }}
                >
                  <span style={{ flexShrink: 0, display: 'flex' }}>{iconForItem(it)}</span>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{
                      display: 'block', fontSize: 14, fontWeight: 600, color: 'var(--text-primary)',
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    }}>
                      {it.name}
                    </span>
                    <span style={{ display: 'flex', gap: 8, fontSize: 11.5, color: 'var(--text-tertiary)', marginTop: 2 }}>
                      {it.is_dir ? 'Папка' : sizeStr(it.size)}
                      {it.mtime ? `· ${dateStr(it.mtime)}` : ''}
                      {searchMode && base ? `· ${base.split('/').slice(-2).join(' / ')}` : ''}
                    </span>
                  </span>
                  {it.is_dir ? <ChevronRight size={18} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} /> : null}
                </button>
              );
            })}
          </div>
        )}
      </PullToRefresh>

      {/* Просмотрщик файла — переиспользуем готовый iOS-совместимый */}
      {previewItem && (
        <DocumentPreviewSheet
          open={!!previewItem}
          onClose={closePreview}
          title={previewItem.name}
          fileName={previewItem.name}
          fileUrl={fileApiUrl(previewItem, previewPath, 'preview')}
          previewUrl={fileApiUrl(previewItem, previewPath, previewKind)}
          subtitle={previewItem.size != null ? sizeStr(previewItem.size) : ''}
        />
      )}
    </PageShell>
  );
}
