#!/usr/bin/env node
// 农大门户 爬虫编排器（阶段0 原型）
// 用法：
//   node tools/scraper/crawl.mjs --site clst --column 31131 --pages 2 --articles 5
//   node tools/scraper/crawl.mjs --site clst                # 全部栏目
// 参数：--site <id> --column <id> --pages <n> --articles <n> --delay <ms> --data-dir <path>
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { fetchText, createListFetcher, sleep, absUrl } from './fetch.mjs';
import { parseListPage, parseDataproxy } from './parse-list.mjs';
import { parseArticle } from './parse-article.mjs';
import { parseNewsListPage, parseNewsArticle } from './parse-news.mjs';
import { parseSudyList, parseSudyArticle } from './parse-sudy.mjs';
import { pruneData } from './prune.mjs';
import { beijingDay, dateStamp, publicationDay } from '../shared/calendar.mjs';
import { feedUrl } from '../shared/feed-url.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : def;
};
const sha1 = (s) => createHash('sha1').update(s).digest('hex');
const now = () => new Date().toISOString();

/** 博达 dataproxy 分页 URL（probe.mjs 复用，故导出） */
export const dataproxyUrl = (base, page, colId, unitid, webid, webname) =>
  `${base}/module/web/jpage/dataproxy.jsp?page=${page}&appid=1&webid=${webid}&path=/&columnid=${colId}&unitid=${unitid}&webname=${encodeURIComponent(webname)}&permissiontype=0`;

/** 读已有 feed 条目（不存在则空） */
const loadPrevItems = (feedPath) => {
  try {
    if (existsSync(feedPath)) return JSON.parse(readFileSync(feedPath, 'utf8')).items || [];
  } catch {}
  return [];
};

/**
 * 增量合并：本次爬到的条目覆盖历史同 URL 条目；爬取窗口之外的历史条目保留（不丢数据）；
 * first_seen 只在条目首次出现时写入，后续运行不再洗掉。
 */
function mergeFeedItems(crawled, prev, runTs) {
  const prevByUrl = new Map(prev.map((x) => [x.url, x]));
  const crawledSet = new Set(crawled.map((x) => x.url));
  const merged = [];
  let newCount = 0;
  for (const it of crawled) {
    const p = prevByUrl.get(it.url);
    if (!p) newCount++;
    merged.push({
      url: it.url,
      title: it.title ?? p?.title ?? null,
      date: it.date ?? p?.date ?? null,
      first_seen: p?.first_seen ?? runTs,
      article: it.article ?? p?.article ?? null,
    });
  }
  for (const p of prev) if (!crawledSet.has(p.url)) merged.push(p);
  merged.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  return { items: merged, newCount };
}

/** URL 归一化为 /path 形式（feed 存相对路径、文章存绝对 URL，需互查） */
const pathForm = (u) => {
  let s = String(u ?? '');
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) {
    try { s = new URL(s).pathname; } catch { /* 保持原样 */ }
  }
  if (!s.startsWith('/')) s = '/' + s;
  return s;
};

