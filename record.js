/**
 * withny 直播录制驱动（v2：主画面走 HLS，页面只负责评论栏）
 *
 * 为什么改：v1 把整页录屏当视频、HLS 当音频，但页面从 context 创建就开始录，
 * 而页面加载要十几秒 —— 开头十几秒是白屏，音频却已经是直播内容，音画必错位。
 *
 * v2 方案：
 *  - 视频+音频都来自 ffmpeg 直连的 IVS HLS（同一路，天然同步、原始 720p、AAC 原样 copy）
 *  - 浏览器只用来渲染右侧评论栏，录下来后裁出评论区域，合成时拼到主画面右边
 *  - 评论延迟几秒无所谓（评论本来就跟画面有延迟），但主画面绝不跑偏
 *
 * 产出：
 *  out/hls.ts        原始流（视频+音频）
 *  out/screen.webm   页面录像（全屏，用于裁评论栏）
 *  out/meta.json     标题/主播/crop 坐标
 */
const { chromium } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const API = 'https://www.withny.fun/api';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0';

const UUID = process.env.STREAM_UUID || '';
const USERNAME = process.env.STREAMER_USERNAME || '';
const MAX_SEC = Number(process.env.MAX_SEC || 0);
const OUT_DIR = process.env.OUT_DIR || 'out';
const VIEW_W = Number(process.env.VIEW_W || 1440);
const VIEW_H = Number(process.env.VIEW_H || 900);

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function loadCookies() {
  const raw = process.env.WITHNY_COOKIES || '[]';
  let arr;
  try {
    arr = JSON.parse(raw);
  } catch {
    throw new Error('WITHNY_COOKIES is not valid JSON');
  }
  if (!arr.find((c) => c.name === 'isAdult')) {
    arr.push({ name: 'isAdult', value: 'true', domain: 'www.withny.fun', path: '/' });
  }
  return arr;
}
const cookieHeader = (cookies) => cookies.map((c) => `${c.name}=${c.value}`).join('; ');

