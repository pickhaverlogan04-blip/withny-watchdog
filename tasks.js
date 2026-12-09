/**
 * withny 任务清单：解析 / 存储 / 增删改
 *
 * 存储：仓库根目录 tasks.json（watchdog 用 GH_PAT 读写 Contents API）
 * 结构：
 * {
 *   offset: number,                 // telegram getUpdates 游标
 *   tasks: { [username]: { type: 'forever'|'limited', remain: number, skipNext: bool, name: string, addedAt: string } },
 *   active: { [streamUuid]: username }  // 已派发、还没结束的场次（用于场次递减 + 防重复）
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
    this.data = { offset: 0, tasks: {}, active: {} };
  }

  async load() {
    const r = await gh(this.repo, this.pat, `/repos/${this.repo}/contents/tasks.json?ref=${this.ref}`);
    if (r.status === 200) {
      this.sha = r.json.sha;
      const parsed = JSON.parse(Buffer.from(r.json.content, 'base64').toString('utf8'));
      this.data = { offset: parsed.offset || 0, tasks: parsed.tasks || {}, active: parsed.active || {} };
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

/** 从消息里认出 withny 主播：支持频道页/用户资料页/裸用户名 */
function parseTarget(text) {
  const m = String(text).match(
    /withny\.fun\/(?:channels\/([\w.-]+)|user\/profile\/([\w.-]+)|users\/([\w.-]+))/i,
  );
  if (m) return (m[1] || m[2] || m[3] || '').trim();
  return null;
}

/** 解析场次：长期 / 本场不录 / N场 / 默认 1 场 */
function parseSchedule(text) {
  const s = String(text);
  const skip = /本场不录|跳过本场|skip/.test(s);
  if (/长期|永久|每场都录|每场录/.test(s)) return { type: 'forever', skipNext: skip };
  const n = s.match(/(\d+)\s*场/);
  const remain = n ? Number(n[1]) : 1;
  return { type: 'limited', remain: Math.max(0, remain), skipNext: skip };
}

/** 改场次：改成N场 */
function parseChange(text) {
  const m = String(text).match(/改成\s*(\d+)\s*场?/);
  return m ? Number(m[1]) : null;
}

function listText(tasks) {
  const entries = Object.entries(tasks);
  if (!entries.length) return '📋 当前没有录制任务';
  const lines = entries.map(([username, t]) => {
    const name = t.name || username;
    const kind = t.type === 'forever' ? '长期' : `剩余 ${t.remain} 场`;
    const skip = t.skipNext ? '（下一场跳过）' : '';
    return `• ${name} (${username}) — ${kind}${skip}`;
  });
  return '📋 当前录制任务\n' + lines.join('\n');
}

module.exports = { Store, parseTarget, parseSchedule, parseChange, listText };
