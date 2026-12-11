# YuiMC（方块脉搏）

中文正版公益 Minecraft 服务器目录：只收正版验证与外置皮肤站服务器，严禁卖数值；用真实探测记录在线人数、延迟与稳定率。Astro 6 + Node 独立服务 + 内置 SQLite（`node:sqlite`），无外部数据库。设计见 [DESIGN.md](DESIGN.md)。

## 收录口径（中文正版公益服）

- 公开目录（首页、`/api/servers`、专题、相关推荐、详情、徽章、图标、sitemap、举报与互动）统一只认 `status='approved' AND region='cn' AND auth_mode IN ('online','littleskin')`，定义在 `src/lib/directory-policy.ts`。库里残留的国际服、离线服即使是 approved 也按未上架处理（详情 404、不进 sitemap）。
- `/api/submit` 硬门槛：`region` 缺省为 `cn`、只接受 `cn`；`auth_mode` 只接受 `online` / `littleskin`；必须带 `nonP2wConfirm: true`。不满足时返回 400 `invalid_input`，`fields` 标出字段，`message` 为定稿提示。后台编辑也只能把地区 / 验证方式改到这个口径，历史记录可照常查看、下架。
- 详情页举报新增首位原因「涉嫌卖数值 / 非公益服」（`p2w`）。老库启动时自动重建 `server_reports` 的 CHECK 约束，历史举报全部保留。
- 存量清理：`node scripts/prune-non-charity.mjs --db <path>` 默认 dry-run，列出将下架和保留的服务器；确认后加 `--apply`，把 16 台白名单（`CHARITY_WHITELIST`）以外的 approved / pending 改为 `rejected`、取消精选并写审核备注，**不删除任何记录**。

## 公益体检档案 · 作息热力 · 帮我挑服

- **公益体检档案**：`servers` 表四个可空列 `donation_policy`（`none` 零赞助 / `voluntary` 纯自愿无特权 / `cosmetic` 仅外观赞助）、`redstone_policy`（`friendly` / `moderate` / `building`）、`wipe_policy`（`never` / `major_update` / `seasonal`）、`whitelist_mode`（`open` / `apply`），启动时幂等补列，历史行为 `NULL`（未标注）。取值与定稿文案集中在 `src/components/charity-profile.ts`。投稿页「补充更多资料」、服主地址设置（`/api/owner/address`）与后台编辑都可填写，三处都按白名单枚举严格校验，空串 / `null` 存 `NULL`，非法值 400。`/api/servers` 原样暴露四个字段。详情页侧栏「公益体检档案」展示验证方式 + 四项；首页卡片最多露出 2 个微标签（零赞助 > 长期不换档 > 生电友好 > 白名单），筛选栏「公益特征」对应 URL 参数 `donation=none|nopriv`、`redstone=friendly`、`wipe=never`、`wl=open|apply`，未标注的服不会被任何条件命中。
- **存量标注**：`node scripts/backfill-charity-profile.mjs --db <path>` 默认 dry-run，列出将补齐的服务器与字段；加 `--apply` 只写当前为 `NULL` 的字段，再加 `--overwrite` 才覆盖已有不同取值。表内未核实的字段保持 `null`，从不清空已有值，也不删除记录。演示库（`seed:demo-history`）自动带上同一份档案。
- **24 小时作息热力 + 自动活跃标签**：`src/lib/activity-profile.ts` 把近 7 天真实采样按北京时间切成 24 个小时槽，按本服峰值归一化为 4 档热度；有效小时少于 6 个时显示「样本积累中」。自动标签：`深夜活跃`（0–5 点 ≥ 3 个小时有数据且时段均值 ≥ 3 人）、`晚间热闹`（19–23 点 ≥ 3 个小时、均值 ≥ 5 人且不低于白天 6–18 点）、`7天稳服`（7 天在线率 ≥ 98% 且样本 ≥ 100）。近 24 小时 ≥ 100 条在线采样、跨度 ≥ 18 小时、人数 ≥ 5 且完全不变时，详情页温和提示疑似挂机或假人。首页只用一条批量 `GROUP BY` 小时聚合（与卡片历史点同一套短时快照缓存），不按服务器逐个查库；详情页复用已读到的 7 天点，两条路径同一算法。
- **3 秒帮我挑服**：首页工具条「帮我挑服」打开轻弹窗，三道单选题（玩法 / 白名单与皮肤站 / 上线时段）答完即在浏览器本地用 `src/components/picker.ts` 打分，候选来自页面卡片数据，零额外请求；强匹配不足 3 台时用相近在线服补足并标注「相近推荐」，点「查看详情」关闭弹窗并软导航到详情页；结果卡另有一键「复制地址」，隐藏直连地址的服只提供「复制群号」，地址不会进入页面 HTML。

