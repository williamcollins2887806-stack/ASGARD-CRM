/**
 * Read-only list of tender documents (ТЗ и прочее).
 *
 * ── Предпросмотр вместо скачивания (16.11.2026, жалоба РП) ────────────────
 * Раньше кнопка вызывала `openProtected(url)` — файл сразу скачивался, и
 * посмотреть вложение без сохранения на диск было нельзя. Особенно мешало
 * на архивах: ТЗ приходит .rar на 100+ МБ, и чтобы понять, что внутри,
 * приходилось качать целиком.
 *
 * Теперь клик открывает предпросмотр (`window.AsgardPreview`): архив —
 * листингом с входом в папки и скачиванием ОДНОГО файла, Excel — таблицей,
 * Word/PDF — текстом/просмотрщиком, TIF — картинкой. Скачивание осталось
 * кнопкой в модалке предпросмотра.
 *
 * Если предпросмотр недоступен (старый бандл), падаем на прежнее поведение —
 * скачивание, чтобы функция не пропала совсем.
 */
import { useEffect, useState } from 'react';
import { loadTenderDocs } from '../api';
import { openProtected } from '@/api/download';
import { toast } from '@/modals/Notifications';

function docUrl(f) {
  if (f.file_url) return f.file_url;
  if (f.download_url) return f.download_url;
  if (f.filename) return '/api/files/download/' + encodeURIComponent(f.filename);
  return '';
}

export default function TenderDocsReadOnly({ tenderId, title = 'Документы ТО' }) {
  const [files, setFiles] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!tenderId) return;
    setLoading(true);
    loadTenderDocs(tenderId)
      .then(setFiles)
      .catch((e) => toast.error('Документы: ' + (e?.message || e)))
      .finally(() => setLoading(false));
  }, [tenderId]);

  /** Открыть вложение: предпросмотр, а если его нет — скачать. */
  function openDoc(f, label) {
    const preview = typeof window !== 'undefined' ? window.AsgardPreview : null;
    if (preview && typeof preview.open === 'function' && f.id) {
      preview.open({ id: f.id, original_name: label, filename: f.filename || '' });
      return;
    }
    const url = docUrl(f);
    if (!url) { toast.error('Файл недоступен'); return; }
    openProtected(url, label).catch((e) => toast.error(String(e?.message || e)));
  }

  return (
    <div className="tnd-docs-readonly" style={{ marginTop: 12 }}>
      <div className="muted fs-12" style={{ marginBottom: 6 }}>{title}</div>
      {loading ? (
        <div className="muted fs-12">⏳ Загружаем…</div>
      ) : !files.length ? (
        <div className="muted fs-12">Документов пока нет</div>
      ) : (
        <div className="col gap-4">
          {files.map((f) => {
            const label = f.original_name || f.filename || f.name || 'файл';
            return (
              <button
                key={f.id}
                type="button"
                className="m-btn ghost"
                style={{ justifyContent: 'flex-start', textAlign: 'left', fontSize: 13 }}
                title="Открыть без скачивания"
                onClick={() => openDoc(f, label)}
              >
                📄 {label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
