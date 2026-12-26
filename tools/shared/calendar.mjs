// 日期型字段统一编码成 UTC 零点，仅用于比较自然日，不表示截止的具体时刻。
export const DAY = 86400000;

export function beijingDay(now = Date.now()) {
  return Math.floor((now + 8 * 3600000) / DAY) * DAY;
}

export function dateStamp(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
  const ts = Date.parse(date);
  return Number.isFinite(ts) && new Date(ts).toISOString().slice(0, 10) === date ? ts : NaN;
}

// 支持文章详情的日期和带时区的 ISO 时间。无时区的校园发布时间按北京时间理解。
export function publicationDay(value) {
  const s = String(value ?? '').trim();
  if (/T.*(?:Z|[+-]\d\d:?\d\d)$/i.test(s)) return beijingDay(Date.parse(s));
  const m = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?!\d)/.exec(s);
  return m ? dateStamp([m[1], m[2].padStart(2, '0'), m[3].padStart(2, '0')].join('-')) : NaN;
}
