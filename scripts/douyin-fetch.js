/**
 * 抖音公开作品列表抓取（自研链路，不依赖第三方 CLI）
 *
 * 设计约束：
 * - Cookie 只从环境变量 DOUYIN_COOKIE 或 --cookie-file 指定的文件读取；
 *   绝不硬编码进源码、不写日志、不提交 git。cookie 文件请放 temp/（已 gitignore）。
 * - 抖音网页列表接口需要浏览器侧签名（a_bogus / x-secsdk-web-signature），
 *   纯 fetch 拿不到；这里用 Playwright 打开真实页面、拦截 aweme/post 响应。
 * - 只读公开数据；不点赞、不评论、不发布。
 *
 * 用法：
 *   node scripts/douyin-fetch.js --cookie-file temp/douyin_cookie.txt --count 5 --out public/data/douyin_posts.json
 *   或 DOUYIN_COOKIE='整段 Cookie' node scripts/douyin-fetch.js --count 5
 *
 * 浏览器：
 *   默认用项目根目录 chrome-win64/chrome.exe（用户已下载）；也可用 --chrome 指定路径。
 */
import fs from 'fs';
import path from 'path';

// 李大霄抖音主页 sec_uid（用户提供 2026-12-17）
const DEFAULT_SEC_UID = 'MS4wLjABAAAAz-Nssy-G6nNshJODTK3VpEpjWsH1pMHODDPexGS5K-D6EAo5iASK_qCGRb7M5Rbe';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : dflt;
}

const secUid = String(arg('--sec-user', DEFAULT_SEC_UID)).trim();
const count = Math.max(1, Number(arg('--count', 5)) || 5);
const outFile = arg('--out', '');
const cookieFile = arg('--cookie-file', '');
const chromeArg = arg('--chrome', '');

let cookie = process.env.DOUYIN_COOKIE || '';
if (!cookie && cookieFile) {
  try {
    cookie = fs.readFileSync(path.resolve(cookieFile), 'utf-8').trim();
  } catch (e) {
    console.error(`读取 Cookie 文件失败: ${e.message}`);
    process.exit(1);
  }
}
if (!cookie) {
  console.error('缺少 Cookie：请用 --cookie-file temp/douyin_cookie.txt 或设置 DOUYIN_COOKIE 环境变量');
  process.exit(1);
}

const chromePath = chromeArg
  ? path.resolve(chromeArg)
  : path.resolve('chrome-win64/chrome.exe');
if (!fs.existsSync(chromePath)) {
  console.error(`找不到浏览器: ${chromePath}（用 --chrome 指定路径）`);
  process.exit(1);
}

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.error('缺少 playwright，请先执行：npm i -D playwright');
  process.exit(1);
}

function parseCookie(str) {
  return str.split(';').map((part) => {
    const idx = part.indexOf('=');
    if (idx < 1) return null;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name) return null;
    return { name, value, domain: '.douyin.com', path: '/' };
  }).filter(Boolean);
}

const browser = await chromium.launch({ headless: true, executablePath: chromePath });
try {
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    viewport: { width: 1440, height: 900 }
  });
  await context.addCookies(parseCookie(cookie));
  const page = await context.newPage();

  const collected = new Map();
  page.on('response', async (res) => {
    if (!res.url().includes('/aweme/v1/web/aweme/post/')) return;
    try {
      const json = await res.json();
      for (const aweme of json?.aweme_list || []) {
        if (aweme?.aweme_id) collected.set(aweme.aweme_id, aweme);
      }
    } catch {
      // 响应体不是 JSON（风控页），忽略
    }
  });

  console.log(`打开抖音主页采集作品：${secUid}`);
  await page.goto(`https://www.douyin.com/user/${secUid}`, {
    waitUntil: 'domcontentloaded',
    timeout: 60000
  });

  // 首屏接口通常在 2~5 秒内返回；留出冗余，再滚动触发后续分页
  await page.waitForTimeout(6000);
  for (let i = 0; i < 6 && collected.size < count; i++) {
    await page.mouse.wheel(0, 3000);
    await page.waitForTimeout(2500);
  }

  const items = [...collected.values()].slice(0, count).map((v) => ({
    aweme_id: v.aweme_id,
    desc: v.desc || '',
    create_time: v.create_time || 0,
    duration: v.duration || 0,
    share_url: `https://www.douyin.com/video/${v.aweme_id}`
  }));

  if (!items.length) {
    console.error('未采集到作品：可能是 Cookie 过期、被风控，或主页未触发列表接口');
    process.exitCode = 1;
  } else {
    console.log(`采集到 ${items.length} 条：`);
    for (const it of items) console.log(`  ${it.aweme_id}  ${new Date(it.create_time * 1000).toISOString().slice(0, 16)}  ${it.desc.slice(0, 40)}`);

    const json = JSON.stringify(items, null, 2);
    if (outFile) {
      const dest = path.resolve(outFile);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, json, 'utf-8');
      console.log(`已写入 ${dest}`);
    } else {
      console.log(json);
    }
  }
} finally {
  await browser.close();
}