## 实时脉搏大盘 · 开荒日历

- **实时脉搏 `/pulse`**（`GET /api/pulse` 同源）：4 项总览（此刻在线玩家（无任何上报时为 `null` / 「—」）、在线服 / 公开在榜总数、24 小时全圈峰值与北京时间、近 7 天「深夜活跃」服数）、全圈在线潮汐（「24 小时潮汐」48 个墙钟对齐的 30 分钟桶 / 「7 天平均作息」北京时间 0–23 点）和三组榜单（此刻最热闹、深夜也有人陪、7 天最稳常青服，各最多 6 台）。潮汐先按 `server_id` 求单服在桶 / 小时内的在线均值再对全圈求和，单服采样再密也只算一次；缺测桶断线不补零。聚合在 `src/lib/pulse.ts`：至多三条批量 SQL（7 天小时聚合复用首页作息徽章的 `snapshotHourBuckets`），整张快照走 `db.ts` 的短时快照缓存，任何写入即失效。只统计 `PUBLIC_LISTING_SQL` 的服务器，榜单只给 `slug, name, iconUrl, players, latencyMs, uptime7d, nightAvg, charityTags`；`hide_address=1` 的名称会遮盖登记地址。
- **开荒日历 `/launches`**（`GET /api/launches` 同源）：`server_launches` 表启动时幂等建表（`src/lib/launches-schema.ts`）。类型 `new_season` 全新开荒 / `major_update` 大版本升级 / `event` 限时活动，文案与校验在 `src/components/launches.ts`（前后端共用）：标题 4–48、看点 6–160 个码点，日期为严格日历日且在过去 14 天至未来 180 天内。按北京时间当天分组：正在开荒（今天及前 7 天）、即将开荒（明天起）、近期往期（8–30 天前，有数据才显示）。
- **登记与删除**：`POST /api/launches {slug, kind, launch_date, title, summary}`（201）与 `POST /api/launches/delete {id}`，同源 + 按 IP 限流（每分钟 20 次）+ 4KB JSON 体。管理员可为任意公开服登记、删除任意记录；已认证并绑定账号的服主只能操作自家公开服。未登录 401、非本服服主 403、服务器不存在或未公开 404；每台服「正在 + 即将」记录最多 5 条，近 30 天（含往期补登）记录总数最多 10 条，超出均为 409 `launch_limit`。服务器换地址时，已有预告里的旧地址会被就地遮盖。服主在详情页侧栏「登记新周目 / 开荒预告」面板操作，管理员在 `/admin?view=launches`。
- **露出位置**：顶栏「实时脉搏」「开荒日历」（窄屏为两个图标入口，任意宽度顶栏保持一行）、页脚与 sitemap；首页读数旁「查看全圈脉搏 →」；全站有正在 / 即将开荒时首页列表上方显示一行横条（无记录不渲染）；详情页有本服近期开荒时在概览卡上方显示预告条。服务器下架或不再符合公益准入时，其开荒记录立即从所有公开面消失（后台仍可清理）。演示库自动写入 3 条相对今天的演示记录。

## 数据真实性与演示边界

- 页面上的在线人数、延迟、24 小时/7 天稳定率只来自本站自己的探测样本（保留 30 天），不从第三方榜单复制。`npm run seed` 只新增收录条目（白名单里有可靠编辑来源的 6 台中文正版 / 皮肤站公益服），默认仅 TSL 为编辑精选，已存在的条目不会被覆盖；**不生成任何采样**；没有样本的服务器不显示统计。
- 收录是编辑依据，不代表服主认领，也不保证当前在线。
- 不启用轮询就不会自动采样（见下）。
- 演示库（`minepulse-demo.db`，合成的 7 天数据）只能本地、`DEMO_DATA_BANNER=true` 使用，页面会显示演示横幅；生产环境（`NODE_ENV=production`）拒绝打开它，演示库也不会被轮询或 `probe:once` 写入真实数据。**绝不要把演示库用于生产，也不要拿生产数据库做演示。**

