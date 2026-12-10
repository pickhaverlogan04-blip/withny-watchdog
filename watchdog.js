/**
 * withny 开播监控 + Telegram 交互式任务管理
 *
 * 交互设计（按用户要求）：
 *  - 直接发主播链接，bot 回一条带按钮的消息（录1场/录3场/长期/本场不录/自定义/取消）
 *  - 不用任何命令前缀；群里发命令会被自动删除
 *  - 录制清单是一条**固定消息**，置顶显示，内容变化用 editMessageText 就地改，不重发
 *  - 清单里只有展示 + 编号 + 排序；删除收进「⚙️ 管理」页，且要二次确认
 */
const { Store, renderList, renderManage, renderConfirm, renderChoice, parseTarget } = require('./tasks');

const GH_API = 'https://api.github.com';
const REPO = process.env.GH_REPO || '';
const RECORD_REPO = process.env.RECORD_REPO || REPO;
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastAlertAt = 0;

// ---------------- withny ----------------

async function fetchLive() {
  const r = await fetchT(`${API}/streams/with-rooms`, {
    headers: { 'user-agent': UA, accept: 'application/json', referer: 'https://www.withny.fun/' },
  }, 15000);
  if (!r.ok) throw new Error('with-rooms http ' + r.status);
  const arr = await r.json();
  return Array.isArray(arr) ? arr : [];
}

async function fetchUserName(username) {
  // withny 用户接口会间歇性返回 404（缓存/瞬时故障），单次失败不足以下结论，重试 3 次
  let saw404 = false;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetchT(`${API}/user?username=${encodeURIComponent(username)}`, {
        headers: { 'user-agent': UA, accept: 'application/json', 'cache-control': 'no-cache' },
      }, 15000);
      if (r.status === 200) {
        const j = await r.json();
        if (j.name) return { name: j.name };
        return { name: '' };
      }
      if (r.status === 404) saw404 = true;
    } catch {}
    if (i < 2) await new Promise((s) => setTimeout(s, 800));
  }
  return { name: '', notFound: saw404 };
}

async function checkAuth() {
  const raw = process.env.WITHNY_COOKIES || '';
  if (!raw) return 'missing';
  let cookies;
  try { cookies = JSON.parse(raw); } catch { return 'bad-json'; }
  const cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  try {
    const r = await fetchT(`${API}/users?uuids=00000000-0000-0000-0000-000000000000`, {
      headers: { 'user-agent': UA, accept: 'application/json', cookie },
    }, 15000);
    if (r.status === 401 || r.status === 403) return 'expired';
    return 'ok';
  } catch {
    return 'unknown';
  }
}

// ---------------- telegram ----------------

/**
 * 带硬超时的 fetch。
 * AbortSignal.timeout 在 undici 上偶发兜不住（整个 watchdog 卡在某个请求上，
 * 表现为日志停住、开播检测全停），所以统一用 AbortController + 定时器。
 */