/** 全库聚合索引 data/index.json（面板/MCP 的入口） */
export function writeIndex(dataDir, today = beijingDay()) {
  const feedsDir = `${dataDir}/feed`;
  const sites = new Map();
  let totalItems = 0;
  if (existsSync(feedsDir)) {
    for (const f of readdirSync(feedsDir)) {
      if (!f.endsWith('.json')) continue;
      let j;
      try { j = JSON.parse(readFileSync(`${feedsDir}/${f}`, 'utf8')); } catch { continue; }
      const n = (j.items || []).length;
      totalItems += n;
      const s = sites.get(j.site) ?? { id: j.site, name: j.site_name ?? j.site, columns: [] };
      s.columns.push({
        key: j.column_key,
        name: j.column_name,
        items: n,
        latest_date: (j.items || [])[0]?.date ?? null,
        fetched_at: j.fetched_at ?? null,
      });
      sites.set(j.site, s);
    }
  }
  const artsDir = `${dataDir}/articles`;
  let stored = 0;
  let withAi = 0;
  let imageOnly = 0;
  let attachmentOnly = 0;
  let upcoming = 0;
  if (existsSync(artsDir)) {
    for (const f of readdirSync(artsDir)) {
      if (!f.endsWith('.json')) continue;
      let a;
      try { a = JSON.parse(readFileSync(`${artsDir}/${f}`, 'utf8')); } catch { continue; }
      stored++;
      if (a.is_image_only) imageOnly++;
      if (a.is_attachment_only) attachmentOnly++;
      if (a.ai) {
        withAi++;
        const d = a.ai.deadline?.date;
        if (dateStamp(d) >= today) upcoming++;
      }
    }
  }
  const index = {
    version: 1,
    last_updated: new Date().toISOString(),
    stats: {
      total_items: totalItems,
      articles_stored: stored,
      articles_with_ai: withAi,
      upcoming_deadlines: upcoming,
      image_only_articles: imageOnly,
      attachment_only_articles: attachmentOnly,
    },
    sites: [...sites.values()].map((s) => ({ ...s, columns: s.columns.sort((a, b) => a.name.localeCompare(b.name)) })),
  };
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(`${dataDir}/index.json`, JSON.stringify(index, null, 2));
}

/**
 * 面板聚合摘要 data/summary.json（面板 L0/搜索的入口，一次读一个小文件）：
 *   - deadlines：全部未过期截止事项（按日期升序）
 *   - important：AI 标记重要（高/中）且近 7 天的新条目（按发布时间降序；时间无法解析的重要条目保留）
 *   - ai_map：article_id → AI 元数据映射（供列表行/搜索显示摘要徽章，免逐篇读文章文件）
 */
