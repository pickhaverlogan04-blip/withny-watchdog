/**
 * withny 直播录制驱动（v3）
 *
 * 相比 v2 增加：
 *  - 断流重连：主播卡了/OBS 重开导致 stream uuid 变化时，自动切到新 uuid 继续录，
 *    等 15 分钟还等不到才判定真下播
 *  - 声音自检：每 90 秒抽检已录分片，没有音频流或静音就自动重启 ffmpeg 重拉
 *  - 修复失败会往 TG 发告警，不会闷着录一段没声音的视频
 *
 * 音画同源：视频+音频都来自 ffmpeg 直连的 IVS HLS（-c copy），天然同步
 */
const { spawn, execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// 惰性加载 playwright：WITH_CHAT=0 时根本不需要浏览器
let chromium = null;

const API = 'https://www.withny.fun/api';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0';

let UUID = process.env.STREAM_UUID || '';
const USERNAME = process.env.STREAMER_USERNAME || '';
const MAX_SEC = Number(process.env.MAX_SEC || 0);
const OUT_DIR = process.env.OUT_DIR || 'out';
const VIEW_W = Number(process.env.VIEW_W || 1440);
const VIEW_H = Number(process.env.VIEW_H || 900);
const TG_TOKEN = process.env.TG_BOT_TOKEN || '';
const TG_CHAT = process.env.TG_CHAT_ID || '';
const GAP_TOLERANCE_MS = Number(process.env.GAP_TOLERANCE_MIN || 10) * 60 * 1000;
const AUDIO_CHECK_MS = 90 * 1000;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** 一次拉全量在播列表，本地按 uuid / username 过滤（省请求、避免竞态） */
async function fetchLiveList(cookies) {
  const { status, text } = await apiGet('/streams/with-rooms', cookies);
  if (status !== 200) throw new Error('with-rooms http ' + status);
  const arr = JSON.parse(text);
  return Array.isArray(arr) ? arr : [];
}

async function getPlaybackUrl(cookies, uuid) {
  const { status, text } = await apiGet(`/streams/${uuid}/playback-url`, cookies);
  if (status === 401 || status === 403) return { error: `http ${status} Unauthorized (cookie expired)` };
  if (status !== 200) return { error: `http ${status} ${text.slice(0, 100)}` };
  try {
    return { url: JSON.parse(text) };
  } catch {
    return { error: 'bad json' };
  }
}

function startFfmpeg(url, outFile) {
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
    if (/error|failed|401|403|corrupt/i.test(s)) log('ffmpeg:', s.trim().slice(0, 160));
  });
  return p;
}

/** 抽检一段 ts：有没有音频流、音量多少 */
function probeAudio(file) {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size < 1_500_000) return { status: 'too-small' };
  } catch {
    return { status: 'stat-fail' };
  }
  let hasAudio = false;
  try {
    const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file], {
      encoding: 'utf8',
      timeout: 30000,
    });
    hasAudio = out.trim().length > 0;
  } catch {
    return { status: 'probe-fail' };
  }
  if (!hasAudio) return { status: 'no-audio' };

  // 必须用 spawnSync 读 stderr：execFileSync 在 ffmpeg 正常退出（code 0）时不抛异常，
  // 就拿不到 volumedetect 的输出，会永远返回 unknown —— 自动修复也就永远不触发
  const r = spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], {
    encoding: 'utf8',
    timeout: 90000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const text = String(r.stderr || '') + String(r.stdout || '');
  const m = text.match(/mean_volume:\s*(-?[\d.]+)\s*dB/);
  if (!m) return { status: 'unknown' }; // 探测失败 ≠ 静音，绝不动手
  const mean = Number(m[1]);
  return { status: mean <= -80 ? 'silent' : 'ok', mean };
}

async function tgNotify(text) {
  if (!TG_TOKEN || !TG_CHAT) return;
  try {
    await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: TG_CHAT, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    log('tg notify failed:', e.message);
  }
}

/**
 * 录制结束后释放 watchdog 里的 active 记录。
 * 不释放的话，watchdog 会以为「这个主播还在录」，最长 5.5 小时不再派发 —— 那就漏录了。
 */
