# dsh-plugin-auto-updater

按时间表自动更新当前 DSH profile 里的已装插件。它不自己跑 pnpm，也不绕过宿主：每轮通过宿主进程内的 `pluginManager` 服务列出已装包和版本，挑出最新且合格的稳定版，再交给同一个服务安装。

## 为什么走 pluginManager

- DSH 1.88 起，插件市场的 HTTP 接口（包括公开的 v1 API）只接受带桌面会话的已准入连接，进程内插件直接请求会得到 401。
- 插件管理服务就是市场页面在桌面端真正调用的那一层（`listBundles` / `listVersions` / `updateBundle`），负责 pnpm 精确安装、bundle 兼容性、compose 校验和失败回滚。
- 旧插件失败的两个原因（`dsh plugin update` 撞上精确版本号、撞上市面的发布龄等待）在这里都不存在：版本由我们选，安装由 pnpm 执行。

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

装完重启 DeepSeek Harness。状态可以问工具 `plugin_auto_update_status`，想立刻跑一轮用 `plugin_auto_update_run`。

## 设置检查间隔

三个入口读写同一份设置（`~/.dsh/auto-updater/settings.json`），保存后立即重排下一次检查，不用重启：

- **设置 → 自动更新**
- **侧栏「插件」→ 本插件的组合包页**
- 独立页面：`http://127.0.0.1:<DSH 端口>/auto-updater/settings`

可选间隔：1~8 小时、1 天、3 天、7 天。设置文件优先于 `cordis.patch.yml` 里的 `intervalMinutes`；想回到 profile 默认值，删掉这个文件即可。

## 配置

写在 `cordis.patch.yml` 的 `config` 里（profile 层的条目配置会覆盖它）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关；关掉后不排期、只保留状态工具 |
| `autoApply` | `true` | `false` = 只报告不安装（dry run） |
| `onStart` | `true` | 启动后跑一轮，而不只是等间隔 |
| `startDelaySeconds` | `45` | 启动后第一轮延迟 |
| `intervalMinutes` | `180` | 轮询间隔默认值；设置界面保存的值优先 |
| `maxPerRound` | `10` | 每轮最多尝试几个；下一轮从**最久没试过**的开始，不会永远卡在列表尾部 |
| `releaseAgeMinutes` | `1440` | 只取发布超过这么多分钟的版本（对齐 pnpm 默认 24h 窗口）；`0` 关闭。想更快可在 profile 层覆盖，如 `60` |
| `retryAfterMinutes` | `360` | 失败的包多久后再试（冷却） |
| `exclude` | `['dsh-plugin-auto-updater']` | 精确名、`@scope/*`、`foo*` 都支持；本插件自己始终保留在排除表里（防止更新中重载自己） |
| `pauseWhileAgentsRun` | `true` | 任何 Agent 在跑时整轮暂停安装（仍报告有哪些可更新），下个周期再装 |
| `restartWhenIdle` | `false` | 更新需要重启、且没有 Agent 在跑时，自动重启 DSH |
| `restartDelaySeconds` | `20` | 决定重启后留给界面的时间 |
| `restartRequireIdleAgents` | `true` | 有任何 Agent `running` 就不重启 |
| `restartCommand` | `''` | 留空 = 内置 Windows 助手；其他平台填重启命令 |

想某个插件永远别被自动升：`exclude: ["dsh-free-search", "@copylee/*"]`。插件市场 `dshmarket` 现在也会被自动更新；只有本插件自己永远在排除表里。如果仍想跳过市场，可以手动把它加进 `exclude`。

## 每轮怎么选版本

1. `manager.listBundles()` 看 profile 里的已装包，只处理 `update === 'registry'` 的第三方包（官方包、Git 安装包、本地目录包不动）。
2. 对每个候选 `manager.listVersions(name)`：跳过预发布版、非 DSH bundle、已弃用、与当前宿主不兼容、以及不在 npm `latest` 通道上的版本（`next` / `rc` 或没有 `latest` 标签的版本不会被自动安装）。
3. 只取 `latest` 通道中 `publishedAt + releaseAgeMinutes <= 现在` 的稳定版里最新那个。最新版还在窗口内 → 记为 `held` 并写下最早成熟时间，**不写失败冷却**；窗口内一个都没有 → 同样 `held`；只有其他通道的更新版本 → 记为 `current`。
4. `manager.updateBundle(name, version, {})` 安装。返回 `application: 'applied' | 'restart-required'` → `updated`；`'failed'` 且错误是 pnpm 的发布龄拒绝（`NO_MATURE_MATCHING_VERSION` / `minimumReleaseAge`）→ `held`，不冷却；`'failed'` 且是宿主瞬时竞态（`HMR transactions cannot be nested`、`timed out waiting for the writer lock` 等）→ `failed` 但标记 `transient`，**不写冷却**、下一轮直接重试；其他失败 → `failed` 并进入冷却；`'cancelled'` → `cancelled`。

