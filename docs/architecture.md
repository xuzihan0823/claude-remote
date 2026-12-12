# 架构说明

记录关键设计及当前会话运行接口契约；实现与集成测试位于 `packages/daemon/src/server.ts` 和 `packages/daemon/__tests__/server.test.ts`。

## 整体结构

```
Claude Remote iOS 客户端
   │  HTTP + WebSocket，Bearer token
   ├── 直连：Tailscale / 局域网 / mDNS
   └── relay：https://<relay>/d/<deviceId>  ──  packages/relay（公网）
                                                  ▲ Mac 主动连出
Mac daemon (packages/daemon)  ── connector ───────┘
   ├── 读 ~/.claude/projects/**/*.jsonl（只读）
   ├── 经 Agent SDK 续聊、改名与分支（packages/agent-bridge）
   └── 审批状态机（packages/interactions，SQLite）
cr 命令行 (packages/cli)：控制台、启停、配对、relay 配置
```

## 会话数据

- JSONL 是会话数据的来源。Claude Code 对话时逐行追加，daemon 增量 tail 实现实时镜像。会话变更都交给 Claude Code 或 Claude Agent SDK。daemon 本身只读转录文件，改名与分支分别调用官方 `renameSession()` 和 `forkSession()`。
- `claude --resume <id>` 返回同一个 session_id，并追加到原文件；`--fork-session` 才会复制出新文件。手机续聊和终端续聊因此写的是同一个文件。
- 手机建的会话要能出现在终端 `/resume` 列表里：CLI 会隐藏 entrypoint 为 `sdk-cli`/`sdk-ts`/`sdk-py` 的会话，所以 `sdk-bridge.ts` 把子进程的 `CLAUDE_CODE_ENTRYPOINT` 设为 `claude-remote`。SDK 的 `options.env` 会整体替换子进程环境，必须自己带上 `process.env`。历史会话可用 `scripts/unhide-sdk-sessions.mjs` 修复。
- 驾驶状态（`watch/activity.ts`）分三种：`daemon-driving`（手机端有运行中的轮次）、`terminal-driving`（运行之外检测到文件写入）、`idle`。只要仍有存活 CLI 登记该会话，静默超时也保持终端占用，手机须等终端 `/exit` 后再接管，不区分登记中的 busy/idle。`cli-presence.ts` 每 2 秒读取 `~/.claude/sessions/<pid>.json` 并缓存存活集合供冷却检查使用，存活登记即使还没有写入（daemon 重启、刚 resume、会话未被订阅）也直接判为终端占用；daemon 经 SDK 起的子进程登记的 entrypoint 为 `claude-remote`，不计入；启动时先完成一轮读取，已见过的进程退出后自动释放。无存活登记的旧版 CLI 仍按 `ACTIVITY_COOLDOWN_MS`（默认 120 秒）回落 idle。
- 停止接口 `POST /api/sessions/:id/abort` 可带 `runId`，与当前运行不一致时返回 409 `run_mismatch`，防止过期的停止请求误停新一轮。

## 安全边界

- HTTP 和 WebSocket upgrade 继续使用 `BRIDGE_TOKEN` 鉴权。配置 `DAEMON_E2EE_PRIVATE_KEY` 后，客户端须在发送 WS 应用消息前完成 E2EE v1 握手。Mac 不开公网端口。
- 审批和问答遇到超时、断线、daemon 重启或异常时一律拒绝。MCP elicitation 在这些情况下返回 `cancel`。
- 每个持久化审批库只允许一个 daemon 持有。启动时先锁定数据库实际路径旁的 `.lock` 文件，再打开数据库。管理端点和业务端口都绑定成功后，才在处理首个请求前拒绝遗留审批。重复启动或绑定失败不会清理待审批项。锁随进程退出释放，空锁文件保留。内存库无需锁，存在多个硬链接的数据库会被拒绝。
- Daemon 的本机管理监听提供 `GET /api/pair-info`、`GET /api/pair-qr.svg`、`POST /api/channels/refresh`、`POST /api/relay/reload`，以及可选内置 Tailscale 的 `GET /api/tailscale/status`、`POST /api/tailscale/login`、`POST /api/tailscale/off`。这些接口依赖操作系统访问控制，CLI 和 TUI 通过该监听读取配对信息、刷新通道、热加载 relay 和管理内置节点。
- macOS / Linux 默认在配置文件旁的 `.data/admin.sock` 监听。目录归 daemon 用户所有且权限为 `0700`，Socket 监听后显式设为 `0600`。Windows 使用按 `.data` 路径派生的本机 Named Pipe `\\.\pipe\claude-remote-admin-<hash>`，沿用系统默认访问控制。
- `ADMIN_SOCKET_PATH` 可在进程环境或配置文件中覆盖，进程环境优先。Unix 相对路径以配置文件所在目录为基准，自定义父目录须归运行用户所有且权限为 `0700`。路径上限含末尾 NUL，macOS 为 104 字节，Linux 为 108 字节。Daemon 持有 Socket 旁 `.lock` 文件的系统锁，只在探测连接被拒绝且文件仍为原 Socket 时清理残留。正常关闭后由 Node 移除 Socket，系统锁随进程退出自动释放。
- TCP 对这些路径统一返回 `404`，包括无代理头的 `127.0.0.1` 请求与携带有效 Bearer token 的请求。将 TCP 端口交给反向代理或隧道仍遵循这一边界。Relay connector 的 `PAIR_PATHS` 在路径规范化后提前返回 `403`。新增本机管理接口时加入共享的 `ADMIN_PATHS`，使 TCP 和 relay 同时拦截。

## iOS 通知

[APNs 旁路](apns.md)只转发通用文案和跳转所需元数据。设备登记走既有 Bearer 鉴权和用户自建通道，Apple 私钥只部署在发布者的独立推送网关。推送投递不参与会话状态或审批决定。

## WebSocket E2EE v1

- `cr setup` 生成或保留 `DAEMON_E2EE_PRIVATE_KEY`。它是 daemon 的持久 X25519 私钥，与 relay 设备密钥用途独立。[E2EE 协议源码](../packages/relay/src/e2ee.ts)
- WS upgrade 鉴权成功后，客户端用明文 JSON 发送 `cr_e2ee_hello`，携带临时公钥、随机 nonce 和直连或 relay 上下文。daemon 用明文 JSON 返回 `cr_e2ee_ready`，携带持久公钥、客户端 nonce 回显和 daemon 随机 nonce。客户端应使用从可信渠道取得的 daemon 公钥校验对端身份。`cr` 控制台从本机配置推导该公钥，并用首条通过认证的入站帧验证对端持有对应私钥。
- 握手用 X25519 和 HKDF-SHA256 从转录和双方 nonce 派生两个方向的会话密钥。应用消息通过 ChaCha20-Poly1305 加密，使用 WS 二进制帧传输，线上载荷顺序为 12 字节 nonce、16 字节认证标签、密文。方向、载荷类型和 counter 参与认证。每个方向的 counter 从 0 起按顺序递增。应用层心跳、订阅、会话快照、实时广播、审批和 MCP elicitation 均走同一加密路径。
- 配置私钥时，握手阶段唯一的服务端明文消息是 `cr_e2ee_ready`。握手错误、应用明文、重复 hello、认证失败或 counter 不符会关闭连接并清除连接状态。未配置私钥的 daemon 收到 hello 后返回明文 `cr_e2ee_not_supported`，继续支持旧版明文 WS。
- 覆盖范围是客户端与 daemon 之间的 WS 应用帧载荷，直连和经 relay 的连接都适用。HTTP 请求与响应、WS upgrade 的 token 和请求元数据、WS 控制帧、帧大小与发送时机仍可被相应的中间节点观察。

## Relay 协议

`packages/relay`（公网服务）与 `packages/daemon/src/relay/connector.ts`（Mac 端）共用 `@claude-remote/relay/protocol`，不要另写一份帧解析。

- 入口：手机访问 `/d/<deviceId>/<path>`，WS 只允许 `/d/<deviceId>/ws`；Mac 以 `GET /agent` 升级连接，带 `Authorization: Bearer <RELAY_SECRET>`、`X-Device-Id`、`X-Device-Key`。
- 设备 ID 由设备私钥派生：`base32lower(sha256("claude-remote-relay/v1:" + key))` 取前 20 位。relay 每次连接时重新计算校验，不存任何状态。
- 同一设备 ID 重连会顶掉旧连接（关闭码 4001）。connector 遇到 4001 按认证类错误退避，避免两台 Mac 共用一个密钥时互相踢。
- 帧格式：控制帧是 JSON 文本（`open`/`head`/`accept`/`end`/`wsclose`/`reset`/`credit`）；数据帧是二进制 `[u8 类型][u32 sid 大端][负载]`，类型 1 为 HTTP body、2 为 WS 文本、3 为 WS 二进制。`sid` 只由 relay 分配。
- 流控：每个流每个方向初始窗口 256 KiB，接收方消费后回 `credit`。不能发 `bytes: 0` 的 credit（空 WS 消息不产生 credit 帧）。
- `RELAY_SECRET` 写入 `.env` 时不加引号，所以不能包含 `#`、引号、反引号和反斜杠，否则 `process.loadEnvFile` 会截断。
- 设备离线时 relay 立即返回 503 `device_offline`，手机会回退到其它地址。
- 多 relay 配置：第一项沿用 `RELAY_URL` / `RELAY_SECRET`，后续为 `_2`、`_3` 等连续编号。`loadRelaySettings` 返回数组；缺配对密钥、编号空位、规范化后地址重复或非法时拒启，错误指出编号。`RELAY_ENABLED=off` 时返回空数组。
- daemon 用 `RelayManager` 管理这些 connector：各自退避、重连和发送心跳，单台失败不影响其他连接。不改变 relay 服务端或隧道协议。
- 运行中改 relay 配置不必重启 daemon。`cr relay add/remove/on/off` 写完文件后通过管理 Socket 调用 `POST /api/relay/reload`。Daemon 重读配置文件里的 `RELAY_*` 并按地址增删 connector，复用参数（地址、密钥、设备身份）相同的连接。成功后向在线客户端广播 `{"type":"channels"}`，已启用 E2EE 的连接通过加密应用帧接收。旧 daemon 缺少管理 Socket 时，CLI 沿用既有的重启流程。端口、token、通知等进程级配置仍需要重启。
- 所有 relay 共用 `RELAY_DEVICE_ID` / `RELAY_DEVICE_KEY`。`add` 追加地址或更新已有地址的密钥；`remove <地址>` 重排编号并保留设备身份；`remove --all` 清除身份。每台 relay 都会收到 relay 设备密钥，并能看到转发的 token、HTTP 内容和未加密的 WS 载荷，因此仅适用于自己控制的服务器。
- 配对码和 `GET /api/connect-info` 都在直连地址后追加所有已启用的 relay 地址，暂时故障的 relay 也保留。`connect-info` 返回 `{ bases: string[], relays: RelayStatus[], daemonId: string }`。未启用时 `relays` 为空，状态只含 `state`、`base`、`since` 和可选 `error`。
- 「一键配置 Tailscale」与 `cr pair --tailscale` 先从本机管理 Socket 的配对信息检测 Tailscale IPv4 直连地址，用现有 token 请求健康检查并校验 `daemonId`。直连可用时直接完成，不要求 CLI 或 HTTPS 授权，也不更改监听地址或 Serve 配置；直连不可用时沿用私有 HTTPS Serve 配置流程，将地址保存并由配对码与 `connect-info` 共同发布。daemon 只监听回环时，启用 Serve 后省略局域网和 Tailscale IP 直连地址。两种路径均通过管理 Socket 调用 `POST /api/channels/refresh`，通知在线手机同步地址。
- `daemonId` 是用于多端配对设备去重的安装标识。daemon 启动或 `cr setup` 首次需要时生成随机 UUID，保存在配置文件同目录的 `.data/DAEMON_ID`。进程环境或配置文件可显式设置 `DAEMON_ID`，有效值统一为小写。标识与 token、relay 密钥、主机名和通道地址独立，重启及 token 轮换后保持稳定。
- `GET /api/health` 和 `GET /api/connect-info` 鉴权后返回 `daemonId`。本机 `GET /api/pair-info` 和配对 URI 发布同一个值。URI 保留 `v=1` 并追加 `&daemonId=<uuid>`，旧客户端可忽略这个参数。