async function fetchT(url, opts = {}, ms = 20000) {
  const ac = new AbortController();
  const timer = setTimeout(() => { try { ac.abort(); } catch {} }, ms);
  try {
    return await fetch(url, { ...opts, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

const tgStats = { lastMs: 0, maxMs: 0, samples: [] };

async function tg(method, body) {
  if (!TG_TOKEN) return { ok: false, description: 'no token' };
  const t0 = Date.now();
  try {
    const r = await fetchT(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, 15000);
    return await r.json().catch(() => ({ ok: r.ok }));
  } catch (e) {
    return { ok: false, description: e.message };
  } finally {
    const ms = Date.now() - t0;
    tgStats.lastMs = ms;
    if (ms > tgStats.maxMs) tgStats.maxMs = ms;
    tgStats.samples.push({ m: method, ms });
    if (tgStats.samples.length > 20) tgStats.samples.shift();
  }
}

const send = (chatId, text, kb) => tg('sendMessage', { chat_id: chatId, text, disable_web_page_preview: true, ...(kb ? { reply_markup: { inline_keyboard: kb } } : {}) });
const edit = (chatId, messageId, text, kb) =>
  tg('editMessageText', { chat_id: chatId, message_id: messageId, text, disable_web_page_preview: true, ...(kb ? { reply_markup: { inline_keyboard: kb } } : {}) });
const delMsg = (chatId, messageId) => tg('deleteMessage', { chat_id: chatId, message_id: messageId });
const answer = (id, text) => tg('answerCallbackQuery', { callback_query_id: id, ...(text ? { text } : {}) });

/** 发一条会自己消失的临时消息（确认/提示），避免群里堆积 */
function sendTemp(chatId, text, seconds = 5) {
  return send(chatId, text).then((m) => {
    if (m.ok) setTimeout(() => delMsg(chatId, m.result.message_id).catch(() => {}), seconds * 1000);
    return m;
  });
}

/** 编辑成确认文案后自动删除（用于面板消息收尾） */
async function editThenDelete(chatId, messageId, text, seconds = 4) {
  await edit(chatId, messageId, text);
  setTimeout(() => delMsg(chatId, messageId).catch(() => {}), seconds * 1000);
}

async function alert(text) {
  if (!TG_TOKEN || !TG_CHAT) { log('ALERT (no tg):', text); return; }
  if (Date.now() - lastAlertAt < 30 * 60 * 1000) { log('ALERT suppressed:', text); return; }
  lastAlertAt = Date.now();
  await send(TG_CHAT, text);
  log('ALERT sent');
}

// ---------------- 置顶清单 ----------------

/** 清单就地更新：没有就建一条并置顶，有就 edit，消息被删了就重建 */
async function refreshList(store) {
  if (!TG_TOKEN || !TG_CHAT) return false;
  const ui = store.data.ui || (store.data.ui = {});
  // 用户正在看管理页/确认页时不要抢同一个消息，否则会被立刻刷回清单
  if (ui.view && ui.view !== 'list') return false;

  const { text, keyboard } = renderList(store.data.tasks, store.data.active, Date.now());
  const kb = keyboard.length ? { inline_keyboard: keyboard } : undefined;

  // 内容没变就不 edit（"已录 X 分钟"按分钟变，不会每轮都发请求）
  if (ui.listMessageId && ui.listChatId && ui.lastListText === text) return false;

  if (!ui.listChatId || !ui.listMessageId) {
    // 重建前先把历史孤儿清单删掉，避免群里堆一圈「📋 录制清单」
    const oldIds = Array.isArray(ui.allListIds) ? ui.allListIds : [];
    for (const oldId of oldIds) {
      if (oldId && oldId !== ui.listMessageId) await delMsg(TG_CHAT, oldId).catch(() => {});
    }
    const m = await send(TG_CHAT, text, keyboard);
    if (!m.ok) { log('create list failed:', m.description); return false; }
    ui.listChatId = TG_CHAT;
    ui.listMessageId = m.result.message_id;
    ui.lastListText = text;
    ui.allListIds = [...new Set([...(ui.allListIds || []), m.result.message_id])].slice(-10);
    await tg('pinChatMessage', { chat_id: TG_CHAT, message_id: ui.listMessageId, disable_notification: true });
    log('list created & pinned');
    return true;
  }

  // 限流（Too Many Requests）时重试几次：加任务后清单必须立刻变，不能等主循环
  for (let attempt = 0; attempt < 3; attempt++) {
    // 距上次编辑不到 1.5 秒就跳过（Telegram 同消息 edit 限流约 1 次/秒），下一轮再刷
    if (Date.now() - (ui.lastEditAt || 0) < 1500) return false;
    ui.lastEditAt = Date.now();
    const e = await tg('editMessageText', {
      chat_id: ui.listChatId,
      message_id: ui.listMessageId,
      text,
      ...(kb ? { reply_markup: kb } : { reply_markup: { inline_keyboard: [] } }),
      disable_web_page_preview: true,
    });
    if (e.ok) {
      ui.lastListText = text;
      log('list refreshed');
      // 返回 true 让主循环把新的 lastListText 持久化。否则内存与 tasks.json 长期不一致，
      // 排查问题时看到的永远是几分钟前的旧缓存（曾被这个坑误导过两次）
      return true;
    }
    if (/not modified/i.test(e.description || '')) {
      // 内容与群里已一致（通常是 reload 把内存 lastListText 覆盖回旧值导致的重复渲染）。
      // 这里要返回 true 触发一次 save，让文件里的 lastListText 跟上，否则下一轮又会重复 edit。
      ui.lastListText = text;
      return true;
    }
    if (/not found|message to edit|MESSAGE_ID_INVALID/i.test(e.description || '')) {
      log('list message gone, recreate');
      ui.listMessageId = null;
      return refreshList(store);
    }
    if (/retry after|too many requests|flood/i.test(e.description || '')) {
      log('edit list rate-limited, retry', attempt + 1);
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      continue;
    }
    log('edit list failed:', e.description);
    return false;
  }
  log('edit list gave up (rate limited)');
  return false;
}

// ---------------- 交互处理 ----------------

async function handleMessage(store, msg) {
  const text = (msg.text || '').trim();
  if (!text) return false;
  const chatId = msg.chat?.id;
  const isGroup = msg.chat?.type === 'group' || msg.chat?.type === 'supergroup';
  let changed = false;

  // 自定义场次：等待用户回数字
  const pending = store.data.ui?.pending;
  if (pending && /^\d{1,3}$/.test(text)) {
    const n = Number(text);
    const t = store.data.tasks[pending.username];
    if (t) {
      if (n <= 0) delete store.data.tasks[pending.username];
      else { t.type = 'limited'; t.remain = n; t.skipNext = false; }
      changed = true;
      await sendTemp(chatId, n <= 0 ? `🗑 已移除 ${pending.name || pending.username}` : `✅ ${pending.name || pending.username} — 剩余 ${n} 场`);
    }
    const pc = pending.panelChatId;
    const pm = pending.panelMsgId;
    delete store.data.ui.pending;
    if (pc && pm) await delMsg(pc, pm).catch(() => {});
    if (isGroup) await delMsg(chatId, msg.message_id);
    if (changed) {
      store.data.ui.view = 'list';
      await refreshList(store);
    }
    return true;
  }

  const username = parseTarget(text);
  if (!username) return false;
  const key = username.toLowerCase();
  const info = await fetchUserName(username);
  if (info.notFound) {
    await sendTemp(chatId, `⚠️ withny 上找不到「${key}」这个主播（接口返回 404）。\n链接可能有误，或者这个主播已经注销/改名。`, 8);
    if (isGroup) await delMsg(chatId, msg.message_id);
    return false;
  }
  const name = info.name || '';
  // 记住这次查到的名字：点按钮时直接用，避免二次请求失败后回退成 username
  store.data.ui = store.data.ui || {};
  store.data.ui.pendingNames = { ...(store.data.ui.pendingNames || {}), [key]: name };
  const panel = renderChoice(name || key, key);
  const m = await send(chatId, panel.text, panel.keyboard);
  log('choice panel sent for', key, m.ok);
  // 群里把用户发的那条链接删掉，保持频道干净
  if (isGroup) await delMsg(chatId, msg.message_id);
  return true; // pendingNames 变了，需要落盘
}

async function handleCallback(store, cq) {
  const data = cq.data || '';
  const chatId = cq.message?.chat?.id;
  const msgId = cq.message?.message_id;
  const ui = store.data.ui || (store.data.ui = {});
  const t0 = Date.now();
  log('callback:', data);
  // 不管内容有没有变化，点按都要立刻给一个可见反馈（toast），否则像卡住
  const toastOf = (d) => {
    if (d === 'r') return '已刷新';
    if (d === 'm') return '管理页';
    if (d === 'b') return '返回清单';
    if (d === 'z') return '已取消';
    if (d.startsWith('d:')) return '查看这项';
    if (d.startsWith('del:')) return '确认删除？';
    if (d.startsWith('stop:')) return '正在结束录制…';
    if (d.startsWith('x:')) return '正在删除…';
    if (d.startsWith('a:')) return '处理中…';
    if (d.startsWith('c:')) return '请输入场次';
    return undefined;
  };
  // 先应答（按钮转圈立刻停 + 弹提示），再干活。answer 并发发起不阻塞后续请求
  const answerP = answer(cq.id, toastOf(data)).catch(() => {});
  ui.events = [...(ui.events || []), { cb: data, got: new Date(t0).toISOString() }].slice(-10);
  let changed = false;

  if (data === 'z') {
    await delMsg(chatId, msgId);
    return false;
  }
  if (data === 'b' || data === 'r') {
    // 记录 msgId 与当前清单 id，便于排查"点了没反应"（用户可能点在旧消息上）
    ui.events = [...(ui.events || []), { cb: data, msgId, listId: ui.listMessageId }].slice(-10);
    // 「返回清单」只对置顶那条清单消息生效；如果点的是旧面板残留，直接删掉它，
    // 否则它会被 edit 成一条新的「录制清单」，导致群里出现第二条
    if (msgId !== store.data.ui?.listMessageId) {
      log('refresh clicked on stale message, deleting it:', msgId, 'listId:', ui.listMessageId);
      await delMsg(chatId, msgId).catch(() => {});
      ui.view = 'list';
      ui.lastListText = null;
      ui.lastEditAt = 0; // 绕过节流，立刻刷新真正的清单
      await refreshList(store);
      return true;
    }
    // 节流：Telegram 对同一消息的 edit 约 1 次/秒，连点会吃 429 退避重试（实测 3.7 秒）。
    // 1.5 秒内的重复点击只给 toast，不再 edit —— 反正内容也没变
    if (Date.now() - (ui.lastEditAt || 0) < 1500) {
      return false;
    }
    ui.lastEditAt = Date.now();
    ui.view = 'list';
    const r = renderList(store.data.tasks, store.data.active, Date.now());
    // 只有 edit 成功才记 lastListText：提前记会导致刷新失败后永远认为"内容没变"，
    // 清单就再也不会更新了（本次"清单同步不了录制任务"就是这个原因）
    const e = await edit(chatId, msgId, r.text, r.keyboard);
    if (e.ok) ui.lastListText = r.text;
    return true;
  }
  if (data === 'm') {
    ui.view = 'manage';
    const r = renderManage(store.data.tasks, store.data.active, Date.now());
    ui.manageOrder = (r.ordered || []).map(([u]) => u);
    await edit(chatId, msgId, r.text, r.keyboard);
    return true;
  }
  if (data.startsWith('d:')) {
    const i = Number(data.slice(2));
    const order = ui.manageOrder || [];
    const username = order[i];
    const t = username ? store.data.tasks[username] : null;
    if (!t) {
      ui.view = 'manage';
      const r = renderManage(store.data.tasks, store.data.active, Date.now());
      await edit(chatId, msgId, r.text, r.keyboard);
      return false;
    }
    ui.view = 'confirm';
    const c = renderConfirm(username, t.name);
    await edit(chatId, msgId, c.text, c.keyboard);
    return true;
  }
  if (data.startsWith('x:')) {
    const username = data.slice(2);
    const t = store.data.tasks[username];
    const act = store.data.active[username];
    delete store.data.tasks[username];
    if (act && act.phase !== 'uploading') {
      // 删除任务 ≠ 丢弃录像：正在录的这一场只发停止指令，让它正常收尾上传；
      // 保留 active 以便清单还能显示「📤 上传中」（此时任务已不在，靠 act.username 显示名字）
      act.username = t?.name || act.username || username;
      store.data.ui.stop = { uuid: act.uuid, username, at: Date.now() };
      await sendTemp(chatId, `🗑 已删除任务「${t?.name || username}」，当前这场会录完并上传`);
    } else {
      delete store.data.active[username];
      await sendTemp(chatId, `🗑 已删除「${t?.name || username}」`);
    }
    changed = true;
    ui.view = 'list';
    ui.lastListText = null;
    await refreshList(store);
    return true;
  }
  if (data.startsWith('stop:')) {
    const username = data.slice(5);
    const act = store.data.active[username];
    if (!act || act.phase === 'uploading') {
      await sendTemp(chatId, '当前没有在录这个主播');
      return false;
    }
    // 幂等：已经请求过就不要再重复发消息、也不要重复写
    if (act.stopping || store.data.ui?.stop?.uuid === act.uuid) {
      log('stop already requested, ignore duplicate');
      // 仍要补标 stopping 并刷新清单，否则清单会一直显示「正在录制」、按钮也一直可点
      if (!act.stopping) {
        act.stopping = true;
        changed = true;
        ui.view = 'list';
        ui.lastListText = null;
        ui.lastEditAt = 0;
        await refreshList(store);
      }
      return changed;
    }
    // 只写停止标记：record.js 检测到后会正常收尾，转码和传群照常执行，不丢已录内容
    store.data.ui.stop = { uuid: act.uuid, username, at: Date.now() };
    act.stopping = true;
    changed = true;
    log('stop requested for', username, 'uuid', String(act.uuid).slice(0, 8));
    await sendTemp(chatId, `⏹ 已通知结束录制，已录部分会正常转码并传到群里`);
    ui.view = 'list';
    ui.lastListText = null;
    ui.lastEditAt = 0;
    await refreshList(store);
    return true;
  }
  if (data === 'noop') {
    return false;
  }
  if (data.startsWith('del:')) {
    const username = data.slice(4);
    const t = store.data.tasks[username];
    if (!t) {
      await edit(chatId, msgId, `没有「${username}」的录制任务`, [[{ text: '✖️ 关闭', callback_data: 'z' }]]);
      return false;
    }
    // 删除要二次确认，防误点；正在录制时提示"会同时结束录制"
    const c = renderConfirm(username, t.name, !!store.data.active[username]);
    await edit(chatId, msgId, c.text, c.keyboard);
    return false;
  }
  if (data.startsWith('a:')) {
    const [, username, kind] = data.split(':');
    // 名字优先用发链接时查到的（存在 ui.pendingNames），避免再查一次失败后回退成 id
    const cached = store.data.ui?.pendingNames?.[username];
    const name = cached || (await fetchUserName(username)).name || store.data.tasks[username]?.name || username;
    const old = store.data.tasks[username] || {};
    let confirmText = '';
    if (kind === 'f') {
      store.data.tasks[username] = { type: 'forever', remain: 0, skipNext: false, name, addedAt: old.addedAt || new Date().toISOString() };
      confirmText = `✅ ${name} — 长期录制（每场都录）`;
    } else if (kind === 's') {
      // 「录下一场」要分两种情况：
      //   主播正在播 → skipNext=true，跳过当前这场，改录下一场
      //   主播没播   → 直接就是"下一场开播时录完整场"，绝不能置 skipNext，
      //                否则下一场开播时会被派发逻辑当成"要跳过的那一场"跳掉
      let isLive = false;
      try {
        const liveNow = await fetchLive();
        isLive = liveNow.some((x) => (x.cast?.user?.username || '').toLowerCase() === username);
      } catch (e) {
        log('check live for skip failed:', e.message);
      }
      store.data.tasks[username] = { type: 'limited', remain: old.remain || 1, skipNext: isLive, name, addedAt: old.addedAt || new Date().toISOString() };
      confirmText = isLive
        ? `⏭️ ${name} — 跳过本场，从下一场开始录`
        : `🎬 ${name} — 当前没播，从下一场开播起录完整场`;
    } else {
      const n = Number(kind) || 1;
      store.data.tasks[username] = { type: 'limited', remain: n, skipNext: false, name, addedAt: old.addedAt || new Date().toISOString() };
      const label = n === 1 ? '录本场' : n === 2 ? '录本场+下一场（共 2 场）' : `录 ${n} 场`;
      confirmText = `✅ ${name} — ${label}`;
    }
    changed = true;
    // 先把用户点的那条消息变成确认（立即反馈），再刷新置顶清单
    if (msgId && msgId !== store.data.ui?.listMessageId) {
      await editThenDelete(chatId, msgId, confirmText);
    } else {
      await sendTemp(chatId, confirmText);
    }
    ui.view = 'list';
    await refreshList(store);
    ui.events = [...(ui.events || []), { cb: data, ms: Date.now() - t0 }].slice(-10);
    return true;
  }
  if (data.startsWith('c:')) {
    const username = data.slice(2);
    const cached = store.data.ui?.pendingNames?.[username];
    const name = cached || (await fetchUserName(username)).name || username;
    store.data.ui.pending = { username, name, panelChatId: chatId, panelMsgId: msgId };
    await edit(chatId, msgId, `📅 ${name}\n请直接回复数字（例如 5）表示要录几场。`, [[{ text: '✖️ 取消', callback_data: 'z' }]]);
    return true;
  }
  return false;
}

/** 处理单条 update（记录耗时，便于排查"按钮卡"） */
async function processUpdate(store, u) {
  const t0 = Date.now();
  let changed = false;
  try {
    if (u.callback_query) {
      changed = await handleCallback(store, u.callback_query);
    } else if (u.message || u.channel_post) {
      changed = await handleMessage(store, u.message || u.channel_post);
    }
  } catch (e) {
    log('handle update failed:', e.message);
  }
  const ms = Date.now() - t0;
  // 记录每一次交互耗时和 Telegram 请求样本，便于定位"慢"到底慢在哪一段
  store.data.ui = store.data.ui || {};
  store.data.ui.lastMs = ms;
  store.data.ui.tgSamples = tgStats.samples.slice(-8);
  if (ms > 800) {
    store.data.ui.events = [...(store.data.ui.events || []), { kind: u.callback_query ? 'cb' : 'msg', ms }].slice(-10);
    log('slow update:', ms + 'ms');
  }
  return changed;
}

/**
 * Telegram 独立长轮询：和开播检测解耦。
 * 用 timeout=25 的长轮询，用户一点按钮几乎立刻响应，不用等主循环的 25 秒。
 */
async function tgLoop(store, onSave) {
  let offset = store.data.offset || 0;
  for (;;) {
    try {
      const r = await fetchT(
        `https://api.telegram.org/bot${TG_TOKEN}/getUpdates?offset=${offset + 1}&timeout=25&limit=20&allowed_updates=%5B%22message%22%2C%22callback_query%22%5D`,
        {},
        45000,
      );
      const j = await r.json();
      if (!j.ok) { log('getUpdates failed:', j.description); await sleep(3000); continue; }
      let touched = false;
      for (const u of j.result || []) {
        offset = Math.max(offset, u.update_id);
        store.data.offset = offset;
        touched = true;
        if (await processUpdate(store, u)) touched = true;
      }
      if (touched) onSave();
    } catch (e) {
      if (!/aborted|timeout/i.test(e.message)) log('tg loop error:', e.message);
      await sleep(2000);
    }
  }
}

// ---------------- github / dispatch ----------------

async function gh(pathname, opts = {}) {
  // 必须用 fetchT（AbortController + setTimeout）：AbortSignal.timeout 在 undici 上偶发不生效，
  // 一旦某次 GitHub API 调用挂住，整个 while 循环会越过 JOB_MINUTES，job 被 timeout 杀掉、
  // 来不及 selfDispatch 续命 —— 2026-12-10 watchdog 就是这么静默停了 13 小时的
  const r = await fetchT(GH_API + pathname, {
    ...opts,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${PAT}`,
      'user-agent': 'withny-watchdog',
      ...(opts.headers || {}),
    },
  }, 20000);
  const text = await r.text();
  return { status: r.status, text };
}

async function dispatch(stream) {
  const body = { ref: REF, inputs: { stream_uuid: stream.uuid } };
  const before = Date.now() - 5000;
  const r = await gh(`/repos/${RECORD_REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
  if (r.status >= 300) {
    log('dispatch FAILED', r.status, r.text.slice(0, 200));
    return null;
  }
  log('dispatched', stream.uuid.slice(0, 8) + '…');
  // 取回刚创建的 run id 写进 active，靠它精确对账。
  // 并发派发时不能只看 per_page=1，要按创建时间挑本次新建的那个
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const rr = await gh(`/repos/${RECORD_REPO}/actions/runs?per_page=5`);
      const jj = JSON.parse(rr.text);
      const run = (jj.workflow_runs || []).find((x) => new Date(x.created_at).getTime() >= before);
      if (run) {
        log('run id', run.id, run.status);
        return run.id;
      }
    } catch (e) {
      log('fetch run id failed:', e.message);
    }
    await new Promise((res) => setTimeout(res, 2000));
  }
  return true;
}

async function selfDispatch() {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await gh(`/repos/${RECORD_REPO}/actions/workflows/${process.env.GITHUB_WORKFLOW || 'withny-watchdog.yml'}/dispatches`, {
        method: 'POST',
        body: JSON.stringify({ ref: REF }),
        headers: { 'content-type': 'application/json' },
      });
      log('self-dispatch', r.status);
      if (r.status === 204) return;
    } catch (e) {
      log('self dispatch attempt', i + 1, 'failed', e.message);
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
  log('self dispatch gave up after 3 attempts');
}

/**
 * 单实例保护：重启时"先起新的、再 cancel 旧的"会让两个实例短暂并存，
 * 它们各自建一条清单 / 抢 Telegram 消息。启动前先等其它实例退干净。
 */
async function waitForSoloRun() {
  const self = Number(process.env.GITHUB_RUN_ID || 0);
  if (!self) return true;
  for (let i = 0; i < 90; i++) {
    try {
      // 必须用 fetchT：AbortSignal.timeout 在 undici 上会偶发不生效，
      // 一旦这次 fetch 挂住，整个 watchdog 就卡在启动阶段（2026-12-10 第三次踩到）
      const r = await fetchT(
        `${GH_API}/repos/${RECORD_REPO}/actions/workflows/${encodeURIComponent(process.env.GITHUB_WORKFLOW || 'withny-watchdog.yml')}/runs?status=in_progress&per_page=20`,
        { headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${PAT}`, 'user-agent': 'withny-watchdog' } },
        20000,
      );
      const j = await r.json();
      const others = (j.workflow_runs || []).filter((x) => x.id !== self);
      if (!others.length) {
        if (i > 0) log('other instances gone, continue');
        return true;
      }
      log('waiting for other watchdog instance(s):', others.map((x) => x.id).join(','));
    } catch (e) {
      log('solo check failed:', e.message);
    }
    await new Promise((r) => setTimeout(r, 10000));
  }
  log('WARN: still not solo after 15min, continue anyway');
  return false;
}

// ---------------- main ----------------

async function main() {
  if (!REPO || !PAT) throw new Error('GH_REPO / GH_PAT required');
  await waitForSoloRun();
  const store = new Store(REPO, PAT, REF);
  await store.load();

  // 兼容旧格式
  const normActive = {};
  for (const [k, v] of Object.entries(store.data.active || {})) {
    if (typeof v === 'string') normActive[v] = { uuid: k, since: Date.now() };
    else normActive[k] = { uuid: v.uuid || '', since: v.since || Date.now() };
  }
  store.data.active = normActive;

  if (!Object.keys(store.data.tasks).length && SEED_STREAMERS.length) {
    for (const u of SEED_STREAMERS) {
      store.data.tasks[u] = { type: 'forever', remain: 0, skipNext: false, name: (await fetchUserName(u)).name, addedAt: new Date().toISOString() };
    }
    await store.save('seed tasks');
  }
  log('task count:', Object.keys(store.data.tasks).length, 'active:', Object.keys(store.data.active).length);

  // 启动时确保置顶清单存在
  await refreshList(store).catch((e) => log('refresh list failed:', e.message));

  // 保存串行化：tg 长轮询和主循环都可能改 tasks.json，串行写避免 sha 冲突
  let saveChain = Promise.resolve();
  const saveSoon = (msg = 'tasks update') => {
    saveChain = saveChain.then(() => store.save(msg)).catch((e) => log('save tasks failed:', e.message));
    return saveChain;
  };

  // Telegram 长轮询独立跑，按钮点击即时响应
  tgLoop(store, () => saveSoon('tg update')).catch((e) => log('tg loop died:', e.message));

  const started = Date.now();
  let round = 0;
  let consecutiveErrors = 0;
  let dispatchFailures = 0;
  let lastLoopAt = Date.now();

  // 卡死自愈：主循环正常 25 秒一轮。若超过 3 分钟毫无进展，说明卡在某个 await 上
  // （历史上 AbortSignal 失效就造成过整轮停摆）。用独立 interval 监控：
  // 先 selfDispatch 起一个新实例，再退出自己，由 concurrency 排队让新实例接管。
  const stuckWatch = setInterval(async () => {
    if (Date.now() - lastLoopAt > 180000) {
      log('!!! main loop stuck > 3min, self-dispatch a fresh instance and exit');
      try { await selfDispatch(); } catch (e) { log('rescue dispatch failed:', e.message); }
      clearInterval(stuckWatch);
      process.exit(0);
    }
  }, 30000);

  while (Date.now() - started < JOB_MINUTES * 60 * 1000) {
    round++;
    lastLoopAt = Date.now();

    // 每 12 轮（约 5 分钟）重新读一次 tasks.json：
    // 文件可能被外部改动（手动修数据、另一个实例、用户直接编辑仓库），
    // 只在启动时读一次会导致改了配置不生效
    if (round > 1 && round % 12 === 1) {
      try {
        const fresh = new Store(REPO, PAT, REF);
        await fresh.load();
        const freshTasks = Object.keys(fresh.data.tasks);
        const memTasks = Object.keys(store.data.tasks);
        const diff = freshTasks.length !== memTasks.length || freshTasks.some((k) => !store.data.tasks[k] || JSON.stringify(fresh.data.tasks[k]) !== JSON.stringify(store.data.tasks[k]));
        if (diff) {
          log('tasks.json changed externally, reload');
          store.data.tasks = fresh.data.tasks;
          store.sha = fresh.sha;
        }
      } catch (e) {
        log('reload tasks failed:', e.message);
      }
    }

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
      const live = await fetchLive();
      consecutiveErrors = 0;

      const liveUsernames = new Set(live.map((s) => (s.cast?.user?.username || '').toLowerCase()));

      // 主播下播：不立刻收尾，先标成「上传中」，等 record run 真正结束（转码+传群完成）
      for (const username of Object.keys(store.data.active)) {
        if (!liveUsernames.has(username)) {
          const act = store.data.active[username];
          if (act.phase !== 'uploading') {
            act.phase = 'uploading';
            act.endedAt = Date.now();
            delete act.stopping;
            // 这场已经结束，清掉停止标记，避免影响下一场
            if (store.data.ui?.stop?.uuid === act.uuid) delete store.data.ui.stop;
            log('stream ended -> uploading');
            changed = true;
          }
        }
      }

      // 上传阶段检测：查后台 run 正在跑哪一步，清单上显示真实阶段（而不是笼统的"上传中"）
      const uploadingNow = Object.keys(store.data.active).filter((u) => store.data.active[u].phase === 'uploading');

      // 下播 3 分钟后主动催录制进程收尾：
      // record.js 默认要等满 10 分钟离线容忍才退出，真下播时白等 7 分钟。
      // 3 分钟足够覆盖常见的 OBS 断流重连，同时显著缩短「下播→出视频」的等待。
      for (const u of uploadingNow) {
        const act = store.data.active[u];
        if (!act.stopSent && Date.now() - (act.endedAt || 0) > 180000) {
          store.data.ui = store.data.ui || {};
          store.data.ui.stop = { uuid: act.uuid, username: u, at: Date.now(), nudge: true };
          act.stopSent = true;
          changed = true;
          log('nudge record to finish early for', u, '(offline >3min)');
        }
      }

      if (uploadingNow.length) {
        try {
          const rr = await fetchT(
            `${GH_API}/repos/${RECORD_REPO}/actions/workflows/${encodeURIComponent(WORKFLOW)}/runs?per_page=20`,
            { headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${PAT}`, 'user-agent': 'withny-watchdog' } },
            15000,
          );
          const jj = await rr.json();
          const runs = jj.workflow_runs || [];
          // 并发录制时不能用「有没有 run 在跑」判断某场是否结束，必须按 runId 精确对账
          const byId = new Map(runs.map((r) => [r.id, r]));
          const PHASE = {
            Record: '等待主播下播确认',
            Convert: '转码中',
            'Volume check': '音量检查',
            'Pack raw': '打包中',
            'Upload to Telegram': '正在上传到群',
          };
          for (const u of uploadingNow) {
            const act = store.data.active[u];
            const run = act.runId ? byId.get(act.runId) : null;
            if (run && run.status === 'in_progress') {
              // 仍在跑：更新阶段文本
              const jr = await fetchT(
                `${GH_API}/repos/${RECORD_REPO}/actions/runs/${run.id}/jobs`,
                { headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${PAT}`, 'user-agent': 'withny-watchdog' } },
                15000,
              );
              const jbj = await jr.json();
              const steps = ((jbj.jobs || [])[0] || {}).steps || [];
              const cur = steps.find((s) => s.status === 'in_progress');
              const phaseText = cur ? PHASE[cur.name] || cur.name : '处理中';
              if (act.phaseText !== phaseText) {
                act.phaseText = phaseText;
                changed = true;
              }
              continue;
            }
            // run 已结束（或旧记录没有 runId）：等 60 秒再收尾
            if (Date.now() - (act.endedAt || 0) < 60000) continue;
            // 没有 runId 的旧记录不能盲目收尾：可能它的 run 还在跑（主播刚下播、
            // 录制进程还在 10 分钟离线确认期）。只要还有 record run 在跑就先等。
            if (!act.runId && runs.some((r) => r.status === 'in_progress')) {
              continue;
            }
            const ok = run ? run.conclusion === 'success' : false;
            const t = store.data.tasks[u];
            delete store.data.active[u];
            // 收尾时清掉这场残留的停止标记（包括自动催收尾写的 nudge）
            if (store.data.ui?.stop && (store.data.ui.stop.uuid === act.uuid || store.data.ui.stop.username === u)) {
              delete store.data.ui.stop;
            }
            // 只有真正成功的场次才消耗配额；失败/取消要保留任务，等主播下次开播再录
            if (ok && t && t.type === 'limited') {
              t.remain -= 1;
              if (t.remain <= 0) delete store.data.tasks[u];
            }
            log(`upload done (${run ? run.conclusion : 'no-run'}) -> task ${ok ? 'consumed' : 'kept'}:`, t?.name || u);
            changed = true;
          }
        } catch (e) {
          log('upload phase check failed:', e.message);
        }
      }

      // 自愈：每轮都与真实 run 对账（不再每 10 轮）。
      // 原因：录制到 5 小时会主动截断留给上传，主播还在播时必须尽快重派继续录——
      // 等 4 分钟才续录就等于丢 4 分钟内容。API 消耗约 144 次/小时，远低于 5000 限额。
      if (Object.keys(store.data.active).length) {
        try {
          const rr = await fetchT(
            `${GH_API}/repos/${RECORD_REPO}/actions/workflows/${encodeURIComponent(WORKFLOW)}/runs?status=in_progress&per_page=10`,
            { headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${PAT}`, 'user-agent': 'withny-watchdog' } },
            15000,
          );
          const jj = await rr.json();
          const runningIds = new Set((jj.workflow_runs || []).map((r) => r.id));
          let cleared = 0;
          // 逐个对账：某场 active 的 run 已经不在了（崩溃/被取消/超时）→ 清掉让它重新派发。
          // 之前只判断「全局有没有 run 在跑」，导致一场 run 占着、另一场 active 永远卡死（甘咲那次）
          for (const [u, act] of Object.entries(store.data.active)) {
            if (act.phase === 'uploading') continue;
            if (act.runId && !runningIds.has(act.runId)) {
              log(`self-heal: ${u} run ${act.runId} is gone, reset for re-dispatch`);
              delete store.data.active[u];
              cleared++;
            }
          }
          // 兼容没有 runId 的旧记录：用数量法——active 里没有 runId 的条目数 > 实际在跑的 run 数时，
          // 说明有场次已经结束但没对账上，清掉多余的（截断续录就靠这条）
          const noRunId = Object.keys(store.data.active).filter(
            (u) => !store.data.active[u].runId && store.data.active[u].phase !== 'uploading',
          );
          const excess = noRunId.length - runningIds.size;
          if (excess > 0) {
            for (const u of noRunId.slice(0, excess)) {
              log(`self-heal (no runId): reset ${u} for re-dispatch`);
              delete store.data.active[u];
              cleared++;
            }
          }
          if (cleared) changed = true;
          else log('active health: ' + runningIds.size + ' record run(s) in progress, active=' + Object.keys(store.data.active).length);
        } catch (e) {
          log('active health check failed:', e.message);
        }
      }

      // 录制中条目的标题跟着直播间走（主播改标题、或旧记录没存 title 时补上）
      // 清理已结束场次的停止标记：手动触发/非任务主播的录制不会走 active 收尾流程，
      // 标记会一直残留（虽然通常无害，但会让同一 uuid 永远不被重新派发）
      if (store.data.ui?.stop) {
        const su = store.data.ui.stop.uuid;
        const suName = store.data.ui.stop.username;
        const stillLive = live.some((s) => s.uuid === su);
        // 自动催收尾的标记（nudge）不在这里清，交给 uploading 收尾流程处理
        if (!stillLive && !store.data.ui.stop.nudge && Date.now() - (store.data.ui.stop.at || 0) > 120000) {
          delete store.data.ui.stop;
          changed = true;
          log('cleared stale stop flag for', suName || String(su).slice(0, 8));
        }
      }

      for (const username of Object.keys(store.data.active)) {
        const s = live.find((x) => (x.cast?.user?.username || '').toLowerCase() === username);
        // 只有拿到非空标题才更新：withny 接口偶尔返回空 title，
        // 直接覆盖会把已经显示出来的标题清掉（清单里标题消失就是这么来的）
        if (s && s.title && store.data.active[username].title !== s.title) {
          store.data.active[username].title = s.title;
          changed = true;
        }
      }
      // 注：下播后的收尾（转 uploading → 上传完成后递减场次）已在上面统一处理，
      // 这里不再直接删除 active，否则会跳过「📤 上传中」状态

      for (const s of live) {
        const username = (s.cast?.user?.username || '').toLowerCase();
        const t = store.data.tasks[username];
        if (!t) continue;
        // 名字兜底：加任务时接口没返回名字（或存成了 id），主播开播时从在播列表补
        const liveName = s.cast?.user?.name || '';
        if (liveName && (!t.name || t.name.toLowerCase() === username)) {
          t.name = liveName;
          changed = true;
          log('filled streamer name from live list');
        }
        const act = store.data.active[username];
        if (act) {
          const runningMin = (Date.now() - (act.since || 0)) / 60000;
          if (runningMin < 330) continue;
          log('active run older than 5.5h, allow re-dispatch');
          delete store.data.active[username];
          changed = true;
        }
        // 用户刚点了「结束录制」的这场，不要再自动重录
        if (store.data.ui?.stop?.uuid === s.uuid) {
          log('skip dispatch: stop requested for this stream');
          continue;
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
          store.data.active[username] = {
            uuid: s.uuid,
            since: Date.now(),
            title: s.title || '',
            runId: typeof ok === 'number' ? ok : undefined,
          };
          dispatchFailures = 0;
          changed = true;
        } else {
          dispatchFailures++;
          log(`dispatch failure x${dispatchFailures}`);
          if (dispatchFailures >= 5) {
            // PAT 失效/过期时 dispatch 和 save 都会失败。TG 用的是独立凭据，
            // 所以这是「PAT 静默过期」唯一的兜底告警手段。
            await alert('🚨 连续 5 次派发录制失败：GH_PAT 可能已失效或过期。\n请到 GitHub → Settings → Developer settings → Tokens (classic) 检查，必要时重新生成（选 No expiration）并更新 Secret GH_PAT。');
            throw new Error('dispatch keeps failing (check GH_PAT)');
          }
        }
      }

      if (round % 4 === 0) log(`round ${round}: live=${live.length} tasks=${Object.keys(store.data.tasks).length} active=${Object.keys(store.data.active).length}`);
    } catch (e) {
      consecutiveErrors++;
      log(`round ${round}: error ${e.message} (x${consecutiveErrors})`);
      if (consecutiveErrors >= 12) throw new Error('too many consecutive errors');
    }

    // 清单每轮就地刷新（内容变了才 edit）
    if (await refreshList(store).catch((e) => { log('refresh list failed:', e.message); return false; })) changed = true;

    if (changed) {
      saveSoon('tasks update');
    }
    await sleep(POLL_SEC * 1000);
  }

  log('job window used up, self dispatch to continue');
  await selfDispatch().catch((e) => log('self dispatch failed', e.message));
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
