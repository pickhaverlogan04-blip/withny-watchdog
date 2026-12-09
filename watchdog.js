/**
 * withny 开播监控 + Telegram 任务管理
 *
 * 功能：
 *  1) 每 POLL_SEC 秒拉一次 withny 公开在播列表（免登录）
 *  2) 顺带收一次 Telegram 消息，支持「发链接加任务 / 改成N场 / /del / /list」
 *  3) 命中任务就 dispatch record.yml，并处理场次递减
 *  4) 登录态探针 + 告警 + 连续失败自杀
 *
 * 任务清单存仓库 tasks.json，改一次写一次；watchdog 重启后从文件恢复。
 */
const { Store, parseTarget, parseSchedule, parseChange, listText } = require('./tasks');

const GH_API = 'https://api.github.com';
const REPO = process.env.GH_REPO || ''; // 存 tasks.json 的私有仓库
const RECORD_REPO = process.env.RECORD_REPO || REPO; // 跑录制的公开仓库（Actions 免费无限）
const PAT = process.env.GH_PAT || '';
const REF = process.env.GH_REF || 'main';
const WORKFLOW = process.env.RECORD_WORKFLOW || 'record.yml';
const SEED_STREAMERS = (process.env.STREAMERS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const POLL_SEC = Number(process.env.POLL_SEC || 25);
const JOB_MINUTES = Number(process.env.JOB_MINUTES || 340);
const AUTH_CHECK_EVERY = Number(process.env.AUTH_CHECK_EVERY || 24);
const TG_TOKEN = process.env.TG_BOT_TOKEN || '';
const TG_CHAT = process.env.TG_CHAT_ID || '';
const API = 'https://www.withny.fun/api';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0';

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
let lastAlertAt = 0;

// ---------------- withny ----------------

async function fetchLive() {
  const r = await fetch(`${API}/streams/with-rooms`, {
    headers: { 'user-agent': UA, accept: 'application/json', referer: 'https://www.withny.fun/' },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error('with-rooms http ' + r.status);
  const arr = await r.json();
  return Array.isArray(arr) ? arr : [];
}

async function fetchUserName(username) {
  try {
    const r = await fetch(`${API}/user?username=${encodeURIComponent(username)}`, {
      headers: { 'user-agent': UA, accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (r.status !== 200) return '';
    const j = await r.json();
    return j.name || '';
  } catch {
    return '';
  }
}

async function checkAuth() {
  const raw = process.env.WITHNY_COOKIES || '';
  if (!raw) return 'missing';
  let cookies;
  try { cookies = JSON.parse(raw); } catch { return 'bad-json'; }
  const cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  try {
    const r = await fetch(`${API}/users?uuids=00000000-0000-0000-0000-000000000000`, {
      headers: { 'user-agent': UA, accept: 'application/json', cookie },
      signal: AbortSignal.timeout(15000),
    });
    if (r.status === 401 || r.status === 403) return 'expired';
    return 'ok';
  } catch {
    return 'unknown'; // 探测失败 ≠ 确认异常
  }
}

// ---------------- telegram ----------------

async function tg(method, body) {
  if (!TG_TOKEN) return { ok: false, description: 'no token' };
  try {
    const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    return await r.json().catch(() => ({ ok: r.ok }));
  } catch (e) {
    return { ok: false, description: e.message };
  }
}

const send = (chatId, text) => tg('sendMessage', { chat_id: chatId, text, disable_web_page_preview: true });
const delMsg = (chatId, messageId) => tg('deleteMessage', { chat_id: chatId, message_id: messageId });

async function alert(text) {
  if (!TG_TOKEN || !TG_CHAT) { log('ALERT (no tg):', text); return; }
  if (Date.now() - lastAlertAt < 30 * 60 * 1000) { log('ALERT suppressed:', text); return; }
  lastAlertAt = Date.now();
  const r = await send(TG_CHAT, text);
  log('ALERT sent', r.ok, text);
}

/** 处理一条用户消息，返回是否改了任务清单 */
async function handleMessage(store, msg) {
  const text = (msg.text || '').trim();
  if (!text) return false;
  const chatId = msg.chat?.id;
  const isGroup = msg.chat?.type === 'group' || msg.chat?.type === 'supergroup';
  let changed = false;
  let reply = '';

  // 📋 查看
  if (/^\/list\b/.test(text)) {
    reply = listText(store.data.tasks);
    await send(chatId, reply);
    return false;
  }

  // 🗑 删除
  const delMatch = text.match(/^\/del\s+(.+)$/);
  if (delMatch) {
    const key = delMatch[1].trim().toLowerCase();
    let hit = null;
    for (const [username, t] of Object.entries(store.data.tasks)) {
      if (username.toLowerCase() === key || (t.name || '').toLowerCase() === key || (t.name || '').includes(delMatch[1].trim())) {
        hit = username;
        break;
      }
    }
    if (hit) {
      delete store.data.tasks[hit];
      changed = true;
      reply = `🗑 已删除 ${hit} 的全部任务`;
    } else {
      reply = `没找到「${delMatch[1].trim()}」，发 /list 看当前清单`;
    }
    await send(chatId, reply);
    return changed;
  }

  // 链接：加任务 / 改场次
  const username = parseTarget(text);
  if (!username) return false;
  const key = username.toLowerCase();
  const name = await fetchUserName(username);

  // ✏️ 改成N场
  const changeTo = parseChange(text);
  if (changeTo !== null) {
    const t = store.data.tasks[key];
    if (!t) {
      reply = `没有 ${name || username} 的任务，先发链接加一个`;
    } else if (changeTo <= 0) {
      delete store.data.tasks[key];
      changed = true;
      reply = `🗑 已移除 ${name || username}`;
    } else {
      t.type = 'limited';
      t.remain = changeTo;
      t.skipNext = false;
      changed = true;
      reply = `✏️ ${name || username} 剩余场次改为 ${changeTo}`;
    }
    await send(chatId, reply);
    return changed;
  }

  // ➕ 加任务
  const sch = parseSchedule(text);
  const old = store.data.tasks[key] || {};
  store.data.tasks[key] = {
    type: sch.type,
    remain: sch.type === 'limited' ? sch.remain : 0,
    skipNext: !!sch.skipNext || !!old.skipNext,
    name: name || old.name || username,
    addedAt: old.addedAt || new Date().toISOString(),
  };
  changed = true;
  const kind = sch.type === 'forever' ? '长期（每场都录）' : `录 ${sch.remain} 场`;
  const skipTxt = sch.skipNext ? '，本场不录' : '';
  reply = `✅ 已加任务：${name || username} — ${kind}${skipTxt}\n25 秒内生效，开播后自动录`;
  await send(chatId, reply);
  return changed;
}

/** 收消息，最多处理 limit 条 */
async function pollTelegram(store) {
  if (!TG_TOKEN) return false;
  let changed = false;
  try {
    const r = await fetch(
      `https://api.telegram.org/bot${TG_TOKEN}/getUpdates?offset=${store.data.offset + 1}&timeout=0&limit=20`,
      { signal: AbortSignal.timeout(20000) },
    );
    const j = await r.json();
    if (!j.ok) { log('getUpdates failed:', j.description); return false; }
    for (const u of j.result || []) {
      store.data.offset = Math.max(store.data.offset, u.update_id);
      const msg = u.message || u.channel_post;
      if (!msg) continue;
      const chatId = msg.chat?.id;
      const isGroup = msg.chat?.type === 'group' || msg.chat?.type === 'supergroup';
      try {
        const c = await handleMessage(store, msg);
        if (c) changed = true;
      } catch (e) {
        log('handle message failed:', e.message);
        await send(chatId, '⚠️ 处理失败：' + e.message).catch(() => {});
      }
      // 群里处理完删掉原消息（bot 不是管理员时会失败，忽略）
      if (isGroup) await delMsg(chatId, msg.message_id).catch(() => {});
    }
    if ((j.result || []).length) {
      // offset 必须落盘，否则重启会重复处理旧消息
      changed = true;
    }
  } catch (e) {
    log('poll telegram error:', e.message);
  }
  return changed;
}

// ---------------- github ----------------

async function gh(pathname, opts = {}) {
  const r = await fetch(GH_API + pathname, {
    ...opts,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${PAT}`,
      'user-agent': 'withny-watchdog',
      ...(opts.headers || {}),
    },
    signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  return { status: r.status, text };
}

async function dispatch(stream) {
  // 只传 uuid：workflow_dispatch 的 inputs 在公开仓库里是可见的，
  // 传 username 等于把"录谁"印在 run 页面上；uuid 不查 API 认不出是谁
  const body = { ref: REF, inputs: { stream_uuid: stream.uuid } };
  const r = await gh(`/repos/${RECORD_REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
  if (r.status >= 300) log('dispatch FAILED', r.status, r.text.slice(0, 200));
  else log('dispatched', stream.uuid.slice(0, 8) + '…');
  return r.status < 300;
}

async function selfDispatch() {
  const r = await gh(`/repos/${REPO}/actions/workflows/${process.env.GITHUB_WORKFLOW || 'withny-watchdog.yml'}/dispatches`, {
    method: 'POST',
    body: JSON.stringify({ ref: REF }),
    headers: { 'content-type': 'application/json' },
  });
  log('self-dispatch', r.status);
}

// ---------------- main ----------------

async function main() {
  if (!REPO || !PAT) throw new Error('GH_REPO / GH_PAT required');
  const store = new Store(REPO, PAT, REF);
  await store.load();

  // 兼容旧格式：active 以前是 {uuid: username}，现在是 {username: {uuid, since}}
  const normActive = {};
  for (const [k, v] of Object.entries(store.data.active || {})) {
    if (typeof v === 'string') normActive[v] = { uuid: k, since: Date.now() };
    else normActive[k] = { uuid: v.uuid || '', since: v.since || Date.now() };
  }
  store.data.active = normActive;

  // 首次运行：把仓库变量里的预置主播转成长期任务
  if (!Object.keys(store.data.tasks).length && SEED_STREAMERS.length) {
    for (const u of SEED_STREAMERS) {
      store.data.tasks[u] = { type: 'forever', remain: 0, skipNext: false, name: await fetchUserName(u), addedAt: new Date().toISOString() };
    }
    await store.save('seed tasks from WITHNY_STREAMERS');
  }
  log('task count:', Object.keys(store.data.tasks).length, 'active:', Object.keys(store.data.active).length);

  const started = Date.now();
  let round = 0;
  let consecutiveErrors = 0;
  let dispatchFailures = 0;

  while (Date.now() - started < JOB_MINUTES * 60 * 1000) {
    round++;

    // 登录态探针（不放在 try 里：确认失效就终止）
    if (round % AUTH_CHECK_EVERY === 0) {
      const st = await checkAuth();
      log('auth probe:', st);
      if (st === 'expired') {
        await alert('⚠️ withny cookie 已失效，之后的直播会漏录。需要重新导出 WITHNY_COOKIES 并更新 Secret。');
        throw new Error('withny cookie expired — stop instead of silent no-record');
      }
    }

    let changed = false;
    try {
      // 1) Telegram 命令
      if (await pollTelegram(store)) changed = true;

      // 2) 在播列表
      const live = await fetchLive();
      consecutiveErrors = 0;

      // 2a) 主播不在播了 = 这一场结束。
      //     按 username 判断而不是 uuid：主播断流重开后 uuid 会变，
      //     但那是同一场，不能当成"结束了"去递减场次。
      const liveUsernames = new Set(live.map((s) => (s.cast?.user?.username || '').toLowerCase()));
      for (const username of Object.keys(store.data.active)) {
        if (!liveUsernames.has(username)) {
          delete store.data.active[username];
          const t = store.data.tasks[username];
          if (t && t.type === 'limited') {
            t.remain -= 1;
            log(`stream ended, remain -> ${t.remain}`);
            if (t.remain <= 0) {
              delete store.data.tasks[username];
              log('task finished, removed');
            }
          }
          changed = true;
        }
      }

      // 2b) 派发
      for (const s of live) {
        const username = (s.cast?.user?.username || '').toLowerCase();
        const t = store.data.tasks[username];
        if (!t) continue;
        const act = store.data.active[username];
        if (act) {
          // 同一个主播正在录：断流重开由 record.js 自己重连，这里不重复派发。
          // 只有超过 5.5 小时（GitHub 单 job 6 小时上限）才认为是卡死，放行重派。
          const runningMin = (Date.now() - (act.since || 0)) / 60000;
          if (runningMin < 330) continue;
          log('active run older than 5.5h, allow re-dispatch');
          delete store.data.active[username];
          changed = true;
        }
        if (t.skipNext) {
          t.skipNext = false;
          log('skip current stream by request');
          changed = true;
          continue;
        }
        if (t.type === 'limited' && t.remain <= 0) continue;

        const ok = await dispatch(s);
        if (ok) {
          store.data.active[username] = { uuid: s.uuid, since: Date.now() };
          dispatchFailures = 0;
          changed = true;
        } else {
          dispatchFailures++;
          log(`dispatch failure x${dispatchFailures}`);
          if (dispatchFailures >= 5) throw new Error('dispatch keeps failing (check GH_PAT)');
        }
      }

      if (round % 20 === 0) log(`round ${round}: live=${live.length} tasks=${Object.keys(store.data.tasks).length} active=${Object.keys(store.data.active).length}`);
    } catch (e) {
      consecutiveErrors++;
      log(`round ${round}: error ${e.message} (x${consecutiveErrors})`);
      if (consecutiveErrors >= 12) throw new Error('too many consecutive errors');
    }

    if (changed) {
      await store.save('tasks update').catch((e) => log('save tasks failed:', e.message));
    }
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }

  log('job window used up, self dispatch to continue');
  await selfDispatch().catch((e) => log('self dispatch failed', e.message));
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
