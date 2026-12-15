import { hostname } from "node:os";

import { Box, Text } from "ink";
import TextInput from "ink-text-input";
import type { ReactNode } from "react";

import { displayWidth, fit } from "../format.js";
import { ActionBar } from "./ActionBar.js";
import { ControlCenter, palette } from "./ControlCenter.js";
import type { ConfigKey, ConfigValue, DaemonSnapshot } from "./deps.js";
import { plainText, spinnerAt, useClock } from "./ui.js";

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

type Setting = {
  section: string;
  label: string;
  hint: string;
  value: string;
  color?: string;
} & ({ entry: ConfigValue } | { action: "embedded" | "tailscale" | "relay" | "token" });

function confidential(key: ConfigKey): boolean {
  return key === "BARK_URL" || key === "NTFY_URL";
}

function fieldValue({ field, value }: ConfigValue): string {
  if (confidential(field.key)) return value ? "Configured" : "Off";
  if (field.hosting) return (value ?? field.fallback) === "on" ? "On" : "Off";
  if (field.key === "CLAUDE_BIN" && !value) return "Auto (PATH)";
  return plainText(value ?? field.fallback) + (field.seconds ? " s" : "");
}

function relaySummary(snap: DaemonSnapshot | undefined): Pick<Setting, "value" | "color"> {
  if (!snap) return { value: "Checking…" };
  if (snap.relayConfigError) return { value: "Invalid config", color: palette.amber };
  const file = snap.relayFile;
  const nodes = snap.reachable && !snap.unauthorized ? snap.connect?.relays : undefined;
  const active = nodes?.filter((node) => node.state !== "disabled") ?? [];
  if (!active.length) {
    if (file?.enabled) return { value: nodes ? "Pending reload" : "Configured", color: palette.amber };
    return { value: file?.configured || nodes?.length ? "Disabled" : "Not configured" };
  }
  const connected = active.filter((node) => node.state === "connected").length;
  const count = `${connected}/${active.length} connected`;
  const failure = active.find((node) => node.state === "error");
  if (failure) {
    const reason = failure.error === "auth" ? "Invalid relay key" : "Connection error";
    return { value: `${reason} · ${count}`, color: palette.amber };
  }
  const pending = file && (!file.enabled || file.relays.length !== active.length ||
    file.relays.some((item) => !active.some((node) => node.base === item.base)));
  if (pending) return { value: `Pending reload · ${count}`, color: palette.amber };
  if (connected < active.length) return { value: `Connecting · ${count}`, color: palette.amber };
  return { value: count, color: palette.green };
}

export function settingsItems(values: ConfigValue[], snap: DaemonSnapshot | undefined, embedded: boolean): Setting[] {
  const items: Setting[] = [];
  const section = "Connections";
  if (embedded) {
    const node = snap?.embedded;
    const value = node?.helperMissing ? "Unavailable" : node?.base ? "Ready" : node?.enabled ? "Enabled" : node ? "Off" : "Unknown";
    items.push({ section, action: "embedded", label: "Embedded Tailscale", value,
      hint: node?.helperMissing ? "Helper missing. Use the system client instead." : "Manage the built-in node and pair your phone.",
      color: node?.base ? palette.green : node?.helperMissing ? palette.amber : palette.secondary });
  }
  items.push({ section, action: "tailscale", label: embedded ? "System Tailscale" : "Tailscale", value: "Set up ›",
    hint: "Check the local Tailscale client and set up direct access." });
  items.push({ section, action: "relay", label: "Relay nodes", ...relaySummary(snap),
    hint: "Add, check, enable or remove your relay servers." });
  const byKey = new Map(values.map((value) => [value.field.key, value]));
  for (const key of Object.keys(fields) as ConfigKey[]) {
    const entry = byKey.get(key);
    if (!entry) continue;
    const [group, label, hint] = fields[key];
    const value = fieldValue(entry);
    items.push({ section: group, entry, label, hint, value,
      color: value === "On" || value === "Configured" ? palette.green : entry.value === undefined ? palette.muted : palette.text });
  }
  items.push({ section: "Security", action: "token", label: "Reset token", value: "Review ›", color: palette.amber,
    hint: "Revoke the current token and pair your devices again." });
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
};

function settingsFooter({ columns, confirm, editing, items, index, busy, popover }: PanelProps): string {
  const current = items[index]!;
  const entry = "entry" in current ? current.entry : undefined;
  if (popover) return "Esc Back";
  if (busy) return "Restarting daemon…";
  if (confirm) return columns < 48 ? "←→ Enter Esc" : "←→ Choose    Enter Confirm    Esc Cancel";
  if (editing !== undefined) return columns < 32 ? "Enter Save  Esc" : "Enter Save    Esc Cancel";
  const action = !entry ? "Open" : entry.field.hosting ? "Toggle" : "Edit";
  const reset = entry?.value !== undefined && !entry.field.hosting;
  if (columns < 36) return `↑↓ Enter ${action} Esc`;
  if (columns < 80) return `↑↓  Enter ${action}  ${reset ? "r Reset  " : ""}Esc Back`;
  return `↑↓ Navigate    Enter ${action}    ${reset ? "r Reset    " : ""}Esc Back    / Commands    ? Help`;
}

