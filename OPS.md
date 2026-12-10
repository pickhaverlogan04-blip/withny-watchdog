# withny 录制 · 运维手册

> 目的：大部分问题照这里自己处理，不用找人（省 token）。

## 一、系统是否正常？（30 秒自查）

在本机跑：

```bash
node withny-probe/check-day.cjs
```

看三项：
- `[1] watchdog: 1 个在跑 ✅` → 正常
- `[2] 任务` 里有你的主播
- `[3] 实时状态` 显示录制中/无

**注意**：`[6] 内容最后变化` 那个时间不动是正常的，它只在清单内容变化时才更新。

## 二、常见告警含义

| 告警内容 | 意思 | 怎么办 |
|---|---|---|
| `withny cookie 已失效` | 登录态过期，录制会失败 | 见下方「更新 cookie」 |
| `dispatch keeps failing` | GitHub token 失效或过期 | 见下方「检查 PAT」 |
| `主循环连续出错` | 网络故障或服务异常 | 等 6 小时 cron 自动重启；持续不恢复再找 |

## 三、更新 cookie（登录态过期时）

1. 电脑浏览器打开 https://www.withny.fun 并登录（Google 账号）
2. 进入任意主播页 https://www.withny.fun/channels/xxx （确认能正常播放）
3. 按 F12 → Application → Cookies → `https://www.withny.fun`
4. 导出全部 cookie（name + value），整理成 JSON 数组：
   ```json
   [{"name":"__Host-withny.sid","value":"..."},{"name":"isAdult","value":"true"}]
   ```
5. 到 GitHub 仓库 `pickhaverlogan04-blip/withny-watchdog` → Settings → Secrets and variables → Actions → 更新 `WITHNY_COOKIES`
6. 手动触发一次 watchdog（Actions → withny-watchdog → Run workflow）

## 四、检查 PAT（GitHub token）是否快过期

1. GitHub 右上角头像 → Settings
2. 左下 Developer settings
3. Personal access tokens → **Tokens (classic)**
4. 看那个 token 的 **Expiration** 列
   - `No expiration` → 安全
   - 具体日期 → 到期会全挂，**提前重新生成一个 No expiration 的**并更新 Secret `GH_PAT`

## 五、加/删主播

Telegram 里直接发主播链接 → 点按钮选录制方式。不需要登录任何后台。

发链接的格式：`https://www.withny.fun/channels/主播用户名`

## 六、视频没收到怎么办

1. 先跑 `check-day.cjs` 看 `[4] 最近录制 run` 有没有 `✅`
2. 有 ✅ 但没视频 → 去 Actions 的 artifact 里找（3 天内有效），用 `withny-reupload` workflow 补传：
   - Actions → withny-reupload → Run workflow → 填 artifact 名（如 `withny-48585857429`）
3. 没有 ✅ → 看 run 的日志里 `Record` 步骤为什么失败

## 七、12/12 录制日

- 13:00 兎月ひめか、22:00 甘咲ちる + めるちゃん
- 09:00 / 12:50 / 21:50 各有自动检查
- 22:00 两场会并发录制

## 八、真搞不定时

把这段发给 AI：`withny 录制出问题了，跑 check-day 报什么`，附上 check-day 的输出，能省很多沟通成本。
