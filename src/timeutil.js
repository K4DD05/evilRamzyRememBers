/** Dates and times in the archive's timezone, given as minutes east of UTC. */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');

/** A real calendar date: 2026-02-31 is rejected, not rolled over to March. */
export function isDateString(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s ?? '')) return false;
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}
export const isTimeString = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s ?? '');

/** Epoch seconds of "YYYY-MM-DD" (+ "HH:MM") in the archive's timezone. */
export function toEpoch(date, time = '00:00', offsetMin = 0) {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  return Date.UTC(y, mo - 1, d, h, mi) / 1000 - offsetMin * 60;
}

/** "2026-12-12" for an epoch, in the archive's timezone. */
export function dayKey(ts, offsetMin = 0) {
  const d = new Date((ts + offsetMin * 60) * 1000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** "12 Dec 2026 14:03" */
export function formatTs(ts, offsetMin = 0) {
  const d = new Date((ts + offsetMin * 60) * 1000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export const formatClock = (ts, offsetMin = 0) => formatTs(ts, offsetMin).slice(-5);

/** [from, to) epoch seconds for a date range, both ends inclusive of their whole day unless times are given. */
export function rangeFor({ dateFrom, dateTo, timeFrom, timeTo }, offsetMin = 0) {
  const startDate = dateFrom || dateTo;
  const endDate = dateTo || dateFrom;
  if (!startDate) return { from: 0, to: 8_640_000_000_000 };
  const from = toEpoch(startDate, timeFrom || '00:00', offsetMin);
  const to = timeTo
    ? toEpoch(endDate, timeTo, offsetMin) + 60 // "to 16:00" includes 16:00
    : toEpoch(endDate, '00:00', offsetMin) + 86_400;
  return { from, to };
}

/** Minutes of the local day for an epoch, e.g. 23:59 -> 1439. */
export function minuteOfDay(ts, offsetMin = 0) {
  const d = new Date((ts + offsetMin * 60) * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}
