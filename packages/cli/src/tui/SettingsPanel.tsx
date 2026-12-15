import { hostname } from "node:os";

import { Box, Text } from "ink";
import TextInput from "ink-text-input";
import type { ReactNode } from "react";

import { displayWidth, fit } from "../format.js";
import { ActionBar } from "./ActionBar.js";
import { ControlCenter, palette } from "./ControlCenter.js";
import type { ConfigKey, ConfigValue, DaemonSnapshot } from "./deps.js";
import { useLanguage, type Language } from "./language.js";
import { plainText, spinnerAt, useClock } from "./ui.js";

/** Picks the zh copy when the console runs in Chinese; otherwise keeps the original English. */
export function settingsText(language: Language): (zh: string, en: string) => string {
  return language === "zh" ? (zh) => zh : (_zh, en) => en;
}

const fields = {
  BRIDGE_HOST: ["Network & service", "Listen address", "Use 127.0.0.1 for local access or 0.0.0.0 for LAN access."],
  BRIDGE_PORT: ["Network & service", "Port", "Changing the port requires pairing your phone again."],
  AUTOSTART: ["Network & service", "Start at login", "Keep the daemon running after you close the terminal."],
  BARK_URL: ["Notifications", "Bark", "Send approvals and completion alerts to your Bark URL."],
  NTFY_URL: ["Notifications", "ntfy", "Use an ntfy topic URL for alerts instead of Bark."],
  PERMISSION_TIMEOUT_MS: ["Runtime", "Approval timeout", "Deny unanswered requests after this many seconds."],
  ACTIVITY_COOLDOWN_MS: ["Runtime", "Terminal cooldown", "Idle seconds before releasing an unregistered CLI session."],
  CLAUDE_BIN: ["Runtime", "Claude binary", "Use an absolute path or leave blank to search PATH."],
  UPLOADS_DIR: ["Runtime", "Uploads directory", "Use an absolute path for files uploaded from your phone."],
} satisfies Record<ConfigKey, [string, string, string]>;

const fieldsZh: Record<ConfigKey, [string, string, string]> = {
  BRIDGE_HOST: ["网络与服务", "监听地址", "本机访问使用 127.0.0.1，局域网访问使用 0.0.0.0。"],
  BRIDGE_PORT: ["网络与服务", "端口", "修改端口后需要重新配对手机。"],
  AUTOSTART: ["网络与服务", "登录时启动", "关闭终端后仍保持 daemon 运行。"],
  BARK_URL: ["通知", "Bark", "将审批与完成提醒推送到你的 Bark URL。"],
  NTFY_URL: ["通知", "ntfy", "使用 ntfy 主题 URL 发送提醒，替代 Bark。"],
  PERMISSION_TIMEOUT_MS: ["运行", "审批超时", "超过此秒数仍未响应的请求将被拒绝。"],
  ACTIVITY_COOLDOWN_MS: ["运行", "终端冷却", "未注册的 CLI 会话空闲多少秒后释放。"],
  CLAUDE_BIN: ["运行", "Claude 可执行文件", "填写绝对路径，留空则从 PATH 中查找。"],
  UPLOADS_DIR: ["运行", "上传目录", "用绝对路径指定手机上传文件的存放位置。"],
};

export type Setting = {
  section: string;
  label: string;
  hint: string;
  value: string;
  color?: string;
} & ({ entry: ConfigValue } | { action: "embedded" | "tailscale" | "relay" | "token" });

function confidential(key: ConfigKey): boolean {
  return key === "BARK_URL" || key === "NTFY_URL";
}

function fieldValue({ field, value }: ConfigValue, language: Language): string {
  const t = settingsText(language);
  if (confidential(field.key)) return value ? t("已配置", "Configured") : t("未配置", "Off");
  if (field.hosting) return (value ?? field.fallback) === "on" ? t("已开启", "On") : t("已关闭", "Off");
  if (field.key === "CLAUDE_BIN" && !value) return t("自动（PATH）", "Auto (PATH)");
  return plainText(value ?? field.fallback) + (field.seconds ? t(" 秒", " s") : "");
}

