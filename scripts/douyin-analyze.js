/**
 * 抖音视频自动解读（李大霄）—— 与 B站链路并行的完整流水线
 *
 * 流程：主页抓列表 → 过滤(时间/已处理/冷却) → 详情 → 文本(官方文本或 whisper)
 *       → LLM 结构化解读 → 写 videos.json + views-lite → 企微/工作台推送
 *
 * Cookie 只从 DOUYIN_COOKIE 环境变量或 --cookie-file 读取（文件放 temp/，已 gitignore）。
 *
 * 用法：
 *   node scripts/douyin-analyze.js --cookie-file temp/douyin_cookie.txt [--count 5] [--dry-run]
 *   node scripts/douyin-analyze.js --cookie-file temp/douyin_cookie.txt --all   # 不过滤 7 天新鲜度
 *
 * 环境变量：
 *   DOUYIN_MAX_AGE_HOURS   只处理 N 小时内发布的视频，默认 168（7 天），0=不限
 *   DOUYIN_MAX_PER_RUN     每次最多处理几条，默认 2
 *   DOUYIN_WHISPER_MODEL   whisper 模型，默认 base；离线传本地目录（如 temp/whisper-base）
 *   WECHAT_WEBHOOK         企微机器人（可选）
 *   SCORING_PUSH_URL/TOKEN 工作台回调（可选，fail-soft）
 */
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import 'dotenv/config';
import { chatJSON, resolvePrimaryModel } from './utils/llm.js';
import { buildAnalysisPrompt, ANALYSIS_SYSTEM_PROMPT } from './utils/analysis-prompt.js';
import { currentSchema } from './utils/schema-version.js';
import { buildViewsLite } from './build-views-lite.js';
import { truncateByBytes } from './utils/text.js';
import {
  arg, sleep, resolveCookie, resolveChrome, openBrowser, newLoggedContext,
  collectPosts, fetchDetail, extractNativeText, pickVideoUrl, downloadVideo,
  transcribe, formatDate, DEFAULT_SEC_UID
} from './utils/douyin.js';

const DATA_PATH = path.resolve('public/data/videos.json');
const FAIL_PATH = path.resolve('public/data/douyin_failures.json');
const TRANSCRIPT_DIR = path.resolve('public/data/transcripts');
const TEMP_DIR = path.resolve('temp');

const SEC_UID = process.env.DOUYIN_SEC_UID || DEFAULT_SEC_UID;
const MAX_AGE_HOURS = Number(process.env.DOUYIN_MAX_AGE_HOURS ?? 168);
const MAX_PER_RUN = Math.max(1, Number(process.env.DOUYIN_MAX_PER_RUN || 2));
const WHISPER_MODEL = process.env.DOUYIN_WHISPER_MODEL || process.env.WHISPER_MODEL || 'base';
const DRY_RUN = process.argv.includes('--dry-run');
const ALL = process.argv.includes('--all');

function readJson(p, dflt) {
  try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { return dflt; }
}

function noteFailure(bvid, error) {
  const map = readJson(FAIL_PATH, {});
  const prev = map[bvid] || { count: 0 };
  map[bvid] = { count: prev.count + 1, lastAt: new Date().toISOString(), lastError: String(error || '').slice(0, 200) };
  fs.mkdirSync(path.dirname(FAIL_PATH), { recursive: true });
  fs.writeFileSync(FAIL_PATH, JSON.stringify(map, null, 2), 'utf-8');
  console.log(`   ↳ 记为失败第 ${map[bvid].count} 次: ${map[bvid].lastError}`);
}

function clearFailure(bvid) {
  const map = readJson(FAIL_PATH, {});
  if (map[bvid]) {
    delete map[bvid];
    fs.writeFileSync(FAIL_PATH, JSON.stringify(map, null, 2), 'utf-8');
  }
}

/** 连续失败 ≥3 次后冷却 24 小时，避免无限重试烧 LLM/带宽 */
function inCooldown(bvid) {
  const rec = readJson(FAIL_PATH, {})[bvid];
  if (!rec || rec.count < 3) return false;
  if (rec.skip) return true;  // 无实质内容的条目（图文/占位音频）永久跳过
  const hours = Math.min(24 * Math.pow(2, rec.count - 3), 24 * 7);
  return Date.now() - new Date(rec.lastAt || 0).getTime() < hours * 3600000;
}