## 本地启动

要求 Node `>=24.13.1 <25`（见 `.node-version`）。

```sh
npm ci
cp .env.example .env        # 按需编辑
npm run seed                # 写入编辑收录（可重复执行，已存在的跳过）
npm run dev                 # http://127.0.0.1:4321
```

| 命令 | 作用 |
|---|---|
| `npm run dev` | 开发服务器，自动读取 `.env` |
| `npm run lint` | Astro 全仓静态诊断；警告也会失败，检查未使用变量、不可达代码和意外的 switch 穿透等 |
| `npm run typecheck` | Astro + TypeScript 类型检查（含 `.astro` 模板） |
| `npm run build` | `astro check` + 构建到 `dist/` |
| `npm start` | 运行构建产物（`dist/server/entry.mjs`） |
| `npm run seed` | 写入收录条目，不产生采样 |
| `npm run probe:once [id]` | 立即探测一轮（或指定 ID），写入真实采样；演示库会拒绝 |
| `npm run seed:demo-history` | 创建全新的本地演示库，不覆盖已有库 |
| `npm test` | 单元测试（`node --test tests/*.test.ts`） |
| `npm run test:e2e` | 端到端冒烟（`scripts/smoke.mjs`，使用 `playwright-core`） |

本地预览演示数据：

```sh
DEMO_DATA_BANNER=true DB_PATH=data/minepulse-demo.db npm run seed:demo-history
DEMO_DATA_BANNER=true DB_PATH=data/minepulse-demo.db npm run dev
```

验证建议顺序：`npm test` → `npm run build` → `npm run test:e2e`。默认 E2E 全程离线：使用已安装的 Chrome（可用 `CHROME_PATH` 指定），只启动临时 SQLite 库和随机端口的回环服务；浏览器只访问当前夹具。MC 状态响应和邮件发送由服务进程内的替身提供，不查询公网 DNS，也不连接游戏服或邮件平台。探测、投稿、审核等流程仍走应用本身。截图留在 `test-results/`。

## 配置

变量清单与注释以 [.env.example](.env.example) 为准，下面只列要点。

- 首页和已上架详情可收录；非默认筛选指向首页 canonical，标记 `noindex, follow`。页脚「热门分类」链接到 8 个玩法专题和 3 个端类型专题，标签匹配与首页筛选一致。
- `/sitemap.xml` 收录首页、投稿、实时脉搏、开荒日历、专题和已上架详情（脉搏与开荒日历内容随探测和登记变化，不声明 lastmod）。详情日期取 `updated_at`（UTC）；列表取成员最近编辑或移出日期，不因爬取或常规探测而刷新。
- 默认站点名与域名来自 `src/config/site.ts`；`SITE_URL` 在**运行时**覆盖域名（canonical、sitemap 等），改域名无需重新构建。
- `/admin` 支持邮箱验证码和独立口令，任选其一或同时启用。`ADMIN_EMAILS=admin@example.com,ops@example.com` 只匹配完整邮箱，忽略首尾空白、大小写及空项或无效项；使用邮箱登录还需配置下方发信服务。`ADMIN_PASSWORD` 至少 8 位。两项都无效时后台关闭。
- 白名单账号验证邮箱后直接拥有后台权限，不另发管理员口令会话。更新白名单并重启后，移出的账号即失去邮箱管理员权限。后台退出会清除本机口令会话；若当前账号也是邮箱管理员，还会退出该账号所有设备。
- `SESSION_SECRET` 建议用 `openssl rand -hex 32` 生成；不配则会话只在本次进程有效。
- `DB_PATH` 默认 `data/minepulse.db`；`data/*.db*` 与 `.env*` 已被 git 忽略。
- `ENABLE_BUILTIN_POLLER=true` 才启用内置轮询：进程启动后立即扫描一轮已通过审核的服务器，之后每 5 分钟一轮；探针调度同时最多 4 台；协议模块共享并发上限由 `MC_PROBE_MAX_CONCURRENCY` 配置。关闭时只有手动探测（后台或 `probe:once`）。关停时立即取消复测等待，只等已经发出的探测结束。
- 后台全量轮询遇到离线读数，间隔 2.2 秒再测，最多复测两次；任一次在线就采信该次读数，整轮只写一个样本。安全拒绝不复测。投稿、认领和单服即时探测不额外复测。
- `TRUST_PROXY=1` 仅在应用只监听回环、前面是会覆写代理头的 Caddy 时开启（见 [deploy/Caddyfile.example](deploy/Caddyfile.example)），此时用 Caddy 设置的 `X-Real-IP` 识别真实客户端并限流。直接暴露公网时必须保持 `0`。