## 有工作任务时暂停更新

`pauseWhileAgentsRun: true`（默认）时，每轮开始先看宿主 `ctx.get('agents')`：只要有 Agent 是 `running`，这一轮**不发起任何安装**，只在状态和日志里记下「有几个更新在等」。暂停后不会干等整个周期：最多 10 分钟（取间隔与 10 分钟的较小值）就再看一次，Agent 一空闲就能装上。手动工具 `plugin_auto_update_run` 明确要求"现在就查"，不受这个暂停限制。

候选池和真正可更新是两个数：宿主给每个包的 `update` 字段只说明来源是远端仓库（`registry` / `git` / `url`），不是「有新版本」。所以在状态里 `candidates` 是候选池大小，`updatable` 才是这一轮查询版本后确认仍落后的个数；一轮没跑到的时候 `updatable` 记 0，不要读成「没有更新」。

- 暂停不写失败冷却，任务结束后下一个周期照常装；
- 宿主没有 `agents` 服务时无法证明有任务，按「可以更新」处理（配合重启开关时则相反，见下节）。

## 空闲时自动重启

`restartWhenIdle: true` 时，如果某轮更新返回 `restartRequired`，且：

- 宿主 `ctx.get('agents')` 列出的 Agent 没有一个是 `running`；
- 距离上次由本插件发起的重启超过 10 分钟；

就按下 `restartDelaySeconds` 延迟重启。Windows 上内置助手会：先 `CloseMainWindow()` 让窗口正常退出（30 秒不退再强制结束），然后 `Start-Process` 同一个可执行文件。其他平台或需要自定义时填 `restartCommand`。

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
- 代码：`lib/core.js`（纯逻辑、可测）、`lib/prefs.js`（间隔选项与读写）、`lib/page.js` + `lib/routes.js`（设置页与 JSON API）、`lib/index.js`（cordis 接线、定时器、状态工具）、`client/client.js`（设置界面前端，免构建）
- 测试：`node test/smoke.mjs`（假 pluginManager，86 项检查）、`node test/routes.mjs`（真 HTTP 服务，13 项检查）

## 行为细节

- 有 Agent 正在运行时整轮暂停安装（`pauseWhileAgentsRun`），不做任何替换；暂停期间最多每 10 分钟复查一次。手动工具 `plugin_auto_update_run` 会绕过该暂停。
- 每轮串行安装，失败进入冷却（默认 6 小时），冷却表在 `state.json` 里，可以手工删；但宿主瞬时竞态（HMR 嵌套 / 写锁超时）不写冷却。过期冷却会在下一轮从状态里清掉，只留仍在生效的。
- 插件被热重载（自更新或 profile 重新组合）时，`apply` 运行在 HMR 事务里；定时器创建和每轮执行都会通过 `ctx.get('hmr').executing.exit` 逃出事务上下文，否则下一次 `updateBundle` 会报 `HMR transactions cannot be nested` 并卡死自动更新。
- 更新完 `restartRequired` 的会在日志里标出来，`restartWhenIdle` 打开时随后自动重启。
- 旧版（≤0.2.x）依赖市场 HTTP 接口；0.3.0 起改用宿主 `pluginManager`，配置里的 `force` / `marketBase` / `operationTimeoutMinutes` 已废弃。

## 排错

1. `plugin_auto_update_status` → 看配置、上一轮结果、冷却表、日志路径。
2. 状态显示 `pluginManager service unavailable` → 宿主没有提供该服务（非桌面宿主或旧版 DSH），本插件无法更新。
3. 一直 `checked: N, updatable: 0` → 已装包没有 `update === 'registry'` 的候选（官方包/Git 包/本地包不会动）。
4. 一直 `held` → 新版本还没过 `releaseAgeMinutes` 窗口；看日志里的 `until`。

## 开发

```bash
npm test          # smoke（86 项）+ routes（13 项），不需要 DSH 宿主
```

## 许可

MIT © 2026 shaufo
