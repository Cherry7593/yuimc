# DESIGN.md — MinePulse

## 方向

深色「脉搏监测」目录：石墨底色、细边框，数字一律等宽，一个绿色脉搏色表示在线与主操作。核心是**让真实数字最醒目**：没有样本就不显示统计，不装饰性造数。无弹窗广告。

- 仅深色（`color-scheme: dark`），不做半套浅色主题。
- 默认国服优先（`region=cn`），用户可切换全部/国际服。
- 令牌与完整样式以 `src/styles/global.css` 为准，这里不重复数值。

## 令牌（`src/styles/global.css`）

| 令牌 | 用途 |
|---|---|
| `ink-950…100` | 背景、面板、边框、文字层级；`ink-400` 起的文字在 `ink-900` 上对比度 ≥ 4.5:1 |
| `pulse` | 在线、主操作、焦点环 |
| `amber` | 高延迟、待审 |
| `coral` | 离线、危险、失败 |
| `gold` | 编辑精选 |
| `sky` | 已验证服主、提示信息 |

圆角 `sm 6 / md 10 / lg 14 px`。字体为系统字体栈（中文优先 PingFang SC / Noto Sans SC），数字用等宽。状态不只靠颜色，同时有文字或图标。

## 架构

- **运行时**：Astro `output: 'server'` + `@astrojs/node` standalone；`astro.config.mjs` 把入口换成 `src/standalone.ts`，由它在进程启动时调用 `startPoller()`，所以空闲站点也会采样（需 `ENABLE_BUILTIN_POLLER=true`）。
- **数据**：`src/lib/db.ts` 用 `node:sqlite`，表 `servers`、`server_samples`、`probe_leases`；`probe_leases` 防止同一服务器被并发重复探测。演示库由 `application_id` 与固定文件名识别，生产环境拒绝打开。
- **探测**：`src/lib/protocol.ts` 实现 Java/基岩协议与目标地址策略（公网 IPv4、标准端口、SRV 例外、`MC_PROBE_EXTRA_PORTS`）；`src/lib/poller.ts` 负责调度、并发上限与优雅停止。
- **安全边界**：`security.ts`/`api-guard.ts` 做同源与 JSON 校验和限流；`challenge.ts` 与 `signed-token.ts` 实现 MOTD 口令验证（签名 HttpOnly cookie 绑定用户与目标）；`auth.ts` 管后台会话。代理头只在 `TRUST_PROXY=1` 时才被信任。
- **页面**：`index`（筛选列表）、`server/[slug]`（详情与 24h/7d 图表）、`submit`（投稿）、`admin`（审核），另有 `sitemap.xml`、`robots.txt` 与 `/api/*`。

## 筛选

`src/components/filters.ts` 是纯函数：URL 状态解析、匹配、排序。**服务端首屏渲染和浏览器端 `finder.client.ts` 共用同一份逻辑**，因此无 JS 也能筛选，两端结果一致。

URL：`/?q=&region=cn|all|global&tags=a,b&ver=&edition=&auth=&sort=&locale=`，默认值不写入 URL；`locale` 目前仅保留与匹配，没有界面。排序项：精选、在线人数、24h 峰值、稳定率、最新。

## 可访问性

- 全站有 skip link、语义标题与地标；筛选与表单控件都有可见标签，焦点环使用 `pulse`。
- 在线/离线/待审同时用文字标注，不只靠颜色。
- 图表与迷你折线（`PulseChart`、`Sparkline`）是装饰性可视化的补充，关键数值同时以文本给出。
- 动效遵守 `prefers-reduced-motion`。
- 修改界面后建议用键盘走一遍筛选、投稿与后台，并检查窄屏。

## 文档维护

- 命令与环境变量以 `package.json`、`.env.example` 为准，README 只写要点。
- 改动探测目标策略（`protocol.ts`）、轮询（`poller.ts`）或代理信任（`security.ts`）时，同步更新 README 的「探测目标范围」「配置」与本文「架构」。
- 文档、示例与测试都不得包含真实密钥、生产域名或生产数据库路径以外的敏感信息。
