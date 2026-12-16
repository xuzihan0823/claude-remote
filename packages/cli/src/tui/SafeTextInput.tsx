import React, { useEffect, useRef, useState } from "react";
import { Text, useInput } from "ink";
import { PALETTE } from "./palette.js";

export interface SafeTextInputProps {
  value: string;
  onChange: (next: string) => void;
  onSubmit?: (submitted: string) => void;
  placeholder?: string;
  mask?: string;
  focus?: boolean;
}

/**
 * 终端安全单行输入组件：
 * 1. 按 Unicode 码点（Array.from）移动与删除，绝不切碎中文或 Emoji 代理对；
 * 2. 严格拦截 Esc / Tab / 上下方向键 / PgUp / PgDn / Ctrl+* / Meta+*，防止快捷键漏字进输入框；
 * 3. 用同步 ref 保存最新值，连续快速输入紧跟回车也不会丢最后一个字符。
 */
export function SafeTextInput({
  value,
  onChange,
  onSubmit,
  placeholder = "",
  mask,
  focus = true,
}: SafeTextInputProps): React.JSX.Element {
  const latestRef = useRef(value);
  latestRef.current = value;

  const codepoints = Array.from(value);
  const [cursor, setCursor] = useState(codepoints.length);
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;

  useEffect(() => {
    const len = Array.from(value).length;
    setCursor((prev) => (prev > len ? len : prev));
  }, [value]);

  // 外部重置为空串或整段替换时把光标放到末尾
  const prevLenRef = useRef(codepoints.length);
  useEffect(() => {
    const len = Array.from(value).length;
    if (prevLenRef.current === 0 && len > 0) {
      setCursor(len);
    }
    prevLenRef.current = len;
  }, [value]);

  useInput(
    (input, key) => {
      if (
        key.escape ||
        key.upArrow ||
        key.downArrow ||
        key.pageUp ||
        key.pageDown ||
        key.tab ||
        key.meta
      ) {
        return;
      }

      if (key.return) {
        onSubmit?.(latestRef.current);
        return;
      }

      const chars = Array.from(latestRef.current);
      const pos = Math.max(0, Math.min(chars.length, cursorRef.current));

      if (key.ctrl) {
        if (input === "a") {
          cursorRef.current = 0;
          setCursor(0);
        } else if (input === "w") {
          let i = pos;
          while (i > 0 && chars[i - 1] === " ") i -= 1;
          while (i > 0 && chars[i - 1] !== " ") i -= 1;
          const next = [...chars.slice(0, i), ...chars.slice(pos)].join("");
          latestRef.current = next;
          cursorRef.current = i;
          setCursor(i);
          onChange(next);
        }
        return;
      }

      if (key.leftArrow) {
        const nextPos = Math.max(0, pos - 1);
        cursorRef.current = nextPos;
        setCursor(nextPos);
        return;
      }

      if (key.rightArrow) {
        const nextPos = Math.min(chars.length, pos + 1);
        cursorRef.current = nextPos;
        setCursor(nextPos);
        return;
      }

      if (key.backspace || key.delete) {
        if (pos === 0) return;
        const next = [...chars.slice(0, pos - 1), ...chars.slice(pos)].join("");
        latestRef.current = next;
        cursorRef.current = pos - 1;
        setCursor(pos - 1);
        onChange(next);
        return;
      }

      if (!input) return;
      const cleaned = input.replace(/[\r\n\x00-\x1f\x7f]+/g, " ");
      if (!cleaned) return;
      const inserted = Array.from(cleaned);
      const next = [...chars.slice(0, pos), ...inserted, ...chars.slice(pos)].join("");
      const nextPos = pos + inserted.length;
      latestRef.current = next;
      cursorRef.current = nextPos;
      setCursor(nextPos);
      onChange(next);
    },
    { isActive: focus },
  );

  const displayChars = mask ? Array.from({ length: codepoints.length }, () => mask) : codepoints;
  const clamped = Math.max(0, Math.min(displayChars.length, cursor));

  if (displayChars.length === 0) {
    if (!focus) {
      return <Text color={PALETTE.subtext}>{placeholder}</Text>;
    }
    const phChars = Array.from(placeholder);
    const first = phChars[0] ?? " ";
    const rest = phChars.slice(1).join("");
    return (
      <Text>
        <Text inverse>{first}</Text>
        {rest ? <Text color={PALETTE.subtext}>{rest}</Text> : null}
      </Text>
    );
  }

  if (!focus) {
    return <Text color={PALETTE.text}>{displayChars.join("")}</Text>;
  }

  const before = displayChars.slice(0, clamped).join("");
  const at = displayChars[clamped] ?? " ";
  const after = clamped < displayChars.length ? displayChars.slice(clamped + 1).join("") : "";

  return (
    <Text>
      {before ? <Text color={PALETTE.text}>{before}</Text> : null}
      <Text inverse>{at}</Text>
      {after ? <Text color={PALETTE.text}>{after}</Text> : null}
    </Text>
  );
}

export default SafeTextInput;
