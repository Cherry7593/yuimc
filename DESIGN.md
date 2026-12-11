# DESIGN.md — MinePulse

## 方向

Modrinth 风格的 Minecraft 社区目录：**默认清爽浅色**（暖灰白底、纯白卡片、细边框与极轻阴影），顶栏右上角一键切换**暖炭深色**。草地绿是唯一的品牌主色，用于主操作、在线状态与走势曲线。核心仍是**让真实数字最醒目**：在线人数、延迟、在线率一律等宽数字（`tabular-nums`）；没有样本就不显示统计，不装饰性造数。无弹窗广告。

- 两套主题共用同一份语义令牌，组件里不写死任何主题色。
- 定位是**中文正版公益 Minecraft 服务器目录**：只收中文区（`cn`）、正版验证（`online`）或外置皮肤站（`littleskin`）服务器，严禁卖数值。没有地区切换，验证方式只分「正版验证 / 外置皮肤站」；旧 `?region=global`、`?auth=offline` 链接回落到默认列表。收录口径统一在 `src/lib/directory-policy.ts`。
- 首页标题下用一行小字列三条收录承诺（只收正版与外置皮肤站 / 严禁卖数值 / 无广告 · 实时在线走势），不做横幅。投稿页提交按钮上方是品牌色细条的「公益收录红线」说明与必勾确认框。
- 令牌数值以 `src/styles/global.css` 为准，这里只记含义与规则。

## 主题

- 主题挂在 `<html data-theme="light|dark">`。`Base.astro` 的 `<head>` 内联脚本在首帧前读取 `localStorage["mp-theme"]`，**首次访问默认 `light`**（不跟随系统），因此无闪烁；同时同步 `<meta name="theme-color">`。
- 顶栏 `button[data-theme-toggle]`（`aria-pressed` = 是否深色）由 `src/components/theme.client.ts` 处理：写入 `localStorage`、可用时用 View Transition 做 220ms 淡入淡出（`prefers-reduced-motion` 下直接切换）、跨标签页同步。
- 浅色：页面 `#f5f6f8`、卡片 `#ffffff`、边框 `#e5e7eb`。深色：底 `#16181c`、卡片 `#1e2127`、悬浮 `#262a32`、边框 `#2e333d`。不使用纯黑或荧光绿。

## 令牌（`src/styles/global.css`）

| 令牌 | 用途 |
|---|---|
| `--bg` / `--bg-soft` | 页面底色 / 轻底（分段控件槽、悬停） |
| `--surface` / `--surface-2` / `--sunken` / `--field` | 卡片 / 次级面板与指标格 / 凹槽（地址芯片、口令框）/ 输入框 |
| `--line` / `--line-2` / `--line-soft` | 默认边框 / 悬停与强调边框 / 卡片内分隔线 |
| `--fg` / `--fg-2` / `--fg-3` / `--fg-4` | 标题 / 正文 / 次要说明（两种主题下对比度均 ≥ 4.5:1）/ 仅占位与装饰 |
| `--brand` + `--brand-ink` | 草绿主按钮填充与其上的深绿文字（≈ 10:1） |
| `--brand-fg` / `--brand-soft` / `--brand-line` | 绿色文字（浅色 `#15803d` ≈ 5:1）/ 绿色浅底 / 绿色描边：选中态、已验服主、链接悬停 |
| `--sky-*` · `--cyan-*` · `--stone-*` | 端类型标签：Java 天空蓝、互通青色、基岩石板灰 |
| `--amber-*` | 编辑精选、高延迟、待审、演示数据胶囊 |
| `--coral-*` / `--danger-fg` | 离线、拒绝、失败、表单错误 |
| `--chip-bg` | 普通玩法标签与中性徽章的底色 |
| `--st-*`（经 `[data-health]` 设为 `--st`） | 状态圆点：在线绿、高延迟琥珀、离线红、待探测灰 |
| `--chart-*` / `--tip-bg` | 走势图主线、渐变填充、网格、离线断点带、悬浮提示 |
| `--motd-*` | MOTD 承托框（浅色 `#f1f5f9`、深色 `#131519`） |
| `--shadow-xs…lg` | 卡片静止 `sm`，悬浮抬升 `md`，浮层 `lg` |