function relaySummary(snap: DaemonSnapshot | undefined, language: Language): Pick<Setting, "value" | "color"> {
  const t = settingsText(language);
  if (!snap) return { value: t("检查中…", "Checking…") };
  if (snap.relayConfigError) return { value: t("配置无效", "Invalid config"), color: palette.amber };
  const file = snap.relayFile;
  const nodes = snap.reachable && !snap.unauthorized ? snap.connect?.relays : undefined;
  const active = nodes?.filter((node) => node.state !== "disabled") ?? [];
  if (!active.length) {
    if (file?.enabled) return { value: t("等待重载", "Pending reload"), color: palette.amber };
    return { value: file?.configured || nodes?.length ? t("已停用", "Disabled") : t("未配置", "Not configured") };
  }
  const connected = active.filter((node) => node.state === "connected").length;
  const count = language === "zh" ? `${connected}/${active.length} 已连接` : `${connected}/${active.length} connected`;
  const failure = active.find((node) => node.state === "error");
  if (failure) {
    const reason = failure.error === "auth" ? t("Relay 密钥无效", "Invalid relay key") : t("连接异常", "Connection error");
    return { value: `${reason} · ${count}`, color: palette.amber };
  }
  const pending = file && (!file.enabled || file.relays.length !== active.length ||
    file.relays.some((item) => !active.some((node) => node.base === item.base)));
  if (pending) return { value: t(`等待重载 · ${count}`, `Pending reload · ${count}`), color: palette.amber };
  if (connected < active.length) return { value: t(`连接中 · ${count}`, `Connecting · ${count}`), color: palette.amber };
  return { value: count, color: palette.green };
}

export function settingsItems(values: ConfigValue[], snap: DaemonSnapshot | undefined, embedded: boolean, language: Language): Setting[] {
  const t = settingsText(language);
  const items: Setting[] = [];
  const section = t("连接", "Connections");
  if (embedded) {
    const node = snap?.embedded;
    const value = node?.helperMissing ? t("不可用", "Unavailable") : node?.base ? t("已就绪", "Ready") : node?.enabled ? t("已启用", "Enabled") : node ? t("未开启", "Off") : t("未知", "Unknown");
    items.push({ section, action: "embedded", label: t("内置 Tailscale", "Embedded Tailscale"), value,
      hint: node?.helperMissing ? t("缺少节点助手，请改用系统客户端。", "Helper missing. Use the system client instead.") : t("管理内置节点并配对手机。", "Manage the built-in node and pair your phone."),
      color: node?.base ? palette.green : node?.helperMissing ? palette.amber : palette.secondary });
  }
  items.push({ section, action: "tailscale", label: embedded ? t("系统 Tailscale", "System Tailscale") : "Tailscale", value: t("去设置 ›", "Set up ›"),
    hint: t("检查本机 Tailscale 客户端并设置直连。", "Check the local Tailscale client and set up direct access.") });
  items.push({ section, action: "relay", label: t("Relay 节点", "Relay nodes"), ...relaySummary(snap, language),
    hint: t("添加、检查、启用或移除你的 Relay 服务器。", "Add, check, enable or remove your relay servers.") });
  const byKey = new Map(values.map((value) => [value.field.key, value]));
  const table = language === "zh" ? fieldsZh : fields;
  for (const key of Object.keys(fields) as ConfigKey[]) {
    const entry = byKey.get(key);
    if (!entry) continue;
    const [group, label, hint] = table[key];
    const enabled = entry.field.hosting ? (entry.value ?? entry.field.fallback) === "on" : confidential(key) && !!entry.value;
    items.push({ section: group, entry, label, hint, value: fieldValue(entry, language),
      color: enabled ? palette.green : entry.value === undefined ? palette.muted : palette.text });
  }
  items.push({ section: t("安全", "Security"), action: "token", label: t("重置令牌", "Reset token"), value: t("查看 ›", "Review ›"), color: palette.amber,
    hint: t("撤销当前令牌并重新配对设备。", "Revoke the current token and pair your devices again.") });
  return items;
}

