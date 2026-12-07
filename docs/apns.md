# iOS 原生远程通知（APNs）

APNs 是 Apple 把通知送到 iPhone 锁屏的服务。推送是提示，不是审批通道：通知不含命令、代码、提示词、错误原文、Relay 地址或配对令牌。详情和答复仍只走用户连接 Mac 的原通道。Apple 会看到设备 token、固定标题/正文、事件种类和路由用的会话/交互 ID 与深链；这些通知元数据不是 E2EE 正文。Bark 或 ntfy 原有详细通知不会自动脱敏，已启用时与 APNs 并行。

## 无需向用户分发网关密码

1. iPhone 连上已配对的 Mac，通过 Bearer 鉴权的 `POST /api/push/devices` 提交 `{deviceId,token,environment}`。Mac 返回自己的 Ed25519 公钥和 `registered`，不接受客户端指定网关地址。
2. iPhone 未登记或租期将到时，直连发布者指定的 HTTPS 网关，请求一条静默 APNs 验证消息。随机证明仅由 Apple 送给该 token 对应的 App，HTTP 不返回证明。App 在 90 秒内凭证明换取一次性签发的 90 天凭证，凭证绑定安装 ID、token、环境及 Mac 公钥。App 再用原 Bearer 接口将凭证交给 Mac。
3. Mac 将登记和自己的签名私钥保存在工作目录的 `.data/push-devices.json`（文件权限 `0600`）。推送时 Mac 给事件、时间戳、随机数签名；网关校验签名和绑定关系，拒绝重放，按来源、设备、Mac 和全局限流，只生成固定四类文案和 App 深链。网关不需要数据库，重启会丢弃未完成挑战和内存限流状态，已签发的凭证仍有效。
4. App 在启动连上、回前台或 token 变更时检查登记，租期剩 14 天内续领。`DELETE /api/push/devices?deviceId=<INSTALLATION_UUID>` 可幂等注销；两个 API 都能经过用户自建 Relay，也能直连。Apple 确认 `Unregistered` / `BadDeviceToken` 时，Mac 只清除收到反馈的旧记录，不误删已刷新的 token。解绑时 Mac 离线则注销只能尽力而为；未删的记录最晚在租期结束后停止发送。

静默验证消息受 iOS 调度影响，不保证即时送达；App 在前台短暂等待，未完成时以后重新连接可重试。审批/提问使用时效性通知（是否突破专注模式由用户设置），以 `expiresAt`（取整至秒）作为投递截止时间；网关不接受剩余有效期超过 24 小时的审批通知。普通运行终态按会话合并，未送达的通知在一小时后过期。点击从 Mac 拉真实状态，不在锁屏判断或执行审批。

MCP 用户交互（`onElicitation`）通过当前会话的 WebSocket 订阅交付，无可用订阅时取消。

## 灵动岛远程更新（ActivityKit）

支持 ActivityKit 推送的 iOS 客户端可经直连或自建 Relay，使用 Bearer 鉴权的 `POST /api/push/live-activity` 登记 `{ deviceId, activityId, token, environment, locale? }`。`locale` 默认 `zh`。Daemon 在内存中为每个安装保留一个活动，最多 32 个，登记有效期为 9 小时。`DELETE /api/push/live-activity?deviceId=<INSTALLATION_UUID>&activityId=<ACTIVITY_ID>` 仅注销匹配的活动，省略 `activityId` 时注销该安装的活动。注销普通设备也会清除对应活动。

Daemon 在审批或提问创建、决议以及运行结束时更新已登记的灵动岛。活动 token 和设备推送凭证的登记顺序可以互换，条件满足时会补发当前待决状态。发送需要同一安装且 APNs 环境一致的有效设备推送凭证。Daemon 使用独立签名域请求 `POST /v1/live-activity`，网关从 App Bundle ID 派生 `<BUNDLE_ID>.push-type.liveactivity`。载荷只含状态、时序、语言、会话及交互标识和固定深链。Apple 确认活动 token 失效时，Daemon 只注销对应活动。

