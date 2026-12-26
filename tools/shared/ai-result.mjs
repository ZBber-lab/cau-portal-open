// 批量加工与 DSH 按需加工共用同一校验。此模块不读取凭据或调用模型。
import { DAY, dateStamp, publicationDay } from './calendar.mjs';

export const CATEGORIES = ['通知', '新闻', '讲座', '竞赛', '评奖', '选课', '学术', '其他'];
export const IMPORTANCE = ['低', '中', '高'];

// 只比较原文摘录中的日期，避免另一段不相关的日期替模型的错误结果背书。
// 同月区间如“12月20日至31日”按终点判断。原文有年份时必须严格匹配。
function matchesDate(text, target, pub) {
  const pubYear = new Date(pub).getUTCFullYear();
  const targetYear = new Date(target).getUTCFullYear();
  const dates = /(?<!\d)(?:(\d{4})[年./-])?(\d{1,2})[月./-](\d{1,2})(?!\d)日?(?:[至到—~～-]+(\d{1,2})日)?/gu;
  let explicit = false;
  for (const [, y, m, d, end] of text.matchAll(dates)) {
    explicit = true;
    const stamp = (year, day) => dateStamp([year, m.padStart(2, '0'), day.padStart(2, '0')].join('-'));
    // 允许模型给出跨年日期（12 月通知写“1 月 6 日”），但不能把尚未到来的日期推迟一年。
    if (!y && targetYear !== pubYear && !(targetYear === pubYear + 1 && stamp(pubYear, end || d) < pub)) continue;
    if (end && (+end < +d || !Number.isFinite(stamp(y || targetYear, d)))) continue;
    if (stamp(y || targetYear, end || d) === target) return true;
  }
  if (explicit || !Number.isFinite(pub)) return false;
  // 只接受可从发布日期确定日期的相对表述，不能单凭“证据在正文中”放行。
  const week = /下(?:周|星期)([一二三四五六日天])/.exec(text);
  if (week) {
    const weekday = (new Date(pub).getUTCDay() + 6) % 7;
    const next = '一二三四五六日'.indexOf(week[1].replace('天', '日'));
    return pub + (7 - weekday + next) * DAY === target;
  }
  const span = /(?<![\d一二两三四五六七八九十])(\d{1,3}|[一二两三四五六七八九十])个?(周|天|日)内/.exec(text);
  if (span) {
    const n = Number(span[1]) || '一二三四五六七八九十'.indexOf(span[1].replace('两', '二')) + 1;
    return n > 0 && pub + n * (span[2] === '周' ? 7 : 1) * DAY === target;
  }
  return false;
}

function normalizeDeadline(d, article) {
  if (typeof d?.date !== 'string' || typeof d.evidence !== 'string') return null;
  const date = d.date.trim();
  const target = dateStamp(date);
  const pub = publicationDay(article.time);
  if (!Number.isFinite(target) || target < pub - DAY) return null;
  const evidence = d.evidence.trim();
  const quote = evidence.replace(/\s+/g, '');
  if (quote.length < 3 || quote.length > 80) return null;
  const body = String(article.body ?? '').replace(/\s+/g, '');
  // 不能让截短的“1月1日”命中“11月1日”，也不能截去与目标冲突的年份。
  for (let at = body.indexOf(quote); at >= 0; at = body.indexOf(quote, at + 1)) {
    if (/^\d/.test(quote) && /\d/.test(body[at - 1] || '')) continue;
    if (/\d$/.test(quote) && /\d/.test(body[at + quote.length] || '')) continue;
    const prefix = /^\d{1,2}[月./-]/.test(quote) ? body.slice(Math.max(0, at - 5), at).match(/\d{4}[年./-]$/)?.[0] : '';
    if (matchesDate((prefix || '') + quote, target, pub)) {
      return { item: typeof d.item === 'string' ? d.item.trim().slice(0, 40) : '', date, evidence };
    }
  }
  return null;
}

export function validateAiResult(raw, article) {
  const out = { summary: '', category: '其他', importance: '低', deadline: null };
  if (typeof raw?.summary === 'string') out.summary = raw.summary.replace(/\s+/g, ' ').trim().slice(0, 60);
  if (CATEGORIES.includes(raw?.category)) out.category = raw.category;
  if (IMPORTANCE.includes(raw?.importance)) out.importance = raw.importance;
  const d = raw?.deadline;
  if (d && typeof d === 'object' && typeof d.date === 'string') {
    const main = normalizeDeadline(d, article);
    if (main) out.deadline = main;
    else out.deadline_note = 'deadline 未通过校验（格式/时间/证据不符），已忽略';
  }
  // 附项（2026-10-20 用户反馈）：一份通知常有多条截止，主项之外的节点保留下来，**只用于文章页展示**，
  // 不进 summary.deadlines（待办仍是一条，不把列表撑长）。
  const extras = [];
  const seen = new Set(out.deadline ? [out.deadline.date] : []);
  const rawExtras = Array.isArray(raw?.deadlines_extra) ? raw.deadlines_extra.slice(0, 3) : [];
  for (const e of rawExtras) {
    const n = normalizeDeadline(e, article);
    if (!n || seen.has(n.date)) continue;
    seen.add(n.date);
    extras.push(n);
  }
  if (extras.length) {
    extras.sort((a, b) => a.date.localeCompare(b.date));
    out.deadlines_extra = extras;
  }
  return out;
}
