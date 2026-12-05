import { createContext, useContext, useEffect, useRef } from "react";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";

export type ScrollEvent = {
  direction: "up" | "down";
  lines: number;
};

export type ScrollSource = (listener: (event: ScrollEvent) => void) => () => void;

export const MouseScrollContext = createContext<ScrollSource | undefined>(undefined);

/** Subscribe to filtered terminal mouse wheel events when active. */
export function useMouseScroll(handler: (event: ScrollEvent) => void, active = true): void {
  const source = useContext(MouseScrollContext);
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => {
    if (!source || !active) return;
    return source((event) => latest.current(event));
  }, [active, source]);
}

const SGR_MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
const SGR_PREFIX_RE = /^\x1b\[<[0-9;]*$/;

function pushWheelEvent(code: number, scrolls: ScrollEvent[]): void {
  const button = code & 0b1100_0011;
  if (button === 64) scrolls.push({ direction: "up", lines: 3 });
  else if (button === 65) scrolls.push({ direction: "down", lines: 3 });
}

/**
 * Strip SGR (`\x1b[<b;x;yM/m`) and X10 (`\x1b[Mbxy`) mouse sequences from terminal input,
 * returning vertical wheel events separately. Never buffers a bare `\x1b` so Esc stays instant.
 */
export function extractMouseSequences(
  chunk: string,
  carry = "",
): { output: string; carry: string; scrolls: ScrollEvent[] } {
  const input = carry + chunk;
  const scrolls: ScrollEvent[] = [];
  let output = "";
  let index = 0;

  while (index < input.length) {
    const esc = input.indexOf("\x1b", index);
    if (esc < 0) {
      output += input.slice(index);
      break;
    }
    if (esc > index) output += input.slice(index, esc);

    // Keep bare trailing ESC immediate so pressing Esc has zero latency.
    if (esc + 1 >= input.length) {
      output += "\x1b";
      index = esc + 1;
      break;
    }

    if (input[esc + 1] === "[") {
      if (esc + 2 >= input.length) {
        return { output, carry: input.slice(esc), scrolls };
      }
      const marker = input[esc + 2];
      if (marker === "<") {
        const tail = input.slice(esc);
        const match = SGR_MOUSE_RE.exec(tail);
        if (match !== null) {
          pushWheelEvent(Number(match[1]), scrolls);
          index = esc + match[0].length;
          continue;
        }
        if (SGR_PREFIX_RE.test(tail)) {
          return { output, carry: tail, scrolls };
        }
      } else if (marker === "M") {
        if (esc + 6 > input.length) {
          return { output, carry: input.slice(esc), scrolls };
        }
        pushWheelEvent(input.charCodeAt(esc + 3) - 32, scrolls);
        index = esc + 6;
        continue;
      }
    }

    output += "\x1b";
    index = esc + 1;
  }

  return { output, carry: "", scrolls };
}

export interface StdinLike {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
  ref?: () => unknown;
  unref?: () => unknown;
  on: (event: "data", listener: (chunk: Buffer | string) => void) => unknown;
  off: (event: "data", listener: (chunk: Buffer | string) => void) => unknown;
  pause: () => unknown;
  resume?: () => unknown;
}

class FilteredStdin extends PassThrough {
  isTTY: boolean;
  private readonly source: StdinLike;

  constructor(source: StdinLike) {
    super();
    this.source = source;
    this.isTTY = source.isTTY === true;
  }

  setRawMode(mode: boolean): this {
    this.source.setRawMode?.(mode);
    return this;
  }

  ref(): this {
    this.source.ref?.();
    return this;
  }

  unref(): this {
    this.source.unref?.();
    return this;
  }
}

/**
 * Wrap a TTY stdin stream to filter out mouse escapes before Ink parses keystrokes,
 * forwarding wheel events only to subscribed scrollable views.
 */
export function createMouseScrollStdin(source: StdinLike): {
  stdin: NodeJS.ReadableStream;
  onScroll: ScrollSource;
  dispose: () => void;
} {
  const filtered = new FilteredStdin(source);
  const listeners = new Set<(event: ScrollEvent) => void>();
  const decoder = new StringDecoder("utf8");
  let carry = "";
  let disposed = false;

  const onData = (chunk: Buffer | string): void => {
    if (disposed) return;
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    if (text === "") return;
    const parsed = extractMouseSequences(text, carry);
    carry = parsed.carry;
    if (parsed.output !== "") filtered.write(parsed.output, "utf8");
    for (const event of parsed.scrolls) {
      for (const listener of [...listeners]) listener(event);
    }
  };

  source.on("data", onData);
  source.resume?.();

  const onScroll: ScrollSource = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    source.off("data", onData);
    source.pause();
    listeners.clear();
    const rest = carry + decoder.end();
    carry = "";
    if (rest !== "" && !filtered.writableEnded) filtered.write(rest, "utf8");
    if (!filtered.writableEnded) filtered.end();
  };

  return { stdin: filtered, onScroll, dispose };
}