圆角 `8 / 12 / 16 px` + 胶囊 `999px`。字体为系统字体栈（中文优先 PingFang SC / Noto Sans SC），数字用等宽。标签胶囊统一为圆角胶囊，颜色克制：只有端类型、精选、验证带色，玩法标签一律中性灰。

## 页面布局

- **顶栏**（sticky，60px，半透明模糊）：品牌标（30px 内联「猫耳脉搏方块」，与页脚 26px 标识共用同一矢量图）+「发现服务器」「提交服务器」；右侧演示数据胶囊（仅 `DEMO_DATA_BANNER=true`）、主题切换、草绿「+ 提交服务器」。窄屏隐藏主导航与中文副名。
- **首页**：紧凑 Hero（标题 + 在线服务器 / 在线玩家 / 最近探测），直接接搜索和列表；≥ 768px 在右侧配唯喵立绘，更窄时不占位、不下载。筛选无结果时显示小插画与重置入口。桌面「此刻最热」与简短投稿入口移至列表后。下面是 `Finder.astro` 的发现布局：桌面 `17rem` 左侧 sticky 筛选栏（地区、玩法标签、游戏版本 + 常用版本快捷、端类型、验证方式、重置全部筛选）+ 右侧工具条（搜索、排序、结果计数）与单列列表；`< 1024px` 时筛选栏折叠到「筛选」按钮后，地区切换常驻可见。
- **服务器卡片**（`ServerCard.astro`，容器查询 `servers`）：宽度 ≥ 680px 时三段式横排——64px 像素图标 ｜ 名称 + 精选/验服主/端类型/版本标签、彩色 MOTD（最多两行）、简介与玩法标签 ｜ 状态点 + 大号在线人数 + 延迟/7 天在线率、24H 迷你折线、地址芯片 + 复制 + 详情箭头。窄时自然堆叠。没有 MOTD 时用简介补位，不显示空占位框。整卡可点（拉伸链接），复制按钮在其之上。
- **详情页**：面包屑与 sticky 顶栏之间留足间距；概览大卡（图标、名称、徽章、MOTD、大号地址 + 复制、官网/QQ 群/KOOK 快捷按钮、4 个指标格）→ 24H/7D 走势图 + 服主介绍 ｜ sticky「加入须知」→ 同玩法推荐与 SpecRAM 互链。
- **提交页 / 后台**：复用同一套 `module`、表单、分段控件、徽章与通知样式；后台不再有机架编号等装饰。

## 微交互与反馈

克制优先：只动 `opacity` / `transform`，时长 90–360ms，统一 `--ease-out`；`prefers-reduced-motion` 下全部直接切换。

