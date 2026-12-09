/**
 * withny 任务清单：存储 + 渲染
 *
 * 存储：私有仓库 tasks.json
 * {
 *   offset, tasks{username:{type,remain,skipNext,name,addedAt}}, active{username:{uuid,since}},
 *   ui:{listChatId, listMessageId, lastHash, pending{username}}
 * }
 */
const GH = 'https://api.github.com';

async function gh(repo, pat, pathname, opts = {}) {
  const r = await fetch(GH + pathname, {
    ...opts,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${pat}`,
      'user-agent': 'withny-bot',
      ...(opts.headers || {}),
    },
    signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}

class Store {
  constructor(repo, pat, ref = 'main') {
    this.repo = repo;
    this.pat = pat;
    this.ref = ref;
    this.sha = null;
    this.data = { offset: 0, tasks: {}, active: {}, ui: {} };
  }

  async load() {
    const r = await gh(this.repo, this.pat, `/repos/${this.repo}/contents/tasks.json?ref=${this.ref}`);
    if (r.status === 200) {
      this.sha = r.json.sha;
      const p = JSON.parse(Buffer.from(r.json.content, 'base64').toString('utf8'));
      this.data = {
        offset: p.offset || 0,
        tasks: p.tasks || {},
        active: p.active || {},
        ui: p.ui || {},
      };
      return;
    }
    if (r.status === 404) {
      await this.save('init tasks.json');
      return;
    }
    throw new Error('load tasks.json failed: ' + r.status);
  }

  async save(message = 'update tasks') {
    const content = Buffer.from(JSON.stringify(this.data, null, 2)).toString('base64');
    const body = { message, content, branch: this.ref };
    if (this.sha) body.sha = this.sha;
    const r = await gh(this.repo, this.pat, `/repos/${this.repo}/contents/tasks.json`, {
      method: 'PUT',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    });
    if (r.status >= 300) throw new Error(`save tasks.json failed: ${r.status} ${r.text.slice(0, 120)}`);
    this.sha = r.json.content.sha;
  }
}

const pad2 = (n) => String(n).padStart(2, '0');

function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h} 小时 ${m} 分`;
  if (m > 0) return `${m} 分钟`;
  return `${s} 秒`;
}

/**
 * 清单渲染：纯展示 + 编号 + 排序
 *  - 正在录制：按时长降序（开得早的在前）
 *  - 长期：按名字排序
 *  - 临时：按剩余场次降序
 * 删除不放在这一页，收进「⚙️ 管理」
 */
function renderList(tasks, active, now = Date.now()) {
  const recording = [];
  const uploading = [];
  const forever = [];
  const temp = [];
  // 遍历 tasks 与 active 的并集：任务可能已被删掉，但录制/上传还在进行（要能显示出来）
  const keys = new Set([...Object.keys(tasks), ...Object.keys(active)]);
  for (const username of keys) {
    const t = tasks[username];
    const act = active[username];
    const meta = t || { name: (act && act.username) || username, type: 'limited', remain: 0 };
    if (act && act.phase === 'uploading') uploading.push({ username, t: meta, since: act.endedAt || now, title: act.title || '', phaseText: act.phaseText || '处理中' });
    else if (act) recording.push({ username, t: meta, since: act.since || now, title: act.title || '', stopping: !!act.stopping });
    else if (t && t.type === 'forever') forever.push({ username, t });
    else if (t) temp.push({ username, t });
  }
  recording.sort((a, b) => a.since - b.since);
  forever.sort((a, b) => String(a.t.name || a.username).localeCompare(String(b.t.name || b.username), 'ja'));
  temp.sort((a, b) => (b.t.remain || 0) - (a.t.remain || 0));

  const total = recording.length + uploading.length + forever.length + temp.length;
  if (total === 0) {
    return { text: '📋 录制清单\n\n（空）\n\n私聊发主播链接即可添加任务。', keyboard: [] };
  }

  const lines = ['📋 录制清单'];
  let idx = 0;
  const add = (arr, header, lineFn) => {
    if (!arr.length) return;
    lines.push('', header);
    for (const x of arr) {
      idx++;
      lines.push(`${idx}. ${lineFn(x)}`);
    }
  };
  add(recording, `🔴 正在录制 ${recording.length}`, (x) => {
    const name = x.t.name || x.username;
    if (x.stopping) return `${name} · ⏹ 正在结束，等录制进程收尾…`;
    const dur = `已录 ${fmtDuration(now - x.since)}`;
    return x.title ? `${name} · ${x.title} · ${dur}` : `${name} · ${dur}`;
  });
  add(uploading, `📤 上传中 ${uploading.length}`, (x) => {
    const name = x.t.name || x.username;
    const dur = x.since ? `（已 ${fmtDuration(now - x.since)}）` : '';
    return `${name} · ${x.phaseText}${dur}`;
  });
  add(forever, `♾️ 长期 ${forever.length}`, (x) => `${x.t.name || x.username}${x.t.skipNext ? '（下一场跳过）' : ''}`);
  add(temp, `⏰ 临时 ${temp.length}`, (x) => `${x.t.name || x.username} · 剩 ${x.t.remain} 场${x.t.skipNext ? '（下一场跳过）' : ''}`);

  const keyboard = [[{ text: '⚙️ 管理', callback_data: 'm' }, { text: '🔄 刷新', callback_data: 'r' }]];
  // 正在录的那一场可以单独「结束录制」：只停这一场，已录内容照常转码上传
  if (recording.length > 0) {
    const x = recording[0];
    if (x.stopping) {
      keyboard.push([{ text: '⏳ 正在结束录制…', callback_data: 'noop' }]);
    } else {
      keyboard.push([{ text: `⏹ 结束录制（${x.t.name || x.username}）`, callback_data: `stop:${x.username}` }]);
    }
  }
  return { text: lines.join('\n'), keyboard };
}

/** 管理页：列出所有任务（编号），点编号进入删除确认 */
function renderManage(tasks, active, now = Date.now()) {
  const entries = Object.entries(tasks);
  if (!entries.length) {
    return { text: '⚙️ 管理\n\n没有任务可管理', keyboard: [[{ text: '↩️ 返回清单', callback_data: 'b' }]] };
  }
  const recordingSet = new Set(Object.keys(active));
  // 排序与清单一致
  const rec = entries.filter(([u]) => recordingSet.has(u)).sort((a, b) => (active[a[0]].since || 0) - (active[b[0]].since || 0));
  const rest = entries.filter(([u]) => !recordingSet.has(u)).sort((a, b) => {
    const ta = a[1], tb = b[1];
    if (ta.type !== tb.type) return ta.type === 'forever' ? -1 : 1;
    return String(ta.name || a[0]).localeCompare(String(tb.name || b[0]), 'ja');
  });
  const ordered = [...rec, ...rest];

  const lines = ['⚙️ 管理', '', '点编号删除对应任务：'];
  const rows = [];
  let row = [];
  ordered.forEach(([username, t], i) => {
    lines.push(`${i + 1}. ${t.name || username}`);
    row.push({ text: String(i + 1), callback_data: `d:${i}` });
    if (row.length === 5) { rows.push(row); row = []; }
  });
  if (row.length) rows.push(row);
  rows.push([{ text: '↩️ 返回清单', callback_data: 'b' }]);
  return { text: lines.join('\n'), keyboard: rows, ordered };
}

/** 删除确认页（二次确认）；正在录制时明确告知会同时结束录制 */
function renderConfirm(username, name, isRecording = false) {
  const extra = isRecording
    ? '\n\n⚠️ 这个主播正在录制。删除任务会**同时结束当前录制**，已录部分仍会转码并传到群里。'
    : '\n\n删除后不再自动录制。';
  return {
    text: `确定删除「${name || username}」的录制任务？${extra}`,
    keyboard: [[
      { text: '✅ 确定删除', callback_data: `x:${username}` },
      { text: '❌ 取消', callback_data: 'b' },
    ]],
  };
}

/** 发链接后的选择面板 */
function renderChoice(name, username) {
  return {
    text: `📺 ${name || username}\n选择录制方式：`,
    keyboard: [
      [
        { text: '🎬 录本场', callback_data: `a:${username}:1` },
        { text: '⏭️ 录下一场', callback_data: `a:${username}:s` },
      ],
      [
        { text: '📹 本场+下一场（2场）', callback_data: `a:${username}:2` },
        { text: '📹 录 3 场', callback_data: `a:${username}:3` },
      ],
      [
        { text: '♾️ 长期录制', callback_data: `a:${username}:f` },
        { text: '🗑 删除任务', callback_data: `del:${username}` },
      ],
      [
        { text: '✖️ 取消', callback_data: 'z' },
      ],
    ],
  };
}

/** 从消息文本里认出 withny 主播（频道页 / 用户资料页 / 裸用户名） */
function parseTarget(text) {
  const m = String(text).match(
    /withny\.fun\/(?:channels\/([\w.-]+)|user\/profile\/([\w.-]+)|users\/([\w.-]+))/i,
  );
  if (m) return (m[1] || m[2] || m[3] || '').trim();
  return null;
}

module.exports = { Store, renderList, renderManage, renderConfirm, renderChoice, fmtDuration, parseTarget };
