import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const placementUrl = 'https://yandex.ru/support/marketplace/ru/introduction/rates/placement';
const headings = ['Родительская категория', 'Категория', 'Тариф FBY', 'Тариф FBS', 'Тариф Экспресс', 'Тариф DBS'];
const fulfillment = ['FBY', 'FBS', 'EXPRESS', 'DBS'];
const limit = 16 * 1024 * 1024;
const currentFor = 12 * 60 * 60 * 1000;
const refreshingByStore = new WeakMap();
export const YANDEX_PLACEMENT_CACHE_KEY = 'yandexPublicPlacement';
const entities = { amp: '&', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—' };

function cellText(value) {
  return value.replace(/<[^>]*>/g, ' ').replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]{2,8});/gi, (raw, entity) => {
    if (entity[0] !== '#') return Object.hasOwn(entities, entity) ? entities[entity] : raw;
    const code = entity[1].toLowerCase() === 'x' ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code <= 0x10ffff && code > 0 && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : raw;
  }).replace(/\s+/g, ' ').trim();
}

export function parseYandexPlacement(html) {
  const rates = [], seen = new Map(), contradictory = new Set();
  // Accept only tables with the current published category/fulfillment columns.
  for (const [, table] of html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)) {
    const rows = table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi);
    const cells = row => Array.from(row.matchAll(/<(td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi), item => cellText(item[2]));
    const header = cells(rows.next().value?.[1] ?? '');
    if (header.length !== headings.length || header.some((value, index) => value !== headings[index])) continue;
    for (const [, row] of rows) {
      const columns = cells(row);
      if (columns.length !== headings.length) continue;
      const [groupName, categoryName, ...values] = columns;
      if (!categoryName || categoryName.length > 500 || groupName.length > 500) continue;
      values.forEach((value, index) => {
        const match = /^(\d{1,3}(?:[.,]\d{1,4})?)\s*%$/.exec(value);
        const commissionPercent = match ? Number(match[1].replace(',', '.')) : NaN;
        if (!Number.isFinite(commissionPercent) || commissionPercent > 100) return;
        const key = JSON.stringify([groupName, categoryName, fulfillment[index]]);
        if (seen.has(key)) { if(seen.get(key)!==commissionPercent)contradictory.add(key); return; }
        seen.set(key,commissionPercent);
        rates.push({ groupName, categoryName, fulfillment: fulfillment[index], commissionPercent, key });
      });
    }
  }
  return rates.filter(rate => !contradictory.has(rate.key)).map(({ key, ...rate }) => rate);
}

async function readPlacement(fetchImpl) {
    const response = await fetchImpl(placementUrl, { redirect: 'error', signal: AbortSignal.timeout(14000), headers: { accept: 'text/html', 'accept-language': 'ru' } });
    if (!response.ok || !response.headers.get('content-type')?.includes('text/html') || !response.body) {
      await response.body?.cancel();
      throw new Error('invalid placement response');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > limit) throw new Error('placement response too large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
}

export async function fetchYandexPlacement({ fetchImpl = fetch } = {}) {
  let html;
  for(let attempt=0;attempt<2;attempt++){
    try { html=await readPlacement(fetchImpl);break; } catch {
      if(attempt===1)throw new Error('未能读取 Yandex 公示费率，可打开官方费率表核对后手填。');
    }
  }
  const rates = parseYandexPlacement(html);
  if (!rates.length) throw new Error('Yandex 公示费用表格式已变化，请打开官方费率表核对。');
  return { platform: 'yandex', source: 'Yandex 官方类目上架费率', url: placementUrl, asOf: new Date().toISOString(), rates };
}

export async function getYandexPlacement(store, { legacyDirectory, fetchImpl = fetch } = {}) {
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') throw new Error('Yandex 费率缓存需要账本数据库。');
  const isFresh = value => {
    const age = Date.now() - Date.parse(value?.asOf);
    return value?.url === placementUrl && value.platform === 'yandex' && Array.isArray(value.rates) && value.rates.length > 0 && value.rates.length <= 100000 && age >= 0 && age < currentFor
      && value.rates.every(rate => typeof rate.groupName === 'string' && rate.groupName.length <= 500 && typeof rate.categoryName === 'string' && rate.categoryName.length > 0 && rate.categoryName.length <= 500 && fulfillment.includes(rate.fulfillment) && Number.isFinite(rate.commissionPercent) && rate.commissionPercent >= 0 && rate.commissionPercent <= 100);
  };
  const saved = store.get(YANDEX_PLACEMENT_CACHE_KEY);
  if (isFresh(saved)) return saved;
  if (refreshingByStore.has(store)) return refreshingByStore.get(store);
  const refreshing = (async () => {
    // Import a still-valid legacy reference file once; future reads/writes use
    // SQLite. Leave the original intact so an upgrade never removes user files.
    if (legacyDirectory && !saved) {
      let legacy;
      try { legacy = JSON.parse(await readFile(join(legacyDirectory, 'yandex-public-placement.json'), 'utf8')); }
      catch { /* Missing or invalid cache is safe to refetch. */ }
      if (isFresh(legacy)) { store.set(YANDEX_PLACEMENT_CACHE_KEY, legacy); return legacy; }
    }
    const fresh = await fetchYandexPlacement({ fetchImpl });
    store.set(YANDEX_PLACEMENT_CACHE_KEY, fresh);
    return fresh;
  })().finally(() => { refreshingByStore.delete(store); });
  refreshingByStore.set(store, refreshing);
  return refreshing;
}