async function releaseActive(username) {
  const PAT = process.env.GH_PAT;
  const REPO = process.env.GH_REPO;
  if (!PAT || !REPO || !username) return;
  const key = username.toLowerCase();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const get = await fetch(`https://api.github.com/repos/${REPO}/contents/tasks.json`, {
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${PAT}`, 'user-agent': 'withny-record' },
        signal: AbortSignal.timeout(20000),
      });
      if (get.status !== 200) return;
      const j = await get.json();
      const data = JSON.parse(Buffer.from(j.content, 'base64').toString('utf8'));
      if (!data.active || !data.active[key]) return;
      delete data.active[key];
      const content = Buffer.from(JSON.stringify(data, null, 2)).toString('base64');
      const put = await fetch(`https://api.github.com/repos/${REPO}/contents/tasks.json`, {
        method: 'PUT',
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${PAT}`, 'user-agent': 'withny-record', 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'release active after record', content, sha: j.sha, branch: 'main' }),
        signal: AbortSignal.timeout(20000),
      });
      if (put.ok) {
        log('released active for', key);
        return;
      }
    } catch (e) {
      log('release active attempt failed:', e.message);
    }
    await sleep(2000);
  }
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

async function measureChatBox(page) {
  const box = await page.evaluate(() => {
    const pick = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 180 || r.width > 700) return null;
      if (r.height < 400) return null;
      return { x: Math.round(Math.max(0, r.x)), y: Math.round(Math.max(0, r.y)), w: Math.round(r.width), h: Math.round(r.height) };
    };
    const feed = document.querySelector('.p-comment-feed');
    if (feed) {
      let el = feed;
      for (let i = 0; i < 4 && el; i++) {
        const b = pick(el);
        if (b) return b;
        el = el.parentElement;
      }
    }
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

async function waitChatBox(page, tries, intervalMs) {
  for (let i = 0; i < tries; i++) {
    const box = await measureChatBox(page);
    if (box) return box;
    await page.waitForTimeout(intervalMs);
  }
  return null;
}

/**
 * 检查是否收到「结束录制」指令（bot 会把它写进 tasks.json 的 ui.stop）。
 * 收到后走正常收尾流程，后面的转码、上传 TG 照常执行——不是取消 run。
 */
async function checkStopRequest(uuid) {
  const PAT = process.env.GH_PAT;
  const REPO = process.env.GH_REPO;
  if (!PAT || !REPO) return false;
  const ac = new AbortController();
  const timer = setTimeout(() => { try { ac.abort(); } catch {} }, 12000);
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/contents/tasks.json`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${PAT}`, 'user-agent': 'withny-record' },
      signal: ac.signal,
    });
    if (r.status !== 200) return false;
    const j = await r.json();
    const d = JSON.parse(Buffer.from(j.content, 'base64').toString('utf8'));
    return !!(d.ui && d.ui.stop && d.ui.stop.uuid === uuid);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const cookies = loadCookies();
  if (!UUID) throw new Error('STREAM_UUID required');

  let live = (await fetchLiveList(cookies).catch(() => [])).find((s) => s.uuid === UUID) || null;
  if (!live && USERNAME) {
    const list = await fetchLiveList(cookies).catch(() => []);
    live = list.find((s) => (s.cast?.user?.username || '').toLowerCase() === USERNAME.toLowerCase()) || null;
    if (live) UUID = live.uuid;
  }
  if (!live) {
    log('stream is not live, abort (no junk output)');
    fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify({ live: false, uuid: UUID }));
    fs.writeFileSync(path.join(OUT_DIR, 'skipped.json'), JSON.stringify({ reason: 'not_live', at: new Date().toISOString() }));
    return 0;
  }

  let streamUsername = live.cast?.user?.username || USERNAME;
  const meta = {
    uuid: UUID,
    username: streamUsername,
    name: live.cast?.user?.name || '',
    title: live.title || '',
    startedAt: live.startedAt,
    thumbnailUrl: live.thumbnailUrl,
    streamingMethod: live.streamingMethod,
    live: true,
    reconnects: 0,
    audioFixes: 0,
    segments: [],
  };
  fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 2));
  log('stream ready:', UUID.slice(0, 8), 'method:', meta.streamingMethod || '?');

  // ---- ffmpeg 管理 ----
  let partIndex = 0;
  let ff = null;
  let ffRunning = false;
  let currentFile = path.join(OUT_DIR, 'hls.ts');

  const startHls = async (file) => {
    const pb = await getPlaybackUrl(cookies, UUID);
    if (!pb.url) {
      log('playback-url failed:', pb.error);
      if (/401/.test(pb.error || '')) {
        log('!!! COOKIE EXPIRED — 需要重新导出 WITHNY_COOKIES');
        meta.error = 'cookie_expired';
        fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 2));
      }
      return false;
    }
    ff = startFfmpeg(pb.url, file);
    ffRunning = true;
    currentFile = file;
    ff.on('exit', (code) => {
      ffRunning = false;
      log('ffmpeg exited code=', code);
    });
    return true;
  };

  const restartFfmpeg = async (reason) => {
    try { ff && ff.kill('SIGINT'); } catch {}
    for (let i = 0; i < 10 && ffRunning; i++) await sleep(1000);
    try { if (ffRunning) ff.kill('SIGKILL'); } catch {}
    partIndex++;
    const file = path.join(OUT_DIR, `hls_part${partIndex}.ts`);
    log(`restart ffmpeg #${partIndex} (${reason})`);
    const ok = await startHls(file);
    if (ok) meta.segments.push({ part: partIndex, at: new Date().toISOString(), reason });
    return ok;
  };

  if (!(await startHls(currentFile))) throw new Error('cannot get playback url');

  // ---- 浏览器录评论栏（默认关闭：用户要纯净主播画面）----
  // 想恢复"右边带评论栏"时，把 workflow 里的 WITH_CHAT 改成 '1' 即可
  const WITH_CHAT = process.env.WITH_CHAT === '1';
  let browser = null;
  let context = null;
  let page = null;
  let channelUrl = '';
  let popupTimer = null;

  if (WITH_CHAT) {
    chromium = require('playwright').chromium;
    const recordDir = path.join(OUT_DIR, 'video');
    fs.mkdirSync(recordDir, { recursive: true });
    browser = await chromium.launch({
      headless: process.env.HEADFUL === '1' ? false : true,
      args: ['--autoplay-policy=no-user-gesture-required', '--disable-dev-shm-usage', '--mute-audio'],
    });
    context = await browser.newContext({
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
    page = await context.newPage();
    channelUrl = `https://www.withny.fun/channels/${encodeURIComponent(streamUsername)}`;
    log('open page for chat box');
    await page.goto(channelUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => log('goto err', e.message));
    await page.waitForTimeout(6000);
    for (let i = 0; i < 3; i++) {
      await dismissPopups(page);
      await page.waitForTimeout(2500);
    }

    let chatBox = await waitChatBox(page, 30, 3000);
    if (!chatBox) {
      log('chat box missing after 90s, retry 90s...');
      chatBox = await waitChatBox(page, 30, 3000);
    }
    if (chatBox && chatBox.h > 720) chatBox.h = 720;
    if (chatBox) {
      meta.chatCrop = chatBox;
      fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 2));
      log('chat box ok');
    } else {
      log('WARN: chat box not found -> HLS-only (no desync)');
    }
    await page.screenshot({ path: path.join(OUT_DIR, 'page-shot.png') }).catch(() => {});
    popupTimer = setInterval(() => dismissPopups(page).catch(() => {}), 60000);
  } else {
    log('WITH_CHAT=0 -> record clean stream only (no chat sidebar)');
  }

  // ---- 监控循环 ----
  const t0 = Date.now();
  let lastLiveCheck = 0;
  let lastAudioCheck = 0;
  let lastSeenLiveAt = Date.now();
  let liveCheckFails = 0;
  let ffRestartFails = 0;
  let silentCount = 0;
  let notifiedSilent = false;
  let lastStopCheck = Date.now();

  for (;;) {
    await sleep(15000);
    const elapsed = Math.floor((Date.now() - t0) / 1000);
    if (MAX_SEC > 0 && elapsed >= MAX_SEC) { log('reach MAX_SEC', MAX_SEC); break; }
    // GitHub Actions 单个 job 硬上限 6 小时。必须提前收尾，给转码 + 上传留够时间——
    // 否则撞上限被 cancel，后面步骤全跳过，已录内容直接丢（七猫那场 5h55m 就是这么没的）。
    // 5 小时主动结束：转码通常 <30 秒，上传 1.5GB 约 2 分钟，余量充足。
    if (elapsed > 5 * 3600) {
      log('reach 5h soft limit, finish to leave time for transcode+upload');
      meta.truncated = true;
      try { fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 2)); } catch {}
      break;
    }

    // 每 20 秒看有没有收到「结束录制」指令：正常收尾，后续转码/上传照常
    if (Date.now() - lastStopCheck > 20000) {
      lastStopCheck = Date.now();
      if (await checkStopRequest(UUID)) {
        log('stop requested by bot -> finishing gracefully (transcode & upload will continue)');
        break;
      }
    }
    if (elapsed % 300 < 15) log('recording...', elapsed + 's');

    // ffmpeg 挂了就拉起；拿不到 playback-url（多半是主播已下播）时不要每 3 秒空转重试
    if (!ffRunning) {
      const okRestart = await restartFfmpeg('ffmpeg-exited');
      if (okRestart === false) {
        ffRestartFails++;
        log(`ffmpeg restart failed x${ffRestartFails} (probably stream ended, waiting for live check)`);
        await sleep(10000);
      } else {
        ffRestartFails = 0;
        await sleep(3000);
      }
      continue;
    }

    // 每 60 秒看主播还在不在（uuid 变了 = 断流重开）
    if (Date.now() - lastLiveCheck > 60000) {
      lastLiveCheck = Date.now();
      try {
        const list = await fetchLiveList(cookies);
        liveCheckFails = 0;
        const byUuid = list.find((s) => s.uuid === UUID);
        if (byUuid) {
          lastSeenLiveAt = Date.now();
        } else {
          const byName = list.find((s) => (s.cast?.user?.username || '').toLowerCase() === streamUsername.toLowerCase());
          if (byName && byName.uuid !== UUID) {
            log('stream reconnected with new uuid -> switching & keep recording');
            UUID = byName.uuid;
            streamUsername = byName.cast?.user?.username || streamUsername;
            meta.uuid = UUID;
            meta.reconnects = (meta.reconnects || 0) + 1;
            meta.segments.push({ reconnect: true, at: new Date().toISOString(), newUuid: UUID });
            fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 2));
            lastSeenLiveAt = Date.now();
            await restartFfmpeg('stream-reconnected-new-uuid');
            // 页面这时通常停在「配信は終了しました」，要重新加载评论栏才会继续滚动
            if (WITH_CHAT && page) {
              try {
                await page.goto(channelUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
                await page.waitForTimeout(5000);
                await dismissPopups(page);
                const nb = await measureChatBox(page);
                if (nb) {
                  if (nb.h > 720) nb.h = 720;
                  meta.chatCrop = nb;
                  fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 2));
                  log('chat box refreshed after reconnect');
                }
              } catch (e) {
                log('page reload after reconnect failed:', e.message);
              }
            }
          } else {
            const gapSec = Math.floor((Date.now() - lastSeenLiveAt) / 1000);
            if (gapSec * 1000 > GAP_TOLERANCE_MS) {
              log(`stream ended (offline ${gapSec}s > tolerance)`);
              break;
            }
            log(`stream temporarily offline (${gapSec}s), waiting for reconnect...`);
          }
        }
      } catch (e) {
        liveCheckFails++;
        log('live check failed:', e.message, 'consecutive:', liveCheckFails);
        // 兜底：连续 30 次（约 30 分钟）查不到在播状态，就不能无限等下去了——
        // 否则网络/DNS 故障会让这个 run 一直挂着，占住并发位、后面的主播录不到
        if (liveCheckFails >= 30) {
          log('live check failed for ~30min, assume stream ended and finish');
          break;
        }
      }
      // 页面被踢回首页就重载
      if (WITH_CHAT && page) {
        try {
          if (!page.url().includes('/channels/')) {
            log('page navigated away, reload');
            await page.goto(channelUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
            await page.waitForTimeout(4000);
            await dismissPopups(page);
          }
        } catch {}
      }
    }

    // 每 90 秒抽检声音：没音轨/静音就自动重拉
    if (Date.now() - lastAudioCheck > AUDIO_CHECK_MS) {
      lastAudioCheck = Date.now();
      const v = probeAudio(currentFile);
      log('audio probe:', v.status, v.mean !== undefined ? `mean=${v.mean}dB` : '');
      if (v.status === 'no-audio' || v.status === 'silent') {
        silentCount++;
        meta.audioFixes = silentCount;
        fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 2));
        if (silentCount <= 5) {
          log(`AUDIO PROBLEM (${v.status}), auto-fix attempt ${silentCount}`);
          await restartFfmpeg(`audio-${v.status}`);
        } else if (!notifiedSilent) {
          notifiedSilent = true;
          log('audio still broken after 5 fixes, notify');
          await tgNotify('⚠️ withny 录制：连续 5 次自动修复后仍然没有声音。直播源可能本身无音频，已继续录制但请留意。');
        }
      } else {
        silentCount = 0;
      }
    }
  }

  if (popupTimer) clearInterval(popupTimer);
  log('stopping ffmpeg');
  try { ff && ff.kill('SIGINT'); } catch {}
  for (let i = 0; i < 12 && ffRunning; i++) await sleep(1000);
  try { if (ffRunning) { log('ffmpeg still alive, SIGKILL'); ff.kill('SIGKILL'); } } catch {}

  if (context) {
    log('closing browser (flush video)');
    await context.close().catch(() => {});
  }
  if (browser) await browser.close().catch(() => {});

  if (WITH_CHAT) {
    const recordDir = path.join(OUT_DIR, 'video');
    const webms = fs.existsSync(recordDir) ? fs.readdirSync(recordDir).filter((f) => f.endsWith('.webm')) : [];
    if (webms.length) {
      fs.renameSync(path.join(recordDir, webms[0]), path.join(OUT_DIR, 'screen.webm'));
      log('screen.webm size:', fs.statSync(path.join(OUT_DIR, 'screen.webm')).size);
    }
  }
  fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta, null, 2));
  log('reconnects:', meta.reconnects, 'audioFixes:', meta.audioFixes);
  await releaseActive(streamUsername).catch(() => {});
  return 0;
}

main()
  .then((c) => process.exit(c || 0))
  .catch((e) => {
    console.error('FATAL', e);
    process.exit(1);
  });
