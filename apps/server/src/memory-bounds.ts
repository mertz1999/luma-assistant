import fs from "node:fs";
import type { RunEventEntry } from "@luma/shared";

/** Read a bounded tail, discarding an incomplete first JSONL record before UTF-8 decoding. */
export function readEventTail(filePath: string, maxBytes = 8 * 1024 * 1024, maxEvents = 1500): RunEventEntry[] {
  if (!fs.existsSync(filePath)) return [];
  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.allocUnsafe(Math.min(size, maxBytes));
    const read = fs.readSync(fd, buffer, 0, buffer.length, start);
    let tail = buffer.subarray(0, read);
    if (start > 0) {
      const newline = tail.indexOf(10);
      if (newline < 0) return [];
      tail = tail.subarray(newline + 1);
    }
    const events: RunEventEntry[] = [];
    const lines = tail.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0 && events.length < maxEvents; i--) {
      try {
        const e = JSON.parse(lines[i]);
        if (typeof e?.id === "string" && typeof e.at === "number" && typeof e.text === "string"
          && ["stdout", "stderr", "system"].includes(e.source)) events.push(e);
      } catch { /* A final partial write or malformed row must not break history. */ }
    }
    return events.reverse();
  } finally { fs.closeSync(fd); }
}

export function boundedEvents(events: RunEventEntry[], maxCount: number, maxBytes = 4 * 1024 * 1024): RunEventEntry[] {
  let bytes = 0;
  let start = events.length;
  while (start > 0 && events.length - start < maxCount) {
    const next = Buffer.byteLength(events[start - 1].text || "", "utf8") + 128;
    if (bytes + next > maxBytes) break;
    bytes += next;
    start--;
  }
  return events.slice(start);
}

/** A stalled browser must not retain an unbounded queue of streaming output. */
export function writeBoundedStream(client: {
  writableLength: number; destroyed: boolean; write(data: string): unknown; destroy(): unknown;
}, data: string, maxBytes = 1024 * 1024): boolean {
  if (client.destroyed || client.writableLength + Buffer.byteLength(data) > maxBytes) {
    client.destroy();
    return false;
  }
  client.write(data);
  return true;
}
