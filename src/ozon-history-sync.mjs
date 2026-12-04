const DAY = 86_400_000;
const STATE = 'ozonOrderHistoryState';
const daysBefore = (date, days) => new Date(Date.parse(date + 'T12:00:00Z') - days * DAY).toISOString().slice(0, 10);

// Revisit the rolling 30-day discovery window one date at a time. Every
// sixth pass also revisits a date containing older, still-open postings.
export function ozonHistoryRange(store, time) {
  const state = store.get(STATE, {});
  if (Date.parse(state.nextRunAt) > time) return null;
  const today = new Date(time).toLocaleDateString('sv-SE', { timeZone:'Europe/Moscow' });
  const newest = daysBefore(today, 3), boundary = daysBefore(today, 29);
  if ((state.passes || 0) % 6 === 5) {
    const first = daysBefore(today, 365);
    const query = store.db.prepare(`SELECT order_date FROM order_meta WHERE mode='live' AND order_date>=? AND order_date<?
      AND order_date>? AND lower(coalesce(json_extract(value,'$.status'),'')) NOT IN ('delivered','cancelled','canceled','returned','rejected') ORDER BY order_date LIMIT 1`);
    const older = query.get(first, boundary, state.olderCursor || '') || query.get(first, boundary, '');
    if (older) return { from:older.order_date, to:older.order_date };
  }
  const next = state.wideCursor ? daysBefore(state.wideCursor, 1) : newest;
  const date = next < boundary || next > newest ? newest : next;
  return { from:date, to:date };
}

export function recordOzonHistory(store, { from, at, success, changedCount = 0, error = null, retryAt }) {
  const state = store.get(STATE, {});
  const time = Date.parse(at), today = new Date(time).toLocaleDateString('sv-SE', {timeZone:'Europe/Moscow'});
  if (success) {
    if (from < daysBefore(today, 29)) state.olderCursor = from;
    else state.wideCursor = from;
    state.passes = (state.passes || 0) + 1;
    state.lastSuccessAt = at;
  }
  Object.assign(state, { from, at, changedCount, error,
    nextRunAt:new Date(Math.max(time + (success ? 2 : 5) * 60_000, Date.parse(retryAt) || 0)).toISOString() });
  store.set(STATE, state);
}