type PanelProps = {
  columns: number;
  rows: number;
  snap: DaemonSnapshot | undefined;
  items: Setting[];
  index: number;
  active: boolean;
  busy: boolean;
  popover?: ReactNode;
  editing: string | undefined;
  change: (value: string) => void;
  save: (entry: ConfigValue, raw: string) => void;
  confirm: boolean;
  cancel: () => void;
  reset: () => void;
  language?: Language;
};

function settingsFooter({ columns, confirm, editing, items, index, busy, popover }: PanelProps, language: Language): string {
  const t = settingsText(language);
  const current = items[index]!;
  const entry = "entry" in current ? current.entry : undefined;
  if (popover) return t("Esc 返回", "Esc Back");
  if (busy) return t("正在重启 daemon…", "Restarting daemon…");
  if (confirm) return columns < 48 ? "←→ Enter Esc" : t("←→ 选择    Enter 确认    Esc 取消", "←→ Choose    Enter Confirm    Esc Cancel");
  if (editing !== undefined) return columns < 32 ? t("Enter 保存  Esc", "Enter Save  Esc") : t("Enter 保存    Esc 取消", "Enter Save    Esc Cancel");
  const action = !entry ? t("打开", "Open") : entry.field.hosting ? t("切换", "Toggle") : t("编辑", "Edit");
  const reset = entry?.value !== undefined && !entry.field.hosting;
  if (columns < 36) return `↑↓ Enter ${action} ←`;
  if (columns < 80) return `↑↓  Enter ${action}  ${reset ? t("r 重置  ", "r Reset  ") : ""}${t("← 侧栏", "← Sidebar")}`;
  return `↑↓ ${t("导航", "Navigate")}   Enter ${action}   ${reset ? t("r 重置   ", "r Reset   ") : ""}${t("← 侧栏", "← Sidebar")}   Esc ${t("返回", "Back")}   / ${t("命令", "Commands")}`;
}

export function SettingsList({ items, index, width, height, status, inDialog, preview = false, language }: {
  items: Setting[]; index: number; width: number; height: number; status?: string | undefined; inDialog?: boolean;
  preview?: boolean; language?: Language;
}): React.JSX.Element {
  const detected = useLanguage();
  const t = settingsText(language ?? detected);
  const safeIndex = Math.min(Math.max(0, index), Math.max(0, items.length - 1));
  const selected = items[safeIndex]!;
  const sections = new Set(items.map((item) => item.section)).size;
  const full = items.length + sections;
  const headings = height >= full + (inDialog ? 1 : 2);
  const hintLines = preview ? 1 : inDialog ? 0 : height >= 10 && height !== full + 2 ? 2 : 1;
  const capacity = Math.max(1, height - 1 - hintLines);
  const spaced = capacity >= full + sections;
  const start = headings ? 0 : Math.min(Math.max(0, safeIndex - Math.floor(capacity / 2)), Math.max(0, items.length - capacity));
  const visible = headings ? items : items.slice(start, start + capacity);
  const subtitle = capacity > full + sections && width >= 40;
  const short = visible.length < items.length;
  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <Box justifyContent="space-between" height={1}>
        <Text bold color={palette.text}>{t("设置", "Settings")}</Text>
        {!headings && <Text color={palette.muted}>{fit(`${selected.section}${short ? `  ${safeIndex + 1}/${items.length}` : ""}`, width - 10, false)}</Text>}
      </Box>
      {subtitle && <Text color={palette.muted}>{t("管理连接和本地偏好设置", "Manage connections and local preferences")}</Text>}
      {visible.map((item, offset) => {
        const focused = item === selected;
        const title = headings && items[offset - 1]?.section !== item.section;
        const pad = width >= 40 ? 1 : 0;
        const label = fit(item.label, width - 2 * pad - 3, false);
        const value = fit(item.value, width - 2 * pad - 3 - displayWidth(label), false);
        const highlight = focused && !preview;
        return (
          <Box key={item.label} flexDirection="column" marginTop={title && spaced ? 1 : 0}>
            {title && <Text color={palette.muted} bold>{item.section.toUpperCase()}</Text>}
            <Box height={1} paddingX={pad} justifyContent="space-between" backgroundColor={highlight ? palette.selectedBg : palette.card}>
              <Text color={highlight ? palette.selectedFg : palette.text} bold={highlight}>{focused && !inDialog && !preview ? "❯ " : "  "}{label}</Text>
              <Text color={item.color ?? palette.secondary}>{value}</Text>
            </Box>
          </Box>
        );
      })}
      <Box flexGrow={1} />
      {preview ? (
        <Box height={1} overflow="hidden">
          <Text color={palette.selectedFg} bold wrap="truncate-end">{t("→ 进入设置", "→ Open settings")}</Text>
        </Box>
      ) : !inDialog && (
        <Box flexDirection="column" justifyContent="flex-end" height={hintLines} overflow="hidden">
          <Text color={status ? palette.amber : palette.secondary} wrap="truncate-end">{status ?? selected.hint}</Text>
          {hintLines > 1 && "entry" in selected && !selected.entry.field.hosting && (
            <Text color={palette.muted} wrap="truncate-end">{selected.entry.value === undefined ? t("默认值", "Default value") : t("自定义值", "Custom value")} · {t("保存会重启 daemon", "Saving restarts the daemon")}</Text>
          )}
        </Box>
      )}
    </Box>
  );
}