export function writeSummary(dataDir, today = beijingDay()) {
  const feedsDir = `${dataDir}/feed`;
  const artsDir = `${dataDir}/articles`;
  // feed 条目 URL（相对路径归一）→ 站点/栏目上下文；另建 basename 索引兜底
  // （校新闻网列表存裸 hash 文件名，文章存 /<栏目>/<hash>.htm 完整路径）
  const urlCtx = new Map();
  const baseCtx = new Map();
  if (existsSync(feedsDir)) {
    for (const f of readdirSync(feedsDir)) {
      if (!f.endsWith('.json')) continue;
      let j;
      try { j = JSON.parse(readFileSync(`${feedsDir}/${f}`, 'utf8')); } catch { continue; }
      for (const it of j.items ?? []) {
        if (!it.url) continue;
        const k = pathForm(feedUrl(j, it.url));
        const ctx = {
          site: j.site ?? '',
          site_name: j.site_name ?? j.site ?? '',
          column_key: j.column_key ?? '',
          column_name: j.column_name ?? '',
        };
        if (!urlCtx.has(k)) urlCtx.set(k, ctx);
        const b = k.split('/').pop();
        if (b && !baseCtx.has(b)) baseCtx.set(b, ctx);
      }
    }
  }
  const deadlines = [];
  const important = [];
  const aiMap = {};
  const WEEK = 7 * 86400000;
  /** 临期豁免窗口（见下方 dueSoon）：截止日期在这天内、尚未过期 → 即使发布超 7 天也留在要闻 */
  const DUE_SOON = 14 * 86400000;
  if (existsSync(artsDir)) {
    for (const f of readdirSync(artsDir)) {
      if (!f.endsWith('.json')) continue;
      const id = f.slice(0, -5);
      let a;
      try { a = JSON.parse(readFileSync(`${artsDir}/${f}`, 'utf8')); } catch { continue; }
      if (!a.ai) continue;
      const { summary, category, importance, deadline } = a.ai;
      aiMap[id] = {
        summary: summary ?? '',
        category: category ?? '其他',
        importance: importance ?? '低',
        deadline: deadline ?? null,
        deadline_note: a.ai.deadline_note ?? null,
      };
      const aPath = pathForm(a.url);
      const ctx = urlCtx.get(aPath) ?? baseCtx.get(aPath.split('/').pop() ?? '') ?? {};
      const dlTs = dateStamp(deadline?.date);
      if (dlTs >= today) {
        deadlines.push({
          item: deadline.item ?? '',
          date: deadline.date,
          evidence: deadline.evidence ?? '',
          title: a.title ?? '',
          article_id: id,
          url: a.url ?? '',
          time: a.time ?? null,
          source: a.source ?? ctx.site_name ?? '',
          column: ctx.column_name ?? '',
        });
      }
      const t = Date.parse(String(a.time ?? ''));
      const isImportant = importance === '高' || importance === '中';
      const recent = Number.isFinite(t) ? today - t <= WEEK : true;
      // 临期豁免（2026-09-22）：高/中重要 **且截止日期还没过**（14 天内）的条目，
      // 不因「发布超 7 天」退出要闻 —— 否则「还来得及办」的重要通知会在截止前反而消失
      // （实测：四六级报名通知 09-14 发布、09-28 截止，09-22 就掉出了要闻）。
      const dueSoon = Number.isFinite(dlTs) && dlTs >= today && dlTs - today <= DUE_SOON;
      if (isImportant && (recent || dueSoon)) {
        important.push({
          title: a.title ?? '',
          article_id: id,
          url: a.url ?? '',
          time: a.time ?? null,
          source: a.source ?? ctx.site_name ?? '',
          column: ctx.column_name ?? '',
          summary: summary ?? '',
          category: category ?? '其他',
          importance,
          deadline: deadline ?? null,
          due_soon: dueSoon,
        });
      }
    }
  }
  deadlines.sort((x, y) => x.date.localeCompare(y.date));
  important.sort((x, y) => String(y.time ?? '').localeCompare(String(x.time ?? '')));
  // 门户同步新鲜度（2026-09-22 加）：统一门户数据由**本机**定时同步（Actions 抓不到它），
  // 断档时 index.json 的 last_updated 照旧在走，所以必须单独把这一路的 fetched_at 报出来。
  let portal = null;
  try {
    const pFeed = `${dataDir}/feed/portal__notices.json`;
    if (existsSync(pFeed)) {
      const pj = JSON.parse(readFileSync(pFeed, 'utf8'));
      portal = { fetched_at: pj.fetched_at ?? null, items: (pj.items ?? []).length };
    }
  } catch {
    /* 读不到就当没有（面板会显示「—」） */
  }
  const summary = {
    version: 1,
    last_updated: now(),
    deadlines,
    important,
    ai_map: aiMap,
    portal,
  };
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(`${dataDir}/summary.json`, JSON.stringify(summary, null, 2));
}

// 跨午夜时，两份统计仍用同一个自然日。
export function writeAggregates(dataDir) {
  const today = beijingDay();
  writeIndex(dataDir, today);
  writeSummary(dataDir, today);
}

