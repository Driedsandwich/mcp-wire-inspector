import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

export type Direction = 'out' | 'in';
export type EntryKind = 'request' | 'response' | 'notification' | 'error';
export interface WireEntry {
  seq: number;
  direction: Direction;
  at: number;
  message: JSONRPCMessage;
  kind: EntryKind;
  method?: string;
  id?: string | number;
  pairSeq?: number;
  latencyMs?: number;
  /** Set when the message exceeded `maxMessageBytes` and only a small placeholder is stored. */
  omitted?: 'size';
}
export interface RecorderOptions {
  limit?: number;
  /** Largest message stored in full, measured as the length of its indented JSON text (`JSON.stringify(m, null, 2)`, UTF-16 code units). Default 1_048_576, capped by `maxBytes`. */
  maxMessageBytes?: number;
  /** Total size of retained messages and private string IDs that differ from the stored IDs. Default 4_194_304. */
  maxBytes?: number;
  /** Runs on a detached, default-redacted message. Return the message to store. */
  redact?: (message: JSONRPCMessage) => JSONRPCMessage;
}
export interface Recorder {
  record(direction: Direction, message: JSONRPCMessage, at?: number): WireEntry;
  subscribe(listener: () => void): () => void;
  entries(): WireEntry[];
  clear(): void;
  toJSON(): WireEntry[];
}

export function classify(message: JSONRPCMessage): EntryKind {
  if ('method' in message) return 'id' in message ? 'request' : 'notification';
  return 'error' in message ? 'error' : 'response';
}

function isSecretKey(key: string): boolean {
  const normalized = key.replace(/[-_\s]/g, '').toLowerCase();
  if (normalized === 'progresstoken' || normalized === 'maxtokens') return false;
  return /authorization|token|apikey|password|cookie|secret|credential|passwd|privatekey|bearer/.test(normalized);
}

const isTokenChar = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45;
const isWordChar = (code: number): boolean => code !== 45 && isTokenChar(code);

/** Index just past the run of `[A-Za-z0-9_-]` starting at `from`. */
function tokenRunEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && isTokenChar(text.charCodeAt(end))) end++;
  return end;
}

/**
 * Linear-time equivalent of
 * /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g.
 * Each run is greedy and `.` is not a token character, so a start has one possible match, and
 * every start inside the same run ends its first run at the same index and shares the outcome.
 */
function redactJwtLike(text: string): string {
  let pos = text.indexOf('eyJ');
  if (pos === -1) return text;
  let out = '';
  let copied = 0;
  while (pos !== -1) {
    if (pos > 0 && isWordChar(text.charCodeAt(pos - 1))) {
      pos = text.indexOf('eyJ', pos + 1);
      continue;
    }
    const first = tokenRunEnd(text, pos + 3);
    let end = -1;
    if (text.charCodeAt(first) === 46) {
      const second = tokenRunEnd(text, first + 1);
      if (second > first + 1 && text.charCodeAt(second) === 46) {
        const third = tokenRunEnd(text, second + 1);
        if (third > second + 1) end = third;
      }
    }
    if (end === -1) {
      pos = text.indexOf('eyJ', first);
      continue;
    }
    out += text.slice(copied, pos) + '[REDACTED]';
    copied = end;
    pos = text.indexOf('eyJ', end);
  }
  return out + text.slice(copied);
}

function redactText(text: string): string {
  // Mask whole header values before narrower patterns to avoid leaving token fragments.
  return redactJwtLike(text
    .replace(/(\b(?:authorization|(?:set-)?cookie)[ \t]*:[ \t]*)(Bearer[ \t]+)?[^\r\n]+/gi, '$1$2[REDACTED]')
    .replace(/(\bBearer[ \t]+)[A-Za-z0-9_~+/-](?:[A-Za-z0-9._~+/-]*[A-Za-z0-9_~+/-])?=*/gi, '$1[REDACTED]'))
    .replace(/\b(?:(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{16})(?![A-Za-z0-9_-])/g, '[REDACTED]');
}

function redactSecrets(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) {
    if (value.length === 2 && typeof value[0] === 'string' && isSecretKey(value[0])) {
      return [redactText(value[0]), '[REDACTED]'];
    }
    return value.map(redactSecrets);
  }
  if (value && typeof value === 'object') {
    const header = value as Record<string, unknown>;
    const secretHeader = typeof header.name === 'string' && isSecretKey(header.name);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      isSecretKey(key) || (secretHeader && key === 'value')
        ? '[REDACTED]' : redactSecrets(item),
    ]));
  }
  return value;
}

