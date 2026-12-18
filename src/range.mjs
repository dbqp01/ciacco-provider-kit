import { Transform } from "node:stream";

export function parseContentRange(value) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(String(value || "").trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    total <= end
  ) {
    return null;
  }
  return { start, end, total };
}

export function parseRangeHeader(value) {
  if (value === undefined) return null;
  const raw = String(value).trim();
  if (!raw || raw.includes(",")) {
    const error = new Error("Rango no admitido");
    error.statusCode = 416;
    throw error;
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(raw);
  if (!match || (!match[1] && !match[2])) {
    const error = new Error("Rango no válido");
    error.statusCode = 416;
    throw error;
  }
  if (!match[1]) {
    const length = Number(match[2]);
    if (!Number.isSafeInteger(length) || length <= 0) {
      const error = new Error("Rango sufijo no válido");
      error.statusCode = 416;
      throw error;
    }
    return { kind: "suffix", length };
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : null;
  if (
    !Number.isSafeInteger(start) ||
    (end !== null && (!Number.isSafeInteger(end) || end < start))
  ) {
    const error = new Error("Rango no válido");
    error.statusCode = 416;
    throw error;
  }
  return { kind: "bounded", start, end };
}

export class SkipTransform extends Transform {
  constructor(skip) {
    super();
    this.skip = skip;
  }

  _transform(chunk, _encoding, callback) {
    if (this.skip > 0) {
      if (chunk.length <= this.skip) {
        this.skip -= chunk.length;
        callback();
        return;
      }
      chunk = chunk.subarray(this.skip);
      this.skip = 0;
    }
    this.push(chunk);
    callback();
  }
}

export class SliceTransform extends Transform {
  constructor(skip, take) {
    super();
    this.skip = skip;
    this.take = take;
  }

  _transform(chunk, _encoding, callback) {
    if (this.skip > 0) {
      if (chunk.length <= this.skip) {
        this.skip -= chunk.length;
        callback();
        return;
      }
      chunk = chunk.subarray(this.skip);
      this.skip = 0;
    }
    if (this.take > 0 && chunk.length > 0) {
      const output = chunk.subarray(0, Math.min(this.take, chunk.length));
      this.take -= output.length;
      this.push(output);
    }
    callback();
  }
}