/** 校新闻网栏目爬取（自研 CMS：index.htm/indexN.htm 翻页 + hash 链接文章） */
async function crawlNewsColumn(site, column, opts) {
  const base = site.baseUrl.replace(/\/+$/, '');
  const out = { site: site.id, column: column.key, items: 0, articles: 0, errors: [], warns: [] };

  // 1) 列表页翻页：index.htm, index1.htm ... index(N-1).htm
  const all = new Map();
  const pages = Math.max(1, Number(opts.pages));
  for (let p = 0; p < pages; p++) {
    const pageUrl = `${base}/${column.path}/${p === 0 ? 'index.htm' : `index${p}.htm`}`;
    if (p > 0) await sleep(opts.delay);
    const r = await opts.fetchList(pageUrl, { referer: `${base}/${column.path}/index.htm` });
    if (!r.ok) {
      if (p === 0) { out.errors.push(`列表页失败: ${r.status ?? r.error}`); return out; }
      out.errors.push(`翻页 ${p} 失败: ${r.status ?? r.error}`);
      break;
    }
    const its = parseNewsListPage(r.text);
    if (!its.length) {
      const blocked = blockedReason(r.text);
      if (blocked || p === 0) out.errors.push(blocked || '首页未识别到新闻条目');
      break;
    }
    for (const it of its) if (it.url) all.set(it.url, it);
  }
  out.items = all.size;
  if (!out.items) return out;

  // 2) 详情抓取（最新前 N 条，已缓存跳过）
  const items = [...all.values()];
  const articlesDir = `${opts.dataDir}/articles`;
  const feedPath = `${opts.dataDir}/feed/${site.id}__${column.key}.json`;
  mkdirSync(`${opts.dataDir}/feed`, { recursive: true });
  mkdirSync(articlesDir, { recursive: true });
  const prevItems = loadPrevItems(feedPath);
  const prevByUrl = new Map(prevItems.map((x) => [x.url, x]));
  const runTs = now();
  for (const it of items) {
    const hash = sha1(`news:${column.path}:${it.url}`);
    const artFile = `${hash}.json`;
    const artPath = `${articlesDir}/${artFile}`;
    let hasArticle = existsSync(artPath);
    if (!hasArticle && Number(opts.articles) > 0 && out.articles < Number(opts.articles)) {
      await sleep(opts.delay);
      const abs = `${base}/${column.path}/${it.url}`;
      const r = await fetchText(abs, { referer: `${base}/${column.path}/index.htm` });
      if (r.ok) {
        const a = parseNewsArticle(r.text, abs);
        if (!a.title) out.errors.push(`无标题: ${it.url}`);
        else if (!a.body) out.warns.push(`正文为空(站点空文): ${it.url}`);
        writeFileSync(artPath, JSON.stringify({ ...a, fetched_at: now(), ai: null }, null, 2));
        hasArticle = true;
        out.articles++;
      } else {
        out.errors.push(`详情失败: ${it.url} (${r.status ?? r.error})`);
      }
    }
    it.article = hasArticle ? artFile : prevByUrl.get(it.url)?.article ?? null;
  }
  const merged = mergeFeedItems(items, prevItems, runTs);
  // 沿用裸文件名作去重键。只在列表成功时用已存详情补缺，不重抓、不改文章。
  let datesChanged = false;
  for (const row of merged.items) {
    if ((row.title && row.date) || !/^[0-9a-f]{40}\.json$/.test(row.article)) continue;
    try {
      const article = JSON.parse(readFileSync(`${articlesDir}/${row.article}`, 'utf8'));
      const stamp = publicationDay(article.time);
      if (!row.date && Number.isFinite(stamp)) {
        row.date = new Date(stamp).toISOString().slice(0, 10);
        datesChanged = true;
      }
      if (!row.title && article.title) row.title = article.title;
    } catch {
      out.warns.push('新闻详情缺失或格式错误，保留原列表项');
    }
  }
  if (datesChanged) merged.items.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  out.new_items = merged.newCount;
  const feed = {
    site: site.id,
    site_name: site.name,
    column_key: column.key,
    column_name: column.name,
    column_path: column.path,
    fetched_at: runTs,
    items: merged.items,
  };
  writeFileSync(feedPath, JSON.stringify(feed, null, 2));
  return out;
}

/**
 * 判断页面是不是「拦截页」，返回原因或 null。必须识别：否则会把拦截页（登录页/无权页）
 * 当成正文写进 data/。实测苏迪站两类拦截都用同一个标题「提示信息」：
 *   ① 按来源 IP：您当前ip并非校内地址，该信息仅允许校内地址访问
 *   ② 按登录：标题「提示信息」+ 用户名/密码/验证码表单（userLogin）
 */