### 邮箱登录与社区评价

- `/login` 使用 6 位验证码，首次验证才建号。验证码 10 分钟有效；重发替换旧码，错 5 次作废。同邮箱间隔 60 秒、每小时至多 5 封，同 IP 每小时至多 10 次发码请求。库里只存验证码 HMAC，用户身份按 `(provider, provider_uid)` 区分，目前仅开放 `email`。
- 发件人默认 `YuiMC <noreply@yuimc.com>`，可用 `MAIL_FROM` 改为供应商已验证的地址。配置 `RESEND_API_KEY` 优先走 Resend，否则用 `SMTP_HOST`、`SMTP_USER`、`SMTP_PASS`；`SMTP_PORT` 默认 587，`SMTP_SECURE=true` 为隐式 TLS，非隐式模式要求 STARTTLS。不配置发信时目录照常使用，发码返回 503，不提供调试验证码。
- 可同时设置 `TURNSTILE_SITE_KEY`、`TURNSTILE_SECRET_KEY` 对发码启用人机验证；两项留空不启用，只配一项则停止发码。用户会话与后台会话分开签名，30 天到期；退出会使该账号所有设备的旧会话失效。公开页面显示昵称，不展示邮箱。
- 每人每服一条五星短评，可修改；少于 3 条可见评价只展示列表和条数，不显示平均分。点赞和「有用」都可取消。管理员在 `/admin?view=reviews` 隐藏或恢复评价，立即影响列表、均分及计数。隐藏内容不会因为作者修改而重新公开。
- 投稿、服主编辑或管理员编辑时可以选择隐藏直连地址：玩家优先复制 QQ 群号，也可通过 KOOK 或官网获取 IP。探测和 MOTD 认领仍使用登记地址；公开目录 JSON 的 `address`、`port` 在此模式下均为 `null`。已有库启动时自动补列，原有条目默认保持公开。
- 详情页的「信息纠错 / 举报」对游客和登录用户开放；管理员在后台查看待处理数、核实并标记已处理或忽略。举报不会自动下架服务器。
- 登录后完成 MOTD 认领即可代表该服回复评价。已认证但尚无账号绑定的老条目，需要登录后用新口令重新证明服务器控制权；不会按联系方式自动绑定。修改探测目标或撤销服主认证会解除绑定。

### 公开目录 API

`GET /badge/<slug>.svg` 提供已上架服务器的外链状态图。`style=pill|card`，`theme=light|dark`，默认紧凑浅色；未知或未上架条目返回 404 SVG。徽章只读取最近一次探测，不触发新探测；每次使用须重新验证缓存，避免公开旧地址。详情页可复制链接回本服的 Markdown、HTML 或 BBCode；外站是否展示 SVG 及刷新频率取决于该站的图片策略。

`GET /api/servers?page=1&limit=24` 返回 `{ok, page, limit, total, servers}`，只含已上架的公开字段。默认与首页、专题及相关推荐一样，只列出最近 20 分钟内检查过、公开状态为在线的服务器（含高延迟；精选不例外）。原本在线的服首轮失败时保留上次在线人数和延迟，连续两轮失败才从列表移除；成功一轮即恢复。历史图表和在线率始终按每轮的实际结果计算，不把保留的人数当成新样本。`include_offline=1` 可查询所有已上架条目，包括离线、待探测和读数过期的服务器。它们的详情直链与历史不变，探针继续轮询，恢复后下次加载列表即可看到。目录只含中文正版公益服；`region` 参数仅为兼容旧外链保留，`cn`（默认）、`global`、`all` 都返回同一份列表，其他值 400；可选 `locale`，每页最多 100 条。最近一次读数的时间是 Unix 毫秒，`null` 代表未知。在线率是时间窗内「在线采样数 / 实际采样数」，不是运行保障；漏采既不补零也不计作离线。

### 探测目标范围

