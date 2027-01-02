export const MAX_LINE_CHARS = 4096;

type LineHandler = (text: string, truncated: boolean, overflowBytes: number) => void;

const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;

export class LineSplitter {
  private readonly decoder = new TextDecoder();
  private line = '';
  private truncated = false;
  private overflowBytes = 0;
  private skipLeadingLf = false;

  constructor(private readonly onLine: LineHandler, private readonly maxChars: number = MAX_LINE_CHARS) {}

  push(chunk: Uint8Array<ArrayBuffer>): void {
    this.feed(this.decoder.decode(chunk, { stream: true }));
  }

  end(): void {
    this.feed(this.decoder.decode());
    if (this.line.length > 0) this.emitLine();
    this.skipLeadingLf = false;
  }

  private feed(text: string): void {
    if (text.length === 0) return;
    let segmentStart = 0;
    if (this.skipLeadingLf) {
      this.skipLeadingLf = false;
      if (text.charCodeAt(0) === 10) segmentStart = 1;
    }
    for (let i = segmentStart; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code !== 10 && code !== 13) continue;
      this.append(text, segmentStart, i);
      this.emitLine();
      if (code === 13) {
        if (i + 1 === text.length) this.skipLeadingLf = true;
        else if (text.charCodeAt(i + 1) === 10) i++;
      }
      segmentStart = i + 1;
    }
    this.append(text, segmentStart, text.length);
  }

  private append(text: string, from: number, to: number): void {
    if (from >= to) return;
    const room = this.maxChars - this.line.length;
    if (room < to - from) {
      this.truncated = true;
      this.overflowBytes += Buffer.byteLength(text.slice(from + Math.max(room, 0), to));
    }
    if (room > 0) this.line += text.slice(from, from + Math.min(room, to - from));
  }

  private emitLine(): void {
    let text = this.line;
    const truncated = this.truncated;
    const overflowBytes = this.overflowBytes;
    this.line = '';
    this.truncated = false;
    this.overflowBytes = 0;
    if (truncated) {
      const last = text.charCodeAt(text.length - 1);
      if (last >= HIGH_SURROGATE_MIN && last <= HIGH_SURROGATE_MAX) text = text.slice(0, -1);
    }
    this.onLine(text, truncated, overflowBytes);
  }
}
