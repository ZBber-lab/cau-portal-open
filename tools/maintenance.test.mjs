// node --test tools/maintenance.test.mjs（离线，无需凭据，只写独立临时目录）
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { crawlColumn, writeIndex, writeSummary } from './scraper/crawl.mjs';
import { createListFetcher } from './scraper/fetch.mjs';
import { parseNewsListPage } from './scraper/parse-news.mjs';
import { validateAiResult } from './scraper/ai.mjs';
import { beijingDay, dateStamp, DAY } from './shared/calendar.mjs';
import { feedUrl } from './shared/feed-url.mjs';
import { apply } from '../lib/index.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cau-maintenance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'articles'));
  mkdirSync(join(dir, 'feed'));
  return dir;
}
const read = f => JSON.parse(readFileSync(f, 'utf8'));
const site = { id: 'news', cms: 'news-custom', baseUrl: 'https://news.example.org' };
const col = { key: 'mtnd', path: 'mtndnew', id: 1 };
const file = 'a'.repeat(32) + '.htm';
const art = 'f'.repeat(40) + '.json';

test('列表连续网络失败降级，按站点隔离，恢复后重置', async () => {
  const retries = [];
  const request = createListFetcher(async (_, options) => {
    retries.push(options?.retries ?? 4);
    return retries.length === 1 ? { ok: false, code: 'TIMEOUT' } : { ok: true };
  });
  await request(site.baseUrl);
  await request('https://other.example.org');
  await request(site.baseUrl);
  await request(site.baseUrl);
  assert.deepEqual(retries, [4, 4, 1, 4]);
});

test('三类列表在网络异常、拦截和空页时都保留原 feed 字节', async t => {
  const dataDir = fixture(t);
  const path = join(dataDir, 'feed/news__mtnd.json');
  const before = JSON.stringify({ fetched_at: 'old', items: [{ url: file }] });
  writeFileSync(path, before);
  for (const cms of ['boda', 'sudy', 'news-custom']) {
    for (const r of [{ ok: false, code: 'TIMEOUT' }, { ok: false, status: 403 },
      { ok: true, text: '<title>提示信息</title>' }, { ok: true, text: '<html/>' },
      { ok: true, text: '?unitid=1&webid=2' }]) {
      const result = await crawlColumn({ ...site, cms }, col, { dataDir, fetchList: async () => r, pages: 1, articles: 0 });
      assert.equal(result.items, 0);
      assert.equal(readFileSync(path, 'utf8'), before);
    }
  }
});

test('校新闻网保留原始键，从缓存补标题和日期，翻页失败保留成功页', async t => {
  const dataDir = fixture(t);
  const path = join(dataDir, 'feed/news__mtnd.json');
  writeFileSync(path, JSON.stringify({ items: [{ url: file, first_seen: 'old', article: art }] }));
  writeFileSync(join(dataDir, 'articles', art), JSON.stringify({ title: '缓存标题', time: '2026年12月9日' }));
  const second = 'b'.repeat(32) + '.htm';
  const text = '<a href="' + second + '"><div class="title">新标题</div><span class="day">8</span><span class="month">2026.12</span></a>';
  const fetchList = async url => url.endsWith('index.htm') ? { ok: true, text } : { ok: false, status: 503 };
  const r = await crawlColumn(site, col, { dataDir, fetchList, pages: 2, delay: 0, articles: 0 });
  assert.equal(r.errors.length, 1);
  const feed = read(path);
  assert.deepEqual(feed.items.map(x => [x.url, x.title, x.date]), [[file, '缓存标题', '2026-12-09'], [second, '新标题', '2026-12-08']]);
  assert.equal(feed.items[0].first_seen, 'old');
  assert.equal(feedUrl(feed, file), '/mtndnew/' + file);
  assert.equal(feedUrl(feed, '/other/' + file), '/other/' + file);
  assert.equal(feedUrl(feed, site.baseUrl + '/' + file), site.baseUrl + '/' + file);
  assert.deepEqual(parseNewsListPage("<a title='标题' data-date='2026-1-2' href='./" + file + "'>详情</a>"),
    [{ url: file, title: '标题', date: '2026-01-02' }]);
});