async function apiGet(pathname, cookies, timeoutMs = 20000) {
  const r = await fetch(API + pathname, {
    headers: {
      'user-agent': UA,
      accept: 'application/json, text/plain, */*',
      cookie: cookieHeader(cookies),
      origin: 'https://www.withny.fun',
      referer: 'https://www.withny.fun/',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  return { status: r.status, text };
}

async function findLive(cookies) {
  const { status, text } = await apiGet('/streams/with-rooms', cookies);
  if (status !== 200) throw new Error('with-rooms http ' + status);
  const arr = JSON.parse(text);
  if (UUID) return arr.find((s) => s.uuid === UUID) || null;
  return arr.find((s) => (s.cast?.user?.username || '').toLowerCase() === USERNAME.toLowerCase()) || null;
}

async function getPlaybackUrl(cookies) {
  const { status, text } = await apiGet(`/streams/${UUID}/playback-url`, cookies);
  if (status === 401 || status === 403) return { error: `http ${status} Unauthorized (cookie expired)` };
  if (status !== 200) return { error: `http ${status} ${text.slice(0, 100)}` };
  try {
    return { url: JSON.parse(text) };
  } catch {
    return { error: 'bad json' };
  }
}

function startFfmpeg(url, outFile) {
  // -c copy：视频音频都原样拷贝，音质零损失
  const args = [
    '-hide_banner', '-loglevel', 'warning', '-nostdin',
    '-user_agent', UA,
    '-headers', 'Referer: https://www.withny.fun/\r\nOrigin: https://www.withny.fun\r\n',
    '-i', url,
    '-c', 'copy',
    '-f', 'mpegts',
    outFile,
  ];
  const p = spawn('ffmpeg', args, { stdio: ['ignore', 'inherit', 'pipe'] });
  p.stderr.on('data', (d) => {
    const s = d.toString();
    if (/error|failed|401|403|corrupt/i.test(s)) log('ffmpeg:', s.trim().slice(0, 180));
  });
  return p;
}

async function dismissPopups(page) {
  for (const label of ['はい', '閉じる', 'OK', '後で']) {
    try {
      const btn = page.locator('button', { hasText: label }).first();
      if ((await btn.count()) && (await btn.isVisible().catch(() => false))) {
        await btn.click({ timeout: 3000, force: true }).catch(() => {});
        log('dismissed popup:', label);
      }
    } catch {}
  }
  try {
    await page.evaluate(() => {
      document.querySelectorAll('input[type=checkbox]').forEach((c) => {
        if (!c.checked) c.click();
      });
    });
  } catch {}
}

/** 量出右侧评论栏的屏幕坐标（用于事后 crop） */
async function measureChatBox(page) {
  const box = await page.evaluate(() => {
    const pick = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 180 || r.width > 700) return null;
      if (r.height < 400) return null;
      return { x: Math.round(Math.max(0, r.x)), y: Math.round(Math.max(0, r.y)), w: Math.round(r.width), h: Math.round(r.height) };
    };
    // 首选：稳定的评论 feed 结构，往上找整栏
    const feed = document.querySelector('.p-comment-feed');
    if (feed) {
      let el = feed;
      for (let i = 0; i < 4 && el; i++) {
        const b = pick(el);
        if (b) return b;
        el = el.parentElement;
      }
    }
    // 备选：文本启发式，取面积最大的右栏
    const cands = [];
    for (const el of document.querySelectorAll('div, aside, section')) {
      const t = el.innerText || '';
      if (!/ピン留め|コメント|チャット/.test(t)) continue;
      const b = pick(el);
      if (b) cands.push({ ...b, area: b.w * b.h });
    }
    if (!cands.length) return null;
    cands.sort((a, b) => b.area - a.area);
    return cands[0];
  }).catch(() => null);
  return box;
}

/** 反复等评论栏出现（页面加载慢是常态） */
async function waitChatBox(page, tries, intervalMs) {
  for (let i = 0; i < tries; i++) {
    const box = await measureChatBox(page);
    if (box) return box;
    await page.waitForTimeout(intervalMs);
  }
  return null;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const cookies = loadCookies();
  if (!UUID) throw new Error('STREAM_UUID required');

  log('stream:', UUID, 'username:', USERNAME);

  const live = await findLive(cookies).catch((e) => {
    log('findLive failed:', e.message);
    return null;
  });
  if (!live) {
    log('stream is not live, abort (no junk output)');
    fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify({ live: false, uuid: UUID }));
    // 让 workflow 知道这是"正常跳过"（排队到轮次时主播已下播），不是录制失败
    fs.writeFileSync(path.join(OUT_DIR, 'skipped.json'), JSON.stringify({ reason: 'not_live', uuid: UUID, at: new Date().toISOString() }));
    return 0;
  }
  const meta = {
    uuid: UUID,
    username: live.cast?.user?.username || USERNAME,
    name: live.cast?.user?.name || '',
    title: live.title || '',
    startedAt: live.startedAt,
    thumbnailUrl: live.thumbnailUrl,
    streamingMethod: live.streamingMethod,
    live: true,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 2));
  // 公开仓库里日志是公开的：只打印 uuid 前缀，不打印标题/主播名
  log('stream ready:', UUID.slice(0, 8), 'method:', meta.streamingMethod || '?');

  // ---- 1) 先起 ffmpeg（音画唯一可信源）----
  const hlsPath = path.join(OUT_DIR, 'hls.ts');
  let ff = null;
  let ffRunning = false;
  let ffRestarts = 0;

  const startHls = async (file) => {
    const pb = await getPlaybackUrl(cookies);
    if (!pb.url) {
      log('playback-url failed:', pb.error);
      if (/401/.test(pb.error || '')) {
        log('!!! COOKIE EXPIRED — 需要重新导出 WITHNY_COOKIES');
        meta.error = 'cookie_expired';
        fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 2));
      }
      return false;
    }
    log('hls url ok (host:', new URL(pb.url).host, ')');
    ff = startFfmpeg(pb.url, file);
    ffRunning = true;
    ff.on('exit', (code) => {
      ffRunning = false;
      log('ffmpeg exited code=', code);
    });
    return true;
  };

  if (!(await startHls(hlsPath))) throw new Error('cannot get playback url');

  // ---- 2) 浏览器只负责评论栏 ----
  const recordDir = path.join(OUT_DIR, 'video');
  fs.mkdirSync(recordDir, { recursive: true });
  const browser = await chromium.launch({
    headless: process.env.HEADFUL === '1' ? false : true,
    args: ['--autoplay-policy=no-user-gesture-required', '--disable-dev-shm-usage', '--mute-audio'],
  });
  const context = await browser.newContext({
    viewport: { width: VIEW_W, height: VIEW_H },
    deviceScaleFactor: 1,
    userAgent: UA,
    locale: 'ja-JP',
    recordVideo: { dir: recordDir, size: { width: VIEW_W, height: VIEW_H } },
  });
  await context.addCookies(
    cookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      secure: !!c.secure,
      httpOnly: !!c.httpOnly,
      sameSite: c.sameSite || 'Lax',
      ...(c.expires && c.expires > 0 ? { expires: c.expires } : {}),
    })),
  );

  const page = await context.newPage();
  const target = `https://www.withny.fun/channels/${encodeURIComponent(meta.username)}`;
  log('open page:', target);
  await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => log('goto err', e.message));
  await page.waitForTimeout(6000);

  // 关弹窗（年龄确认/アイテム連動）——多来几轮，弹窗有时晚出现
  for (let i = 0; i < 3; i++) {
    await dismissPopups(page);
    await page.waitForTimeout(2500);
  }

  // 等评论栏真的出现：先等 90 秒，没出来再等 90 秒（页面首次加载慢是常态）
  let chatBox = await waitChatBox(page, 30, 3000);
  if (!chatBox) {
    log('chat box still missing after 90s, retry another 90s...');
    chatBox = await waitChatBox(page, 30, 3000);
  }
  // 高度截到 720：保证合成时 1:1 不缩放，评论字号保持原生大小
  if (chatBox && chatBox.h > 720) chatBox.h = 720;
  log('chat box:', JSON.stringify(chatBox));
  if (chatBox) {
    meta.chatCrop = chatBox;
    fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 2));
  } else {
    // 测不到就明确降级：合成时只用 HLS（无评论但音画绝对同步），
    // 绝不退回"整页录像+HLS音轨"——那样音画必然错位
    log('WARN: chat box not found -> will output HLS-only (no chat, no desync)');
  }
  await page.screenshot({ path: path.join(OUT_DIR, 'page-shot.png') }).catch(() => {});

  // 页面视频让它继续播（驱动评论订阅），但静音，不影响音轨来源
  const videoInfo = await page
    .evaluate(() => [...document.querySelectorAll('video')].map((v) => ({ rs: v.readyState, paused: v.paused, w: v.videoWidth, h: v.videoHeight })))
    .catch(() => []);
  log('page video:', JSON.stringify(videoInfo));

  const popupTimer = setInterval(() => dismissPopups(page).catch(() => {}), 60000);

  // ---- 3) 监控 ----
  const t0 = Date.now();
  let lastLiveCheck = 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, 15000));
    const elapsed = Math.floor((Date.now() - t0) / 1000);
    if (MAX_SEC > 0 && elapsed >= MAX_SEC) {
      log('reach MAX_SEC', MAX_SEC, 'stop');
      break;
    }
    if (elapsed > 6 * 3600) {
      log('reach 6h hard limit');
      break;
    }

    if (!ffRunning) {
      ffRestarts++;
      if (ffRestarts > 30) {
        log('too many ffmpeg restarts, stop');
        break;
      }
      log('restart ffmpeg #', ffRestarts);
      const ok2 = await startHls(path.join(OUT_DIR, `hls_part${ffRestarts}.ts`));
      if (!ok2) log('restart failed');
      await new Promise((r) => setTimeout(r, 3000));
    }

    if (Date.now() - lastLiveCheck > 60000) {
      lastLiveCheck = Date.now();
      try {
        const stillOnline = await findLive(cookies);
        if (!stillOnline) {
          log('stream ended (not in with-rooms)');
          break;
        }
      } catch (e) {
        log('live check failed:', e.message);
      }
      try {
        if (!page.url().includes('/channels/')) {
          log('page navigated away, reload');
          await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          await page.waitForTimeout(4000);
          await dismissPopups(page);
        }
      } catch {}
    }
    if (elapsed % 300 < 15) log('recording...', elapsed + 's');
  }

  clearInterval(popupTimer);
  log('stopping ffmpeg');
  try { ff && ff.kill('SIGINT'); } catch {}
  for (let i = 0; i < 12 && ffRunning; i++) await new Promise((r) => setTimeout(r, 1000));
  try { if (ffRunning) { log('ffmpeg still alive, SIGKILL'); ff.kill('SIGKILL'); } } catch {}

  log('closing browser (flush video)');
  await context.close().catch(() => {});
  await browser.close().catch(() => {});

  const webms = fs.readdirSync(recordDir).filter((f) => f.endsWith('.webm'));
  if (webms.length) {
    fs.renameSync(path.join(recordDir, webms[0]), path.join(OUT_DIR, 'screen.webm'));
    log('screen.webm size:', fs.statSync(path.join(OUT_DIR, 'screen.webm')).size);
  } else {
    log('no page video recorded');
  }
  log('hls.ts size:', fs.existsSync(hlsPath) ? fs.statSync(hlsPath).size : 0);
  return 0;
}

main()
  .then((c) => process.exit(c || 0))
  .catch((e) => {
    console.error('FATAL', e);
    process.exit(1);
  });