## 内置 Tailscale（可选）

- Mac 控制台从「连接 iPhone」或「设置」进入内置节点。查看状态不会启用节点。选择「启用并授权」后，仅在本机浏览器打开官方授权链接。控制台每秒检查状态，最多等待 5 分钟，返回时停止等待并保留启用选择。关闭节点需确认。
- 本机管理接口的配对信息用可选字段 `embeddedTailscaleBase` 标记已发布的内置地址。系统客户端探测跳过该地址。配对 URI 和手机端接口仍仅使用原有地址列表。首页和连接检测只对运行中且地址匹配的内置节点放宽回环监听限制。
- 默认关闭。`cr tailscale login` 经本机管理 Socket 选择启用并启动节点，`cr tailscale status` 查看状态，`cr tailscale off` 关闭并清除地址；就绪后 `cr pair` 的二维码自动带上发布地址，`cr pair --tailscale` 与系统 Tailscale Serve 流程保持不变。
- 选择标记在 daemon 数据目录的 `TAILSCALE_EMBEDDED`（`0600`，内容 `on`），节点身份在 `tailscale/`（`0700`，由助手写入）。重启复用同一身份；`off` 删除标记，重启后仍关闭。`DAEMON_ID`、`BRIDGE_TOKEN`、relay 密钥与配对 URI 的 `v=1` 契约都不受该功能影响。
- 子进程只在业务 TCP 真正绑定后启动，参数为 `--state-dir <数据目录>/tailscale --hostname claude-remote-<daemonId 前 8 位> --target <本机目标> --port <实际业务端口>`。目标取 `server.address()` 的实际监听地址：通配地址（`0.0.0.0`、`::`）和 `localhost` 都换成回环字面地址，字面 IPv6 加方括号，保证交给助手的是可直接拨号的字面端点。子进程环境只含 `PATH`、`TMPDIR` 等运行必需项，不继承 `BRIDGE_TOKEN`、relay 密钥或其它凭据。
- IPC：stdin 关闭（EOF）表示干净退出；stdout 逐行输出 JSON 快照，状态限于 `starting`、`needs-login`、`needs-approval`、`running`、`stopped`、`unavailable`，可选 `authURL` 与 `ipv4`。非法 JSON、未知状态、超过 8 KiB 的行、非官方授权链接以及不属于 `100.64/10` 的 IPv4 一律丢弃。daemon 退出时先 EOF，5 秒后 SIGTERM，再 2 秒后 SIGKILL；子进程异常退出时立即清除地址，并按 1 秒起、上限 30 秒的指数退避重启；助手不可执行（`ENOENT`）或没有找到可执行文件时停在 `unavailable`，等待下次 `login`。
- 只有 `running` 且拿到合法 `100.64/10` 地址时才发布唯一一个 `http://<ipv4>:<业务端口>`，与 Serve 地址、直连地址和 relay 地址去重后进入 `GET /api/pair-info`、配对 URI/二维码和 `GET /api/connect-info`。地址出现、变化或清除时向全部已鉴权连接广播 `{ "type": "channels" }`（启用 E2EE 时走加密应用帧），手机重新拉取 `connect-info`；节点退出、`off` 或不可用时地址立即从两个接口消失。
- 助手可执行文件按固定候选查找（不逐级向上搜索）：`CR_TAILSCALE_HELPER`（必须绝对路径，开发/测试显式覆盖）→ daemon 入口目录旁的 `bin/darwin-<arch>/cr-tailscale-helper`（打包后即 `dist/bin/darwin-<arch>/`）→ 入口在 `dist/chunks/` 时的同级 `dist/bin/...` → 源码运行时的仓库根 `dist/npm/dist/bin/darwin-<arch>/cr-tailscale-helper`。非 macOS 视为不可用。`pnpm build:npm --with-tailscale` 用 Go 1.27.4 编译 Apple Silicon 和 Intel 助手，并在 `dist/licenses/` 收录 Go 依赖的许可证。
- 新增的本机管理端点 `GET /api/tailscale/status`、`POST /api/tailscale/login`、`POST /api/tailscale/off` 已加入 `ADMIN_PATHS`：TCP 一律 `404`，relay connector 按 `PAIR_PATHS` 拒绝 `403`，带代理头访问返回 `403 admin_socket_only`。设备授权链接只出现在这三个端点的响应里，业务接口、配对码、`connect-info` 与 relay 转发都不携带它。没有接入实现的运行形态返回 `404 not_supported`。

## 手机端多通道

- 一台设备保存多个地址，包括 `bases`（同步而来）、`manualBases`（用户手填，同步时保留）、`lastBase` 和 `channelPref`（`auto`/`relay`/`tailscale`）。旧版 `direct` 按 `auto` 读取，仍可连接 Tailscale 和局域网。
- `probeBases` 并行探测。直连先通就立即使用；Relay 先通则再等 1.5 秒看有没有直连。全部候选失败时优先报告 401。扫码配对和通道切换都验证 WebSocket 握手，切换成功后才保存手动偏好。
- 完整连接时调用 `GET /api/connect-info`，用 `syncBases` 把新通道同步给已配对的手机，并删除 daemon 不再承认的旧通道；手填地址保留。冷启动或点“重新连接”会同步，`reselect` 只重新探测现有候选地址。收到 daemon 的 `channels` 帧时手机重新拉 `connect-info` 并 `syncBases`，所以新增或删除 relay 不必再手动完整连接一次（旧 daemon 仍需）。
- 多个 relay 没有优先级，选最先探测成功的那个；故障后重选通道，恢复后不会主动切回。Mac 或 daemon 离线时全部 relay 都不可用。
- WS 应用层心跳：每 10 秒发 `{type:"ping"}`，daemon 先回 `{type:"pong"}` 再做其它检查。收到过 pong 之后 5 秒内无任何帧视为半开连接；连续 2 次连接失败或半开时发出 `ws-reselect`，App 重新选路。App 回到前台时也会重新选路。

## 模型目录与项目分组

- `GET /api/models` 每次请求都重新读取 `$CLAUDE_CONFIG_DIR/settings.json`（默认 `~/.claude/settings.json`）。有合法的 `modelPicker.options` 时用它，否则退回 fable/opus/sonnet/haiku 四个别名及其 `ANTHROPIC_DEFAULT_*_MODEL` 映射。只投影 `{id, alias, displayName}`，不要把选项对象整体展开到响应里（描述字段可能含账号信息）。发送时未在目录里的具体模型 ID 返回 400 `unknown_model`。
- 目录的 `defaultModel` 仅代表用户配置默认，不是指定项目的有效默认模型。手机端默认项显示“跟随项目默认”，并说明“用户配置默认：A；实际运行遵循当前项目配置”。省略 `model` 时保持 SDK 默认配置加载行为，不把目录默认值作为显式覆盖传入。
- `GET /api/projects` 基于完整会话索引聚合，再分页。Git 仓库按共享根目录分组，worktree 归入同一个项目；同名不同仓库仍是不同项目，`name` 只用于显示。
- 项目 ID 只用于浏览分组，不能当作工作目录。新会话必须使用项目 `cwds` 里真实出现过的原始目录；没有选择时默认 `homeCwd`（daemon 主机的用户主目录）。后台刷新不能悄悄替换用户已选的目录。

## 会话运行接口契约

以下路径相对 daemon 的业务 TCP base，经过 relay 时 base 包含 `/d/<deviceId>`。HTTP 使用 `Authorization: Bearer <token>`，WS 为 `/ws?token=<token>`。业务 HTTP 接口未鉴权返回 `401 {"error":"unauthorized"}`。JSON 请求体上限 1 MiB，超出返回 413 `payload_too_large`。坏 JSON、null 或标量返回 400 `invalid_json`。客户端使用 JSON 对象传参，允许省略正文的写入接口会在其契约中注明。错误响应使用 `{ "error": "<code>" }`，必要时附加状态字段。

### 新建会话：`POST /api/sessions`

```json
{ "cwd": "/path/to/project", "text": "检查这个项目", "model": "sonnet", "permissionMode": "plan" }
```

`cwd` 必填且去除两端空白后必须精确命中已有会话中非空的原始 cwd 或 daemon 用户主目录。项目分组 ID 不能代替 cwd。没有原生附件时，`text` 必须是非空白字符串。错误分别为 400 `invalid_cwd`、`unknown_cwd`、`invalid_text`。原生附件参数见下文。

新建与续聊支持以下本轮覆盖，使用相同校验。

- `model` 省略时不向 SDK 注入模型，遵循当前项目配置；不能用空字符串或 null 表示默认。非字符串/空白返回 400 `invalid_model`，不在目录中的具体 ID 返回 400 `unknown_model`。接受目录中的完整 ID 或 alias，以及内置 `fable`、`opus`、`sonnet`、`haiku`；字符串会去除两端空白。
- `subagentModel` 接受模型目录内的 ID 或别名，以及与 `model` 相同的内置别名。省略或传空字符串沿用环境默认值。非字符串、控制字符、空白、超过 200 字符、无效或未知模型名均返回 400 `invalid_subagent_model`。有效值只注入本轮 SDK 子进程的 `CLAUDE_CODE_SUBAGENT_MODEL`，覆盖继承的同名环境变量。Daemon 的 `process.env`、主模型和磁盘设置均保持原值。续聊每轮可重新选择，只读旁白不注入该选项。
- `subagentRoleModels` 按角色覆盖本轮模型。键是 `GET /api/subagent-roles` 返回的 `roleId`，值可写成模型字符串或 `{ "model": "haiku", "revision": "<目录返回的 revision>" }`，最多 20 项。省略或传 `{}` 沿用原有行为。模型沿用 `subagentModel` 的 ID 和别名校验。条目对象只接受 `model` 和 `revision`。
- `permissionMode` 只接受 `default`、`acceptEdits`、`plan`、`auto`、`bypassPermissions`，不开放 `dontAsk`。省略时 SDK 使用 `default`，非法值返回 400 `invalid_permission_mode`。覆盖不写回 Mac 设置，也不修改已经开始的轮次。
- `effort` 为本轮思考程度覆盖，仅接受 `low`、`medium`、`high`、`xhigh`、`max`；省略时不注入 SDK，跟随本机配置，不回写设置文件。服务端只校验取值，非法值返回 400 `invalid_effort`，不判断模型是否支持。

成功返回 `202 { "sessionId": "<uuid>", "runId": "<uuid>" }`，表示已受理，不保证推理成功或 JSONL 已落盘。新会话可立即订阅取得运行状态；消息接口在落盘前可能返回 404 `session_not_found`，客户端应重试。后台发现文件后发送 `resync` 以触发正文重拉。运行互斥冲突返回 `409 { "error": "not_idle", "status": "daemon-driving" }`（status 为当时真实状态）。

### 续聊：`POST /api/sessions/:id/messages`

```json
{ "text": "继续检查", "model": "sonnet", "subagentModel": "haiku", "permissionMode": "acceptEdits" }
```

`text` 与原生附件规则同新建，主模型、子代理模型和权限校验也相同。cwd 从该会话 JSONL 读取，无 cwd 时回退 daemon 用户主目录，客户端不能在此覆盖 cwd。成功返回 `202 { "runId": "<uuid>" }`。未知会话返回 404 `session_not_found`，非空闲或已有活跃 run 返回 `409 { "error": "not_idle", "status": "terminal-driving" }` 或 `daemon-driving`。客户端应及时绑定响应 runId，并防止迟到响应覆盖更新的运行终态或新轮次。

