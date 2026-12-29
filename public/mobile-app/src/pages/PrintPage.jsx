import { useRef, useState } from 'react';
import { Camera, FolderOpen, ImagePlus, Printer } from 'lucide-react';
import { toast } from 'sonner';
import { PageShell } from '@/components/layout/PageShell';
import { PrintConfirmSheet } from '@/components/shared/PrintConfirmSheet';
import { useHaptic } from '@/hooks/useHaptic';
import { printLocalFile, printerTitle } from '@/lib/printFile';

const FILE_ACCEPT = [
  'image/*',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.txt', '.csv', '.rtf', '.odt', '.ods',
  '.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.gif', '.bmp', '.tif', '.tiff',
].join(',');

/**
 * Печать файла с телефона: галерея, камера или любой поддерживаемый файл.
 * После выбора открывается лист с принтером, затем файл уходит на сервер.
 */
export default function PrintPage() {
  const haptic = useHaptic();
  const galleryRef = useRef(null);
  const cameraRef = useRef(null);
  const fileRef = useRef(null);
  const [file, setFile] = useState(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const pick = (f) => {
    if (!f) return;
    haptic.light();
    setFile(f);
    setConfirmOpen(true);
  };

  const onInput = (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    pick(f);
  };

  const send = async (printer, printerInfo) => {
    if (!file || busy) return;
    setBusy(true);
    try {
      await printLocalFile(file, {
        fileName: file.name,
        title: file.name,
        printer,
      });
      haptic.success();
      toast.success(`Отправлено на ${printerTitle(printerInfo) || printer || 'принтер'}`);
      setConfirmOpen(false);
      setFile(null);
    } catch (err) {
      haptic.error();
      toast.error(err?.message || 'Не удалось отправить на печать');
    } finally {
      setBusy(false);
    }
  };

  const Action = ({ icon: Icon, label, hint, onClick }) => (
    <button
      type="button"
      onClick={onClick}
      className="spring-tap"
      style={{
        display: 'flex', alignItems: 'center', gap: 12, width: '100%',
        padding: '14px 14px', borderRadius: 16, textAlign: 'left',
        background: 'var(--bg-surface)', border: '0.5px solid var(--border-norse)',
        color: 'var(--text-primary)',
      }}
    >
      <span
        style={{
          width: 42, height: 42, borderRadius: 12, display: 'flex',
          alignItems: 'center', justifyContent: 'center',
          background: 'color-mix(in srgb, var(--gold) 14%, var(--bg-elevated))',
          color: 'var(--gold)', flexShrink: 0,
        }}
      >
        <Icon size={20} />
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: 'block', fontSize: 15, fontWeight: 600 }}>{label}</span>
        <span style={{ display: 'block', fontSize: 12, color: 'var(--text-tertiary)', marginTop: 2 }}>{hint}</span>
      </span>
    </button>
  );

  return (
    <PageShell title="Печать">
      <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 14, lineHeight: 1.4 }}>
        Выберите фото или файл с телефона. Перед отправкой покажем, на какой принтер уйдёт печать.
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <Action
          icon={ImagePlus}
          label="Из галереи"
          hint="Фото JPEG, PNG, HEIC"
          onClick={() => galleryRef.current?.click()}
        />
        <Action
          icon={Camera}
          label="Снять фото"
          hint="Камера телефона"
          onClick={() => cameraRef.current?.click()}
        />
        <Action
          icon={FolderOpen}
          label="Файл"
          hint="PDF, Word, Excel, картинка"
          onClick={() => fileRef.current?.click()}
        />
      </div>

      {file && !confirmOpen && (
        <div
          style={{
            marginTop: 16, padding: '12px 14px', borderRadius: 12,
            background: 'var(--bg-elevated)', border: '0.5px solid var(--border-norse)',
            display: 'flex', alignItems: 'center', gap: 8,
          }}
        >
          <Printer size={16} style={{ color: 'var(--gold)' }} />
          <span style={{ fontSize: 13, color: 'var(--text-primary)', wordBreak: 'break-word' }}>{file.name}</span>
        </div>
      )}

      <input ref={galleryRef} type="file" accept="image/*" className="hidden" onChange={onInput} />
      <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={onInput} />
      <input ref={fileRef} type="file" accept={FILE_ACCEPT} className="hidden" onChange={onInput} />

      <PrintConfirmSheet
        open={confirmOpen}
        onClose={() => { if (!busy) { setConfirmOpen(false); } }}
        fileName={file?.name || 'файл'}
        busy={busy}
        onConfirm={send}
      />
    </PageShell>
  );
}