/** 无实质内容（图文/纯音频）的条目：记为 skip，不再重试 */
function noteSkip(bvid, reason) {
  const map = readJson(FAIL_PATH, {});
  map[bvid] = { count: 3, skip: true, lastAt: new Date().toISOString(), lastError: reason };
  fs.mkdirSync(path.dirname(FAIL_PATH), { recursive: true });
  fs.writeFileSync(FAIL_PATH, JSON.stringify(map, null, 2), 'utf-8');
  console.log(`   ↳ 无实质内容，跳过后续重试: ${reason}`);
}

/** 转录存档：抖音 id 用 dy_ 前缀，避免与 BV 号冲突 */
function saveDouyinTranscript(awemeId, text) {
  fs.mkdirSync(TRANSCRIPT_DIR, { recursive: true });
  const name = `dy_${awemeId}.txt`;
  const abs = path.join(TRANSCRIPT_DIR, name);
  fs.writeFileSync(abs, text, 'utf-8');
  return { ref: `data/transcripts/${name}`, chars: text.length };
}

async function getText(page, detail, awemeId) {
  const native = extractNativeText(detail);
  if (native) return { text: native, source: 'douyin-native-text' };

  const picked = pickVideoUrl(detail);
  if (!picked) {
    const err = new Error('无实质视频流（图文/占位音频，aweme_type=' + (detail?.aweme_type || '?') + '）');
    err.noContent = true;
    throw err;
  }
  const mp4 = path.join(TEMP_DIR, `douyin_${awemeId}.mp4`);
  const bytes = await downloadVideo(picked.urls, mp4);
  console.log(`   视频已下载 ${(bytes / 1048576).toFixed(1)} MB（${picked.label}）`);
  let result;
  try {
    console.log(`   faster-whisper(${WHISPER_MODEL}) 转录中...`);
    result = transcribe(mp4, WHISPER_MODEL);
  } finally {
    try { fs.unlinkSync(mp4); } catch { /* ignore */ }
  }
  return { text: result.text, source: result.language === 'zh' ? 'whisper-zh' : 'whisper' };
}

async function analyze(text, title, date, awemeId) {
  // Whisper base 常出繁体；提示词已有"自行纠正错别字"，这里再明确一句口径
  const source = `（转录稿为口语或繁体，请按简体中文理解）\n${text}`;
  const prompt = buildAnalysisPrompt({ text: source, date, bvid: awemeId, knownTitle: title });
  const result = await chatJSON(ANALYSIS_SYSTEM_PROMPT, prompt, {
    temperature: 0.2,
    maxTokens: Number(process.env.LLM_JSON_MAX_TOKENS || 32768),
    timeout: 3000000
  });
  result.schema_version = currentSchema().schema_version;
  result.llm_model = resolvePrimaryModel();
  return result;
}

async function notifyScoring(entries) {
  const url = process.env.SCORING_PUSH_URL;
  if (!url || !entries.length) return;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Lidx-Token': process.env.SCORING_PUSH_TOKEN || '' },
      body: JSON.stringify({ entries })
    });
    console.log('[scoring-push]', res.status, (await res.text()).slice(0, 200));
  } catch (e) {
    console.warn('[scoring-push] failed:', e.message);
  }
}

async function pushWechat(entry) {
  const webhook = process.env.WECHAT_WEBHOOK;
  if (!webhook) { console.log('⚠️ 未配置 WECHAT_WEBHOOK，跳过推送'); return false; }
  const site = 'https://xiaopage.1213962718.workers.dev';
  const labels = { a_share: 'A股', us: '美股', hk: '港股', other: '其他', mixed: '多市场', unstated: '未指明' };
  const bits = [];
  if (entry.market) bits.push(`市场：${labels[entry.market] || entry.market}`);
  if (entry.direction) bits.push(`方向：${entry.direction}`);
  if (Number.isFinite(entry.sentiment_score)) bits.push(`情绪：${entry.sentiment_score}/100`);
  const content = `**【李大霄·抖音】${entry.title || '未命名'}**\n`
    + `[站内解读](${site}/#/analysis/${entry.id})｜[原视频](${entry.source_url})\n\n`
    + `${String(entry.summary || '').trim() || '暂无摘要'}\n`
    + (bits.length ? `> ${bits.join('｜')}` : '');
  try {
    await axios.post(webhook, {
      msgtype: 'markdown',
      markdown: { content: truncateByBytes(content, 3800) }
    }, { timeout: 15000 });
    console.log('📲 企微推送成功');
    return true;
  } catch (e) {
    console.error('❌ 企微推送失败:', e.response?.data || e.message);
    return false;
  }
}

