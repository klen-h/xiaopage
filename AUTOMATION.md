# AI 视频解析平台 - 自动化数据更新指南

本平台支持通过自动化脚本快速从 Bilibili 视频中提取分析数据。

## 准备工作

1.  **安装必要工具**：
    -   安装 [yt-dlp](https://github.com/yt-dlp/yt-dlp) 用于视频下载。
    -   确保本地有 Node.js 环境。

2.  **配置 API 密钥**：
    -   复制 `.env.example` 为 `.env`。
    -   填入你的 `OPENAI_API_KEY`（用于 Whisper 语音转文字和 LLM 分析）。

3.  **安装依赖**：
    ```bash
    npm install
    ```

## 自动化运行步骤

运行以下命令，替换 `<B站视频链接>` 为你想分析的视频：

```bash
node scripts/analyze-video.js "https://www.bilibili.com/video/BV1xxxxxx"
```

### 脚本工作流程：
1.  **下载音频**：自动提取视频中的音频流。
2.  **语音转文字**：调用 OpenAI Whisper 将音频转录为文本。
3.  **AI 深度分析**：将转录文本发送给 LLM（如 GPT-4o），按照 `AnalysisItem` 格式自动生成标题、总结、核心观点、策略博弈等 JSON 数据。
4.  **自动更新**：分析结果将自动追加到 `src/data/videos.json`，刷新页面即可看到新内容。

## 多 UP 主支持

`scripts/analyze-video.js --check-new` 会依次处理 `TARGETS` 里的所有 UP 主：

| UP 主 | UID | 处理方式 |
| --- | --- | --- |
| 李大霄 | `BILI_UID`（默认 2137589551） | 生成结构化 JSON，写入 `public/data/videos.json`，推送站内分析页链接 |
| 额外 UP 主 | `EXTRA_UPS`（默认 `1039025435,584685158,520819684,290548469`，即 战国时代_姜汁汽水 / 正解局 / 小Lin说 / 冲浪普拉斯） | 只做文字解读，直接推送企微，不入库 |

可用 `node scripts/analyze-video.js --list-targets` 查看当前生效的 UP 主清单。

### 抖音源（李大霄，2026-12-17 接入）

李大霄已主要在抖音更新，B站近期多是无内容的 7~29 秒占位视频。抖音作为**并行链路**，
与 B站共用 `videos.json` / `views-lite.json` / 同一套解读提示词，但**独立运行**：

```bash
# 首次：装 Playwright（浏览器用项目根的 chrome-win64/chrome.exe，无需 playwright install）
npm i -D playwright

# Cookie 放 temp/douyin_cookie.txt（已 gitignore），整段从浏览器复制，不要提交
node scripts/douyin-analyze.js --cookie-file temp/douyin_cookie.txt --count 5
# 先验证不写库：加 --dry-run；补历史旧片：加 --all（默认只处理 7 天内）
```

流程：主页抓作品列表 → 按发布时间/已处理去重/失败冷却过滤 → 抓详情 → 抖音自带文本优先，
否则下载最低码率 mp4 + faster-whisper 转录 → LLM 结构化解读 → 写 `videos.json` + 重建
`views-lite.json` → 企微/工作台推送（fail-soft）。

要点：

- **去重 key 是 aweme_id**（纯数字），写进 `id`/`bvid`；新增 `platform: 'douyin'` 与
  `source_url` 字段，详情页会显示「观看抖音原视频」按钮。下游 stock-scoring 若按 bvid
  拼 B站链接需自行适配 `platform`。
- 转录存 `public/data/transcripts/dy_<aweme_id>.txt`（`dy_` 前缀避免与 BV 号冲突）。
- `aweme_type=163`（图文/占位音频）无实质语音，自动跳过并记入 `douyin_failures.json`，不重试。
- 连续失败 ≥3 次进冷却（24h→48h…封顶 7 天），成功即清空。
- 环境变量：`DOUYIN_COOKIE` / `DOUYIN_SEC_UID` / `DOUYIN_MAX_AGE_HOURS`（默认 168）
  / `DOUYIN_MAX_PER_RUN`（默认 2）/ `DOUYIN_WHISPER_MODEL`（离线可传本地目录如 `temp/whisper-base`）。
- 离线环境下载 Whisper 模型：`hf download Systran/faster-whisper-base --local-dir temp/whisper-base`
  （HuggingFace 直连不通时设 `HF_ENDPOINT=https://hf-mirror.com`）。`faster-whisper` 需
  `av 12~13`（av 19 会因 `metadata_errors` 参数不兼容而报错）。

**定时（GitHub Actions）**：`.github/workflows/check-douyin.yml`，每小时整点（UTC）跑，
与 B站共用 `concurrency: check-bilibili` 串行（两者都写 `videos.json`，不能并发）。
需在仓库 Secrets 配置：

| Secret | 说明 |
| --- | --- |
| `DOUYIN_COOKIE` | **必需**。从浏览器复制的整段抖音 Cookie（失效后 job 会变红，重新导出更新即可） |
| `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` / `LLM_FALLBACK_MODELS` | 复用 B站链路的同名 Secret |
| `WECHAT_WEBHOOK` | 可选，企微推送 |
| `SCORING_PUSH_URL` / `SCORING_PUSH_TOKEN` | 可选，工作台视角卡回调 |

Actions 上会自动 `npx playwright install --with-deps chromium`，脚本发现没有本地
`chrome-win64/chrome.exe` 时改用 Playwright 自带 Chromium。若抖音对无头 Chromium 风控，
可改用持久化真实浏览器 profile（本地调试先验证）。手动触发可选 `dry_run=1` / `all_history=1`。

备用 UID（想加时把 UID 追加到 `EXTRA_UPS` 即可，脚本里已配好显示名）：

| UP 主 | UID |
| --- | --- |
| 烈火眼镜（盘面、基金从业资质，高频） | `485083371` |
| 银行螺丝钉（指数估值/定投） | `20763555` |
| 温义飞今天插旗了吗（财经评论，高频） | `508709785` |
| 史诗级韭菜（经济分析/投资框架，高频） | `322005137` |

相关环境变量：

| 变量 | 说明 |
| --- | --- |
| `EXTRA_UPS` | 额外 UP 主 UID，逗号分隔；留空用默认值，设为 `-` 之类无效值可清空 |
| `EXTRA_UP_MAX_DURATION` | 额外 UP 主视频时长上限（秒），默认 7200（120 分钟） |
| `EXTRA_UP_MAX_PER_RUN` | 每次运行最多处理几个额外 UP 主视频，默认 1（定时器每 30 分钟一次，足够及时） |
| `EXTRA_WECHAT_WEBHOOK` | 可选，额外 UP 主推送到另一个企微群；不配则与李大霄同一个群 |
| `TRANSCRIPT_MAX_CHARS` | 单条转录送给 LLM 的字符上限，默认 80000，超长按头 60% + 尾 40% 截取 |
| `ONLY_LATEST` | 默认只处理每个 UP 的**最新一条**视频，不补推历史（设 `0` 恢复逐条补历史） |
| `EXTRA_UP_MAX_AGE_HOURS` | 文字解读模式只推送 N 小时内发布的视频，默认 168（7 天），`0` 为不限 |
| `WHISPER_MODEL` | 可选，faster-whisper 模型大小（base/small/medium），默认 base；换模型后记得同步更新 workflow 里的 `whisper-model-base-` 缓存 key |

说明：

- 额外 UP 主的已处理记录写在 `public/data/up_<uid>_state.json`，只保留最近 100 条，避免重复推送。
- 文字解读固定结构和 700 字长度上限，超过企微 4096 字节限制会自动按字节截断并提示「内容过长已截断」。
- 长视频会走 faster-whisper 语音转录（耗时约为视频时长的 0.3~0.7 倍），因此 workflow 超时放宽到 120 分钟，并加了 `concurrency` 串行锁：定时器每 30 分钟触发一次时，同时只会有一个任务在跑，避免重复推送。

本地调试（跳过下载和转录，直接用现成文本测解读）：

```bash
# 只打印解读结果
node scripts/analyze-video.js --text-from-file temp/transcript.txt
# 顺便推送企微（后面跟 BV 号用于生成原视频链接）
node scripts/analyze-video.js --text-from-file temp/transcript.txt --push BV1xxxxxxxx
```

## 推送到 stock-scoring 工作台（李大霄视角卡）

2026-10-25 起接入：LLM 输出解读的**时刻**，`analyze-video.js` 会实时 POST 回调
stock-scoring-v2 后端（事件驱动，不是等对方轮询）。要点：

- **payload 直接带内容**（新解读 + 前 2 条）：本脚本跑在 Actions runner 内，此刻
  `public/data/videos.json` 还没 commit 回 GitHub，对方回拉 raw 必拿旧数据；
  带「前两条」是为了自愈——偶发推送失败时，下一条视频的推送会顺带补上。
- **fail-soft**：推送失败只 `[scoring-push] failed` 警告，不阻断写文件/企微推送。
- 环境变量（GitHub Secrets，本地 .env 同名）：

| 变量 | 说明 |
| --- | --- |
| `SCORING_PUSH_URL` | 对方后端 `https://<render>/api/market/lidaxiao/push`；不配置 = 静默关闭 |
| `SCORING_PUSH_TOKEN` | 共享密钥，与对方 Render env `LIDX_PUSH_TOKEN` 配同一个值 |

- 对方侧的接收/归一/卡片见其仓库 `backend/app/lidaxiao_views.py` 模块头（含"不进决策链"预登记声明）。

## 李大霄评论区情绪风向标（2026-12-13）

用户："爬取李大霄的评论区，整合恶评率和好评率作为市场情绪的风向标"。

```bash
node scripts/fetch-comments.js                 # 最近 3 条视频
node scripts/fetch-comments.js --videos 5      # 最近 5 条
node scripts/fetch-comments.js --dry-run       # 只写本地、不推送
```

定时：`.github/workflows/comment-sentiment.yml`，每天北京时间 21:00（UTC 13:00）。

### 前提条件

| 变量 | 说明 |
| --- | --- |
| `BILI_COOKIE` | **必需**。实测无 Cookie 时 `x/v2/reply/main` 返回 `-352` 风控；带上后同一请求 code=0、正常返回 20 条评论。与视频转录链路共用同一个 Secret。 |
| `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` | 情感三分类。不配则降级为词表口径（识别不了反话），输出里标 `model=lexicon-fallback`，前端会 explicit 提示。 |
| `SCORING_PUSH_URL` / `SCORING_PUSH_TOKEN` | 复用视角卡的 Secret。脚本自动把 `.../lidaxiao/push` 推导为 `.../lidaxiao/comments/push`，**不新增 Secret**。 |

### 口径与红线

- 链路：`videos.json` 取最近 N 条合法 bvid → `x/web-interface/view` 拿 aid →
  `x/v2/reply/main` 翻页（默认 3 页 × 20 条）→ LLM 三分类（好评/恶评/中性）→ 聚合比例。
- **只存聚合计数**：本地 `public/data/comment_sentiment.json` 与上游表都不含评论原文、
  用户名、UID、rpid、时间。文本只在内存里过一遍 LLM，用完即弃。
- 为什么不用关键词词典：李大霄评论区反讽密度极高（"神预测""又对了"常是嘲讽），
  词典会把反话判成好评，方向正好反过来。
- 抓取强度：每次最多 3 条视频 × 3 页，页间 sleep 1.5s，视频间 3s。
- **返回格式兼容**（2026-12-13 回测踩坑）：模型有时返回纯字符串数组
  `["negative", ...]` 而不是 `[{"i":0,"label":"negative"}]`，旧解析会整批抛
  `'str' object has no attribute 'get'`。`parseLabels()` 现已兼容三种形态：
  对象数组 / 字符串数组 / `{results:[...]}` 包装；无法识别的一律留 `neutral`。
  该函数已导出（`node tmp_test_parse.js` 式单测 6/6 通过），且加了执行守卫 ——
  import 时不会误触发爬虫。
- ❗恶评率高 ≠ 看空信号。该指标**未做预登记回测**，前端只写"情绪偏冷/偏暖"，
  不给买卖建议、不进决策链（与李大霄视角卡同级）。

## LLM 配置与故障排查

统一由 `scripts/utils/llm.js` 负责调用（OpenAI 兼容接口），相关环境变量：

| 变量 | 说明 |
| --- | --- |
| `LLM_API_KEY` | 必填 |
| `LLM_BASE_URL` | 选填，默认 `https://token.sensenova.cn/v1`，不要带 `/chat/completions` |
| `LLM_MODEL` | 选填，默认 `deepseek-v4-flash` |
| `LLM_FALLBACK_MODELS` | 选填，逗号分隔的显式备选模型 |
| `LLM_AUTO_FALLBACK` | 设为 `0` 可关闭「模型失效自动切换」 |
| `LLM_NO_JSON_FORMAT` | 设为 `1` 时不发送 `response_format`（部分模型不支持） |
| `LLM_MAX_RETRIES` | 单个模型的最大重试次数，默认 5 |
| `LLM_MIN_INTERVAL_MS` | 两次 LLM 调用之间的最小间隔，默认 8000ms，用于规避 TPM/RPM 限流 |
| `LLM_JSON_MAX_TOKENS` | 李大霄 JSON 分析的 max_tokens，默认 16384 |

诊断命令（会列出当前厂商可用模型、并做一次真实请求）：

```bash
npm run check-llm
```

常见错误：

- **HTTP 412 `Precondition Failed`（yt-dlp 取流被 B站风控拦截）**：日志里会出现 `⚠️ yt-dlp 下载音频失败` + `↪️ 改用 B站官方接口下载`，脚本会自动走 `api.bilibili.com/x/player/playurl` 直链下载（同样用 `BILI_COOKIE`）作为兜底，无需人工处理。若两级都失败，通常是 `BILI_COOKIE` 过期，重新导出 Cookie 更新 Secret 即可。

- **HTTP 404 `model is not found`**：中转站模型已下线/改名。跑 `npm run check-llm`，把 `LLM_MODEL` 改成列表中的名字即可；脚本本身也会自动切换到可用模型继续跑。
- **HTTP 401 / 403**：`LLM_API_KEY` 过期或余额不足，不会重试，直接报错。
- **HTTP 429（限流）**：脚本按 30s/60s/120s/240s/300s 指数退避重试（优先用服务端 `Retry-After`），单个模型重试用尽后自动切换到其他候选模型；同时每次调用之间至少间隔 `LLM_MIN_INTERVAL_MS`（默认 8s）。若仍频繁 429，说明免费额度 TPM/RPM 不够，可调大间隔、降低 `LLM_JSON_MAX_TOKENS`，或升级套餐。
- **每个 UP 只处理最新一条视频**：默认开启（`ONLY_LATEST=1`），新加入的 UP 主不会把历史视频一条条推出来；文字解读还会跳过 7 天前的旧视频（`EXTRA_UP_MAX_AGE_HOURS`）。

## 手动更新（回退方案）

如果自动化脚本失败，你仍然可以手动更新：
1.  打开 `src/data/videos.json`。
2.  将你生成的 JSON 数据添加到数组末尾。
3.  重新运行 `npm run build` 和 `npm run deploy` 部署。