export function SettingsPanel(props: PanelProps): React.JSX.Element {
  const { columns, rows, snap, items, index, editing, busy, active } = props;
  const detected = useLanguage();
  const language = props.language ?? detected;
  const t = settingsText(language);
  const current = items[index]!;
  const time = useClock(busy, 80);
  return (
    <ControlCenter columns={columns} rows={rows} selected="settings" online={!!snap?.reachable && !snap.unauthorized}
      host={plainText(hostname())} popover={props.popover} footer={settingsFooter(props, language)}>
      {(width, height) => {
        const listHeight = height >= 17 ? height - 8 : 0;
        const context = listHeight > 0 && <SettingsList items={items} index={index} width={width} height={listHeight} inDialog language={language} />;
        if (props.confirm) return (
          <Box flexDirection="column" width={width} gap={height >= 10 ? 1 : 0}>
            {context}
            <Text bold color={palette.amber}>{t("重置令牌？", "Reset token?")}</Text>
            <Text color={palette.text}>{width < 30 ? t("设备需要重新配对。", "Devices must pair again.") : t("当前令牌将失效，所有设备都需要重新配对。", "The current token will stop working. All devices must pair again.")}</Text>
            <ActionBar width={width} active={active} actions={[
              { label: t("取消", "Cancel"), run: props.cancel }, { label: t("确认重置", "Reset token"), run: props.reset },
            ]} />
          </Box>
        );
        if (editing !== undefined && "entry" in current) {
          const { entry } = current;
          const secret = confidential(entry.field.key);
          return (
            <Box flexDirection="column" width={width} height={height} overflow="hidden">
              {context}
              <Box flexDirection="column" marginTop={listHeight > 0 ? 1 : 0}>
                <Text bold color={palette.text} wrap="truncate-end">{current.label}</Text>
                {height >= 9 && <Text color={palette.secondary} wrap="truncate-end">{current.hint}</Text>}
              </Box>
              <Box backgroundColor={palette.card} marginY={height >= 12 ? 1 : 0} paddingX={1} maxHeight={Math.max(1, height - listHeight - (listHeight ? 7 : height >= 12 ? 6 : 4))} overflow="hidden">
                <Text color={palette.brand}>❯ </Text>
                <Box flexGrow={1} minWidth={0}>
                  <TextInput value={editing} focus={active} onChange={props.change} {...(secret ? { mask: "•" } : {})}
                    placeholder={secret ? "https://…" : fieldValue({ ...entry, value: undefined }, language)} onSubmit={(raw) => props.save(entry, raw)} />
                </Box>
              </Box>
              <Text color={palette.muted} wrap="truncate-end">{t("留空可恢复默认值。", "Leave blank to restore the default.")}</Text>
              <Text color={palette.amber} wrap="truncate-end">{t("保存会重启 daemon。", "Saving restarts the daemon.")}</Text>
            </Box>
          );
        }
        return <SettingsList items={items} index={index} width={width} height={height} status={busy ? `${spinnerAt(time)} ${t("正在重启 daemon…", "Restarting daemon…")}` : undefined} />;
      }}
    </ControlCenter>
  );
}