- Java、基岩与互通服均支持公网 IPv4 的 `1000–65535` 端口，但不允许以下基础设施或管理端口：`1080, 1433, 1521, 2049, 2375, 2376, 3306, 3389, 5432, 5900, 6379, 9200, 9300, 11211, 27017`。`1–999` 一律禁止；旧配置 `MC_PROBE_EXTRA_PORTS` 不再生效。
- 默认端口和 5 分钟采样周期由 `src/lib/model.ts` 定义；输入校验、复制地址、轮询和图表直接复用对应值。Java（含互通服的 Java 入口）使用默认端口 `25565` 时（包括只填域名），每轮探测都会查询 `_minecraft._tcp` SRV；指定非默认端口则直连。SRV 目标与直填目标遵循同一规则。基岩服默认 `19132`，也可显式填写端口。
- 域名解析得到的所有 A 记录都必须是公网 IPv4；连接固定到已校验的 IP，不二次解析。私网、回环、链路本地、保留地址及 IPv6 均不可作为连接目标。

### 投稿与审核

- 所有投稿先进入 `pending`，由管理员在 `/admin` 人工审核，通过后才展示并参与自动轮询。
- 投稿免登录，不需要改 MOTD。填写一个服务器地址即可探测；可附带端口，不写则按端类型使用默认端口。登录投稿会记下投稿账号，管理员通过上架或通过并精选时可勾选「同时绑定投稿人为服主」。不勾选、游客投稿或投稿账号已删除时只上架，不绑定。
- 服主认领必须先登录。未登录时，详情页只显示「登录后认领此服」，登录后返回原页；直接调用 `POST /api/claim/challenge` 或 `POST /api/claim/verify` 均返回 `401`。口令绑定当前账号、网络和服务器，30 分钟内有效。把口令临时放在服务端 MOTD 开头（互通服使用登记的 Java 入口），在同一浏览器验证。成功后即可移除口令；选填资料留空不会覆盖原值。
- 目标不危险（未命中上述范围限制）时，即使服务器暂时离线也可以提交，由人工审核决定。

## 部署：香港腾讯云单实例（Caddy + systemd）

架构：Caddy 负责 HTTPS 并反代到 `127.0.0.1:4321`，Node 进程由 systemd 管理，SQLite 文件在本机磁盘。只跑**一个**实例（SQLite 单写、内置轮询与探测租约都假设单进程）。示例文件在 [deploy/](deploy/)，均为 `.example`，需按实际路径与域名修改。

1. 服务器装 Node 24、Caddy、`sqlite3`；创建系统用户 `minepulse`，代码放 `/opt/minepulse`。
2. 在目标主机项目目录运行 `npm ci && npm run build`；预先创建 `data/`，并让 `minepulse` 用户可读写该目录。不要跨平台复制 `node_modules`。
3. 写 `/etc/minepulse.env`（权限 600，不入库），至少包含：`SITE_URL=https://你的域名`、`HOST=127.0.0.1`、`PORT=4321`、`DB_PATH=/opt/minepulse/data/minepulse.db`、`SESSION_SECRET`、`TRUST_PROXY=1`、`ENABLE_BUILTIN_POLLER=true`、`DEMO_DATA_BANNER=false`。要启用后台，另配 `ADMIN_EMAILS`（及发信服务）或 `ADMIN_PASSWORD`。
4. 启动前先初始化：让 `minepulse` 用户在项目目录执行 `DB_PATH=/opt/minepulse/data/minepulse.db npm run seed`。数据库路径必须与服务配置一致。
5. 安装 [minepulse.service.example](deploy/minepulse.service.example)（它设置 `NODE_ENV=production`）与 [Caddyfile.example](deploy/Caddyfile.example)，核对 `ExecStart` 的 Node 24 路径后，`systemctl daemon-reload && systemctl enable --now minepulse`，校验 Caddy 配置并 reload。
6. 应用只监听回环，防火墙只放行 80/443，这样 `X-Real-IP` 只可能由 Caddy 设置。

### 备份

用 SQLite 在线备份而不是直接 `cp`（WAL 模式下可能不一致）：[backup.sh.example](deploy/backup.sh.example)，配合 cron 或 systemd timer 每日执行，并把备份同步到异地（如 COS）。恢复时先 `systemctl stop minepulse`，替换数据库文件并删除遗留的 `-wal`/`-shm`，再启动。采样只保留 30 天；备份也含账号邮箱、社区评价和审核状态，请限制访问。

> 本仓库的文档与示例不会操作任何生产环境；部署命令需由运维在目标服务器上自行执行和验证。
