# dsh-plugin-auto-updater

按时间表自动更新当前 DSH profile（默认 `desktop`）里的插件。它自己不跑 pnpm、不判断版本——只问插件市场「有哪些可更新」，然后让市场排队执行更新并跟踪结果。

## 为什么这样做

- 决定「能装哪个版本」的只有市场：bundle 兼容性、发布龄等待（release-age hold）、catalog/本地包的版本世代判断，都只在市场里。
- 写入 profile 也只有市场安全：原子替换、compose 校验、失败回滚、坏包检测。
- 这两个旧插件失败的原因就是绕过了上面两点：一个用 `dsh plugin update` 撞上精确版本号（no-op），一个撞上市场的发布龄等待（`UPDATE_REJECTED 当前最新版仍在等待期`）。

所以本插件用的是市场公开的 v1 API：

| 动作 | 请求 |
| --- | --- |
| 查可更新 | `GET /dsh-market/api/v1/updates/summary?force=1` |
| 发起更新 | `POST /dsh-market/api/v1/updates` `{packageName, force}` |
| 跟进度 | `GET /dsh-market/api/v1/operations?operationId=…` |

`force: true` 让市场跳过「最新版还在发布龄等待期」这一关（正是 `dsh-free-search`、`@copylee/dsh-computer-use` 卡住的地方），但兼容性检查、单包串行、失败回滚照旧。

## 安装

从 GitHub 直接装（推荐）：

```bash
dsh plugin --profile desktop add github:shaufo/dsh-plugin-auto-updater
```

本地目录开发时装：

```bash
dsh plugin --profile desktop add file:D:/path/to/dsh-plugin-auto-updater
```

> `file:` 安装是把文件**硬链接**进 profile 的 `node_modules`：改了源码要重新 `remove` + `add` 才会生效，`edit` 保存出的新文件不会被链接过去。

装完重启 DeepSeek Harness（或让 HMR 接上）即可。0.2.0 起带设置界面（见下），状态也可以直接问工具 `plugin_auto_update_status`。

## 设置检查间隔

三个入口读写同一份设置（`~/.dsh/auto-updater/settings.json`），保存后立即重排下一次检查，不用重启：

- **设置 → 自动更新**（`settings.section`）
- **侧栏「插件」→ 本插件的组合包页**（`plugins.bundle.config`）
- 独立页面：`http://127.0.0.1:<DSH 端口>/auto-updater/settings`

可选间隔：1~8 小时、1 天、3 天、7 天。设置文件优先于 `cordis.patch.yml` 里的 `intervalMinutes`；想回到 profile 默认值，删掉这个文件即可。

## 配置

写在 `cordis.patch.yml` 的 `config` 里（profile 层的条目配置会覆盖它）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关；关掉后不排期、只保留状态工具 |
| `autoApply` | `true` | `false` = 只报告不安装（dry run） |
| `onStart` | `true` | 启动后跑一轮，而不只是等间隔 |
| `startDelaySeconds` | `45` | 启动后第一轮延迟，给市场挂载留时间 |
| `intervalMinutes` | `180` | 轮询间隔默认值；设置界面保存的值优先 |
| `maxPerRound` | `10` | 每轮最多发起几个，其余顺延 |
| `force` | `true` | 是否让市场跳过发布龄等待 |
| `retryAfterMinutes` | `360` | 失败的包多久后再试（冷却） |
| `operationTimeoutMinutes` | `20` | 单个更新最长跟多久 |
| `marketBase` | `''` | 留空 = 用本进程 webServer 的端口（推荐） |
| `exclude` | `[]` | 精确名、`@scope/*`、`foo*` 都支持 |

想某个插件永远别被自动升：`exclude: ["dsh-free-search", "@copylee/*"]`。

## 文件

- 日志（每轮、每个包一行 NDJSON）：`~/.dsh/auto-updater/log.ndjson`
- 状态（上轮结果 + 失败冷却表）：`~/.dsh/auto-updater/state.json`
- 设置（间隔）：`~/.dsh/auto-updater/settings.json`
- 代码：`lib/core.js`（纯逻辑、可测）、`lib/prefs.js`（间隔选项与读写）、`lib/page.js` + `lib/routes.js`（设置页与 JSON API）、`lib/index.js`（cordis 接线、定时器、状态工具）、`client/client.js`（设置界面的前端半侧，免构建）
- 测试：`node test/smoke.mjs`（对假市场跑真实请求形状，21 项检查）、`node test/routes.mjs`（起真 HTTP 服务打三个端点，13 项检查）

## 行为细节

- 市场同一时刻只允许一个安装操作，所以是**串行**的：拿到 `OPERATION_BUSY` 就停本轮、剩下的等下一轮，不会猛敲。
- 更新完市场会告诉 `restartRequired`；需要重启才能跑新代码的会在日志里标出来。
- 失败的包进入冷却（默认 6 小时），不再每轮重试；冷却表在 `state.json` 里，可以手工删。
- 市场的更新操作本身带 rollback（`outcome.rollback.available`），本插件不自动回滚——只如实记录。

## 排错

1. `plugin_auto_update_status` → 看配置、上一轮结果、冷却表、日志路径。
2. 日志里 `summary failed: HTTP_403 untrusted origin` = 有反代/自定义 Host，市场拒绝了同源请求；把 `marketBase` 显式设成 `http://127.0.0.1:<端口>`。
3. 一直 `checked: N, updatable: 0` 但市场页面显示有更新 → 市场的 `?force=1` 结果可能被缓存，等服务端刷新（市场每轮自己也会刷新）。

## 开发

```bash
npm test          # smoke（21 项）+ routes（13 项），不需要 DSH 宿主
```

## 许可

MIT © 2026 shaufo