const MAX_ID_LENGTH = 256;
const OMITTED_ERROR_TEXT = '[omitted: message larger than maxMessageBytes]';

type SizeFrame = { value: object; keys: string[] | undefined; length: number; index: number; emitted: number; depth: number };

/** Length of a quoted JSON string, stopping once it exceeds the remaining budget. */
function stringSize(value: string, cap: number): number {
  let size = value.length + 2;
  for (let i = 0; i < value.length && size <= cap; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x22 || code === 0x5c) {
      size++;
    } else if (code < 0x20) {
      size += code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 1 : 5;
    } else if (code >= 0xd800 && code <= 0xdfff) {
      const next = value.charCodeAt(i + 1);
      if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) i++;
      else size += 5;
    }
  }
  return size;
}

/** Size of a leaf in JSON text, or undefined when JSON.stringify would skip it. */
function leafSize(value: unknown, cap: number): number | undefined {
  switch (typeof value) {
    case 'string': return stringSize(value, cap);
    case 'number': return Number.isFinite(value) ? String(value).length : 4;
    case 'boolean': return value ? 4 : 5;
    case 'bigint': return String(value).length;
    case 'object': return value === null ? 4 : undefined;
    default: return undefined;
  }
}

/**
 * Walks a JSON-like value once, without serializing it, and stops as soon as the running total exceeds `cap`.
 * Counts the length of the indented text, `JSON.stringify(value, null, 2)`: a non-empty container adds a line break and
 * two spaces per depth level before each member and before its closing bracket; an object key costs `"key": `.
 * A value that reaches itself returns `cap + 1`.
 */
function measureSize(root: unknown, cap: number): number {
  const rootLeaf = leafSize(root, cap);
  if (rootLeaf !== undefined) return rootLeaf;
  if (typeof root !== 'object') return 0;
  const stack: SizeFrame[] = [];
  const open = new Set<object>();
  let total = 0;
  const enter = (value: object): void => {
    const isArray = Array.isArray(value);
    const keys = isArray ? undefined : Object.keys(value);
    stack.push({ value, keys, length: isArray ? value.length : keys!.length, index: 0, emitted: 0, depth: stack.length });
    open.add(value);
    total += 2; // The brackets; an empty container stays `[]` or `{}`.
  };
  enter(root as object);
  while (stack.length > 0 && total <= cap) {
    const frame = stack[stack.length - 1]!;
    if (frame.index >= frame.length) {
      open.delete(frame.value);
      stack.pop();
      continue;
    }
    let item: unknown;
    let key: string | undefined;
    if (frame.keys) {
      key = frame.keys[frame.index++]!;
      item = (frame.value as Record<string, unknown>)[key];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
    } else {
      item = (frame.value as unknown[])[frame.index++];
    }
    // Line break and indent before the member, a comma after the previous one, and on the first member the
    // line break and indent before the closing bracket.
    total += 1 + 2 * (frame.depth + 1);
    if (frame.emitted++ > 0) total += 1;
    else total += 1 + 2 * frame.depth;
    if (key !== undefined) {
      total += 2; // Colon and space after the key.
      total += stringSize(key, cap - total);
    }
    if (total > cap) break;
    if (typeof item === 'object' && item !== null) {
      if (open.has(item)) return cap + 1;
      enter(item);
    } else {
      total += leafSize(item, cap - total) ?? 4;
    }
  }
  return total;
}

const isPairableId = (id: unknown): id is string | number =>
  typeof id === 'number' || typeof id === 'string';

/** Small stand-in for a message above the size limit; built from top-level fields only. */
function placeholderFor(message: JSONRPCMessage, kind: EntryKind): JSONRPCMessage {
  const source = message as unknown as Record<string, unknown>;
  const placeholder: Record<string, unknown> = { jsonrpc: '2.0' };
  if (isPairableId(source.id) && (typeof source.id === 'number' || source.id.length <= MAX_ID_LENGTH)) {
    placeholder.id = source.id;
  }
  if (kind === 'request' || kind === 'notification') {
    if (typeof source.method === 'string' && source.method.length <= MAX_ID_LENGTH) placeholder.method = source.method;
  } else if (kind === 'response') {
    placeholder.result = {};
  } else {
    const error = source.error;
    const code = typeof error === 'object' && error !== null ? (error as Record<string, unknown>).code : undefined;
    placeholder.error = { code: Number.isSafeInteger(code) ? code : 0, message: OMITTED_ERROR_TEXT };
  }
  return placeholder as unknown as JSONRPCMessage;
}

