'use strict';

/**
 * Серверный геокодер: Яндекс HTTP Geocoder, запасной путь — Nominatim.
 * Ключ геокодера в браузер не отдаём.
 */

function geocoderKey() {
  return String(process.env.YANDEX_GEOCODER_API_KEY || '').trim();
}

function timeoutSignal(ms) {
  return (typeof AbortSignal !== 'undefined' && AbortSignal.timeout)
    ? AbortSignal.timeout(ms)
    : undefined;
}

function parseYandexMember(member) {
  const obj = member && member.GeoObject;
  if (!obj || !obj.Point || !obj.Point.pos) return null;
  const parts = String(obj.Point.pos).trim().split(/\s+/);
  const lng = parseFloat(parts[0]);
  const lat = parseFloat(parts[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat === 0 && lng === 0) return null;

  const meta = (obj.metaDataProperty && obj.metaDataProperty.GeocoderMetaData) || {};
  const displayName = meta.text || obj.name || '';
  const precision = meta.precision || 'other';
  const kind = meta.kind || '';
  const highConfidence = ['exact', 'number'].includes(precision)
    || ['house', 'street', 'metro', 'district', 'locality', 'area'].includes(kind);

  const components = (meta.Address && Array.isArray(meta.Address.Components))
    ? meta.Address.Components
    : [];
  const regionComp = [...components].reverse().find((c) =>
    c && ['province', 'area', 'region', 'locality'].includes(c.kind)
  );
  const region = (regionComp && regionComp.name) || '';

  return {
    found: true,
    lat,
    lng,
    displayName,
    region,
    precision: highConfidence ? 'exact' : (precision || 'other'),
    highConfidence,
    source: 'yandex',
  };
}

async function yandexGeocode(query) {
  const key = geocoderKey();
  if (!key || !query) return null;
  const url = 'https://geocode-maps.yandex.ru/1.x/'
    + '?apikey=' + encodeURIComponent(key)
    + '&geocode=' + encodeURIComponent(query)
    + '&format=json&lang=ru_RU&results=1';
  const resp = await fetch(url, { signal: timeoutSignal(7000) });
  if (!resp.ok) {
    const err = new Error('Yandex geocoder HTTP ' + resp.status);
    err.status = resp.status;
    throw err;
  }
  const data = await resp.json();
  const members = data
    && data.response
    && data.response.GeoObjectCollection
    && data.response.GeoObjectCollection.featureMember;
  if (!Array.isArray(members) || !members.length) return { found: false, source: 'yandex' };
  return parseYandexMember(members[0]) || { found: false, source: 'yandex' };
}

async function nominatimGeocode(query) {
  const url = 'https://nominatim.openstreetmap.org/search?format=json&q='
    + encodeURIComponent(query) + '&limit=1&accept-language=ru';
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'AsgardCRM/1.0 (crm@asgard-service.com)' },
    signal: timeoutSignal(5000),
  });
  const data = await resp.json();
  if (!Array.isArray(data) || !data.length) return { found: false, source: 'nominatim' };
  const lat = parseFloat(data[0].lat);
  const lng = parseFloat(data[0].lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
    return { found: false, source: 'nominatim' };
  }
  const displayName = data[0].display_name || '';
  const placeClass = data[0].class || '';
  const placeType = data[0].type || '';
  const importance = parseFloat(data[0].importance || 0);
  const highConfidence = importance > 0.5
    || ['building', 'place', 'amenity'].includes(placeClass)
    || ['house', 'residential', 'city', 'town', 'village'].includes(placeType);
  const parts = displayName.split(', ');
  const region = parts.length >= 3 ? parts[parts.length - 2] : (parts[1] || '');
  return {
    found: true,
    lat,
    lng,
    displayName,
    region,
    precision: highConfidence ? 'exact' : 'other',
    highConfidence,
    source: 'nominatim',
  };
}

async function nominatimReverse(lat, lng) {
  const url = 'https://nominatim.openstreetmap.org/reverse?format=json&lat='
    + encodeURIComponent(lat) + '&lon=' + encodeURIComponent(lng) + '&accept-language=ru';
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'AsgardCRM/1.0 (crm@asgard-service.com)' },
    signal: timeoutSignal(5000),
  });
  const data = await resp.json();
  const addr = (data && data.address) || {};
  return {
    found: Boolean(data && (data.display_name || addr.state || addr.city)),
    lat: Number(lat),
    lng: Number(lng),
    displayName: (data && data.display_name) || '',
    region: addr.state || addr.region || addr.city || '',
    source: 'nominatim',
  };
}

async function geocodeAddress(query) {
  const q = String(query || '').trim();
  if (!q) return { found: false };
  if (geocoderKey()) {
    try {
      const y = await yandexGeocode(q);
      if (y) return y;
    } catch (_) { /* ключ/сеть — ниже запасной Nominatim */ }
  }
  try {
    return await nominatimGeocode(q);
  } catch (err) {
    return { found: false, error: 'Geocoding service unavailable', detail: err.message };
  }
}

async function reverseGeocode(lat, lng) {
  const a = Number(lat);
  const b = Number(lng);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return { found: false };
  if (geocoderKey()) {
    try {
      const y = await yandexGeocode(b + ',' + a);
      if (y && y.found) return y;
      if (y && y.found === false) return y;
    } catch (_) { /* запасной Nominatim */ }
  }
  try {
    return await nominatimReverse(a, b);
  } catch (err) {
    return { found: false, error: 'Geocoding service unavailable', detail: err.message };
  }
}

module.exports = {
  geocoderKey,
  yandexGeocode,
  geocodeAddress,
  reverseGeocode,
};