function SettingsList({ items, index, width, height, status, inDialog }: Pick<PanelProps, "items" | "index"> & {
  width: number; height: number; status?: string | undefined; inDialog?: boolean;
}): React.JSX.Element {
  const selected = items[index]!;
  const sections = new Set(items.map((item) => item.section)).size;
  const full = items.length + sections;
  const headings = height >= full + (inDialog ? 1 : 2);
  const hintLines = inDialog ? 0 : height >= 10 && height !== full + 2 ? 2 : 1;
  const capacity = Math.max(1, height - 1 - hintLines);
  const spaced = capacity >= full + sections;
  const start = headings ? 0 : Math.min(Math.max(0, index - Math.floor(capacity / 2)), Math.max(0, items.length - capacity));
  const visible = headings ? items : items.slice(start, start + capacity);
  const subtitle = capacity > full + sections && width >= 40;
  const short = visible.length < items.length;
  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <Box justifyContent="space-between" height={1}>
        <Text bold color={palette.text}>Settings</Text>
        {!headings && <Text color={palette.muted}>{fit(`${selected.section}${short ? `  ${index + 1}/${items.length}` : ""}`, width - 10, false)}</Text>}
      </Box>
      {subtitle && <Text color={palette.muted}>Manage connections and local preferences</Text>}
      {visible.map((item, offset) => {
        const focused = item === selected;
        const title = headings && items[offset - 1]?.section !== item.section;
        const pad = width >= 40 ? 1 : 0;
        const label = fit(item.label, width - 2 * pad - 3, false);
        const value = fit(item.value, width - 2 * pad - 3 - displayWidth(label), false);
        return (
          <Box key={item.label} flexDirection="column" marginTop={title && spaced ? 1 : 0}>
            {title && <Text color={palette.muted} bold>{item.section.toUpperCase()}</Text>}
            <Box height={1} paddingX={pad} justifyContent="space-between" backgroundColor={focused ? palette.selectedBg : palette.card}>
              <Text color={focused ? palette.selectedFg : palette.text} bold={focused}>{focused && !inDialog ? "❯ " : "  "}{label}</Text>
              <Text color={item.color ?? palette.secondary}>{value}</Text>
            </Box>
          </Box>
        );
      })}
      <Box flexGrow={1} />
      {!inDialog && <Box flexDirection="column" justifyContent="flex-end" height={hintLines} overflow="hidden">
        <Text color={status ? palette.amber : palette.secondary} wrap="truncate-end">{status ?? selected.hint}</Text>
        {hintLines > 1 && "entry" in selected && !selected.entry.field.hosting && (
          <Text color={palette.muted} wrap="truncate-end">{selected.entry.value === undefined ? "Default value" : "Custom value"} · Saving restarts the daemon</Text>
        )}
      </Box>}
    </Box>
  );
}

export function SettingsPanel(props: PanelProps): React.JSX.Element {
  const { columns, rows, snap, items, index, editing, busy, active } = props;
  const current = items[index]!;
  const time = useClock(busy, 80);
  return (
    <ControlCenter columns={columns} rows={rows} selected="settings" online={!!snap?.reachable && !snap.unauthorized}
      host={plainText(hostname())} popover={props.popover} footer={settingsFooter(props)}>
      {(width, height) => {
        const listHeight = height >= 17 ? height - 8 : 0;
        const context = listHeight > 0 && <SettingsList items={items} index={index} width={width} height={listHeight} inDialog />;
        if (props.confirm) return (
          <Box flexDirection="column" width={width} gap={height >= 10 ? 1 : 0}>
            {context}
            <Text bold color={palette.amber}>Reset token?</Text>
            <Text color={palette.text}>{width < 30 ? "Devices must pair again." : "The current token will stop working. All devices must pair again."}</Text>
            <ActionBar width={width} active={active} actions={[
              { label: "Cancel", run: props.cancel }, { label: "Reset token", run: props.reset },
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
                    placeholder={secret ? "https://…" : fieldValue({ ...entry, value: undefined })} onSubmit={(raw) => props.save(entry, raw)} />
                </Box>
              </Box>
              <Text color={palette.muted} wrap="truncate-end">Leave blank to restore the default.</Text>
              <Text color={palette.amber} wrap="truncate-end">Saving restarts the daemon.</Text>
            </Box>
          );
        }
        return <SettingsList items={items} index={index} width={width} height={height} status={busy ? `${spinnerAt(time)} Restarting daemon…` : undefined} />;
      }}
    </ControlCenter>
  );
}