- **顶栏**：页面在顶部时只有极淡分隔线；微滚（> 4px）后 `chrome.client.ts` 写 `data-scrolled`，毛玻璃加深、边框与柔和投影淡入。主题按钮的月亮 / 太阳叠在同一格轻转交叉淡入。
- **软导航进度条**：视口顶部 2px 翡翠绿（`nav-progress.ts`）。快于 120ms 的导航不显示，慢导航缓慢推进到 ~85%，换页后补满淡出。主内容淡入由 View Transition 负责，不支持时 `<main>` 补 160ms 淡入。
- **回到顶部**：仅 < 768px，长页面滚过约 1.5 屏后在右下角浮现（44px 热区，避开安全区）；页脚底部留出对应空位。
- **搜索**：不在输入框内时 `/`、`⌘K` / `Ctrl+K` 聚焦；右侧 `/` 键帽在聚焦或有内容时淡出、换成清空 ×；`Esc` 先清空再失焦。
- **已选筛选胶囊**（`activeFilterChips`）：列表上方一行品牌浅绿胶囊（验证方式、端类型、版本、公益特征、玩法），点 × 单删、末尾「全部清除」。无 JS 时每个胶囊就是「移除该项后」的链接。空结果的重置按钮用品牌浅底。触屏点按重置不把焦点塞回搜索框（不弹软键盘）。
- **服务器卡片**：悬停抬升 2px、边框微微偏绿；在线点只有 3.6s 一次的极淡呼吸。底部地址 / 复制在拉伸链接之上，按下它们不触发整卡按压态。
- **复制反馈**：按钮描出勾并轻弹一下；全站只有一枚底部居中的 toast（`toast.client.ts`，`popover` 进顶层，弹窗上方也可见），连点只换字不叠加。读屏经 toast 的 polite live region 播报，模态弹窗打开时改由弹窗内 `[data-dialog-live]` 播报。
- **帮我挑服**：打开时锁住底层滚动（`html.modal-lock`），Tab 在弹窗内循环，关闭后焦点回到触发按钮；选中态先亮 140ms 再切题，分段进度条从左往右推进。结果卡另有「复制地址」；隐藏直连地址的服只有「复制群号」，数据来自 `facet.join`（`joinHint`），地址从不进入公开 HTML。
- **图表**：游标首次出现直接就位，之后在采样点间 90ms 滑动；浮层由 `tipLeft` 计算，靠右翻到左侧、两侧不够时贴边。`touch-action: pan-y`：手指左右滑查看，上下滑仍滚页面。「24H / 7D」「24 小时潮汐 / 7 天平均作息」分段控件用一块滑块切换。
- **24H 热力条**：悬停即看、点按 / 回车锁定（`aria-pressed`，底部小圆点）、`Esc` 取消，← / → / Home / End 移动焦点；手机单指横滑跟手，松手锁定当前小时。
- **表单**：校验出错时 `focusField` 把首个出错字段平滑滚到视口中部再聚焦；提交中按钮 `aria-busy` + 禁用防重复。

## MOTD 渲染

`motd.ts` 只接受 Minecraft 颜色名或 `#RGB/#RRGGBB`，每段文字输出 `--mc`（深色框，过暗颜色提亮）与 `--mcl`（浅色框，沿原色相压暗到对 `#f1f5f9` ≥ 4.5:1）两个自定义属性，由 CSS 按主题选用。文字始终作为文本输出（Astro 转义 / 客户端 `textContent`），颜色值不可能带入其他 CSS。

## 架构

- **运行时**：Astro `output: 'server'` + `@astrojs/node` standalone；`astro.config.mjs` 把入口换成 `src/standalone.ts`，由它在进程启动时调用 `startPoller()`，所以空闲站点也会采样（需 `ENABLE_BUILTIN_POLLER=true`）。
- **数据**：`src/lib/db.ts` 用 `node:sqlite`，表 `servers`、`server_samples`、`probe_leases`；`probe_leases` 防止同一服务器被并发重复探测。演示库由 `application_id` 与固定文件名识别，生产环境拒绝打开。
- **目录读取**：首页和专题在同一 SQLite 读事务内读取在线成员与 24H 历史。进程内短快照只服务 10 秒内的页面时刻；同连接写入、其他连接提交或结构变化都会使其失效。在线状态和历史点按页面时刻裁剪，7 天聚合最多滞后 10 秒。迷你图仅简化渲染路径，统计仍基于所有真实样本。真实图标由 `/icon/<slug>?v=<内容哈希>` 返回，和私有 HTML 分开缓存。
- **探测**：默认端口与名义采样周期在纯模块 `src/lib/model.ts`；`src/lib/protocol.ts` 是探测入口，`src/lib/probe/` 分管 Java/基岩协议与目标地址策略（仅公网 IPv4、直填与 SRV 共用高位端口规则并排除敏感端口，详见 README「探测目标范围」）；`src/lib/poller.ts` 负责调度、并发上限与优雅停止。
- **安全边界**：`security.ts`/`api-guard.ts` 做同源与 JSON 校验和限流；`challenge.ts` 与 `signed-token.ts` 实现 MOTD 口令验证（签名 HttpOnly cookie 绑定用户与目标）；`auth.ts` 管后台会话。代理头只在 `TRUST_PROXY=1` 时才被信任。
- **软导航**：公开页使用 Astro ClientRouter 与悬停预取，不在客户端另存私有 HTML；认证链接和后台保持整页加载。页面组件通过 `page.client.ts` 的 `onPage(signal)` 初始化，离开时解绑监听。
- **页面**：`index`（筛选列表）、`server/[slug]`（详情与 24h/7d 图表）、`submit`（投稿）、`admin`（审核），另有 `sitemap.xml`、`robots.txt` 与 `/api/*`。

