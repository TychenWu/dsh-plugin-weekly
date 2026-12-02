#!/usr/bin/env node
/**
 * DSH 插件周榜 —— 使用量 / Star / 新增
 *
 * 数据源
 *   收录清单  https://awesome-dsh-plugin.com/index.json   （name/title/description/category/versions）
 *   使用量    https://api.npmjs.org/downloads/point/<monday>:<sunday>/<pkg,pkg,...>
 *             npm 批量接口不支持 @scope 包，所以使用量榜只覆盖不带 scope 的包
 *   Star      GitHub Search API（topic:dsh-plugin / deepseek-harness / dsh）
 *
 * 产出
 *   data/dsh-weekly/data.json          历史累积（每周 usage / stars / newPlugins）
 *   data/dsh-weekly/leaderboard.html   可交互榜单（切周、日期范围、三个 tab）
 *   data/dsh-weekly/reports/<周>.md    文字版周报
 *   data/dsh-weekly/intros.json        可选：人工/agent 维护的中文一句话简介，优先于清单原文
 *
 * 用法
 *   node scripts/dsh-weekly-report.mjs                 # 抓数据 + 出榜
 *   node scripts/dsh-weekly-report.mjs --render-only   # 只用 data.json 重出网页/周报
 *   node scripts/dsh-weekly-report.mjs --force         # 忽略缓存重新抓
 *   node scripts/dsh-weekly-report.mjs --weeks=6       # 回填/展示的周数（默认 13）
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WEEKLY_DIR = path.join(ROOT, 'data', 'dsh-weekly');
const CACHE_DIR = path.join(WEEKLY_DIR, 'cache');
const REPORT_DIR = path.join(WEEKLY_DIR, 'reports');
const DATA_FILE = path.join(WEEKLY_DIR, 'data.json');
const HTML_FILE = path.join(WEEKLY_DIR, 'leaderboard.html');
const INTROS_FILE = path.join(WEEKLY_DIR, 'intros.json');
// Actions 上每次都是干净 checkout：用一个预置的 gz+base64 历史文件给下载量做“冷启动”，
// 否则首轮要把 13 周 × 近 6000 个包全量重抓，20 分钟也跑不完。
const HISTORY_SEED = path.join(WEEKLY_DIR, 'history.json.gz.b64');
const TEMPLATE_FILE = path.join(__dirname, 'leaderboard.template.html');

const CATALOG_URL = 'https://awesome-dsh-plugin.com/index.json';
const UA = 'dsh-weekly-report/1.0 (+https://github.com/ranxianglei/billion-context)';
const TZ_MS = 8 * 3600 * 1000; // Asia/Shanghai
const TOP_N = 20;
const CATALOG_TTL = 12 * 3600 * 1000;
const STARS_TTL = 6 * 3600 * 1000;

// Actions 上单任务有时限：给抓取阶段一个硬预算，超了就用手头数据出榜，别把整轮拖死
const MAX_SECONDS = Number(process.env.MAX_SECONDS || 1500);
const DEADLINE = Date.now() + MAX_SECONDS * 1000;
const pastDeadline = () => Date.now() > DEADLINE;
const GH_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';

const argv = process.argv.slice(2);
const flagNum = (name, fallback) => {
  const hit = argv.find((a) => a.startsWith(`${name}=`));
  const n = hit ? Number(hit.split('=')[1]) : NaN;
  return Number.isFinite(n) ? n : fallback;
};
const RENDER_ONLY = argv.includes('--render-only') || argv.includes('--no-fetch') || argv.includes('--quick');
const FORCE = argv.includes('--force');
const WEEKS = Math.max(2, Math.min(53, flagNum('--weeks', 13)));

/* ------------------------------ 小工具 ------------------------------ */
const log = (...a) => process.stderr.write(`${a.join(' ')}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (n) => (typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString('en-US') : '—');
const short = (s, n) => {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const dstr = (d) => d.toISOString().slice(0, 10);
const chunk = (arr, size) => {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};
const ensureDir = (d) => fs.mkdirSync(d, { recursive: true });

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function fetchBuf(url, { tries = 3, timeout = 30000 } = {}) {
  let lastErr;
  const headers = { 'User-Agent': UA, Accept: 'application/json' };
  // 带 token 时 GitHub Search 的额度从 10 次/分升到 30 次/分，Actions 里靠 secrets.GITHUB_TOKEN 注入
  if (GH_TOKEN && url.startsWith('https://api.github.com/')) headers.Authorization = `Bearer ${GH_TOKEN}`;
  for (let i = 0; i < tries; i += 1) {
    if (pastDeadline()) throw new Error(`deadline reached (${MAX_SECONDS}s), skip fetch`);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(url, { headers, signal: ctrl.signal });
      if (res.status === 429 || res.status === 403 || res.status >= 500) {
        await res.text().catch(() => {});
        lastErr = new Error(`HTTP ${res.status}`);
        await sleep(4000 + i * 4000);
        continue;
      }
      if (!res.ok) {
        await res.text().catch(() => {});
        throw new Error(`HTTP ${res.status}`);
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      lastErr = e;
      await sleep(1200 * (i + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('fetch failed');
}

const cacheFile = (name) => path.join(CACHE_DIR, `${name}.json`);
function readCache(name) {
  try {
    return JSON.parse(fs.readFileSync(cacheFile(name), 'utf8'));
  } catch {
    return null;
  }
}
function writeCache(name, obj) {
  ensureDir(CACHE_DIR);
  fs.writeFileSync(cacheFile(name), JSON.stringify(obj));
}
const cacheFresh = (obj, ttl) => Boolean(obj && obj.fetchedAt && Date.now() - obj.fetchedAt < ttl);

/* ------------------------------ 周次 ------------------------------ */
function isoWeekOf(dateLike) {
  const t = new Date(Date.UTC(dateLike.getUTCFullYear(), dateLike.getUTCMonth(), dateLike.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day); // 该周周四
  const year = t.getUTCFullYear();
  const week = Math.floor((t.getTime() - Date.UTC(year, 0, 1)) / (7 * 864e5)) + 1;
  return { year, week, key: `${year}-W${String(week).padStart(2, '0')}` };
}
function mondayOf(key) {
  const [y, w] = key.split('-W').map(Number);
  const jan4 = new Date(Date.UTC(y, 0, 4));
  const dow = jan4.getUTCDay() || 7;
  return new Date(jan4.getTime() - (dow - 1) * 864e5 + (w - 1) * 7 * 864e5);
}
const sundayOf = (key) => new Date(mondayOf(key).getTime() + 6 * 864e5);
const shiftWeek = (key, n) => isoWeekOf(new Date(mondayOf(key).getTime() + n * 7 * 864e5)).key;

/* ------------------------------ 收集清单 ------------------------------ */
function parseRepo(url) {
  const m = String(url || '').match(/github\.com[/:]+([^/]+)\/([^/#?]+)/i);
  return m ? `${m[1]}/${m[2].replace(/\.git$/i, '')}`.toLowerCase() : '';
}

function normalizeCatalog(raw) {
  const out = [];
  const seen = new Set();
  for (const e of raw.plugins || []) {
    const name = String(e.name || '').trim();
    if (!name || seen.has(name)) continue;
    const versions = (e.versions || []).slice().sort((a, b) => (b.publishTimestamp || 0) - (a.publishTimestamp || 0));
    const desc = e.description && typeof e.description === 'object'
      ? (e.description.zh || e.description.en || '')
      : (e.description || '');
    out.push({
      name,
      title: String(e.title || name),
      repo: parseRepo(e.repository && e.repository.url),
      category: String((e.metadata && e.metadata.category) || ''),
      desc: short(desc, 300),
      latest: versions[0] ? Number(versions[0].publishTimestamp) || 0 : 0,
    });
    seen.add(name);
  }
  return out;
}

async function loadCatalog() {
  const cached = readCache('catalog');
  if (!FORCE && cached && (cacheFresh(cached, CATALOG_TTL) || RENDER_ONLY)) {
    const list = normalizeCatalog(JSON.parse(cached.raw));
    log(`catalog: 用缓存 ${list.length} 条`);
    return list;
  }
  log(`catalog: 下载 ${CATALOG_URL}`);
  const buf = await fetchBuf(CATALOG_URL, { timeout: 60000 });
  const raw = buf.toString('utf8');
  const parsed = JSON.parse(raw);
  writeCache('catalog', { fetchedAt: Date.now(), raw });
  const list = normalizeCatalog(parsed);
  log(`catalog: ${list.length} 条 / ${new Set(list.map((p) => p.repo).filter(Boolean)).size} 个仓库`);
  return list;
}

/* ------------------------------ npm 使用量 ------------------------------ */
async function collectUsage(weekKeys, names) {
  const cache = readCache('npmWeekly') || { weeks: {}, fetchedAt: 0 };
  const weeks = FORCE ? {} : (cache.weeks || {});
  const batches = chunk(names, 100);
  for (const wk of weekKeys) {
    const have = weeks[wk];
    if (have && Object.keys(have).length) {
      log(`usage ${wk}: 缓存 ${Object.keys(have).length} 个包`);
      continue;
    }
    if (pastDeadline()) {
      log(`usage ${wk}: 跳过（已用满 ${MAX_SECONDS}s 预算，用手头数据出榜）`);
      continue;
    }
    const from = dstr(mondayOf(wk));
    const to = dstr(sundayOf(wk));
    const usage = {};
    let failed = 0;
    const query = async (batch, depth = 0) => {
      if (!batch.length) return;
      const url = `https://api.npmjs.org/downloads/point/${from}:${to}/${batch.map(encodeURIComponent).join(',')}`;
      try {
        const j = JSON.parse((await fetchBuf(url)).toString('utf8'));
        if (Array.isArray(j)) {
          for (const it of j) if (it && typeof it.downloads === 'number' && it.package) usage[it.package] = it.downloads;
        } else if (j && typeof j === 'object') {
          for (const [k, v] of Object.entries(j)) if (v && typeof v.downloads === 'number') usage[k] = v.downloads;
        }
      } catch (e) {
        // 批量接口对个别非法包名会整批 400：拆半重试，直到定位到坏名字
        if (depth >= 7 || batch.length === 1) {
          if (depth >= 7) failed += 1;
          return;
        }
        const mid = Math.ceil(batch.length / 2);
        await query(batch.slice(0, mid), depth + 1);
        await query(batch.slice(mid), depth + 1);
      }
    };
    await mapLimit(batches, 4, (batch) => query(batch));
    if (failed) log(`usage ${wk}: ${failed}/${batches.length} 批失败（本周不入缓存，下次重抓）`);
    if (Object.keys(usage).length && !failed) {
      weeks[wk] = { ...(weeks[wk] || {}), ...usage };
      writeCache('npmWeekly', { fetchedAt: Date.now(), weeks });
    }
    log(`usage ${wk}: ${Object.keys(weeks[wk] || {}).length} 个包有下载`);
  }
  return weeks;
}

