import { TextDecoder } from "node:util";

const utf8 = new TextDecoder("utf-8", { fatal: true });
const gb18030 = new TextDecoder("gb18030");

export function decodeLogLine(bytes) {
  try {
    return utf8.decode(bytes);
  } catch {
    return gb18030.decode(bytes);
  }
}

export function splitLogLines(bytes) {
  const lines = [];
  let start = 0;
  let newline;
  while ((newline = bytes.indexOf(0x0a, start)) !== -1) {
    const end = newline > start && bytes[newline - 1] === 0x0d ? newline - 1 : newline;
    lines.push(bytes.subarray(start, end));
    start = newline + 1;
  }
  return { lines, tail: bytes.subarray(start) };
}