test('北京时间跨年、闰日、当日截止，索引与汇总一致', t => {
  const dataDir = fixture(t);
  const today = dateStamp('2027-01-01');
  assert.equal(beijingDay(Date.parse('2026-12-31T15:59:59Z')), today - DAY);
  assert.equal(beijingDay(Date.parse('2026-12-31T16:00:00Z')), today);
  assert.ok(Number.isNaN(dateStamp('2027-02-29')));
  assert.ok(Number.isFinite(dateStamp('2028-02-29')));
  for (const date of ['2026-12-31', '2027-01-01', '2027-01-02', '2027-02-30']) {
    writeFileSync(join(dataDir, 'articles', date + '.json'), JSON.stringify({ ai: { deadline: { date, evidence: '原文' } } }));
  }
  writeIndex(dataDir, today);
  writeSummary(dataDir, today);
  assert.equal(read(join(dataDir, 'index.json')).stats.upcoming_deadlines, 2);
  assert.deepEqual(read(join(dataDir, 'summary.json')).deadlines.map(d => d.date), ['2027-01-01', '2027-01-02']);
});

test('拒绝无证据、日期错配、截短日期和无效日历日期，支持区间及相对日期', () => {
  function check(date, evidence, body = evidence, time = '2026-12-01') {
    return validateAiResult({ deadline: { date, evidence } }, { time, body }).deadline;
  }
  assert.equal(check('2026-12-31', '', '12月31日截止'), null);
  assert.equal(check('2026-12-31', '申请表', '申请表12月31日截止'), null);
  assert.equal(check('2026-12-31', '12月30日', '12月30日及12月31日'), null);
  assert.equal(check('2027-02-30', '2027年2月30日'), null);
  assert.equal(check('2027-01-01', '1月1日', '11月1日', '2027-01-01'), null);
  assert.equal(check('2027-01-01', '1月1日', '2028年1月1日', '2027-01-01'), null);
  assert.equal(check('2027-01-06', '1月6日')?.date, '2027-01-06');
  assert.equal(check('2027-12-31', '12月31日'), null);
  assert.equal(check('2028-01-06', '1月6日'), null);
  assert.equal(check('2026-12-31', '12月20日至31日')?.date, '2026-12-31');
  assert.equal(check('2026-12-11', '下周五')?.date, '2026-12-11');
  assert.equal(check('2026-12-15', '两周内')?.date, '2026-12-15');
});

test('真实构建产物的按需加工与批量加工保留相同的主项、证据及附项', async () => {
  const article = { time: '2026-12-01', body: '12月9日申请，12月15日补交，12月31日截止。' };
  const raw = { deadline: { date: '2026-12-31', evidence: '12月31日截止' },
    deadlines_extra: [{ date: '2026-12-15', evidence: '12月15日' }, { date: '2026-12-09', evidence: '12月9日' },
      { date: '2026-12-31', evidence: '12月31日' }] };
  const expected = validateAiResult(raw, article);
  assert.equal(expected.deadline.evidence, raw.deadline.evidence);
  assert.deepEqual(expected.deadlines_extra.map(x => x.date), ['2026-12-09', '2026-12-15']);
  let handler;
  // 获取目标路由即停止注册，以免启动真实邮件定时器。
  const stop = new Error('route captured');
  assert.throws(() => apply({
    webServer: { register(route) { if (route.path === '/api/cau/enrich') { handler = route.handler; throw stop; } } },
    llm: { async *stream() { yield { type: 'text-delta', text: JSON.stringify(raw) }; } },
  }), e => e === stop);
  const req = Readable.from([Buffer.from(JSON.stringify({ time: article.time, content: article.body }))]);
  req.method = 'POST';
  let response;
  await handler(req, { writeHead() {}, end(text) { response = JSON.parse(text); } });
  assert.deepEqual(response.result, expected);
});
