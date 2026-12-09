// Minimal synchronous in-memory filesystem used by the deterministic simulator
// to model the node's persistent disk. Append-only files are stored as chunk
// arrays so append stays O(1); `readFile` joins them.

export class MemFS {
  constructor() {
    this.files = new Map(); // path -> { chunks: string[], size: number }
    this.writes = 0;
    this.appends = 0;
  }

  exists(path) {
    return this.files.has(path);
  }

  writeFile(path, content) {
    const text = String(content);
    this.files.set(path, { chunks: [text], size: Buffer.byteLength(text) });
    this.writes += 1;
    return { path, bytes: this.files.get(path).size };
  }

  appendFile(path, content) {
    const text = String(content);
    let file = this.files.get(path);
    if (!file) {
      file = { chunks: [], size: 0 };
      this.files.set(path, file);
    }
    file.chunks.push(text);
    file.size += Buffer.byteLength(text);
    this.appends += 1;
    return { path, bytes: file.size };
  }

  readFile(path) {
    const file = this.files.get(path);
    if (!file) {
      const error = new Error(`ENOENT: no such file: ${path}`);
      error.code = 'ENOENT';
      throw error;
    }
    return file.chunks.join('');
  }

  readJson(path, fallback = null) {
    if (!this.exists(path)) return fallback;
    return JSON.parse(this.readFile(path));
  }

  list() {
    return [...this.files.keys()].sort();
  }

  totalBytes() {
    let total = 0;
    for (const file of this.files.values()) total += file.size;
    return total;
  }
}

export const PATHS = {
  auditLog: 'var/log/audit/timeline.jsonl',
  clockWatermark: 'var/lib/clock/watermark.json',
  leases: 'var/lib/coordinator/leases.json',
  retry: 'var/lib/coordinator/retry.json',
  tls: 'var/lib/tls/sessions.json',
  nodeState: 'var/lib/node/state.json',
  legacyAudit: 'var/log/audit-legacy/timeline.jsonl',
  legacyState: 'var/lib-legacy/state.json',
};