## 发布者部署清单

1. 在 Apple Developer 为 iOS App 的显式 App ID 启用 **Push Notifications** 和 **Time Sensitive Notifications**，更新并重新签名开发和分发描述文件。记下 Team ID、Key ID 和 App 的 Bundle ID（APNs 的 `topic`）。在 Keys 创建启用 APNs 的 Sandbox `.p8`，下载后只存网关机器的受限目录；先联调 Sandbox，发 TestFlight 前再配 Production。按 [Apple 文档](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns)，新 Team/Topic Key 区分环境；只有已有且获准两环境的旧 Team Key 可用同一把。能限制到当前 App 的 topic 就限制到当前 App。
2. 将 `packages/push-gateway` 部署到只由发布者控制的机器，安装 Node.js 22.13+。参考 [`systemd`](../packages/push-gateway/deploy/push-gateway.service)、[环境模板](../packages/push-gateway/deploy/push-gateway.env.example) 和 [`Caddyfile`](../packages/push-gateway/deploy/Caddyfile)。以专用低权限用户运行，设置独立的 `PUSH_CREDENTIAL_SECRET`，保留只读密钥文件；如果以环境变量注入 `.p8`，只在网关设置 `APNS_PRIVATE_KEY_B64` 对应项。Apple `.p8` 和网关签发密钥只放在网关，不传给 daemon、Relay 或 App；它们和设备 token 都不得写入日志或 Git。保留同一个签发密钥跨重启使用；轮换后 App 必须重新登记。
3. 把单元安装为 `/etc/systemd/system/push-gateway.service` 后，用 `systemctl daemon-reload`、`systemctl enable --now push-gateway` 启动，再用 `systemctl is-active push-gateway` 检查。由 Caddy 终止公网 HTTPS，Node 只在 `127.0.0.1` 监听。确保 Caddy 覆盖 `X-Push-Client-IP`、此站点不记访问日志，并让网关可出站访问已配置环境的 Apple APNs（TCP 443）。只跑一个网关进程，负载均衡或多副本需要重新设计跨实例挑战、重放和限流状态。
4. 发布者构建 Mac 包时设置 `PUSH_GATEWAY_URL=https://push.example.com pnpm build:npm`；构建 iOS 时设置同一个 `EXPO_PUBLIC_PUSH_GATEWAY_URL`。替换示例为正式 HTTPS 地址，填在发布环境，不提交源码。源码联调给 daemon 设置 `PUSH_GATEWAY_URL` 即可；正式安装的用户无需填写 `.env` 或接收密码。`PUSH_GATEWAY_URL=off` 可关闭 daemon 的 APNs。`NOTIFY_LOCALE=zh|en` 仅选择 APNs 文案，默认 `zh`。
5. 用开发签名装到 iPhone（不能以 Expo Go 或模拟器代替），重建 App 而不是只更新 JS。配对后授权通知，在 iPhone 保持前台等待登记；随后锁屏分别触发审批、提问、成功及失败轮次。验证锁屏文案不含详情；点击冷启动/后台能导航；当前会话不弹横幅，打开会话或审批结束会清理通知。再验证超时审批不能执行、Relay 与 Tailscale 都能刷新、解绑和两台 iPhone 互不影响。实际是否允许横幅、锁屏显示和时效性由系统通知设置决定。
6. 真机 Sandbox 验收后，装配 Production `.p8` 并构建 TestFlight 版本。App 优先用原生签名环境；Apple 分发包可能没有嵌入的描述文件，发布该构建时显式设置 `EXPO_PUBLIC_APNS_ENVIRONMENT=production`，然后在真实 TestFlight 安装上重复登记和锁屏测试。不要把 Sandbox 硬设在分发包内。

## 本地验证

`pnpm test` 使用本地 HTTP/HTTP2 和模拟 APNs，不访问 Apple。`pnpm typecheck` 检查 workspace 和根项目。发布者仍需在 Sandbox 和 TestFlight 分别做真实送达测试。
