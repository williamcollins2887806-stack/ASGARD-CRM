/**
 * Загрузка фото лица рабочим.
 *
 * Баннер стоит там же, где согласие: на главной и на «Смене».
 * Пока фото нет, согласие подписать нельзя — сначала нужен снимок.
 * В профиле тот же блок показывает уже сохранённое фото и даёт заменить его.
 */

import { useEffect, useRef, useState } from 'react';
import { Camera, ImagePlus } from 'lucide-react';
import { Card, KeyButton } from '@/components/field/ui';

function fieldToken() {
  return localStorage.getItem('field_token');
}

export async function uploadFacePhoto(file) {
  const fd = new FormData();
  fd.append('file', file, file.name || 'face.jpg');
  const res = await fetch('/api/attendance/photo/me', {
    method: 'POST',
    headers: fieldToken() ? { Authorization: `Bearer ${fieldToken()}` } : {},
    body: fd,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error((data && (data.hint || data.error || data.message)) || ('HTTP ' + res.status));
    err.status = res.status;
    err.body = data;
    throw err;
  }
  return data;
}

export async function fetchFacePhoto() {
  const res = await fetch('/api/attendance/photo/me', {
    headers: fieldToken() ? { Authorization: `Bearer ${fieldToken()}` } : {},
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error((data && (data.error || data.message)) || ('HTTP ' + res.status));
    err.status = res.status;
    throw err;
  }
  return data;
}

export default function FacePhotoUpload({
  mode = 'banner',
  photoUrl = null,
  onSaved,
}) {
  const cameraRef = useRef(null);
  const fileRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [preview, setPreview] = useState(photoUrl);

  useEffect(() => {
    setPreview(photoUrl);
  }, [photoUrl]);

  const pick = (ref) => {
    setError(null);
    ref.current?.click();
  };

  const onFile = async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      setError('Фото больше 10 МБ');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = await uploadFacePhoto(file);
      if (saved && saved.photo_url) setPreview(saved.photo_url + '?t=' + Date.now());
      if (onSaved) await onSaved(saved);
    } catch (e) {
      setError(e.message || 'Не удалось загрузить фото');
    } finally {
      setBusy(false);
    }
  };

  const title = mode === 'profile' ? 'Фото для отметки' : 'Загрузите фото лица';
  const text = mode === 'profile'
    ? 'Это фото планшет сверяет с лицом на смене. Снимите анфас, без головного убора.'
    : 'Без фото нельзя подписать согласие и отмечаться по лицу. Снимите себя анфас.';

  return (
    <Card variant="raised" tone="accent" className="p-4">
      <div className="flex items-start gap-3">
        {preview ? (
          <img
            src={preview}
            alt="Фото для отметки"
            width="56"
            height="70"
            style={{
              width: 56,
              height: 70,
              objectFit: 'cover',
              borderRadius: 12,
              background: 'var(--bg-elevated)',
            }}
          />
        ) : (
          <div
            aria-hidden="true"
            style={{
              width: 56,
              height: 70,
              borderRadius: 12,
              background: 'var(--bg-elevated)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--text-tertiary)',
            }}
          >
            <Camera size={22} strokeWidth={2} />
          </div>
        )}
        <div style={{ flex: 1, minWidth: 0 }}>
          <p className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>{title}</p>
          <p className="text-xs mt-1" style={{ color: 'var(--text-secondary)' }}>{text}</p>
        </div>
      </div>

      <div className="flex gap-2 mt-3">
        <KeyButton tone="accent" size="sm" block disabled={busy} onClick={() => pick(cameraRef)} icon={Camera}>
          {busy ? 'Готовим фото…' : 'Сфотографировать'}
        </KeyButton>
        <KeyButton tone="neutral" size="sm" block disabled={busy} onClick={() => pick(fileRef)} icon={ImagePlus}>
          Из галереи
        </KeyButton>
      </div>

      {error && (
        <p className="text-xs mt-2" style={{ color: 'var(--danger-ink)' }}>{error}</p>
      )}

      <input
        ref={cameraRef}
        type="file"
        accept="image/*"
        capture="user"
        hidden
        onChange={onFile}
      />
      <input
        ref={fileRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/*"
        hidden
        onChange={onFile}
      />
    </Card>
  );
}
