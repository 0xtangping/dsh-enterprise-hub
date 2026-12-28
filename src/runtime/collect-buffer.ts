/** Bounded non-consuming subprocess output collector adapted from dsh-worlds (MIT). */
export class CollectBuffer {
  public readonly maxBytes: number;
  public readonly spillCap?: number;
  public total = 0;
  public tail = Buffer.alloc(0);
  public spillPath?: string;

  public constructor(options: { maxBytes: number; spill?: { maxBytes: number } }) {
    this.maxBytes = options.maxBytes;
    this.spillCap = options.spill?.maxBytes;
  }

  public push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.total += chunk.length;
    this.tail = this.tail.length === 0 ? chunk : Buffer.concat([this.tail, chunk]);
    if (this.tail.length > this.maxBytes) this.tail = this.tail.subarray(this.tail.length - this.maxBytes);
  }

  public readFrom(fromByte: number): any {
    const windowStart = this.total - this.tail.length;
    const lossy = fromByte < windowStart;
    const offset = lossy ? 0 : Math.min(fromByte - windowStart, this.tail.length);
    return {
      text: this.tail.subarray(offset).toString('utf8'),
      nextOffset: this.total,
      lossy,
      ...(this.spillPath ? { spillPath: this.spillPath } : {})
    };
  }

}