/* ------------------------------ GitHub Star ------------------------------ */
const GH_QUERIES = ['topic:dsh-plugin', 'deepseek-harness in:name,description', 'dsh in:name,description'];

async function collectStars(knownRepos) {
  const cached = readCache('gh');
  if (!FORCE && cacheFresh(cached, STARS_TTL) && cached.stars) {
    log(`gh: 用缓存 ${Object.keys(cached.stars).length} 个仓库`);
    return cached.stars;
  }
  const found = {};
  for (const q of GH_QUERIES) {
    for (let page = 1; page <= 6; page += 1) {
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=100&page=${page}`;
      let j;
      try {
        j = JSON.parse((await fetchBuf(url)).toString('utf8'));
      } catch (e) {
        log(`gh ${q} p${page}: ${e.message}`);
        break;
      }
      const items = j.items || [];
      for (const it of items) {
        const key = String(it.full_name || '').toLowerCase();
        if (!knownRepos.has(key)) continue;
        const s = Number(it.stargazers_count) || 0;
        if (!found[key] || found[key].stars < s) found[key] = { stars: s, pushedAt: it.pushed_at || null };
      }
      if (items.length < 100) break;
    }
  }
  writeCache('gh', { fetchedAt: Date.now(), stars: found });
  log(`gh: 命中收录仓库 ${Object.keys(found).length} 个`);
  return found;
}

/* ------------------------------ 文字版周报 ------------------------------ */
function buildMarkdown(data, rk) {
  const weekKeys = Object.keys(data.weeks).sort();
  const cur = data.weeks[rk] || { usage: {}, stars: {} };
  const idx = weekKeys.indexOf(rk);
  const prevKey = idx > 0 ? weekKeys[idx - 1] : null;
  const prevUsage = (prevKey && data.weeks[prevKey].usage) || {};
  const starKey = [...weekKeys].reverse().find((k) => data.weeks[k].stars && Object.keys(data.weeks[k].stars).length);
  const starRank = Object.entries((starKey && data.weeks[starKey].stars) || {}).sort((a, b) => b[1] - a[1]);
  const md = [];
  md.push(`# DSH 插件周榜 · ${rk}（${dstr(mondayOf(rk))} ~ ${dstr(sundayOf(rk))}）`);
  md.push('');
  md.push(`> 收录 ${data.meta.catalogCount} 条 / ${data.meta.repoCount} 个仓库；使用量为该周 npm 下载；星标取自 GitHub（快照 ${starKey || '—'}）。生成时间 ${data.meta.generatedAt.replace('T', ' ').slice(0, 16)} UTC`);
  md.push('');

  md.push(`## 使用量 Top ${TOP_N}（${rk} npm 下载）`);
  md.push('');
  md.push('| # | 插件 | 简介 | 本周下载 | 近 4 周周均 | 较上周 | 分类 | 仓库 |');
  md.push('|---|---|---|---|---|---|---|---|');
  const usageRank = Object.entries(cur.usage || {}).sort((a, b) => b[1] - a[1]).slice(0, TOP_N);
  usageRank.forEach(([pkg, n], i) => {
    const m = data.plugins[pkg] || {};
    const d = typeof prevUsage[pkg] === 'number' ? n - prevUsage[pkg] : null;
    const win = weekKeys.slice(Math.max(0, idx - 3), idx + 1)
      .map((k) => (data.weeks[k].usage || {})[pkg])
      .filter((v) => typeof v === 'number');
    const avg = win.length ? Math.round(win.reduce((a, b) => a + b, 0) / win.length) : null;
    md.push(`| ${i + 1} | \`${pkg}\` | ${short(m.intro || m.desc || '—', 44)} | ${num(n)} | ${num(avg)} | ${d === null ? '—' : `${d > 0 ? '+' : ''}${num(d)}`} | ${m.category || '—'} | ${m.repo ? `[${m.repo}](https://github.com/${m.repo})` : '—'} |`);
  });
  md.push('');

  md.push(`## 星标 Top ${Math.min(TOP_N, starRank.length)}（GitHub 快照）`);
  md.push('');
  md.push('| # | 仓库 | 星标 | 是否过 100 | 代表插件 | 分类 |');
  md.push('|---|---|---|---|---|---|');
  starRank.slice(0, TOP_N).forEach(([repo, n], i) => {
    const plugs = Object.entries(data.plugins)
      .filter(([, m]) => m.repo === repo)
      .sort((a, b) => ((cur.usage || {})[b[0]] || 0) - ((cur.usage || {})[a[0]] || 0));
    const rep = plugs[0] || [null, {}];
    md.push(`| ${i + 1} | [${repo}](https://github.com/${repo}) | ${num(n)} | ${n > 100 ? '✅ 是' : '⚠️ 否'} | ${rep[0] ? `\`${rep[0]}\`` : '—'} | ${rep[1].category || '—'} |`);
  });
  md.push('');

  const freshKey = [...weekKeys].reverse().find((k) => (data.weeks[k].newPlugins || []).length);
  const fresh = (freshKey && data.weeks[freshKey].newPlugins) || [];
  if (fresh.length) {
    md.push(`## 本周新增（${freshKey}，近 7 天有发布）`);
    md.push('');
    fresh.slice(0, TOP_N).forEach((p) => {
      md.push(`- \`${p.name}\`${p.repo ? ` · [${p.repo}](https://github.com/${p.repo})` : ''} · ${p.category || '未分类'}`);
    });
    md.push('');
  }
  md.push('> 口径：使用量 = npm 每周下载次数（周一~周日，含 CI 与重复安装，只近似热度）；npm 批量接口不支持 @scope 包，故 `@scope/xxx` 暂不参与使用量榜。星标为仓库级计数，同一个代码仓库里的多个插件只算一次；按偏好星标超过 100 才算可用候选。');
  md.push('');
  return md.join('\n');
}

/* ------------------------------ 网页 ------------------------------ */
function buildPayload(data, currentKey) {
  const weekKeys = Object.keys(data.weeks).sort();
  const keep = new Set();
  // 每周末尾 60 名之外不可能进前 10（含 4 周区间汇总），只保留近榜的包，网页体积小很多
  for (const k of weekKeys) {
    const top = Object.entries(data.weeks[k].usage || {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 60)
      .map(([p]) => p);
    for (const p of top) keep.add(p);
    for (const p of data.weeks[k].newPlugins || []) keep.add(p.name);
  }
  // Star 榜要按 repo 找代表插件，把 star 仓库下的插件也带上
  const starRepos = new Set();
  for (const k of weekKeys) for (const r of Object.keys(data.weeks[k].stars || {})) starRepos.add(r);
  for (const [pkg, m] of Object.entries(data.plugins)) {
    if (m.repo && starRepos.has(m.repo)) keep.add(pkg);
  }
  const plugins = {};
  for (const pkg of keep) {
    const m = data.plugins[pkg];
    if (!m) continue;
    plugins[pkg] = {
      category: m.category || '',
      repo: m.repo || '',
      desc: short(m.desc || '', 150),
      intro: m.intro || '',
    };
  }
  const weeks = {};
  for (const k of weekKeys) {
    const w = data.weeks[k] || {};
    const usage = {};
    for (const [pkg, n] of Object.entries(w.usage || {})) if (keep.has(pkg)) usage[pkg] = n;
    weeks[k] = { usage, stars: w.stars || {}, newPlugins: (w.newPlugins || []).slice(0, TOP_N) };
  }
  return {
    meta: { generatedAt: data.meta.generatedAt, catalogCount: data.meta.catalogCount, repoCount: data.meta.repoCount },
    current: currentKey,
    weekKeys,
    weeks,
    plugins,
  };
}

function renderHtml(data, currentKey) {
  const tpl = fs.readFileSync(TEMPLATE_FILE, 'utf8');
  const json = JSON.stringify(buildPayload(data, currentKey)).replace(/</g, '\\u003c');
  const out = tpl.replace('__PAYLOAD__', () => json);
  fs.writeFileSync(HTML_FILE, out, 'utf8');
  log(`已生成 ${HTML_FILE}（${Math.round(out.length / 1024)} KB）`);
}

/* ------------------------------ 主流程 ------------------------------ */
async function main() {
  const started = new Date();
  log(`开始 ${started.toISOString()}`);
  ensureDir(WEEKLY_DIR);
  ensureDir(REPORT_DIR);

  const current = isoWeekOf(new Date(Date.now() + TZ_MS)); // 按北京时间取当前周
  const reportKey = shiftWeek(current.key, -1);

  let data;
  if (RENDER_ONLY) {
    data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    // 只重出网页/周报时也要把 intros.json 的最新内容带进去
    const intros = fs.existsSync(INTROS_FILE) ? JSON.parse(fs.readFileSync(INTROS_FILE, 'utf8')) : {};
    for (const [pkg, txt] of Object.entries(intros)) {
      data.plugins[pkg] = { ...(data.plugins[pkg] || { name: pkg, repo: '', category: '', desc: '' }), intro: String(txt) };
    }
    log(`--render-only：读取已有 data.json（${Object.keys(data.weeks).length} 周，intros ${Object.keys(intros).length} 条）`);
    const rk = data.weeks[reportKey] ? reportKey : Object.keys(data.weeks).sort().pop();
    renderHtml(data, Object.keys((data.weeks[rk] || {}).usage || {}).length ? rk : current.key);
    const md = buildMarkdown(data, rk);
    fs.writeFileSync(path.join(REPORT_DIR, `${rk}.md`), md, 'utf8');
    process.stdout.write(`${md}\n`);
    return;
  }

  data = fs.existsSync(DATA_FILE)
    ? JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))
    : { version: 2, weeks: {}, plugins: {}, meta: {} };
  data.weeks = data.weeks || {};
  data.plugins = data.plugins || {};
  data.version = 2;

  // 仓库里提交的 data.json 直接当缓存：Actions 每次都是全新 checkout，没有 cache/ 目录，
  // 若不预热就会把 13 周 × 近 6000 个包全量重抓一遍（上一轮 20 分钟就是这么被超时杀掉的）。
  if (!FORCE) {
    const seeded = {};
    for (const [wk, w] of Object.entries(data.weeks)) {
      if (w && w.usage && Object.keys(w.usage).length) seeded[wk] = { ...w.usage };
    }
    if (!Object.keys(seeded).length && fs.existsSync(HISTORY_SEED)) {
      try {
        const raw = zlib.gunzipSync(Buffer.from(fs.readFileSync(HISTORY_SEED, 'utf8').replace(/\s+/g, ''), 'base64'));
        const hist = JSON.parse(raw.toString('utf8'));
        for (const [wk, usage] of Object.entries(hist.weeks || {})) {
          if (usage && Object.keys(usage).length) seeded[wk] = { ...usage };
        }
        log(`缓存预热：从 ${path.basename(HISTORY_SEED)} 解出 ${Object.keys(seeded).length} 周历史`);
      } catch (e) {
        log(`缓存预热失败（忽略）：${e.message}`);
      }
    }
    if (Object.keys(seeded).length) {
      writeCache('npmWeekly', { fetchedAt: Date.now(), weeks: seeded });
      log(`缓存预热：复用 ${Object.keys(seeded).length} 周的下载量，只补抓缺失周`);
    }
  }

  const catalog = await loadCatalog();
  const knownRepos = new Set(catalog.map((p) => p.repo).filter(Boolean));
  const intros = fs.existsSync(INTROS_FILE) ? JSON.parse(fs.readFileSync(INTROS_FILE, 'utf8')) : {};

  // 插件元数据（每周刷新 desc/category/latest）
  for (const p of catalog) {
    const prev = data.plugins[p.name] || {};
    data.plugins[p.name] = {
      name: p.name,
      title: p.title,
      repo: p.repo,
      category: p.category,
      desc: p.desc,
      latest: p.latest || prev.latest || 0,
      intro: intros[p.name] || prev.intro || '',
    };
  }

  // 回填的周：当前周 + 之前 WEEKS-1 周
  const weekKeys = [];
  for (let i = WEEKS - 1; i >= 0; i -= 1) weekKeys.push(shiftWeek(current.key, -i));

  // 使用量：只查不带 scope 的包（npm 批量接口限制）
  const npmNames = catalog.map((p) => p.name).filter((n) => n && !n.startsWith('@'));
  log(`使用量候选：${npmNames.length} 个包（跳过 ${catalog.length - npmNames.length} 个 scoped 包）`);
  const usageWeeks = await collectUsage(weekKeys, npmNames);
  for (const wk of weekKeys) {
    const usage = usageWeeks[wk] || {};
    if (!Object.keys(usage).length) continue;
    data.weeks[wk] = data.weeks[wk] || { usage: {}, stars: {}, newPlugins: [] };
    data.weeks[wk].usage = usage;
  }

  // Star 快照（只有当前周）
  const stars = await collectStars(knownRepos);
  if (stars && Object.keys(stars).length) {
    const snapshot = {};
    for (const [repo, v] of Object.entries(stars)) snapshot[repo] = v.stars;
    data.weeks[current.key] = data.weeks[current.key] || { usage: {}, stars: {}, newPlugins: [] };
    data.weeks[current.key].stars = snapshot;
  }

  // 本周新增：清单里最近 7 天有发布
  const nowSec = Math.floor(Date.now() / 1000);
  const fresh = catalog
    .filter((p) => p.latest && nowSec - p.latest < 7 * 86400)
    .sort((a, b) => b.latest - a.latest)
    .slice(0, TOP_N)
    .map((p) => ({
      name: p.name,
      repo: p.repo,
      category: p.category,
      published: p.latest,
      desc: short(p.desc, 80),
    }));
  data.weeks[current.key] = data.weeks[current.key] || { usage: {}, stars: {}, newPlugins: [] };
  data.weeks[current.key].newPlugins = fresh;

  data.meta = {
    generatedAt: new Date().toISOString(),
    catalogCount: catalog.length,
    repoCount: knownRepos.size,
    timezone: 'Asia/Shanghai',
    notes: {
      usage: 'npm 每周下载次数（周一~周日），scoped 包暂不参与',
      stars: 'GitHub 仓库 star 数，每周记录一次快照',
      catalog: CATALOG_URL,
    },
  };

  fs.writeFileSync(DATA_FILE, JSON.stringify(data));
  const allWeeks = Object.keys(data.weeks).sort();
  log(`data.json 已写入：${allWeeks.length} 周（${allWeeks[0]} ~ ${allWeeks[allWeeks.length - 1]}）`);

  // 周报主体用上一个完整周；若还没有，退回当前周
  const rk = data.weeks[reportKey] && Object.keys(data.weeks[reportKey].usage || {}).length ? reportKey : current.key;
  const md = buildMarkdown(data, rk);
  fs.writeFileSync(path.join(REPORT_DIR, `${rk}.md`), md, 'utf8');
  renderHtml(data, reportKey ? (data.weeks[reportKey] ? reportKey : current.key) : current.key);
  log(`已生成 ${path.join(REPORT_DIR, `${rk}.md`)}`);
  process.stdout.write(`${md}\n`);
}

main().catch((e) => {
  log(`失败：${e && e.stack ? e.stack : e}`);
  process.exitCode = 1;
});
