# withny 录制 bot

自动检测 withny 主播开播 → 云端录制 → 上传 Telegram 群。全自动，不需要开电脑。

## 组件

| 文件 | 作用 |
|---|---|
| `watchdog.js` | 常驻监控：每 25 秒查开播、收 Telegram 消息、维护置顶清单、派发录制 |
| `record.js` | 单场录制：ffmpeg 直连 HLS（音画同源）→ 转码 → 校验音量 → 上传 TG |
| `tasks.js` | 清单渲染、任务读写（GitHub Contents API） |
| `.github/workflows/watchdog.yml` | 常驻 job（340 分钟自续命 + cron 兜底） |
| `.github/workflows/record.yml` | 单场录制 job（5 小时主动收尾） |
| `.github/workflows/reupload.yml` | 从 artifact 补传（视频已录好但没进群时用） |

## 数据存放

- **任务与状态**：私有仓库 `withny-record` 的 `tasks.json` —— **唯一权威数据源**
- **成品**：直接发 Telegram 群；同时留一份不加密副本在 artifact（3 天）
- **原始分片**：不保留（成品即 HLS `-c copy` 原样封装，无二次压缩）

## 使用（Telegram bot @withnyjkbot）

直接发主播链接 → 弹面板：

```
[🎬 录本场] [⏭️ 录下一场]
[📹 本场+下一场（2场）] [📹 录 3 场]
[♾️ 长期录制] [🗑 删除任务]
[✖️ 取消]
```

- 「录下一场」：主播在播=跳过本场录下一场；没播=等下一场开播录完整场
- 清单是**唯一置顶消息**，就地更新
- 录制中可点「⏹ 结束录制」——优雅停止，已录内容照常转码上传

## 排查

```bash
node withny-probe/check-day.cjs     # 一键体检：监控/任务/状态/最近成败/artifact
```

## 关键约束（都是踩过的坑）

1. **GitHub 单 job 硬上限 6 小时** → 录制到 5 小时主动收尾，留足转码上传时间
2. **依赖安装不能写 `|| true`** → 装失败必须让 job 红，装完 `ffmpeg -version` 验证
3. **所有 HTTP 请求用 `fetchT`** → `AbortSignal.timeout` 在 undici 上偶发不生效，会整轮卡死
4. **`Upload to Telegram` 必须 `if: always()`** → job 被取消时也要上传，否则录了白录
5. **共享状态只能有一个路径** → 环境变量 `GH_REPO` 指私有仓库、`RECORD_REPO` 指公开仓库
6. **并发按场次 uuid 隔离** → 多个主播可同时录，不会互相排队
7. **只有 run 成功才消耗场次** → 失败/取消保留任务等下次
8. **纯音频直播**（`streamingMethod=audioOnlyInBrowser`）没有视频流 → 上传前补黑屏视频
9. **主循环卡死自愈** → 心跳超 3 分钟自动换新实例（先起新的再退旧的）
10. **停止标记要幂等且有残留清理** → 否则同 uuid 永远不被重新派发

## 12/12 录制日备忘

- 兎月ひめか 13:00、甘咲ちる 22:00、めるちゃん 22:00
- 当天 09:00 有自动值守检查（schedule 任务）
- 22:00 两场并发，watchdog 会自动同时派发两个 run