## 筛选

`src/components/filters.ts` 是纯函数：URL 状态解析、匹配、排序。玩法别名在 `src/lib/play-styles.ts`，供首页、专题、推荐与 sitemap 共用；端类型专题只匹配登记端，首页的 Java/基岩筛选还包含互通服。**服务端首屏渲染和浏览器端 `finder.client.ts` 共用同一份逻辑**，因此无 JS 也能筛选（整个发现区是一个 GET 表单，无 JS 时显示「应用筛选」），两端结果一致。客户端通过 `form.elements` 读写控件，筛选项可以是 `<select>` 也可以是单选组。

URL：`/?q=&region=cn|global&tags=a,b&ver=&edition=&auth=&sort=&locale=`，默认值不写入 URL；`locale` 目前仅保留与匹配，没有界面。排序项：精选、在线人数、24h 峰值、稳定率、最新。

## 可访问性

- 全站有 skip link、语义标题与地标；筛选与表单控件都有可见标签，焦点环使用 `--brand-fg`。
- 在线/离线/待审同时用文字标注，不只靠颜色；主题切换按钮有 `aria-label` 与 `aria-pressed`，切换结果经 live region 播报。
- 图表与迷你折线（`PulseChart`、`Sparkline`）是装饰性可视化的补充，关键数值同时以文本给出。
- 动效遵守 `prefers-reduced-motion`；`forced-colors` 下恢复选中态描边。
- 修改界面后建议在浅色与深色下各用键盘走一遍筛选、投稿与后台，并检查 390px 窄屏。

## 文档维护

- 命令与环境变量以 `package.json`、`.env.example` 为准，README 只写要点。
- 改动探测目标策略（`probe/target.ts`）、轮询（`poller.ts`）或代理信任（`security.ts`）时，同步更新 README 的「探测目标范围」「配置」与本文「架构」。
- 品牌标「猫耳脉搏方块」由圆角方框、双峰脉搏线与右上在线点组成，不带人物或光晕。`src/assets/cat-pulse.svg` 是几何源图；`Logo.astro` 内联渲染，随站内主题切换：浅色用深炭线 `#1b201e` 和绿点 `#1e8e5a`，深色用浅白线 `#e9efec` 和绿点 `#34d388`。
- 标签页图标随系统配色切换（白底 / 深炭底），优先使用矢量，48px PNG 兜底，另有 16/32/48 三帧 `favicon.ico` 给旧浏览器与直接请求 `/favicon.ico` 的客户端。iOS 与 PWA 安装图标使用不透明深炭底板，给系统圆角裁切留白。`Base.astro` 与 `public/site.webmanifest` 声明入口；改源图后运行 `node scripts/generate-brand-icons.mjs` 重新生成。分享封面 `public/og-cover.png` 固定 1200×630，字标左侧使用猫耳脉搏标，下方两行定位文案（`中文正版公益 Minecraft 服务器目录` / `支持外置皮肤站 · 严禁卖数值 · 实时在线监测`），由 `node scripts/generate-og-cover.mjs` 从不带文案的底图 `src/assets/og-cover-base.png` 生成；首页立绘与空状态插画继续使用透明 WebP。
- 图标、manifest 与默认分享封面的链接统一带 `?v=` 缓存键（`src/config/site.ts` 的 `brandAssetVersion`）。替换这些文件时递增它，再跑一次生成脚本同步 manifest。
- 文档、示例与测试都不得包含真实密钥、生产域名或生产数据库路径以外的敏感信息。