子代理的有效模型由运行的 Claude Code 版本决定。当前原生顺序为 Agent 调用指定的模型、子代理定义的 `model`（含 `inherit`）、`CLAUDE_CODE_SUBAGENT_MODEL`、父会话或父代理的模型。Claude Code v2.1.251 之前，环境变量优先于调用参数和子代理定义。Claude Code v2.1.257 起可通过原生 `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` 调整优先级，本接口只设置模型变量。[Claude Code 子代理模型规则](https://code.claude.com/docs/en/sub-agents#choose-a-model) · [环境变量与版本说明](https://code.claude.com/docs/en/env-vars)

### 子代理角色目录：`GET /api/subagent-roles`

这是 Bearer 鉴权的业务接口。可用 `?sessionId=<uuid>` 按会话定位 cwd，或用 `?cwd=<path>` 选择已知 cwd。省略两者时使用 daemon 用户主目录。一起提供返回 400 `ambiguous_scope`。无效会话 ID、未知会话、未知 cwd 分别返回 `invalid_session_id`、`session_not_found`、`unknown_cwd`，沿用对应作用域的状态码。作用域读取失败返回 503 `subagent_roles_scope_unavailable`。

成功返回 `{ cwd, cliVersion?, globalModelOverridesRoles, probeStatus, roles }`。每个角色含 `roleId`、`name`、`source`（`built-in | user | project | plugin | unknown`）、`status`（`loaded | disk-only | unverified`）、`toolsSummary`（`inherit | restricted | all`）、`editable`，以及可选的 `description`、`declaredModel`、`readOnlyReason` 和 `revision`。角色 ID 为 32 位十六进制不透明标识，`revision` 为原文件内容的 SHA-256。描述移除控制字符并限制为 256 字符。响应只投影角色元数据，`cwd` 是唯一的作用域路径字段。SDK 或磁盘中的角色正文、文件路径、hooks、MCP 配置和环境变量不随响应返回。

目录按规范化 cwd 在内存缓存 60 秒，同键并发读取合并。`refresh=1` 刷新磁盘目录并尝试读取活跃 Query 的 SDK 快照。`probeStatus` 为 `live`（当前活跃 Query）、`cached`（近期 SDK 快照）或 `static-only`（磁盘目录和已知内置角色）。没有活跃 Query 时直接返回，活跃探测最多等 350 毫秒后降级。SDK 只给出角色名、描述和模型时，目录比较本地声明来合并快照。CLI 版本取自 SDK init、daemon 的显式可执行文件探测或锁定 SDK 的内置 CLI 版本。版本未知时 `globalModelOverridesRoles` 保守返回 `true`。

Daemon 只读扫描 `~/.claude/agents/*.md` 和 `<cwd>/.claude/agents/*.md`。跳过软链、硬链接、目录穿越和超过 128 KiB 的文件。扫描范围无法确认唯一性时，将可见角色标记为只读。对嵌套、上级项目或托管目录等额外来源只检查其存在性。允许覆盖的角色须来自唯一常规文件，正文非空，且只使用 `name`、`description`、`model`、`effort`、`tools`、`disallowedTools`、`skills`、`permissionMode`、`maxTurns`、`background`。重名、已知遮蔽、内置、插件及来源不明的角色均只读。出现 `hooks`、`isolation`、`mcpServers`、`memory`、`omitClaudeMd`、`color` 或其他字段时也只读。[Claude Code 角色来源优先级](https://code.claude.com/docs/en/sub-agents#choose-the-subagent-scope)

新建与续聊在开启 Query 前重新只读扫描和校验。合法角色定义原样重建，只有 `model` 被请求值替换，结果作为本轮 SDK 的 `options.agents`。客户端只提交角色 ID、模型及可选 revision。批次中任一条失败即拒绝整批。无效输入返回 400 `invalid_subagent_role_models`，角色找不到或无法覆盖时返回 400 `subagent_role_not_editable`，revision 与当前内容不匹配时返回 409 `subagent_role_revision_mismatch`。对 2.1.257 之前或版本未知的 CLI，全局模型非空且非 `inherit` 时保守返回 409 `subagent_model_conflict`。支持原生强制覆盖的版本启用 `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` 时也返回该错误。冲突检查包括本轮全局参数、进程环境和有效设置。角色覆盖不写入任何定义或设置文件，且只读旁白跳过角色覆盖。

### 会话改名与分支（V2-06）

| 请求 | 成功响应 |
| --- | --- |
| `PATCH /api/sessions/:id`，JSON `{ "title": "新标题" }` | `200`，返回与会话列表条目同形状的当前摘要，含 `sessionId`、`title`、`lastPreview`、`cwd`、`projectDirName`、`lastActiveAt`、`sizeBytes` 和 `status` |
| `POST /api/sessions/:id/fork`，可省略正文，也可传 `{ "title": "分支标题" }` 或 `{}` | `201 { sessionId, parentSessionId, title?, cwd? }`，其中 `sessionId` 为新会话 ID，`parentSessionId` 为源会话 ID。省略标题时由 SDK 生成分支标题 |

ID 须为 UUID，拒绝 `..`、路径分隔符及控制字符，非法返回 400 `invalid_session_id`。标题去除两端空白后须为 1–200 个 Unicode 码点，原始字符串不得含 NUL 或其他控制字符，非法返回 400 `invalid_title`。未知会话返回 404 `session_not_found`。两个接口只操作安全定位到的普通 JSONL 文件。SDK 数据目录按 `CLAUDE_CONFIG_DIR` 或默认 `~/.claude` 定位，源文件须有唯一匹配且已经写完最后一行。SDK 不可用、数据目录不匹配或无法读取结果时返回 503，错误分别为 `session_rename_unavailable`、`session_fork_unavailable`。

改名和分支要求源会话空闲。daemon 重新检查存活 CLI 登记与自身驾驶状态，遇占用返回 `409 { "error": "not_idle", "status": "daemon-driving" }` 或 `terminal-driving`。同一个 daemon 在 SDK 操作期间拒绝这个会话的改名、分支、续聊与压缩，响应状态为 `daemon-driving`。外部 CLI 的启动独立于 daemon，正在使用源会话时应先退出 CLI，再发起请求。

改名与分支成功后从转录重新读取摘要。会话列表和搜索按文件状态重用或更新摘要，原生 `custom-title` 或 `customTitle` 记录中最新的有效标题优先于首条用户消息，重启后也从转录恢复。分支复制会话历史并保留源转录，新会话立即可查。分支沿用项目工作目录，需要隔离项目文件时须另行准备工作目录或 Git worktree。SDK 分支不复制撤销快照。

### 消息身份与发送重试

新建和续聊都接受可选 `clientMessageId`（UUID，服务端规范为小写）。非法值（含 null、空字符串、非字符串）返回 400 `invalid_client_message_id`；省略时保持旧请求行为。成功受理时响应附带 `clientMessageId`，UUID 经 runner 和 SDK 用户消息写入 JSONL 的 `uuid`，不额外写转录文件。已用 SDK 0.3.212 的真实 CLI 2.1.212 在隔离配置和本地失败网关下确认 UUID 落盘，无需外部模型调用。

daemon 在内存中保存 `clientMessageId → sessionId/runId`，从首次受理起保留 10 分钟；续聊按会话隔离，新建请求使用独立命名空间。窗口内重复请求返回 202，携带原 `sessionId`、`runId`、`clientMessageId` 和 `replayed: true`，无论运行是否结束都不再启动 SDK。异步校验后再次查重，防止并发双重启动。daemon 重启或窗口到期后不保证去重；客户端重复发送必须保持原 ID 和正文。

App 发送前生成 UUID（Hermes 缺少 crypto.randomUUID 时有兜底），保留发送中、已发送、失败、状态不明四种气泡状态。明确失败保留重试入口；请求发出后的网络/5xx 错误显示状态不明并补拉历史。重试复用原 ID、正文、选项和已经上传的附件路径，不再上传附件。正式消息按 UUID 优先对账；旧 daemon 响应不含 clientMessageId 时才回退到发送后的文本匹配，一条回显只确认一条本地消息。回显先于响应不会重复生成气泡，重复请求的旧 runId 也不能使已结束的运行重新显示为运行中。新建会话响应丢失后，未修改的草稿复用同一请求身份；修改正文或选项后生成新身份。

### 停止或解除占用：`POST /api/sessions/:id/abort`

推荐传 `{ "runId": "<uuid>" }`，以保护指定轮次。sessionId 非 UUID 返回 400 `invalid_session_id`；runId 非 UUID（包括 null、空字符串、数字）返回 400 `invalid_run_id`，无状态副作用。

| 请求与服务器状态 | HTTP 与响应 | 行为 |
| --- | --- | --- |
| runId 等于当前运行 | `200 { "runId": "<uuid>", "status": "aborted" }` | 停止已受理，等待 SDK 收尾；重复停止安全 |
| runId 与当前运行不同 | `409 { "error": "run_mismatch", "activeRunId": "<当前uuid>", "status": "daemon-driving" }` | 不停止当前运行；客户端同步当前身份 |
| 指定 runId，但当前无运行 | `200 { "runId": null, "status": "idle", "sessionStatus": "idle" }` | 幂等；sessionStatus 也可能为 terminal-driving，此时不解除终端占用 |
| `{"action":"release"}`，当前有运行 | `409 { "error": "run_mismatch", "activeRunId": "<当前uuid>", "status": "daemon-driving" }` | 保留当前轮次 |
| 不指定 runId，当前有运行 | `200 { "runId": "<uuid>", "status": "aborted" }` | 兼容旧客户端，停止会话当前轮次；无指定轮次保护 |
| 不指定 runId，无活跃运行，但 CLI 仍登记为存活 | `409 { "error": "terminal_alive", "status": "terminal-driving" }` | 拒绝解除，状态不变；先在终端执行 `/exit` |
| 不指定 runId，终端占用且无存活 CLI 登记 | `200 { "runId": null, "status": "released" }` | 解除残留占用；后续终端写入仍可重新占用 |
| 不指定 runId，当前空闲 | `200 { "runId": null, "status": "idle" }` | 无操作 |

显式解除占用使用 `{"action":"release"}`，不带 `runId`。兼容无请求体及 `{}`。`aborted` 是受理结果，不是运行终态；客户端显示“正在停止”并保持发送受限，等待对应 run 终态或权威状态快照。Runner 默认最多等待约 5 秒中止宽限后强制关闭。A 的迟到停止响应不能清除 B；通用 404/409 不等于运行已结束。

无活跃运行时，解除请求会重新读取 CLI 登记目录，使用与 `CliExitReleaser` 相同的进程存活判断，不区分登记中的 busy/idle。目录不存在或单个文件解析失败时兼容旧行为；进程探测返回 `EPERM` 时按存活处理。异步检查期间若已开始新运行，返回 `409 run_mismatch` 和当前 runId，不解除也不停止新运行。App 收到 `terminal_alive` 后保留占用、回退进度环并触发错误触感，提示先在终端退出；轮询已见过的进程退出后会自动释放。手动解除仅清理 daemon 状态，不结束终端进程，也不使终端重新载入手机写入的历史。

### 模型目录与消息读取

CLI 注入的 `<task-notification>` 与 `<system-reminder>` 等包裹内容在读取用户消息、会话标题和预览时统一过滤。过滤后没有实际文本或媒体的用户行不展示，混排的实际用户文本仍保留。

`GET /api/models` 返回 `{ "models": [{ "id": "provider/model", "alias": "sonnet", "displayName": "Sonnet" }], "defaultModel": "sonnet" }`，defaultModel 可缺省。目录读取用户 settings，不解析指定 cwd 的 project/local 设置，不包含凭据或 picker description；不能据此宣称项目一定使用某模型。

`GET /api/effort-levels?cwd=<cwd>&model=<override>` 返回 `{levels, verified}`。续聊以 `sessionId` 替代 cwd，服务端优先使用活跃轮次的工作目录，其次从 JSONL 解析；新建 cwd 仅接受已知会话目录或主目录。model 省略时按 `ANTHROPIC_MODEL` > settings `model` 取默认模型，别名经 `ANTHROPIC_DEFAULT_*_MODEL` 展开。若 `ANTHROPIC_BASE_URL` 是本机 HTTP 地址，服务端读取该网关（Magpie）的 `/v1/models`，按模型 id 匹配 `reasoning_levels`，有档位时 `verified: true`；网关不可达、非本机、找不到模型或档位为空（Magpie 对自定义渠道的模型不掌握思考能力，会报 `reasoning: false`）时返回全部五档、`verified: false`。不启动 SDK、不缓存。手机端每个会话只保存一个档位字符串；仅当 `verified` 且所选档位不在列表中时标红并阻止发送，不静默降档。

`GET /api/sessions/:id/messages?limit=100&beforeSeq=42` 返回 `{ "messages": [], "firstSeq": null, "hasMore": false }`。limit 默认 100、范围 1–500；beforeSeq 为大于等于 1 的安全整数且不包含该行，非法值返回 400 `invalid_before_seq`。消息按 seq、blockIndex 升序；以 `(seq, blockIndex)` 去重，seq 是 JSONL 物理行号而非数组下标。字段包括 uuid、parentUuid、role、kind，以及按 kind 出现的 text、toolName、toolInput、toolUseId、isError、timestamp、rawType；assistant 消息可含 `apiMessageId`，用于将草稿对账限定到同一 API 消息，不能假设转录 blockIndex 等于 SDK 流下标。

### 文件检查点与回退（V2-07）

`GET /api/sessions/:id/checkpoints` 返回 `200 { checkpoints: [{ userMessageId, timestamp?, preview, trackedFiles }] }`。列表按主链用户消息的转录顺序从新到旧排列。`userMessageId` 是该用户消息的 UUID。`timestamp` 优先使用消息时间，其次使用快照时间。`preview` 折叠空白、过滤 CLI 注入的包装内容，并截取前 120 个 Unicode 字符，超长附省略号。只有附件时预览可为空。

daemon 只读解析原生 `file-history-snapshot` 与 `file-history-delta`，跳过离开主链的消息、子代理分支及工具结果。`trackedFiles` 是该快照及后续增量可识别的跟踪路径，可能为空。路径保留 CLI 记录的相对或绝对形式，响应不包含备份文件名或内容。它是快照摘要，实际受影响的文件以 `dryRun` 响应为准。没有检查点的已知会话返回空数组，读取时无需会话空闲。非法 UUID 返回 400 `invalid_session_id`，未知会话返回 404 `session_not_found`。

`POST /api/sessions/:id/rewind` 接收 `{ "userMessageId": "<uuid>", "dryRun": true }`。省略 `dryRun` 或传 `true` 只预览，只有显式 `false` 才执行。两种请求都要求目标会话空闲，每次都从磁盘读取最新状态。执行前会重新预览并复查 CLI 占用。

| HTTP | 响应 |
| --- | --- |
| 200 | `{ canRewind: true, filesChanged?, insertions?, deletions?, skippedLinks? }`。预览时 SDK 可提供受影响文件路径和预计增删行数。执行可能只返回 `canRewind`，新 CLI 可报告 `skippedLinks` 表示因链接或备份安全检查跳过的文件数 |
| 400 | `{ error }`。`invalid_session_id`、`invalid_user_message_id`、`invalid_dry_run` 或通用的 `invalid_json` |
| 404 | `{ error: "session_not_found" }` 表示会话未知，`{ canRewind: false, error: "checkpoint_not_found" }` 表示主链没有该快照 |
| 409 | `{ error: "not_idle", status }` 表示 `daemon-driving` 或 `terminal-driving`，`{ canRewind: false, error: "rewind_refused" }` 表示 SDK 明确拒绝 |
| 503 | `{ canRewind: false, error }`。`invalid_session_cwd` 表示找不到有效的会话工作目录，`sdk_unavailable` 表示控制启动、预览或执行前检查失败，`unsafe_cli_version` 表示未确认执行所需的 CLI 版本，`rewind_failed` 表示 SDK 报告执行失败，`rewind_outcome_unknown` 表示已派发执行但未收到可靠结果。后两种情况下文件可能已部分变更。缺失备份有时直到执行才会被 SDK 报告 |

操作占用该会话的驾驶锁并对订阅者广播 `daemon-driving`。快照此时可见 `activeRunId: null`，因为控制进程没有对话轮次。回退与同一 daemon 内该会话的改名、分支、续聊、压缩及其他回退互斥。独立终端由现有 CLI 登记和活动检测识别，外部进程仍可在检查后启动或修改同一工作区。执行前断开连接会取消请求，派发后断开仍会等待 SDK 收尾。执行成功、执行失败或结果不明时，指定会话的 WS 订阅者收到 `{ "type": "workspace-invalidated", "sessionId": "<uuid>" }`，可重新读取工作区、文件和检查点。

常规持久化 Query 通过 `enableFileCheckpointing: true` 启用原生备份，沿用 `replay-user-messages`。SDK 0.3.212 自行设置 `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING`。空闲操作用已校验的 JSONL 路径恢复临时 Query，关闭持久化、配置来源、hooks、工具和 MCP 自动加载，工具回调一律拒绝。Query 保持输入流打开且不发送用户消息。CLI 2.1.212 和 2.1.330 已在隔离目录验证可预览与恢复，控制阶段无模型请求且转录逐字节一致。执行要求 `CLAUDE_BIN` 已探测到 CLI 2.1.216 或更新版本，以使用原生的链接和备份安全检查。SDK 0.3.212 自带 CLI 2.1.212 可预览，执行返回 `unsafe_cli_version`。参考 [Agent SDK 文件检查点](https://code.claude.com/docs/en/agent-sdk/file-checkpointing)。

**仅回退 SDK 跟踪的文件改动，不回退对话历史，也不保证恢复 Bash 工具或子代理造成的文件变更。**

### 原生富媒体消息与历史还原（V2-10）

`POST /api/sessions` 和 `POST /api/sessions/:id/messages` 均接受可选的 `attachments: string[]`，每项使用 `POST /api/upload` 或 `POST /api/sessions/:id/upload` 返回的绝对 `path`。daemon 只从 `config.uploadsDir` 读取这些引用。新建仍需传 `cwd`。有附件时允许省略 `text`，也接受空串或空白字符串。非空白文本作为第一个块，随后按数组顺序传入附件。

```json
{
  "text": "比较图片与 PDF",
  "attachments": ["/absolute/uploads/new/uploaded-chart.png", "/absolute/uploads/new/uploaded-report.pdf"],
  "clientMessageId": "11111111-1111-4111-8111-111111111111"
}
```

发送白名单为 `image/png`、`image/jpeg`、`image/gif`、`image/webp`、`application/pdf`。daemon 核对文件扩展名与格式签名，将图片和 PDF 分别作为 SDK 0.3.212 的 `image` 与 `document` base64 块传入。每条消息最多 16 项，原始文件合计最多 25 MiB，单项也受该字节上限约束。上游模型与网关可能有更低的限制。`clientMessageId` 沿用原回执语义，已受理的重试直接返回回执，即使附件已被移走。尚未受理的重试需要附件仍可读取。

| HTTP | 错误码 | 发送失败原因 |
| --- | --- | --- |
| 400 | `invalid_attachments` | 数组格式非法、含空路径或超过 16 项 |
| 400 | `invalid_path` | 路径非法、非绝对路径或含路径穿越段 |
| 403 | `sensitive_file` | 请求路径或真实路径命中会话文件的敏感规则 |
| 404 | `file_not_found` | 上传根目录范围外、缺失、非普通文件或经由上传根目录下的符号链接 |
| 413 | `payload_too_large` | 原始附件数据超过 25 MiB |
| 415 | `unsupported_media_type` | 扩展名或文件签名不符合白名单，包括 SVG 和伪装成支持格式的文件 |

上传接口仍可落盘其他格式，原有把路径放入 `text` 的方式仍有效，由 Agent 按会话工具权限处理该文件。历史原生媒体来自会话 JSONL 的内容块，可包含终端会话的附件，读取时无须上传文件仍存在。两种来源使用各自的读取接口。

`GET /api/sessions/:id/messages` 与 WS `message` 帧使用相同的媒体描述符。顶层用户媒体用 `kind: "media"` 和单项 `media` 数组，`blockIndex` 仍为原数组下标。`kind: "tool_result"` 保留原 `text`、`toolUseId` 和 `isError`，其中 `media` 可选。嵌套描述符用 `partIndex` 表示 `tool_result.content` 的原始下标，包含未知或不支持的非文字项。

```json
{
  "category": "document",
  "status": "available",
  "sourceType": "base64",
  "mediaType": "application/pdf",
  "title": "report.pdf",
  "byteLength": 18740,
  "partIndex": 1
}
```

`category` 为 `image`、`document` 或 `unsupported`。`status` 为 `available`、`missing`、`too_large` 或 `unsupported`。其余字段按可用信息给出。`byteLength` 为解码后字节数，`title` 最多 256 个 UTF-16 代码单元。描述符里不包含原始内容。纯媒体用户行的会话标题及预览可回退为 `[图片]`、`[文档]` 或 `[附件]`。

历史白名单包含上述发送类型及 `text/plain`、`text/markdown`。支持合规 base64、文本及纯文本的 document `content` source。坏 base64、SVG、未知 source、含非文字项的 document `content` source 和未知块提供 `unsupported` 占位。有效 HTTP(S) URL source 可包含最长 2,048 个 UTF-16 代码单元的 `url`，其状态为 `missing`，表示转录中没有可下载的字节。daemon 不请求远程 URL。

`GET /api/sessions/:id/messages/:seq/media/:blockIndex` 使用 Bearer 鉴权。`seq` 是从 1 起的 JSONL 物理行号，`blockIndex` 从 0 起。读取 `tool_result.content` 中的媒体时传 `?part=<n>`，从 0 起。按行定位时跳过元数据、sidechain 和非用户行。单块上限 25 MiB。成功返回 200、解码后字节和对应 `Content-Type`，固定发送 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff`、`Cache-Control: private, no-store`。非法会话 ID 或下标返回 400 `invalid_session_id` 或 `invalid_media_index`。会话不存在返回 404 `session_not_found`，目标不存在或不可用返回 404 `media_not_found`，超限返回 413 `payload_too_large`，不支持返回 415 `unsupported_media_type`。

### 读取会话文件

Agent 不主动发送文件。它在回复里写出路径，App 识别路径后显示文件卡片，用户点开时才下载到手机临时目录预览，关闭时删除。保存走系统分享面板。

```text
GET /api/sessions/:id/files/meta?path=<绝对或相对路径>
→ 200 { "name", "path", "sizeBytes", "mtimeMs", "mime", "previewKind" }

GET /api/sessions/:id/files/content?path=<绝对或相对路径>
→ 200 或 206 文件内容，支持单段 Range
```

`previewKind` 由扩展名决定，取值为 `html`、`image`、`text`、`markdown`、`pdf`、`none`。相对路径按会话工作目录解析。内容响应固定带 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff`、`Cache-Control: private, no-store` 和 `Accept-Ranges: bytes`，用流式读取，客户端断开时销毁读取流；传输中文件被截断时断开连接，不把半个文件当作成功。

| 状态码 | 错误 | 含义 |
|---|---|---|
| 400 | `invalid_path` | 路径为空、含空字符，或会话没有工作目录时传了相对路径 |
| 403 | `sensitive_file` | 命中敏感文件规则 |
| 404 | `session_not_found` / `file_not_found` | 会话或文件不存在；目录和其他非普通文件也按 `file_not_found` 返回 |
| 413 | `payload_too_large` | 普通文件超过 64 MiB，图片接口超过 25 MiB；Range 也按完整文件大小校验 |
| 416 | `range_not_satisfiable` | Range 超出文件范围，响应带 `Content-Range: bytes */<size>` |

这组接口不经过模型，也不留下会话记录。手机本来就能让 Agent 读写这台电脑上的任意文件，所以不限目录，只拦敏感文件，校验集中在 `packages/daemon/src/session-file-access.ts`：

- 相对路径按 `readSessionCwd` 取到的工作目录解析，取不到时只接受绝对路径，不回退到 home 或后台进程目录。
- 敏感规则为 `.env*`、`.git`、`.ssh`、`*.pem`、`*.key`、`*.p8`、`push-devices.json`（包括临时文件）、`id_rsa*`、`.npmrc`、`.netrc`，不区分大小写，对请求路径和 `realpath` 后的真实路径的每一段都检查，符号链接绕不过去。
- 会话文件定位拒绝含路径分隔符、`..` 或控制字符的 ID。JSONL 必须是 projects 根目录内的普通文件，定位时拒绝符号链接。依赖 JSONL 内容解析相对路径的接口沿用这些校验，防止伪造会话文件改变解析基准。
- legacy `/file` 和 `/api/uploads` 使用相同的敏感路径校验。上传回读仅接受上传目录中的原始文件路径。

App 把 HTML 当作不可信内容：不注入令牌，不提供 `onMessage`，关闭跨文件访问，用 `incognito`。导航规则为：文件自身和页内地址留在预览里，外部链接交给系统浏览器，其他本机文件和自定义协议一律拦截。iOS 只放行真实点击，Android 拿不到导航类型。令牌只放请求头，不放 URL。

WebView 只在首次请求带请求头，所以目前只保证单文件 HTML，同目录资源会加载失败，视频音频也不能边传边播。解决办法是增加短期预览地址，长期令牌不能放进 URL。

#### 项目目录列表

| 请求 | 列表根目录 |
| --- | --- |
| `GET /api/files/list?cwd=<knownCwd>&path=<relPath>` | 与 `/api/commands`、`/api/effort-levels` 相同的 cwd 白名单。仅接受 daemon 用户主目录或会话索引中记录的原始 cwd。cwd 必填，格式无效或未登记分别返回 400 `invalid_cwd`、`unknown_cwd` |
| `GET /api/sessions/:id/files/list?path=<relPath>` | 当前 daemon run 的 cwd 或会话 JSONL 记录的 cwd。非法 UUID 返回 400 `invalid_session_id`，未知会话返回 404 `session_not_found`，会话没有有效 cwd 时返回 400 `invalid_path` |

两条路由使用 Bearer 鉴权。省略 `path` 或传空值、`.` 时列出根目录。子目录以 `/` 分隔，绝对路径、`..` 段、反斜杠和控制字符返回 400 `invalid_path`。敏感路径返回 403 `sensitive_file`，越过根目录的符号链接返回 403 `path_outside_workspace`，不存在、不可读或目标为非目录时返回 404 `file_not_found`。

响应为 `200 { path, entries: [{ name, path, type }], truncated }`。两个 `path` 均相对列表根目录，根目录的 `path` 为 `""`，`type` 为 `directory` 或 `file`。仅列出一层目录，目录优先，再按名称稳定排序。可见项超过 500 条时只返回前 500 条并设 `truncated: true`。返回项沿用会话文件的敏感规则，另外隐藏 Claude 配置和凭据文件，包括 `.claude.json`、`.mcp.json`、`.credentials.json`、`.claude/settings.json`、`.claude/settings.local.json`，以及 `.claude/plugins/installed_plugins.json`。每一级符号链接由 `lstat` 和 `realpath` 校验，越界、指向敏感路径、断链及循环链接均从列表过滤。

### WS 订阅、运行事件与状态恢复

客户端发送 `{ "type": "subscribe", "sessionId": "<uuid>" }`，取消用 `unsubscribe`。指定会话订阅成功后，服务器先发送当前权威快照，再补发活跃 run 的拒绝/提示和尚存的流草稿；新会话尚未落盘时也提供状态快照。未知会话订阅静默忽略；同连接重复订阅不重发快照，需要重连或取消后重新订阅。

```json
{ "type": "session-state", "sessionId": "<uuid>", "status": "daemon-driving", "activeRunId": "<uuid>", "requestedPermissionMode": "auto", "effectivePermissionMode": "auto", "tasks": [] }
```

无活跃 daemon run 时 activeRunId 为 null，status 可以是 idle 或 terminal-driving。快照不伪造 `run.started`；客户端统一更新 status、运行标记和身份，无活跃运行时清理旧草稿及计时器。状态恢复不依赖前 200 条会话列表，也不依赖本地已有消息；HTTP 列表仅刷新元信息，不得覆盖后来收到的运行状态。重连补拉须使旧连接、旧会话的异步结果失效。

`requestedPermissionMode` 是本轮请求值，省略 HTTP 参数时为 `default`；`effectivePermissionMode` 仅在 SDK 的 `system/init` 或 `system/status` 报告后出现。无活跃 run 时两者缺省；终端接管后不宣称知道终端模式。SDK 未确认时手机显示“自动审核，正在确认”；SDK 从 auto 回报 default 时显示“本轮已转为标准审批”，原因未知时仅说明 CLI 未启用或已退出自动审核。未知模式保留原值，不伪造成 default。

```json
{ "type": "permission-mode", "sessionId": "<uuid>", "runId": "<uuid>", "requestedMode": "auto", "effectiveMode": "default", "source": "sdk" }
{ "type": "permission-denied", "sessionId": "<uuid>", "runId": "<uuid>", "eventId": "<event-id>", "toolUseId": "<tool-id>", "toolName": "Bash", "agentId": "<agent-id>", "decisionReasonType": "classifier", "decisionReason": "需要明确授权", "message": "操作被拒绝" }
{ "type": "agent-notice", "sessionId": "<uuid>", "runId": "<uuid>", "eventId": "<event-id>", "level": "warning", "message": "CLI 返回的用户提示" }
```

拒绝中的 `agentId`、`decisionReasonType`、`decisionReason` 可选。只有明确面向用户的 `system/informational` 消息转为提示，warning 保留等级，其余公开提示等级映射为 info；不转发 thinking token 或调试日志。提示只在已鉴权会话中传输，不写公共日志。拒绝不是待审批任务，也不直接导致整轮失败；仍由 SDK result/异常决定终态。

SDK 对自动拒绝返回错误工具结果，但结构化原因未保证写入主链转录，因此 Runner 只在活跃 run 内按事件 ID 去重并缓存最近 100 条拒绝/提示，订阅时紧随快照补发，结束后删除。手机按工具调用 ID 合并到已有结果，没有结果时附到工具调用；后续结果到达时迁移，避免重复拒绝卡。子代理身份独立，不按同名工具附到主链。历史恢复以正式工具错误为基础，不建额外长期库。

以上事件均绑定 sessionId/runId，旧轮次事件不能覆盖新轮次。本轮实际模式不回写下一轮选择或默认设置，重试保留原正文、clientMessageId 和权限参数。原生分类器批准/拒绝不保证进入 `canUseTool`；明确 ask、AskUserQuestion 和 CLI 升级请求继续使用原审批卡，未确认/超时/取消仍拒绝。

```json
{ "type": "run", "sessionId": "<uuid>", "runId": "<uuid>", "state": "started", "permissionMode": "plan" }
{ "type": "run", "sessionId": "<uuid>", "runId": "<uuid>", "state": "done" }
{ "type": "run", "sessionId": "<uuid>", "runId": "<uuid>", "state": "error", "error": "aborted" }
{ "type": "status", "sessionId": "<uuid>", "status": "idle" }
```

run.state 为 started/done/error；`error` 和 `permissionMode` 可选，permissionMode 仅显式指定时随启动帧出现，缺省不能解释为重置客户端模式。旧 run 的终态不能清除新 run。status 三态语义见“会话数据”。全局 `sessionId: "*"` 订阅只收状态广播，不补发会话快照或 run/正文/草稿。审批帧向全部连接广播。

正文帧为 `{ "type": "message", "sessionId": "<uuid>", "message": { "seq": 1, "blockIndex": 0, "uuid": "...", "parentUuid": null, "role": "assistant", "kind": "text", "text": "回答" } }`；链改写/文件替换等触发 `{ "type": "resync", "sessionId": "<uuid>" }`，客户端清空视图并重拉正文。

流帧为 `{ "type": "stream", "sessionId": "<uuid>", "key": "<apiMessageId>:<index>", "offset": 0, "text": "回答" }`，block 结束时带 `done: true`；offset 是 JavaScript 字符串偏移，按偏移合并可重复投递。订阅草稿快照从 offset 0 开始，终止清理为 `{ "type": "stream", "sessionId": "<uuid>", "clear": true }`。草稿仅供即时显示，正式正文以消息接口和 message 帧为准，二者需对账。

客户端 `{ "type": "ping" }` 收到 `{ "type": "pong" }`，与订阅无关。会话快照及上述 HTTP/WS 行为由 `server.test.ts` 集成测试覆盖。

### 权限规则建议与规划审批（V2-09）

WS `approval` 帧的 `interaction` 与 `GET /api/interactions/pending` 的 `interactions` 元素使用同一结构。原有 `interactionId`、`sessionId`、`kind`、`toolName`、`input`、`prompt`、`expiresAt` 及问答的 `questions` 保持兼容。`prompt` 优先使用 SDK 的 `title`，问答仍按单题提示。SDK 提供时另含 `decisionReason`、`blockedPath`、`agentId` 和 `toolUseId`。

`ExitPlanMode` 附带 `plan` 对象。SDK 工具输入包含 `plan` 正文时，`plan.text` 提供完整原文。`plan.filePath` 优先取输入中的 `planFilePath`，兼容 `filePath`。结构有效的 `allowedPrompts` 以 `plan.allowedPrompts` 返回，每项为 `{ tool, prompt }`。字段按实际输入出现，其余原生内容保留在 `input`。`allowedPrompts` 是供展示的原生计划提示。在计划卡上批准或拒绝使用同一决策接口。

`suggestions` 只来自当前 `CanUseTool` 的 SDK 建议。SDK 省略时响应也省略。每项含 `{ id, destination, type, description }`，其中 `type` 是 `addRules`、`replaceRules`、`removeRules`、`setMode`、`addDirectories` 或 `removeDirectories`。客户端应在确认前展示动作及 `destination`，并将 `id` 当作仅在此条审批中有效的字符串。

| `destination` | SDK 作用范围和保存位置 |
| --- | --- |
| `session` | 当前 SDK/CLI 会话的运行时权限 |
| `cliArg` | 当前 SDK/CLI 进程的命令行级运行时设置 |
| `localSettings` | 项目本地设置 `.claude/settings.local.json` |
| `projectSettings` | 项目共享设置 `.claude/settings.json` |
| `userSettings` | 用户级 `$CLAUDE_CONFIG_DIR/settings.json`，默认 `~/.claude/settings.json` |

`POST /api/interactions/:id/decision` 接收以下请求，兼容用 `type` 表示同一个决策。两者同时出现时值必须一致。

```json
{ "decision": "allow_once", "applySuggestionIds": ["<suggestion-id>"] }
{ "decision": "deny", "message": "请先修订计划" }
{ "decision": "answer", "answers": { "问题原文": "选项" } }
```

`applySuggestionIds` 仅用于批准，须为唯一字符串 ID 的数组。每个 ID 都必须命中该待决审批在 SQLite 中登记的建议；错误类型、重复、未知 ID 或额外字段（包括客户端提交的规则对象）返回 `400 { "error": "invalid", "message": "..." }`，保留待决状态。省略或传空数组仅批准当前调用。显式选中的更新由当前回调按 SDK 提供顺序交回 `PermissionResult.updatedPermissions`。SDK/CLI 负责应用规则和写入相应设置。`200` 表示审批已受理，规则是否写入由 SDK/CLI 决定。

成功响应为 `200 { "status": "allowed" | "denied" | "answered" }`。未知审批返回 404 `not_found`，已决议或已过期返回 409 `already_resolved`。首次有效决议生效，后续冲突请求无状态副作用。SDK 取消、超时、决策处理异常、最后一条已鉴权 WS 断开或 daemon 关闭均拒绝尚未决议的审批。决策 HTTP 请求在受理前断开时拒绝该审批。重启时拒绝数据库遗留的未决项并保留审计，已登记的规则不会自动重放。现有 SQLite JSON 载荷兼容旧记录。

这组决策可改变当前运行中的实际权限，具体作用范围由选中的 SDK 建议决定。会话新建和续聊的 `permissionMode` 仍是下一次发起运行时的选择。当前审批的结果只由本次决策交给 SDK，客户端保留下一轮选择。

### 会话运行控制、用量与任务

本节 HTTP 接口沿用 Bearer token，WS 帧沿用指定会话订阅。以下写入接口接受 JSON 请求体，运行依旧经过 CLI/Agent SDK。daemon 只读取 JSONL。客户端使用 `GET /api/sessions/:id/state` 或重新订阅取得相同格式的 `session-state`，并按 `sessionId` 和 `runId` 对账。

#### 命令与 Skills（V2-01）

| HTTP | 响应 |
| --- | --- |
| `GET /api/commands?cwd=<cwd>` | 新会话发现。cwd 省略时使用主目录，也可传现有会话使用的目录 |
| `GET /api/commands?sessionId=<uuid>` | 会话发现。活跃 run 使用其当前 SDK 目录，空闲时按转录解析 cwd 并请求 SDK 发现 |
| `POST /api/sessions` 或 `POST /api/sessions/:id/messages` | 按原契约发送 `text: "/<name> <args>"`，保留权限、模型与普通消息幂等语义 |

目录响应为 `200 { status: "available", source, commands }`。每项有 `name`（无前导 `/`）、`kind: "skill" | "command" | "unknown"`、`availability: "available" | "unverified"`，及 SDK 提供时的 `description`、`argumentHint`、`aliases`。进入可执行列表的条件是 `availability: "available"`。`sdk_discovery` 使用无用户输入、不持久化的控制进程。只有已确认支持无交互执行的内置命令，或者 SDK 目录与 Skill 列表都确认的用户可调用 Skill，才在该来源标为可执行。活跃轮次的 `sdk_init` 使用 SDK 声明的列表和 CLI 报告的终端专用集合。推荐目录过滤已知终端专用命令和会话重置命令；仅供模型调用的 Skill 不暴露。`sdk_update` 全量替换原列表，新条目缺少可执行性依据时为 `unverified`。SDK 初始化继承目录配置，实际调用由 SDK 和项目权限决定。参考 [Claude Code 命令和 Skills](https://code.claude.com/docs/en/agent-sdk/skills)。

目录不可用时仍返回 200，响应为 `{ status: "unavailable", reason }`。reason 可为 `initializing`（活跃 SDK 尚未公布）、`sdk_unavailable`（控制不受支持、失败或超时）、`terminal_driving`、`session_changed`。同时传 sessionId 和 cwd 返回 400 `ambiguous_scope`，cwd 未知返回 400 `unknown_cwd`。

```json
{ "type": "commands", "sessionId": "<uuid>", "runId": "<uuid>", "catalog": { "source": "sdk_update", "commands": [{ "name": "review", "kind": "skill", "availability": "available", "argumentHint": "<path>" }] } }
{ "type": "command-output", "sessionId": "<uuid>", "runId": "<uuid>", "eventId": "<id>", "command": "compact", "failed": true, "output": [{ "stream": "stderr", "text": "Error: No messages to compact" }] }
{ "type": "command-lifecycle", "sessionId": "<uuid>", "runId": "<uuid>", "eventId": "<id>", "clientMessageId": "<uuid>", "state": "started" }
```

`command-output.output[].stream` 可为 `stdout`、`stderr`、`output`（CLI 未区分流），`command` 和 `failed` 可缺省。实时输出按 `(runId,eventId)` 去重，活跃 run 最近 100 条命令输出及压缩边界随订阅补发。刷新、重连后以转录分页和 `message` 帧恢复落盘内容。`message.kind: "command_output"` 的 role 为 assistant，包含 `output` 和供简化渲染的 `text`。旧版标签与新版 `system/local_command` 转录均可恢复，系统提示和任务通知仍过滤。部分 CLI 为实时合成输出和落盘行签发不同 UUID，实时帧可作短期预览，重载历史时采用落盘消息身份。`command-lifecycle` 仅在 CLI 发送该事件时透传，原生状态为 `queued | started | completed`，最终 result 之后的原生帧可能缺省。

#### 运行中补充指令（V2-02）

`POST /api/sessions/:id/steer` 接收 `{ runId: "<uuid>", clientMessageId: "<uuid>", text: "补充要求" }`。接受后返回 202 及 `{ sessionId, runId, clientMessageId, text, state, revision }`，失败终态可带 `error`。同一会话、同一 run、同一 clientMessageId 重试返回当前回执并附 `replayed: true`，不因重连重新排队。保持客户端生成的 ID，切换会话时重新绑定会话和当前 run。普通 `POST /messages` 保持 idle-only 语义。

Runner 在生成或工具执行期间接收请求，常规发送在 SDK Query 的 result 边界依 FIFO 逐条传入。补充指令沿用原 run 的模型、工作目录、思考强度和请求权限模式。此交付方式兼容 SDK 0.3.212 无法稳定关联并行输入的情况。一个 run 可以包含多个 SDK turn，当前生成继续执行到结果边界。客户端以 `(sessionId,runId,clientMessageId)` 为键，仅应用更高的 revision。

| 状态 | 含义 |
| --- | --- |
| `queued` | daemon 已登记，待交付前可以编辑、撤回或立即发送 |
| `delivered` | 正文已交给 SDK 输入流或续跑 Query，等待处理结果 |
| `processed` | 对应 SDK turn 已收到成功 result，CLI 已处理该输入 |
| `cancelled` | 排队消息被撤回，或对应输入被中断。已交付的输入可能已写入转录 |
| `failed` | SDK 失败或未返回所需 result，本 run 未完成该条输入 |

光标停留在当前会话时接收 `{ "type": "steer", "sessionId": "<uuid>", "runId": "<uuid>", "clientMessageId": "<uuid>", "text": "补充要求", "state": "delivered", "revision": 2 }`。切回或重连时，`session-state.steering` 提供当前和最近回执，待交付项目按实际队列顺序排在前面。每个 run 最多 16 条等待交付，再加一条正在交付或处理的输入。回执在 run 活跃期间保留，结束后约 10 分钟，在 daemon 进程内生效。队列和回执容量满时返回 409 `queue_full`。停机重启后用转录确认已落盘输入，再发起新的补充请求。

| 操作 | 请求与成功响应 |
| --- | --- |
| 编辑 | `PATCH /api/sessions/:id/steer/:clientMessageId`，请求 `{ runId, text }`。返回 200，回执保持 `queued`，正文更新，revision 加 1 |
| 撤回 | `DELETE /api/sessions/:id/steer/:clientMessageId`，runId 可置于 query 或 JSON body；同时使用时须一致。全省略时按当前活跃 run 校验。返回 200，回执更新为 `cancelled`，revision 加 1 |
| 立即发送 | `POST /api/sessions/:id/steer/:clientMessageId/send-now`，请求 `{ runId }`。返回 202 和优先排队的 `queued` 回执；后续以 `steer` 帧跟踪交付与完成 |

三个操作均返回完整回执 `{ sessionId, runId, clientMessageId, text, state, revision }`，状态变化广播相同字段的 `steer` 帧。编辑正文须非空，过滤会改变会话身份的 `/clear`、`/reset`、`/new`。未知回执返回 404 `{ error: "steer_not_found" }`。指定的 runId 与回执或活跃 run 不一致时返回 409 `{ error: "run_mismatch", activeRunId, status }`。回执已交付或已达终态时，返回 409 `{ error, state }`，编辑、撤回和立即发送分别使用 `steer_not_editable`、`steer_not_cancellable`、`steer_not_sendable`。

立即发送把目标移到队首并中断当前 SDK turn。daemon 撤销旧 turn 的未决审批，等待结果、流关闭或中断宽限期，再关闭旧 Query 并用同一 sessionId 续跑。整个过程保持 runId 和驾驶锁，其他待发送消息保留相对顺序。正在中断时重复选择同一条回执，返回相同 revision；选择另一条会把新选择移到队首，并共用当前中断。停止整个 run 的 `/abort` 仍取消队列，优先于任何尚未开始的续跑。明确撤回优先消息时，已发出的中断仍会完成，之后按剩余队列续跑。

#### 旁白对话（`/btw`）

`POST /api/sessions/:id/btw` 接受 `{ question, clientMessageId?, history? }`。question 去空白后须非空，最多 32 KiB UTF-8，禁止 NUL。clientMessageId 若提供须为 UUID，用于关联临时 SDK 输入。history 是最多 20 组 `{ question, answer }` 的数组，每个字段须为无 NUL 的非空字符串，字段合计最多 32 KiB UTF-8。格式错误分别返回 400 `invalid_question`、`invalid_client_message_id` 或 `invalid_history`。成功返回 `200 { sessionId, question, answer, model?, usage? }`，model 和 usage 取 SDK 实际返回。未知会话返回 404 `session_not_found`。

旁白从会话 JSONL 解析 cwd，以独立的单轮 SDK Query 恢复该会话上下文。非空 history 作为当前旁白面板的先前问答，仅供回答最新问题时参考。省略 history 或传空数组时沿用原有 prompt。旁白关闭持久化、文件设置来源、hooks、工具、Skills 和 MCP 自动加载，工具请求由回调拒绝。旁白可与主线 run 并行，也可在终端占用期间提问。返回值仅经本次 HTTP 请求交付。

每会话允许 1 个旁白 Query，daemon 最多同时 4 个。连接断开时中止 Query，清理最长等待 5 秒，随后释放槽位。SDK 原始错误留在 daemon 内部。

#### 会话工作区

`GET /api/sessions/:id/workspace` 响应 `200 { git, mcp }`，只使用已知会话 JSONL 的 cwd。未知会话返回 404 `session_not_found`，cwd 无效或 Git 查询失败时返回 503 `workspace_unavailable`。

- 非 Git 工作区返回 `git: { isGitRepo: false }`。Git 工作区返回 `{ isGitRepo: true, branch, dirty, files, diff, truncated }`。branch 是分支名，游离 HEAD 使用提交短 SHA。files 项为 `{ path, status, additions?, deletions? }`，path 相对仓库根目录，status 为 Git porcelain 两位状态，如 `" M"`、`"MM"` 或 `"??"`。重命名按增删记录。行数来自 Git numstat。
- diff 为统一补丁，比较 HEAD 和最终工作树，纳入已跟踪文件的暂存和未暂存变化。未跟踪路径出现在 files。现有敏感路径规则同时作用于列表和补丁。Git 查询无 shell，禁用外部 diff、textconv 和仓库内容过滤器，查询预算为 3 秒。补丁输出最多 128 KiB，输出或路径预算导致截断时 `truncated: true`。
- mcp 为 `{ status: "available", servers: [{ name, status }] }` 或 `{ status: "unavailable" }`。从活跃 SDK 查询，只投影服务器名和连接状态 `connected | failed | needs-auth | pending | disabled`。控制失败、超时、查询切换或无活跃 SDK 时返回 unavailable。配置、URL、环境变量、请求头和错误正文均留在 daemon 内部。

`GET /api/workspace?cwd=<knownCwd>` 可在进入会话前读取目录摘要。使用 Bearer 鉴权及与 `/api/commands`、`/api/effort-levels` 相同的 cwd 白名单。cwd 必填，非法或未登记分别返回 400 `invalid_cwd`、`unknown_cwd`。Git 查询失败返回 503 `workspace_unavailable`。

成功返回 `200 { git, extensions }`。git 沿用会话工作区的分支、变更文件和行数统计，省略补丁文本。这样即使含凭据的 Claude 配置文件被 Git 跟踪，响应也只包含相对路径和变更统计。extensions 为下文的静态配置摘要。

#### MCP 与插件状态和控制（V2-08）

| HTTP | 请求与成功响应 |
| --- | --- |
| `GET /api/sessions/:id/extensions` | 活跃 SDK 返回 `200 { status: "available", runId, mcp, plugins }`。无活跃 SDK 时返回 `200 { status: "static", mcp, plugins }` |
| `POST /api/sessions/:id/mcp/:name/reconnect` | 可传 `{ runId? }`。重连后返回 `200 { status: "available", runId, server }`，`server` 是该服务的最新状态 |
| `POST /api/sessions/:id/mcp/:name/toggle` | 请求 `{ enabled: boolean, runId? }`。仅允许会话级启停。当前 CLI 的限制见下文 |
| `POST /api/sessions/:id/plugins/reload` | 可传 `{ runId? }`。重载后返回 `200 { status: "available", runId, mcp, plugins, commands }` |

`mcp` 为只含 `name`、`status` 的数组，状态取值沿用工作区接口。`plugins` 为已加载插件的 `[{ name }]`，来自当前 SDK 初始化或最近一次成功重载。响应省略原始 SDK 错误、配置、插件路径与来源、服务 URL、请求头、环境变量以及 MCP 启动命令与参数。重载按 SDK 返回值刷新命令目录，只有命令目录变化时才向该会话的订阅者发送现有 `commands` 帧。`/workspace` 的 `mcp` 响应形状保持原契约。

GET 在已知会话没有活跃 daemon SDK 时读取静态配置，包括只由外部终端驱动的会话。非法会话 ID 返回 400 `invalid_session_id`，会话未知返回 404 `session_not_found`。活跃 Query 无法读取或在读取期间切换时返回 `200 { status: "unavailable", reason }`。reason 为 `terminal_driving`、`initializing`、`session_changed`、`extension_busy` 或 `sdk_unavailable`。

POST 的非法 UUID、空白 MCP 名称或含控制字符的名称，以及非布尔 `enabled` 返回 400。无活跃 Query、终端占用、运行身份不匹配、Query 切换或扩展控制正在进行时返回 409 和对应的 `error`，身份不匹配为 `run_mismatch`。SDK 控制失败或超时返回 503 `sdk_unavailable`。重连完成后取不到目标状态时返回 404 `server_not_found`。

控制目标是请求受理时的活跃 SDK Query。可传 `runId` 限定轮次，Query 被替换时旧请求不会交给新 Query。重连和重载使用当前运行态。SDK 0.3.212 随附 Claude Code 的 `toggleMcpServer()` 会更新 `.claude.json` 中的项目级 MCP 启停设置，因此当前 `toggle` 路由通过校验后返回 501 `session_toggle_unsupported`，保护持久设置。

静态配置摘要每次从磁盘重新读取。MCP 项仅含 `{ name, source, status }`。从 `~/.claude.json` 读取用户和当前目录的本地定义，从 `<cwd>/.mcp.json` 读取共享定义，重复名称按本地、共享、用户的顺序覆盖。读取用户、项目和项目本地设置中的禁用记录。静态状态为 `configured` 或 `disabled`，只表示配置记录。权限审批、组织策略、运行时加载和连接状态由 Claude Code 判定。[Claude Code MCP 配置范围](https://code.claude.com/docs/en/mcp#scope-hierarchy-and-precedence)

插件项仅含 `{ name, source, installed, enabled? }`，结合用户配置目录的 `plugins/installed_plugins.json` 及用户和项目的 `enabledPlugins`。设置覆盖顺序为项目本地、项目共享、用户。项目与本地安装记录只在所属目录内显示。只有显式配置了布尔值时才返回 `enabled`。两类项目的 `source` 都使用 `user | project | local`，`name` 只接收安全的标识符，插件可带 `@marketplace` 后缀。[Claude Code 设置位置与优先级](https://code.claude.com/docs/en/settings#settings-precedence)

用户配置目录默认 `~/.claude`，可通过 `CLAUDE_CONFIG_DIR` 设置。项目设置从 `.claude/settings.json` 和 `.claude/settings.local.json` 读取。缺失、不可读、符号链接目标、超限和坏 JSON 分文件跳过。每个文件最多读取 16 MiB。整个过程只读，响应里没有 URL、请求头、环境变量、认证材料、启动命令、参数或本机路径，也不会启动 SDK、MCP 服务或插件。

#### MCP 用户交互（V2-08）

活跃 SDK Query 收到 `onElicitation` 后，daemon 向该会话的已鉴权 WS 订阅者发送 `elicitation` 帧。`interactionId` 为 daemon 生成的决策 ID，`elicitationId` 为 MCP 服务提供的关联 ID，URL 模式要求该字段。省略 SDK `mode` 时按 `form` 处理。以下分别为 form、url 和结束帧。

```json
{ "type": "elicitation", "interaction": { "kind": "elicitation", "interactionId": "<id>", "sessionId": "<uuid>", "runId": "<uuid>", "expiresAt": 1795417709308, "mode": "form", "serverName": "example", "message": "选择区域", "requestedSchema": { "type": "object", "properties": { "region": { "type": "string" } } } } }
{ "type": "elicitation", "interaction": { "kind": "elicitation", "interactionId": "<id>", "sessionId": "<uuid>", "runId": "<uuid>", "expiresAt": 1795417709308, "mode": "url", "serverName": "example", "message": "确认授权", "url": "https://example.com/authorize", "elicitationId": "<mcp-id>" } }
{ "type": "elicitation.resolved", "sessionId": "<uuid>", "runId": "<uuid>", "interactionId": "<id>", "status": "denied", "action": "cancel" }
```

`POST /api/interactions/:id/decision` 接受 `{ "decision": "elicitation", "action": "accept" | "decline" | "cancel", "content"?: { ... } }`，也接受使用 `type: "elicitation"` 的请求。`content` 只允许用于 form 的 `accept`，必须为对象，字段值可为字符串、有限数字、布尔值或字符串数组。格式不合法或决策与交互类型不匹配返回 400 `invalid`。显式接受返回 `200 { status: "allowed", action: "accept" }`，拒绝或取消返回 `200 { status: "denied", action }`。未知 ID 返回 404 `not_found`，已解决或过期返回 409 `already_resolved`。结束帧用相同的 `status` 和 `action`，过期时为 `expired` 和 `cancel`。

请求只透传协议字段，大小上限为 64 KiB。URL 要求绝对 HTTPS 地址和合法主机，禁止 userinfo、空白、控制字符和反斜杠。授权 URL 的查询参数保留给接收方使用，daemon 不访问该 URL 或从表单 schema 加载外部资源。表单提交值仅传给等待中的 SDK，SQLite 决策、审计、HTTP 回执和 WS 结束帧均不包含表单值。

交互仅在当前 Query 生效。没有可接收的会话订阅者、订阅者断线或退订、决策 HTTP 请求受理前断开、交互超时、SDK 或 run 中止、daemon 关闭以及处理异常时，一律返回 `{ action: "cancel" }`。启动时迁移旧 SQLite 表并保留已有交互和审计记录，尚未决议的旧 elicitation 标记为取消，旧 ID 无法继续接受。已有审批、问答的 WS 帧及 `GET /api/interactions/pending` 保留原契约。

#### 上下文与压缩（V2-03）

`GET /api/sessions/:id/context` 返回 `200 { status: "available", source: "sdk", context }`。活跃 SDK 读取 `getContextUsage()`，其中 `context` 含 `model`、`totalTokens`、`maxTokens`、`rawMaxTokens`、`percentage`、`categories: [{name,tokens,color,isDeferred?}]`。SDK 提供时还可含 `memoryFiles`、`mcpTools`、`agents`、`systemTools`、`systemPromptSections`、`deferredBuiltinTools`、`slashCommands`、`skills`、`autoCompactThreshold`、`isAutoCompactEnabled`、`messageBreakdown`、`apiUsage`。percentage 按 SDK 原值返回，分类中可有缓冲或空闲分类。无活跃 Query 返回 `{ status: "unavailable", reason: "no_active_sdk" }`。冷启动的独立 SDK 控制会话无法保证反映原会话上下文。终端占用、控制不受支持或等待期间轮次变更分别返回 `terminal_driving`、`sdk_unavailable` 或 `session_changed`。

`POST /api/sessions/:id/compact` 接受 `{ clientMessageId: "<uuid>", instructions?: "<重点>" }`。instructions 可省略或为空，最多 8 KiB UTF-8，禁止 NUL。返回 202 `{ sessionId, runId, clientMessageId, state: "compacting" }`。空闲且终端没有占用时，为该会话注册独占 run，CLI 公布支持后才向 SDK 发送原生 `/compact` 和重点说明。并发同 ID 或重连重试返回原回执并带 `replayed: true`，异 ID 遇占用返回 409 `not_idle`。同一客户端 ID 在 daemon 进程内登记，终态后约 10 分钟内可重试。已受理的压缩使用原 `/abort` 加对应 runId 停止。

```json
{ "type": "compaction", "sessionId": "<uuid>", "runId": "<uuid>", "clientMessageId": "<uuid>", "state": "success", "boundary": { "eventId": "<id>", "metadata": { "trigger": "manual", "pre_tokens": 12000, "post_tokens": 4000 } } }
{ "type": "compact-status", "sessionId": "<uuid>", "runId": "<uuid>", "eventId": "<id>", "state": "compacting" }
{ "type": "compact-boundary", "sessionId": "<uuid>", "runId": "<uuid>", "eventId": "<id>", "metadata": { "trigger": "auto", "pre_tokens": 12000 } }
```

专用压缩回执状态为 `compacting | success | not_needed | failed | cancelled`。`success` 依据原生成功状态或手动边界，`not_needed` 依据 CLI 明确提示。失败可带 SDK 错误文本、`compact_unavailable`、`compact_outcome_unavailable` 或 `sdk_ended_without_result`。停止可附 `error: "aborted"`，已经发出的边界仍有效。`session-state.compactions` 恢复回执。`compact-status.state` 为 `compacting | success | failed`，失败时可带 `error`。手动或自动的正式转录结果为 `message.kind: "compact_boundary"`，`compactMetadata` 包含 `trigger`、`pre_tokens` 和 CLI 提供时的 `post_tokens`、`duration_ms`。压缩边界在后续转录重接后仍可通过分页读取。收到 `resync` 后按现有约定重拉。

#### Token、费用和订阅额度（V2-04）

`GET /api/sessions/:id/usage` 返回 `{ sessionId, mainAgent?, sdkSession?, latestTurn?, quotas?, gatewayBilling: { status: "unavailable" } }`。WS 和快照提供同样的 `latestTurn` 与 `quotas` 数据形状。

| 字段 | 来源与统计范围 |
| --- | --- |
| `latestTurn.usage` | SDK result 的原始 `usage`，覆盖一个 SDK turn 的主代理。错误 result 也可带用量 |
| `latestTurn.turnModelUsage` | CLI 实际提供 `model_usage_since_last_result` 时转发，按模型拆解本 SDK turn 的用量。字段可能缺失 |
| `latestTurn.sdkTotals` | SDK result 的 `modelUsage`、`total_cost_usd`，可部分缺失。带 `source: "sdk_estimate"`；CLI 2.1.277 起为 `scope: "session"`，旧版为 `"query"`，版本未知时为 `"unknown"` |
| `sdkSession` | 最新有效的 JSONL `cost-state`，带相同估算来源及 `scope: "session"`。用于跨进程恢复 CLI 已落盘的会话累计估算 |
| `mainAgent` | `{ source: "transcript", apiResponses, usage }`。整个转录文件中已记录的主代理请求，按 API message ID 去重，排除子代理分支与合成输出。仅统计已观察到的 input/cache tokens，遇缺字段省略对应汇总 |
| `quotas` | SDK 初始化后明确发送订阅窗口类型的 `rate_limit_event` 时才给出。CLI 已报告使用 API Key 或第三方后端时省略，按 `rateLimitType` 替换，保留 SDK 提供的 `status`、`resetsAt`、`utilization` 等字段，并带 `runId`、`eventId`、`observedAt`（epoch 毫秒）。新 run 重新采集，未观察到时缺省 |

```json
{ "type": "run-usage", "sessionId": "<uuid>", "runId": "<uuid>", "turn": { "runId": "<uuid>", "resultId": "<id>", "turnIndex": 2, "clientMessageId": "<uuid>", "isError": false, "usage": { "input_tokens": 110, "output_tokens": 30 }, "sdkTotals": { "source": "sdk_estimate", "scope": "session", "total_cost_usd": 0.05 } } }
{ "type": "subscription-quota", "sessionId": "<uuid>", "runId": "<uuid>", "quota": { "runId": "<uuid>", "eventId": "<id>", "rateLimitType": "five_hour", "status": "allowed", "utilization": 0.4, "observedAt": 1795417709308 } }
```

`turnIndex` 在每个 run 从 1 开始，实时结果以 `(sessionId,runId,resultId)` 去重，`clientMessageId` 仅已知时返回。同一会话的 SDK 累计值由新值替换，不累加每条 result 或 HTTP 分页。活跃期间可读 `latestTurn.sdkTotals`，结合 scope 解释；已经落盘的会话总额可读 `sdkSession`。在部分旧转录中，仅有 assistant 消息的逐 API `usage`，此时输出 Token、子代理开销与账单可能缺省。正式消息可含原始 `usage`，前端按 `apiMessageId` 去重且不要将每步 `output_tokens` 当成最终累计。晚于最后一个 result 的外部终端开销以其原生落盘为准。第三方网关账单另以 `gatewayBilling` 表示，当前无账单数据源。订阅额度仅消费原生事件，未调用实验性 usage 控制。参考 [Agent SDK 用量和费用口径](https://code.claude.com/docs/en/agent-sdk/cost-tracking)。

#### 子代理与后台任务（V2-05）

`GET /api/sessions/:id/state` 和指定会话的 WS `session-state` 都包含 `tasks` 数组，无记录时为 `[]`。数组包含活跃 run 中已观察到的任务和最近结束的 run 的任务，每项保留 `runId`。结束后在 daemon 内存最多保留约 10 分钟，进程内最多缓存 1024 条已结束轮次的任务。重连以该快照恢复，`sessionId: "*"` 不接收任务帧。

```json
{ "type": "task", "sessionId": "<uuid>", "runId": "<uuid>", "taskId": "<id>", "eventId": "<id>", "revision": 3, "status": "running", "background": true, "taskType": "local_agent", "subagentType": "review", "toolUseId": "<tool-id>", "description": "检查测试", "usage": { "totalTokens": 250, "toolUses": 2, "durationMs": 3000 }, "summary": "已检查两个文件", "firstObservedAt": 1795590000000, "observedAt": 1795590003000 }
```

每次变化发送完整任务对象。快照内的对象省略 `type` 和 `sessionId`。以 `(sessionId, runId, taskId)` 区分任务，仅应用较高的 `revision`。同一 SDK 集合消息可能更新多个任务，这些帧共享 `eventId`。daemon 自身产生的变化使用本地事件 ID。`observedAt`、`firstObservedAt` 及可选 `startedAt`、`endedAt` 为 daemon 观察时间（epoch 毫秒），源消息提供时另带 `timestamp`。`toolUseId` 关联工具卡，`taskId` 用于任务控制。类型、描述、`workflowName`、`skipTranscript`、用量、`lastToolName` 和 `summary` 按 SDK 提供情况出现。`output` 是可按父工具调用关联的子代理 assistant 文本预览，累计最多 4096 个 UTF-16 码元，超限带 `outputTruncated: true`。摘要同样最多 4096 个码元。预览由已推送文本组成，daemon 不读取或返回 SDK 的 `output_file`，也不传完整 prompt。

任务 `status` 为 `running | completed | failed | stopped`。`task_notification` 提供原生终态，可以先于开始事件或独立到达，迟到的开始或进度只补元数据。`background_tasks_changed` 每次完整替换当前 CLI 进程的活跃后台成员集合。它可以单独发现任务；已确认的后台任务离开集合且尚无原生终态时，记为 `stopped` 并带 `endReason: "background_inactive"`。`background: true` 表示曾出现在活跃后台集合中，未见其在集合中时不会仅因缺席推断前台任务已结束。迟到的原生通知覆盖对应的推断终态，集合再次确认活跃也可更新暂时推断的状态。原生终态优先于集合、开始和进度。旧 Query 被立即发送替换时，仍在运行的任务记为 `stopped`（`query_interrupted`），新进程的活跃集合从空集开始。run 成功、失败或中止时，仍未结算的任务分别记为 `stopped`（`run_ended`）、`failed`（`run_failed`）或 `stopped`（`run_aborted`）。这些 `endReason` 表示控制范围结束时的推断，原生任务结果可独立于整个 run 的结果。

`POST /api/sessions/:id/tasks/:taskId/stop` 接受空正文或 JSON 对象，推荐传 `{ "runId": "<uuid>" }`。sessionId 和 runId 必须为 UUID，taskId 为 1–128 个 ASCII 字母、数字、下划线或连字符，区分大小写。接口只控制 daemon 当前 Query 中已观察到的任务。成功返回 `{ sessionId, ...任务对象 }`。

| HTTP | 响应及条件 |
| --- | --- |
| 202 | SDK 已受理，`status: "running"` 且 `stopRequested: true`。结果随后由任务帧或快照确认。同一任务的并发和重复请求共用控制结果 |
| 200 | 任务已达终态，返回当前或尚在保留期内的终态。旧 SDK 明确报告任务已不活跃时返回 `stopped`，带 `endReason: "task_inactive"` |
| 400 | `invalid_session_id`、`invalid_task_id`、`invalid_run_id` 或 `invalid_json` |
| 404 | `session_not_found` 表示会话未知，`task_not_found` 表示当前 run 没有该任务 |
| 409 | `run_mismatch` 表示指定 run 不匹配当前 run，`no_active_run` 表示当前无活跃 run 且没有匹配的近期任务，`run_stopping` 表示 run 正中止或 Query 正被替换。响应含 `activeRunId`（可为 null）和会话 `status` |
| 503 | `task_stop_unavailable` 表示 SDK 控制不可用、失败或超时 |

跨 run 的常驻后台工作、循环任务、daemon 重启恢复以及外部终端任务的控制属于 V2-11 或之后的会话宿主工作。V2-05 的控制限于 daemon 已持有的 Query，推断终态无法确认已脱离该进程的工作是否结束。

#### 读取子代理转录

| Bearer 鉴权请求 | 成功响应 |
| --- | --- |
| `GET /api/sessions/:id/subagents` | `200 { sessionId, subagents }`。每项含 `agentId`、`firstPrompt?`、`messageCount`、`toolUseCount`、`updatedAt`、`model?`。按文件修改时间（epoch 毫秒）倒序取最多 100 条。尚无转录时返回空数组 |
| `GET /api/sessions/:id/subagents/:agentId/messages?toolUseId=<id>&limit=<n>&before=<seq>` | `200 { sessionId, agentId, model?, messages, total, hasMore }`。三个查询参数均可省略 |

详情沿用主会话的 `RenderMessage`，保留派发 prompt、思考、文本、工具调用及结果、时间戳和用量。在子代理文件内允许 `isSidechain: true`，按 JSONL 物理行号 `seq` 和块下标 `blockIndex` 返回。主会话继续过滤 sidechain。摘要的 `firstPrompt` 取首段可渲染用户文本的前 240 个 UTF-16 码元。摘要的 `messageCount` 和详情的 `total` 均为整份转录的渲染块数，`toolUseCount` 仅计工具调用块，`model` 取转录中最后记录的 assistant 模型。

`limit` 默认 100，范围 1–500，按有可渲染消息的 JSONL 行计。向前翻页时把当前首条消息的 `seq` 作为下一页的 `before`，不含该行，前面仍有可读行时返回 `hasMore: true`。直接找不到指定转录时，可用 `toolUseId` 从主会话的对应工具结果回查一次 `toolUseResult.agentId`。

文件定位先校验主会话，再从同一项目目录的 `<sessionId>/subagents/agent-<agentId>.jsonl` 读取普通文件。目录和文件检查均拒绝符号链接及目录穿越。agent ID 允许可选的 `agent-` 前缀，去掉前缀后限 1–128 个 ASCII 字母、数字、下划线或连字符。两个接口均只读 JSONL。

错误响应包含 `error`。鉴权失败返回 401 `unauthorized`。格式错误返回 400 `invalid_session_id`、`invalid_agent_id` 或 `invalid_before_seq`。未知或不安全的主会话文件返回 404 `session_not_found`。详情找不到可安全读取的子代理文件时返回 404 `subagent_not_found`。

#### 状态快照与错误

`session-state` 提供 `tasks` 以及可选字段 `commands`（当前活跃目录）、`steering`、`compactions`（含最近终态）、`latestTurn` 和 `quotas`。`GET /api/sessions/:id/state` 返回完整快照；WS 订阅先发快照，再补发活跃 run 的输出、边界、诊断和流草稿。`sessionId: "*"` 仍只接收状态广播。事件中的运行身份、消息身份和 revision 用于处理重试、切会话或迟到帧。

| HTTP | 错误码 | 条件 |
| --- | --- | --- |
| 400 | `invalid_session_id`、`ambiguous_scope`、`unknown_cwd` | 会话或命令目录参数非法 |
| 400 | `invalid_json`、`invalid_client_message_id`、`invalid_run_id`、`invalid_text`、`invalid_instructions` | 请求体缺字段、格式非法或超出字段限制 |
| 400 | `invalid_question`、`invalid_history` | 旁白问题或历史格式非法，或超出字段限制 |
| 400 | `command_unavailable` | steer 不接受会重置会话身份的 `/clear`、`/reset`、`/new` |
| 401 / 404 / 413 | `unauthorized` / `session_not_found` / `payload_too_large` | 鉴权失败、会话未知、请求体超 1 MiB |
| 409 | `not_idle` | steer 没有可接收的 daemon run，或 compact 遇到会话占用。终端占用时 status 为 `terminal-driving` |
| 409 | `run_mismatch` | steer 的 runId 与目标运行身份不一致。响应含 status 和 `activeRunId`，后者可为 null |
| 404 | `steer_not_found` | 目标队列回执未知或已过保留期 |
| 409 | `steer_not_editable`、`steer_not_cancellable`、`steer_not_sendable` | 目标回执已经交付或结束，响应含其 state |
| 409 | `run_stopping` | 当前 run 已受理停止，拒绝新补充指令 |
| 409 | `queue_full`、`message_id_conflict` | 队列或回执容量已满，或同一会话的消息 ID 已用于另一种写入 |
| 500 | `internal` | 未预期的服务器错误 |
| 503 | `btw_busy` | 每会话 1 个或 daemon 同时 4 个旁白名额已满 |
| 503 | `btw_context_unavailable` | 旁白无法读取会话上下文或获取可用的绝对路径 cwd |
| 503 | `server_closing` | daemon 正在关闭 |
| 503 | `btw_unavailable`、`workspace_unavailable` | 旁白 SDK 或配置故障，或工作区查询不可用 |
| 504 | `btw_timeout` | 旁白 SDK 执行达到 60 秒上限 |

### Auto 执行环境与兼容配置

auto 由 Claude Code 原生分类器审核，应用不新增审核模型服务，也不推断分类器模型。保持已有模型映射和原生服务端审核/回退，不自动关闭服务端审核、不自动切 Bypass。

Bridge 与启动版本探测复用显式 `CLAUDE_BIN`（去掉首尾空白）。未配置时 Bridge 使用 SDK 默认程序，health 中版本报告 `unknown`，不把 PATH 上的版本冒充实际版本。旧 CLI 不支持 auto 时沿用 SDK 错误反馈，不自动更新或安装。

管理员可在 Daemon 本地环境配置文件中设置 `CLAUDE_BIN=<CLAUDE_BIN>`，并按该 CLI 的版本支持情况选择 `CLAUDE_CODE_AUTO_MODE_SERVER=0`；可选 `CLAUDE_CODE_AUTO_MODE_MODEL=<CLASSIFIER_MODEL_ID>` 需确认模型可调用且被 CLI 接受，要求支持该变量的版本。重启后继承到子进程，不新增 HTTP 或手机凭据参数，不改全局 Claude 设置。关闭服务端审核仍会向网关/上游请求独立审核，可能增加请求数、费用和延迟，且影响范围由 CLI 决定，可能包含规划模式等场景。

## Markdown 公式与图片

手机端支持 `$…$`、`\(…\)` 行内公式，以及 `$$…$$`、`\[…\]` 块级公式。MathJax 3.2.2 在首次渲染公式时加载，输出 SVG 交给原生组件；无效或尚未闭合的公式保留原文，长块级公式可横向滚动。代码块继续使用现有 highlight.js。

本机图片和栅格 `data:image/…` 可自动显示；远程 HTTP(S) 图片须点击占位后才读取尺寸和内容，避免消息渲染自动向外发送请求。loopback URL 保留为链接，不改写为 daemon 或 relay 主机。点开图片复用全屏图片查看器。

`GET /api/sessions/:id/file?path=<path>` 使用 Bearer 鉴权，支持绝对路径、`file://`、`~/` 以及相对会话真实 cwd 的路径。服务端先 `realpath`，再检查真实路径的栅格图片扩展名、普通文件类型和 25 MiB 上限；不提供 SVG。成功返回图片二进制、对应 Content-Type、`nosniff` 和私有不缓存响应。未知会话返回 404 `session_not_found`，空路径或非法 file URL 返回 400 `invalid_path`，非图片返回 415 `unsupported_image`，超限返回 413 `payload_too_large`，文件缺失或不可读返回 404 `not_found`。仅提供 GET；读取错误不会中断 daemon。经 relay 时沿用包含 `/d/<deviceId>` 的 base 和请求头鉴权。