function blockedReason(html) {
  const h = String(html || '');
  const t = h.replace(/\s+/g, '');
  if (/仅允许校内|校内地址访问|非校内|仅限校内/.test(t)) return '仅限校内 IP';
  if (/您没有权限|无权访问|访问被拒绝/.test(t)) return '无权限';
  if (/访问地址无效|找不到对应的栏目/.test(t)) return '栏目不存在';
  const ttl = ((h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/\s+/g, '');
  if (ttl === '提示信息' || ttl === '提示') return /用户名/.test(t) && /密码/.test(t) ? '需要登录' : '被拦截（提示信息页）';
  if (/<input[^>]+type=["']?password/i.test(h)) return '需要登录';
  return null;
}

/**
 * 苏迪 CMS（南京苏迪）栏目爬取：列表 /<栏目号>/list.htm（+ listN.htm 翻页），详情 /<年>/<月日>/c<a>/page.htm。
 * 实测该站按「栏目 + 文章」分别设权限：整栏或单篇都可能返回拦截页 —— 所以单条失败只记警告、
 * 不写文章文件（该条目仍进 feed，只有标题+链接，面板会显示「正文未抓取」，与门户条目同款处理）。
 */
async function crawlSudyColumn(site, column, opts) {
  const base = site.baseUrl.replace(/\/+$/, '');
  const out = { site: site.id, column: column.key, items: 0, articles: 0, errors: [], warns: [] };
  const all = new Map();
  const pages = Math.max(1, Number(opts.pages));
  let maxPage = 1;
  for (let p = 1; p <= pages; p++) {
    const pageUrl = p === 1 ? `${base}/${column.id}/list.htm` : `${base}/${column.id}/list${p}.htm`;
    if (p > 1) await sleep(opts.delay);
    const r = await opts.fetchList(pageUrl, { referer: `${base}/` });
    if (!r.ok) {
      out.errors.push(`列表页 ${p} 失败: ${r.status ?? r.error}`);
      break;
    }
    const br = blockedReason(r.text);
    if (br) {
      out.errors.push(`列表页 ${p} 受访问限制（${br}）`);
      break;
    }
    const parsed = parseSudyList(r.text, r.finalUrl || pageUrl);
    if (p === 1) maxPage = Math.max(1, Math.min(parsed.maxPage || 1, pages));
    if (!parsed.items.length) {
      if (p === 1) out.errors.push('列表页未认出条目（可能改版）');
      break;
    }
    for (const it of parsed.items) if (!all.has(it.url)) all.set(it.url, it);
    if (p >= maxPage) break;
  }
  out.items = all.size;
  if (!out.items) return out;

  const articlesDir = `${opts.dataDir}/articles`;
  const feedPath = `${opts.dataDir}/feed/${site.id}__${column.key}.json`;
  mkdirSync(`${opts.dataDir}/feed`, { recursive: true });
  mkdirSync(articlesDir, { recursive: true });
  const prevItems = loadPrevItems(feedPath);
  const prevByUrl = new Map(prevItems.map((x) => [x.url, x]));
  const runTs = now();
  for (const it of all.values()) {
    const hash = sha1(it.url);
    const artFile = `${hash}.json`;
    const artPath = `${articlesDir}/${artFile}`;
    let hasArticle = existsSync(artPath);
    if (!hasArticle && Number(opts.articles) > 0 && out.articles < Number(opts.articles)) {
      await sleep(opts.delay);
      const r = await fetchText(it.url, { referer: `${base}/` });
      if (!r.ok) {
        out.errors.push(`详情失败: ${it.url} (${r.status ?? r.error})`);
      } else {
        const br = blockedReason(r.text);
        if (br) {
          out.warns.push(`文章受访问限制（${br}），只留标题: ${it.url}`);
        } else {
          const a = parseSudyArticle(r.text, it.url);
          if (!a.title) out.errors.push(`无标题: ${it.url}`);
          else {
            if (!a.body) {
              out.warns.push(
                `正文为空${a.is_image_only ? '(图片海报)' : a.is_attachment_only ? `(正文即附件: ${a.attachment?.name || a.attachment?.kind || '附件'})` : '(站点空文)'}: ${it.url}`,
              )
            }
            if (!a.time) a.time = it.date ?? null; // 详情页没标时间时用列表页日期兜底
            writeFileSync(artPath, JSON.stringify({ ...a, fetched_at: now(), ai: null }, null, 2));
            hasArticle = true;
            out.articles++;
          }
        }
      }
    }
    it.article = hasArticle ? artFile : prevByUrl.get(it.url)?.article ?? null;
  }
  const merged = mergeFeedItems([...all.values()], prevItems, runTs);
  out.new_items = merged.newCount;
  writeFileSync(
    feedPath,
    JSON.stringify(
      { site: site.id, site_name: site.name, column_id: column.id, column_key: column.key, column_name: column.name, fetched_at: runTs, total_page: maxPage, items: merged.items },
      null,
      2,
    ),
  );
  return out;
}

export async function crawlColumn(site, column, opts) {
  if (site.cms === 'news-custom') return crawlNewsColumn(site, column, opts);
  if (site.cms === 'sudy') return crawlSudyColumn(site, column, opts);
  const base = site.baseUrl.replace(/\/+$/, '');
  const colUrl = `${base}/col/col${column.id}/index.html`;
  const out = { site: site.id, column: column.key, items: 0, articles: 0, errors: [], warns: [] };

  // 1) 静态首页 → 分页参数
  const first = await opts.fetchList(colUrl, { referer: `${base}/` });
  if (!first.ok) {
    out.errors.push(`列表页失败: ${first.status ?? first.error}`);
    return out;
  }
  const params = parseListPage(first.text);
  if (!params.unitid || !params.webid) {
    out.errors.push(blockedReason(first.text) || '参数提取失败（unitid/webid）');
    return out;
  }

  // 2) 列表汇总：优先页面内嵌 datastore（本科生院式），否则静态条目；再经 dataproxy 翻页
  const all = new Map();
  const add = (its) => { for (const it of its) if (it.url) all.set(it.url, it); };
  let totalRecord = 0;
  let totalPage = 0;
  if (params.inlineXml) {
    const d = parseDataproxy(params.inlineXml);
    totalRecord = d.totalRecord;
    totalPage = d.totalPage;
    add(d.items);
  } else {
    add(params.items);
  }
  if (Number(opts.pages) > 1) {
    const p1 = await opts.fetchList(dataproxyUrl(base, 1, column.id, params.unitid, params.webid, site.name), { referer: colUrl });
    if (p1.ok) {
      const d1 = parseDataproxy(p1.text);
      totalRecord = d1.totalRecord || totalRecord;
      totalPage = d1.totalPage || totalPage;
      add(d1.items);
      const maxPage = Math.min(totalPage || Number(opts.pages), Number(opts.pages));
      for (let p = 2; p <= maxPage; p++) {
        await sleep(opts.delay);
        const r = await opts.fetchList(dataproxyUrl(base, p, column.id, params.unitid, params.webid, site.name), { referer: colUrl });
        if (r.ok) add(parseDataproxy(r.text).items);
        else out.errors.push(`分页 ${p}/${maxPage} 失败: ${r.status ?? r.error}`);
      }
    } else {
      out.errors.push(`dataproxy 首页失败(${p1.status ?? p1.error})，使用已有首页 ${all.size} 条`);
    }
  }
  out.items = all.size;
  if (!out.items) { out.errors.push('列表未识别到条目'); return out; }

  // 3) 详情抓取（最新前 N 条，已缓存跳过）+ 增量合并
  const items = [...all.values()];
  const articlesDir = `${opts.dataDir}/articles`;
  const feedPath = `${opts.dataDir}/feed/${site.id}__${column.key}.json`;
  mkdirSync(`${opts.dataDir}/feed`, { recursive: true });
  mkdirSync(articlesDir, { recursive: true });
  const prevItems = loadPrevItems(feedPath);
  const prevByUrl = new Map(prevItems.map((x) => [x.url, x]));
  const runTs = now();
  for (const it of items) {
    const hash = sha1(it.url);
    const artFile = `${hash}.json`;
    const artPath = `${articlesDir}/${artFile}`;
    let hasArticle = existsSync(artPath);
    if (!hasArticle && Number(opts.articles) > 0 && out.articles < Number(opts.articles)) {
      await sleep(opts.delay);
      const abs = absUrl(base, it.url);
      const r = await fetchText(abs, { referer: colUrl });
      if (r.ok) {
        const a = parseArticle(r.text, abs);
        if (!a.title) out.errors.push(`无标题: ${it.url}`);
        else if (!a.body) out.warns.push(`正文为空${a.is_image_only ? '(图片海报)' : '(站点空文)'}: ${it.url}`);
        writeFileSync(artPath, JSON.stringify({ ...a, fetched_at: now(), ai: null }, null, 2));
        hasArticle = true;
        out.articles++;
      } else {
        out.errors.push(`详情失败: ${it.url} (${r.status ?? r.error})`);
      }
    }
    it.article = hasArticle ? artFile : prevByUrl.get(it.url)?.article ?? null;
  }
  const merged = mergeFeedItems(items, prevItems, runTs);
  out.new_items = merged.newCount;
  const feed = {
    site: site.id,
    site_name: site.name,
    column_id: column.id,
    column_key: column.key,
    column_name: column.name,
    fetched_at: runTs,
    total_record: totalRecord,
    total_page: totalPage,
    items: merged.items,
  };
  writeFileSync(feedPath, JSON.stringify(feed, null, 2));
  return out;
}

async function main() {
  // --sites 可指向「候选配置」文件：接入新站点前先拿它空跑验证，不动正式 sites.json
  const sitesPath = arg('sites', `${ROOT}/sites.json`);
  const cfg = JSON.parse(readFileSync(sitesPath, 'utf-8'));
  const health = { ok: 0, partial: 0, failed: 0 };
  const opts = {
    fetchList: createListFetcher(),
    pages: Number(arg('pages', 1)),
    articles: Number(arg('articles', 0)),
    delay: Number(arg('delay', 600)),
    dataDir: arg('data-dir', `${ROOT}/data`),
  };
  const siteArg = arg('site', null);
  const colArg = arg('column', null);
  const sites = cfg.sites.filter((s) => !siteArg || s.id === siteArg);
  for (const site of sites) {
    if (!site.columns.length) {
      console.log(`[skip ] ${site.id} ${site.name}：未配置栏目${site.note ? `（${site.note}）` : ''}`);
      continue;
    }
    const cols = colArg
      ? site.columns.filter((c) => String(c.id) === String(colArg) || String(c.key) === String(colArg))
      : site.columns;
    for (const col of cols) {
      console.log(`[crawl] ${site.id} → ${col.name}(${col.id ?? col.key})`);
      const r = await crawlColumn(site, col, opts);
      const status = !r.items ? 'failed' : r.errors.length ? 'partial' : 'ok';
      health[status]++;
      if (status !== 'ok') {
        const label = status === 'failed' ? '列表失败，保留原抓取时间' : '部分页面失败';
        // Actions 注解只带可诊断的失败类别，不放详情链接和站点响应。
        const reason = status === 'failed' ? r.errors[0] : '';
        const message = [site.id + '/' + col.key, label, reason].filter(Boolean).join(' ')
          .replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
        console.warn((process.env.GITHUB_ACTIONS ? '::warning::' : '[warn ] ') + message);
      }
      console.log(`[done ] 条目 ${r.items}（新 ${r.new_items ?? r.items}）| 详情 ${r.articles} | 错误 ${r.errors.length} | 警告 ${r.warns.length}`);
      for (const e of r.errors.slice(0, 5)) console.log(`        ! ${e}`);
      for (const w of r.warns.slice(0, 3)) console.log(`        ~ ${w}`);
    }
  }
  console.log('[health]', JSON.stringify(health));
  // 数据管理：执行面板「数据管理」提交的删除清单（prune-request.json；无清单不删，不自动按时间窗清理）
  try {
    const pruned = pruneData(opts.dataDir, { mode: 'request' });
    if (pruned.articles_removed > 0 || pruned.items_removed > 0 || pruned.from_request > 0)
      console.log(`[prune] ${JSON.stringify(pruned)}`);
  } catch (e) {
    console.log(`[prune] 删除清单处理跳过（不影响抓取）：${e?.message ?? e}`);
  }
  writeAggregates(opts.dataDir);
  console.log(`[out  ] ${opts.dataDir}（index.json + summary.json 已刷新）`);
}

// 直接运行时才执行 main（被 enrich.mjs 等导入时不执行）
if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) main();
