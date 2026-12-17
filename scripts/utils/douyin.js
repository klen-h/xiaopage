/**
 * 抖音采集公共工具（Playwright 拦截接口，不依赖第三方 CLI）
 *
 * 为什么用浏览器拦截：抖音 web 列表/详情接口要 a_bogus / x-secsdk-web-signature
 * 签名，纯 fetch 拿不到。浏览器自己算签名，我们只读响应。
 *
 * Cookie 只从环境变量或 --cookie-file 指定的文件读取；文件请放 temp/（已 gitignore）。
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { chromium } from 'playwright';

export const DEFAULT_SEC_UID = 'MS4wLjABAAAAz-Nssy-G6nNshJODTK3VpEpjWsH1pMHODDPexGS5K-D6EAo5iASK_qCGRb7M5Rbe';

export function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : dflt;
}

export function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

export function parseCookie(str) {
  return String(str || '').split(';').map((part) => {
    const idx = part.indexOf('=');
    if (idx < 1) return null;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    return name ? { name, value, domain: '.douyin.com', path: '/' } : null;
  }).filter(Boolean);
}

/** Cookie：--cookie-file 优先，其次 DOUYIN_COOKIE 环境变量 */
export function resolveCookie(cookieFile = '') {
  if (cookieFile) {
    const p = path.resolve(cookieFile);
    if (!fs.existsSync(p)) throw new Error(`Cookie 文件不存在: ${p}`);
    return fs.readFileSync(p, 'utf-8').trim();
  }
  return (process.env.DOUYIN_COOKIE || '').trim();
}

/** 浏览器：优先本地 chrome-win64/chrome.exe，否则用 Playwright 自带 Chromium */
export function resolveChrome(explicit = '') {
  if (explicit) {
    const p = path.resolve(explicit);
    if (!fs.existsSync(p)) throw new Error(`找不到浏览器: ${p}`);
    return p;
  }
  const local = path.resolve('chrome-win64/chrome.exe');
  return fs.existsSync(local) ? local : '';
}

export async function openBrowser(chromePath = '') {
  return chromium.launch({
    headless: true,
    ...(chromePath ? { executablePath: chromePath } : {}),
    // 部分风控环境需要关闭自动化特征
    args: ['--disable-blink-features=AutomationControlled']
  });
}

export async function newLoggedContext(browser, cookie) {
  const ctx = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    viewport: { width: 1440, height: 900 }
  });
  await ctx.addCookies(parseCookie(cookie));
  return ctx;
}

/** 抓用户主页作品列表：监听 aweme/post 响应 + 滚动翻页 */
export async function collectPosts(page, { secUid, count = 10, maxScrolls = 8 } = {}) {
  const collected = new Map();
  const onResp = async (res) => {
    if (!res.url().includes('/aweme/v1/web/aweme/post/')) return;
    try {
      const json = await res.json();
      for (const a of json?.aweme_list || []) {
        if (a?.aweme_id) collected.set(a.aweme_id, a);
      }
    } catch { /* 风控响应不是 JSON */ }
  };
  page.on('response', onResp);
  try {
    await page.goto(`https://www.douyin.com/user/${secUid}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(6000);
    for (let i = 0; i < maxScrolls && collected.size < count; i++) {
      await page.mouse.wheel(0, 3000);
      await page.waitForTimeout(2500);
    }
  } finally {
    page.off('response', onResp);
  }
  return [...collected.values()].slice(0, count).map(v => ({
    aweme_id: v.aweme_id,
    desc: v.desc || '',
    create_time: v.create_time || 0,
    duration_ms: v.duration || 0,
    share_url: `https://www.douyin.com/video/${v.aweme_id}`
  }));
}

/** 抓单个作品详情：监听 aweme/detail 响应 */
export async function fetchDetail(page, awemeId) {
  let detail = null;
  const onResp = async (res) => {
    if (!res.url().includes('/aweme/v1/web/aweme/detail/')) return;
    try { detail = await res.json(); } catch { /* ignore */ }
  };
  page.on('response', onResp);
  try {
    await page.goto(`https://www.douyin.com/video/${awemeId}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(8000);
  } finally {
    page.off('response', onResp);
  }
  return detail?.aweme_detail || null;
}

/** 详情里优先取抖音自带文本；没有则返回 null 走 whisper */
export function extractNativeText(detail) {
  const vt = detail?.video_text;
  if (Array.isArray(vt) && vt.length) {
    const parts = vt.map(v => {
      if (typeof v === 'string') return v;
      if (!v || typeof v !== 'object') return '';
      return v.text || v.content || (Array.isArray(v.words) ? v.words.map(w => w.text || '').join('') : '');
    }).filter(Boolean);
    if (parts.join('').length >= 20) return parts.join('');
  }
  return null;
}

/** 从详情里挑最低码率的 mp4 混合流（whisper 可直接解码，不需系统 ffmpeg） */
export function pickVideoUrl(detail) {
  const brs = (detail?.video?.bit_rate || [])
    .filter(b => b.format === 'mp4' && b.play_addr?.url_list?.length)
    .sort((a, b) => (a.bit_rate || 0) - (b.bit_rate || 0));
  if (brs.length) return { urls: brs[0].play_addr.url_list, label: brs[0].gear_name || 'mp4' };
  const urls = detail?.video?.download_addr?.url_list || [];
  if (urls.length && !isStaticPlaceholder(urls[0])) return { urls, label: 'download_addr' };
  // aweme_type=163：图文/固定音频，play_addr 指向 bytednsdoc 的占位 mp3，无实质语音
  const play = detail?.video?.play_addr?.url_list || [];
  if (play.length && !isStaticPlaceholder(play[0])) return { urls: play, label: 'play_addr' };
  return null;
}

function isStaticPlaceholder(url) {
  return /bytednsdoc\.com|images_no_sound/i.test(String(url));
}

export async function downloadVideo(urls, dest) {
  let res = null;
  for (const u of urls) {
    try {
      const r = await fetch(u, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.douyin.com/' },
        signal: AbortSignal.timeout(300000)
      });
      if (r.ok) { res = r; break; }
    } catch { /* 换下一个候选 */ }
  }
  if (!res) throw new Error('所有视频候选地址均下载失败');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 10000) throw new Error(`下载文件过小: ${buf.length}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
  return buf.length;
}

/** 调 Python faster-whisper 转录；modelRef 可为 'base' 或本地目录 */
export function transcribe(videoPath, modelRef = 'base') {
  const script = path.resolve('scripts/transcribe.py');
  const env = { ...process.env };
  const looksLikePath = /[\\/]/.test(modelRef) || modelRef.startsWith('.');
  if (looksLikePath) env.WHISPER_MODEL_PATH = path.resolve(modelRef);
  const out = execFileSync('python', [script, videoPath, looksLikePath ? 'base' : modelRef], {
    encoding: 'utf-8',
    timeout: 3600000,
    maxBuffer: 10 * 1024 * 1024,
    env
  });
  const json = JSON.parse(out.trim());
  if (!json.text || json.text.length < 20) throw new Error(`转录文本过短: ${json.text?.length || 0}`);
  return json;
}

/** B站时间戳（秒）→ 北京时间 YYYY-MM-DD HH:MM */
export function formatDate(sec) {
  if (!sec) return '';
  const d = new Date((Number(sec) + 8 * 3600) * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