/** Records JSON-RPC messages; snapshots and custom hooks never receive live traffic. */
export function createRecorder(options: RecorderOptions = {}): Recorder {
  const limit = options.limit ?? 500;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('limit must be a positive safe integer');
  const maxBytes = options.maxBytes ?? 4_194_304;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('maxBytes must be a positive safe integer');
  const maxMessageBytes = options.maxMessageBytes ?? Math.min(1_048_576, maxBytes);
  if (!Number.isSafeInteger(maxMessageBytes) || maxMessageBytes < 1) {
    throw new RangeError('maxMessageBytes must be a positive safe integer');
  }
  if (maxBytes < maxMessageBytes) throw new RangeError('maxBytes must not be smaller than maxMessageBytes');
  const buffer: (WireEntry | undefined)[] = new Array(limit);
  let head = 0;
  let size = 0;
  let totalBytes = 0;
  let sequence = 0;
  const listeners = new Set<() => void>();
  // Raw IDs are private and retained only while their entries are reachable.
  const pairingIds = new WeakMap<WireEntry, string | number>();
  const retainedBytes = new WeakMap<WireEntry, number>();
  const retained = (): WireEntry[] => Array.from({ length: size }, (_, i) => buffer[(head + i) % limit]!);
  const evictOldest = (): void => {
    const oldest = buffer[head]!;
    totalBytes -= retainedBytes.get(oldest) ?? 0;
    buffer[head] = undefined;
    head = (head + 1) % limit;
    size--;
  };
  const notify = () => {
    for (const listener of [...listeners]) {
      // Observer failures must not interfere with the transport or other listeners.
      try { listener(); } catch { /* Ignore observer failures. */ }
    }
  };
  const entries = () => structuredClone(retained());
  return {
    record(direction, message, at = Date.now()) {
      const kind = classify(message);
      // Bound the work on large or cyclic messages before copying and redacting.
      const omitted = measureSize(message, maxMessageBytes) > maxMessageBytes;
      const copy = omitted ? placeholderFor(message, kind) : structuredClone(message);
      const rawId = 'id' in copy ? copy.id : undefined;
      const pairingId = isPairableId(rawId) ? rawId : undefined;
      let snapshot = redactSecrets(copy) as JSONRPCMessage;
      if (options.redact) snapshot = structuredClone(options.redact(snapshot));
      const id = 'id' in snapshot ? snapshot.id : undefined;
      const method = 'method' in snapshot ? snapshot.method : undefined;
      const entry: WireEntry = { seq: ++sequence, direction, at, message: snapshot, kind };
      if (id !== undefined) entry.id = id;
      if (method !== undefined) entry.method = method;
      if (omitted) entry.omitted = 'size';
      if (pairingId !== undefined) pairingIds.set(entry, pairingId);
      if ((kind === 'response' || kind === 'error') && pairingId !== undefined) {
        const request = retained().reverse().find(candidate => candidate.kind === 'request'
          && candidate.direction !== direction && pairingIds.get(candidate) === pairingId && candidate.pairSeq === undefined);
        if (request) {
          entry.method = request.method;
          entry.pairSeq = request.seq;
          entry.latencyMs = Math.max(0, at - request.at);
          request.pairSeq = entry.seq;
          request.latencyMs = entry.latencyMs;
        }
      }
      if (size === limit) evictOldest();
      buffer[(head + size) % limit] = entry;
      size++;
      let entryBytes = measureSize(snapshot, maxBytes);
      if (typeof pairingId === 'string' && pairingId !== id) {
        entryBytes += stringSize(pairingId, maxBytes - entryBytes);
      }
      retainedBytes.set(entry, entryBytes);
      totalBytes += entryBytes;
      // Keep at least the newest entry even when it alone exceeds the retention budget.
      while (totalBytes > maxBytes && size > 1) evictOldest();
      const result = structuredClone(entry);
      notify();
      return result;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    entries,
    toJSON: entries,
    clear() {
      buffer.fill(undefined);
      head = 0;
      size = 0;
      totalBytes = 0;
      notify();
    },
  };
}
