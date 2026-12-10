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
| `force` | `false` | 只在回退到公开 v1 接口时生效；见下文「更新路径」 |
| `retryAfterMinutes` | `360` | 失败的包多久后再试（冷却） |
| `operationTimeoutMinutes` | `20` | 单个更新最长跟多久 |
| `marketBase` | `''` | 留空 = 用本进程 webServer 的端口（推荐） |
| `exclude` | `['dshmarket', 'dsh-plugin-auto-updater']` | 精确名、`@scope/*`、`foo*` 都支持；两个默认项始终保留 |
| `pauseWhileAgentsRun` | `true` | 任何 Agent 在跑时整轮暂停安装（仍报告有哪些可更新），下个周期再装 |
| `restartWhenIdle` | `false` | 更新需要重启、且没有 Agent 在跑时，自动重启 DSH |
| `restartDelaySeconds` | `20` | 决定重启后留给界面的时间 |
| `restartRequireIdleAgents` | `true` | 有任何 Agent `running` 就不重启 |
| `restartCommand` | `''` | 留空 = 内置 Windows 助手；其他平台填重启命令 |

想某个插件永远别被自动升：`exclude: ["dsh-free-search", "@copylee/*"]`。市场自身和本插件自己永远在排除表里——替换掉正在跑更新的那个组件之后，它没法再重启宿主。

## 更新路径

两段式，优先走市场自己用的那份列表：

| 步骤 | 接口 | 说明 |
| --- | --- | --- |
| 取可安装目标 | `GET /dsh-market/updates?force=1` | 同一份 UI 数据，带 `eligibleVersion`（已过发布龄的成熟版本） |
| 安装成熟版本 | `POST /dsh-market/update` `{ name, eligibleVersion }` | 同步返回结果；`409 staleTarget` 表示目标被重算了，按「等待」处理 |
| 回退路径 | `POST /dsh-market/api/v1/updates` | 宿主没提供上面两个内部路由时（例如纯 `dsh web` 部署）才用 |

市场页面显示「有新版本」但新版本还在发布龄等待期时，插件会把它标成 `held` 并记下成熟时间，**不写失败冷却**，到点后的第一轮自然装上。`force` 只作用于回退路径：公开 v1 不转发 `eligibleVersion`，`force: true` 会把市场唯一的目标钉掐掉，所以默认关闭。

## 有工作任务时暂停更新

`pauseWhileAgentsRun: true`（默认）时，每轮开始先看宿主 `ctx.get('agents')`：只要有 Agent 是 `running`，这一轮**不发起任何安装**，只在状态和日志里记下「有几个更新在等」，下个周期再看。这样替换插件代码不会发生在正在执行的任务中途。

- 暂停不写失败冷却，所以任务结束后下一个周期照常装，不会因为「暂停」被罚等 6 小时；
- 想不暂停可设 `false`；宿主没有 `agents` 服务时无法证明有任务，按「可以更新」处理（配合重启开关时则相反，见下节）。

## 空闲时自动重启

`restartWhenIdle: true` 时，如果某轮更新返回 `restartRequired`（市场提示重启才能跑新代码），且：

- 宿主 `ctx.get('agents')` 列出的 Agent 没有一个是 `running`；
- 距离上次由本插件发起的重启超过 10 分钟；

就按下 `restartDelaySeconds` 延迟重启。Windows 上内置助手会：先 `CloseMainWindow()` 让窗口正常退出（30 秒不退再强制结束），然后 `Start-Process` 同一个可执行文件；进程在后台、与宿主无关，所以宿主被替换后它仍会执行。其他平台或需要自定义时填 `restartCommand`。

安全边界：宿主没有 `agents` 服务（无法证明空闲）时默认**不重启**；需要强制可把 `restartRequireIdleAgents` 设成 `false`。重启会结束所有窗口会话，所以这个开关默认关闭。

在 profile 层单独打开（不用改包里的默认值），写进 `~/.dsh/profiles/<profile>/cordis.patch.yml`：

```yaml
- id: auto-updater
  name: dsh-plugin-auto-updater
  config:
    restartWhenIdle: true
```


## 文件

- 日志（每轮、每个包一行 NDJSON）：`~/.dsh/auto-updater/log.ndjson`
- 状态（上轮结果 + 失败冷却表）：`~/.dsh/auto-updater/state.json`
- 设置（间隔）：`~/.dsh/auto-updater/settings.json`
- 代码：`lib/core.js`（纯逻辑、可测）、`lib/prefs.js`（间隔选项与读写）、`lib/page.js` + `lib/routes.js`（设置页与 JSON API）、`lib/index.js`（cordis 接线、定时器、状态工具）、`client/client.js`（设置界面的前端半侧，免构建）
- 测试：`node test/smoke.mjs`（对假市场跑真实请求形状，44 项检查）、`node test/routes.mjs`（起真 HTTP 服务打三个端点，13 项检查）

## 行为细节

- 有 Agent 正在运行时整轮暂停安装（`pauseWhileAgentsRun`），不做任何替换。
- 市场同一时刻只允许一个安装操作，所以是**串行**的：拿到 `OPERATION_BUSY` 就停本轮、剩下的等下一轮，不会猛敲。
- 更新完市场会告诉 `restartRequired`；需要重启才能跑新代码的会在日志里标出来，`restartWhenIdle` 打开时随后自动重启。
- 失败的包进入冷却（默认 6 小时），不再每轮重试；冷却表在 `state.json` 里，可以手工删。发布龄等待（`held`）不算失败，不写冷却。
- 市场的更新操作本身带 rollback（`outcome.rollback.available`），本插件不自动回滚——只如实记录。

## 排错

1. `plugin_auto_update_status` → 看配置、上一轮结果、冷却表、日志路径。
2. 日志里 `summary failed: HTTP_403 untrusted origin` = 有反代/自定义 Host，市场拒绝了同源请求；把 `marketBase` 显式设成 `http://127.0.0.1:<端口>`。
3. 一直 `checked: N, updatable: 0` 但市场页面显示有更新 → 市场的 `?force=1` 结果可能被缓存，等服务端刷新（市场每轮自己也会刷新）。

## 开发

```bash
npm test          # smoke（44 项）+ routes（13 项），不需要 DSH 宿主
```

## 许可

MIT © 2026 shaufo