async function main() {
  const cookie = resolveCookie(arg('--cookie-file', ''));
  if (!cookie) {
    console.error('缺少 Cookie：设置 DOUYIN_COOKIE 或 --cookie-file temp/douyin_cookie.txt');
    process.exit(1);
  }
  const chromePath = resolveChrome(arg('--chrome', ''));
  const data = readJson(DATA_PATH, []);
  const processed = new Set(data.flatMap(v => [v.id, v.bvid]).filter(Boolean).map(String));

  const browser = await openBrowser(chromePath);
  try {
    const ctx = await newLoggedContext(browser, cookie);
    const page = await ctx.newPage();

    console.log(`采集主页作品：${SEC_UID}`);
    const posts = await collectPosts(page, { secUid: SEC_UID, count: 15 });
    console.log(`抓到 ${posts.length} 条候选`);
    // ★ 抓到 0 条 = Cookie 失效/风控/页面改版。必须抛错让 job 变红，
    //   否则定时任务每轮都 success 但零产出，静默断流很难发现（B站链路吃过这个亏）。
    if (!posts.length) {
      throw new Error('抖音主页未抓到任何作品（Cookie 过期 / 风控 / 页面改版），本次视为失败');
    }

    const nowSec = Date.now() / 1000;
    const candidates = posts
      .filter(p => !processed.has(String(p.aweme_id)))
      .filter(p => ALL || !MAX_AGE_HOURS || (nowSec - p.create_time) <= MAX_AGE_HOURS * 3600)
      .filter(p => !inCooldown(String(p.aweme_id)))
      .sort((a, b) => b.create_time - a.create_time);

    console.log(`待处理 ${candidates.length} 条（已处理跳过 ${posts.length - candidates.length}）`);

    let ok = 0, fail = 0;
    for (const post of candidates.slice(0, MAX_PER_RUN)) {
      const id = String(post.aweme_id);
      const date = formatDate(post.create_time);
      console.log(`\n—— ${id} ${date} ${post.desc.slice(0, 40)}`);
      try {
        const detail = await fetchDetail(page, id);
        if (!detail) throw new Error('拿不到视频详情');

        const { text, source } = await getText(page, detail, id);
        const title = String(detail.desc || post.desc || '').split('#')[0].trim() || `抖音视频 ${id}`;
        const archived = saveDouyinTranscript(id, text);
        console.log(`   文本 ${archived.chars} 字（${source}）→ ${archived.ref}`);

        const entry = await analyze(text, title, date, id);
        Object.assign(entry, {
          id, bvid: id, title, date,
          platform: 'douyin',
          source_url: `https://www.douyin.com/video/${id}`,
          transcript_ref: archived.ref,
          transcript_chars: archived.chars,
          transcript_source: source,
          transcript_saved_at: new Date().toISOString()
        });

        if (DRY_RUN) {
          console.log('   [dry-run] 不写库、不推送。解读摘要：', String(entry.summary || '').slice(0, 120));
        } else {
          data.unshift(entry);
          fs.writeFileSync(DATA_PATH, JSON.stringify(data, null, 2), 'utf-8');
          try { buildViewsLite(); } catch (e) { console.error('[views-lite] 生成失败:', e.message); }
          await notifyScoring([entry, ...data.slice(1, 3)]);
          await pushWechat(entry);
        }
        clearFailure(id);
        ok++;
      } catch (e) {
        if (e.noContent) {
          console.log(`   ⏭ 跳过: ${e.message}`);
          if (!DRY_RUN) noteSkip(id, e.message);
          continue;
        }
        fail++;
        console.error(`   ❌ 处理失败: ${e.message}`);
        if (!DRY_RUN) noteFailure(id, e.message);
      }
      await sleep(3000);
    }

    console.log(`\n完成：成功 ${ok} 条，失败 ${fail} 条${DRY_RUN ? '（dry-run）' : ''}`);
  } finally {
    await browser.close();
  }
}

main().catch(e => {
  console.error('流程失败:', e.message);
  process.exit(1);
});
