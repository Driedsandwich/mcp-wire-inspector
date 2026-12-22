import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { instrumentTransport } from '../src/instrument.js';
import { createRecorder } from '../src/recorder.js';
import type { Direction, Recorder, RecorderOptions, WireEntry } from '../src/recorder.js';

// Test-side view of the new entry field (the spec adds `omitted: 'size'`).
type Entry = WireEntry & { omitted?: 'size' };
type Msg = Record<string, any>;

afterEach(() => { vi.restoreAllMocks(); });

// Size is the length of the indented display text (the panel shows JSON.stringify(message, null, 2)).
const lenOf = (value: unknown): number => JSON.stringify(value, null, 2).length;
const put = (recorder: Recorder, direction: Direction, message: unknown, at?: number): Entry =>
  recorder.record(direction, message as JSONRPCMessage, at) as Entry;
const all = (recorder: Recorder): Entry[] => recorder.entries() as Entry[];

/** A recorder whose byte budget is comfortably larger than one message. */
const rec = (maxMessageBytes = 1000, extra: RecorderOptions = {}): Recorder =>
  createRecorder({ maxMessageBytes, maxBytes: maxMessageBytes * 10, ...extra });

/** Builds a message from a payload string; used to land exactly on a target JSON length. */
type Make = (payload: string) => Msg;
const shapes: Record<'request' | 'notification' | 'response' | 'error', Make> = {
  request: (s) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { text: s } }),
  notification: (s) => ({ jsonrpc: '2.0', method: 'notifications/message', params: { text: s } }),
  response: (s) => ({ jsonrpc: '2.0', id: 1, result: { text: s } }),
  error: (s) => ({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Failed', data: { text: s } } }),
};
const kinds = ['request', 'notification', 'response', 'error'] as const;

/** A message whose compact JSON length is exactly `total` (payload is printable ASCII). */
function sized(make: Make, total: number): Msg {
  const base = lenOf(make(''));
  if (total < base) throw new Error(`target ${total} is smaller than the envelope ${base}`);
  const message = make('a'.repeat(total - base));
  if (lenOf(message) !== total) throw new Error('sized() miscounted');
  return message;
}

const placeholderMessage = 'PAYLOAD_MARK_' + 'b'.repeat(4000);
const PLACEHOLDER_ERROR_TEXT = '[omitted: message larger than maxMessageBytes]';

// ---------------------------------------------------------------------------
// Reference copy of the current default string redaction (src/recorder.ts redactText).
// ---------------------------------------------------------------------------
function refRedact(text: string): string {
  return text
    .replace(/(\b(?:authorization|(?:set-)?cookie)[ \t]*:[ \t]*)(Bearer[ \t]+)?[^\r\n]+/gi, '$1$2[REDACTED]')
    .replace(/(\bBearer[ \t]+)[A-Za-z0-9_~+/-](?:[A-Za-z0-9._~+/-]*[A-Za-z0-9_~+/-])?=*/gi, '$1[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g, '[REDACTED]')
    .replace(/\b(?:(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{16})(?![A-Za-z0-9_-])/g, '[REDACTED]');
}

// ---------------------------------------------------------------------------
// Seeded generator so every run sees the same inputs.
// ---------------------------------------------------------------------------
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (rand: () => number, lo: number, hi: number): number => lo + Math.floor(rand() * (hi - lo + 1));
const pick = <T>(rand: () => number, items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;

/** Letters that cannot spell any default redaction keyword or secret-looking key. */
const SAFE_CHARS = 'abcxyz0123 ,.;_';
const SAFE_KEYS = ['a', 'b', 'c', 'd', 'k1', 'k2', 'k3'] as const;
function safeString(rand: () => number, maxLength: number): string {
  let out = '';
  for (let n = int(rand, 0, maxLength); n > 0; n--) out += SAFE_CHARS[int(rand, 0, SAFE_CHARS.length - 1)];
  return out;
}
const NUMBERS = [0, -0, 1, -7, 42, 2 ** 40, 1.5, -0.25, 1e21, 1.5e-9, 123456.789, 1e-7];
function genJson(rand: () => number, depth: number): unknown {
  const choice = int(rand, 0, depth > 0 ? 6 : 4);
  if (choice === 0) return safeString(rand, 30);
  if (choice === 1) return pick(rand, NUMBERS);
  if (choice === 2) return rand() < 0.5;
  if (choice === 3) return null;
  if (choice === 4) return safeString(rand, 10);
  if (choice === 5) return Array.from({ length: int(rand, 0, 4) }, () => genJson(rand, depth - 1));
  const out: Record<string, unknown> = {};
  for (let n = int(rand, 0, 4); n > 0; n--) out[pick(rand, SAFE_KEYS)] = genJson(rand, depth - 1);
  return out;
}

// ---------------------------------------------------------------------------
// 1. Options
// ---------------------------------------------------------------------------
describe('recorder options for size limits', () => {
  it('unit: default maxMessageBytes is 1_048_576 (exactly that size stays whole)', () => {
    const recorder = createRecorder();
    const message = sized(shapes.response, 1_048_576);
    const entry = put(recorder, 'in', message);
    expect(entry.omitted).toBeUndefined();
    expect(entry.message).toEqual(message);
  });

  it('unit: default maxMessageBytes is 1_048_576 (one more is not stored whole)', () => {
    const recorder = createRecorder();
    const entry = put(recorder, 'in', sized(shapes.response, 1_048_577));
    expect(entry.omitted).toBe('size');
    expect(entry.message).toStrictEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  it('unit: default maxBytes is 4_194_304 (four messages of 1_048_576 stay retained)', () => {
    const recorder = createRecorder();
    for (let i = 0; i < 4; i++) put(recorder, 'out', sized(shapes.notification, 1_048_576));
    expect(all(recorder).map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
  });

  it('unit: default maxBytes is 4_194_304 (a fifth message evicts the oldest)', () => {
    const recorder = createRecorder();
    for (let i = 0; i < 5; i++) put(recorder, 'out', sized(shapes.notification, 1_048_576));
    expect(all(recorder).map((entry) => entry.seq)).toEqual([2, 3, 4, 5]);
  });

  it('unit: rejects invalid maxMessageBytes with RangeError', () => {
    for (const bad of [0, -1, 1.5, NaN, Infinity, -Infinity, 2 ** 53, '10' as unknown as number]) {
      expect(() => createRecorder({ maxMessageBytes: bad }), String(bad)).toThrow(RangeError);
    }
  });

  it('unit: rejects invalid maxBytes with RangeError', () => {
    for (const bad of [0, -1, 1.5, NaN, Infinity, -Infinity, 2 ** 53, '10' as unknown as number]) {
      expect(() => createRecorder({ maxMessageBytes: 1, maxBytes: bad }), String(bad)).toThrow(RangeError);
    }
  });

  it('unit: rejects maxBytes smaller than maxMessageBytes with RangeError', () => {
    expect(() => createRecorder({ maxMessageBytes: 100, maxBytes: 99 })).toThrow(RangeError);
  });

  it('unit: accepts maxBytes equal to maxMessageBytes', () => {
    expect(() => createRecorder({ maxMessageBytes: 100, maxBytes: 100 })).not.toThrow();
  });

  it('unit: smallest legal budgets keep exactly the newest entry', () => {
    const recorder = createRecorder({ maxMessageBytes: 1, maxBytes: 1 });
    for (let i = 0; i < 3; i++) put(recorder, 'out', shapes.request('hello'));
    const entries = all(recorder);
    expect(entries.map((entry) => entry.seq)).toEqual([3]);
    expect(entries[0]?.omitted).toBe('size');
  });
});

// ---------------------------------------------------------------------------
// 2. Size measure at the boundary
// ---------------------------------------------------------------------------
describe('size boundary', () => {
  for (const kind of kinds) {
    it(`unit: ${kind === 'error' ? 'an' : 'a'} ${kind} of exactly maxMessageBytes is stored whole without an omitted key`, () => {
      const message = sized(shapes[kind], 2000);
      const recorder = rec(2000);
      const entry = put(recorder, 'out', message);
      expect('omitted' in entry).toBe(false);
      expect(entry.message).toEqual(message);
      expect('omitted' in all(recorder)[0]!).toBe(false);
    });
  }

  for (const kind of kinds) {
    it(`unit: ${kind === 'error' ? 'an' : 'a'} ${kind} one unit over maxMessageBytes is replaced by a placeholder`, () => {
      const message = sized(shapes[kind], 2001);
      const recorder = rec(2000);
      const entry = put(recorder, 'out', message);
      expect(entry.omitted).toBe('size');
      expect(lenOf(entry.message)).toBeLessThan(200);
    });
  }

  it('unit: boundary holds for a mixed value (numbers, booleans, null, empty containers)', () => {
    const mixed = {
      jsonrpc: '2.0', id: 12, method: 'm',
      params: { a: [1, 2.5, -3, 1e21, 1e-7, 0, true, false, null, {}, [], 'x y'], b: { c: { d: 'e f' } }, n: null },
    };
    const length = lenOf(mixed);
    const whole = put(rec(length), 'out', mixed);
    expect(whole.omitted).toBeUndefined();
    expect(whole.message).toEqual(mixed);
    expect(put(rec(length - 1), 'out', mixed).omitted).toBe('size');
  });

  it('unit: size is counted in UTF-16 code units, not UTF-8 bytes', () => {
    const message = { jsonrpc: '2.0', id: 1, result: { text: 'あ'.repeat(300) } };
    expect(Buffer.byteLength(JSON.stringify(message))).toBeGreaterThan(lenOf(message) * 2);
    const entry = put(rec(lenOf(message)), 'in', message);
    expect(entry.omitted).toBeUndefined();
    expect(entry.message).toEqual(message);
  });

  it('unit: escapes in strings never make a message count as larger than its JSON text', () => {
    const variants: Msg[] = [
      { jsonrpc: '2.0', id: 1, result: { text: 'say "hi" \\ back' } },
      { jsonrpc: '2.0', id: 1, result: { text: 'line\nbreak\ttab\r' } },
      { jsonrpc: '2.0', id: 1, result: { text: '\u0001\u0002\u001f' } },
      { jsonrpc: '2.0', id: 1, result: { 'k"ey': 'é', other: '😀 emoji' } },
      { jsonrpc: '2.0', id: 1, result: { text: '  ' } },
    ];
    for (const message of variants) {
      const entry = put(rec(lenOf(message)), 'in', message);
      expect(entry.omitted, JSON.stringify(message)).toBeUndefined();
      expect(entry.message).toEqual(message);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Placeholder shape
// ---------------------------------------------------------------------------
describe('placeholder for a large message', () => {
  it('unit: request keeps only jsonrpc, id and method', () => {
    const entry = put(rec(1000), 'out', {
      jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'x', arguments: { text: placeholderMessage } },
    });
    expect(entry.message).toStrictEqual({ jsonrpc: '2.0', id: 7, method: 'tools/call' });
    expect('params' in (entry.message as object)).toBe(false);
    expect(entry.omitted).toBe('size');
  });

  it('unit: notification keeps only jsonrpc and method', () => {
    const entry = put(rec(1000), 'in', { jsonrpc: '2.0', method: 'notifications/message', params: { data: placeholderMessage } });
    expect(entry.message).toStrictEqual({ jsonrpc: '2.0', method: 'notifications/message' });
    expect(entry.omitted).toBe('size');
  });

  it('unit: response keeps jsonrpc and id with an empty result object', () => {
    const entry = put(rec(1000), 'in', { jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: placeholderMessage }] } });
    expect(entry.message).toStrictEqual({ jsonrpc: '2.0', id: 3, result: {} });
    expect(entry.omitted).toBe('size');
  });

  it('unit: error keeps the code and a fixed message and drops data', () => {
    const entry = put(rec(1000), 'in', {
      jsonrpc: '2.0', id: 4, error: { code: -32603, message: placeholderMessage, data: { detail: placeholderMessage } },
    });
    expect(entry.message).toStrictEqual({
      jsonrpc: '2.0', id: 4, error: { code: -32603, message: PLACEHOLDER_ERROR_TEXT },
    });
    expect(entry.omitted).toBe('size');
  });

  it('unit: an error code that is not a safe integer becomes 0', () => {
    for (const code of [1.5, '5', NaN, 2 ** 53, null, undefined, Infinity, {}, true]) {
      const entry = put(rec(1000), 'in', { jsonrpc: '2.0', id: 4, error: { code, message: 'm', data: placeholderMessage } });
      expect((entry.message as Msg).error.code, String(code)).toBe(0);
    }
  });

  it('unit: an error code that is a safe integer is kept', () => {
    for (const code of [-32602, 0, 5, -(2 ** 53 - 1), 2 ** 53 - 1]) {
      const entry = put(rec(1000), 'in', { jsonrpc: '2.0', id: 4, error: { code, message: 'm', data: placeholderMessage } });
      expect(entry.omitted).toBe('size');
      expect((entry.message as Msg).error.code, String(code)).toBe(code);
    }
  });

  it('unit: numeric ids and string ids up to 256 characters are kept', () => {
    for (const id of [0, -5, 1.5, 'abc', '', 'i'.repeat(256)]) {
      const entry = put(rec(1000), 'out', { jsonrpc: '2.0', id, method: 'm', params: { text: placeholderMessage } });
      expect(entry.omitted).toBe('size');
      expect((entry.message as Msg).id, String(id).slice(0, 20)).toBe(id);
      expect(entry.id).toBe(id);
    }
  });

  it('unit: string ids longer than 256 characters and non-number non-string ids are dropped', () => {
    for (const id of ['i'.repeat(257), 'i'.repeat(5000), null, { a: 1 }, true, [1]]) {
      const entry = put(rec(1000), 'out', { jsonrpc: '2.0', id, method: 'm', params: { text: placeholderMessage } });
      expect('id' in (entry.message as object), String(id).slice(0, 20)).toBe(false);
      expect(entry.id).toBeUndefined();
      expect(entry.kind).toBe('request');
    }
  });

  it('unit: methods up to 256 characters are kept', () => {
    for (const method of ['m'.repeat(256), '', 'tools/call']) {
      const entry = put(rec(1000), 'out', { jsonrpc: '2.0', method, params: { text: placeholderMessage } });
      expect(entry.omitted).toBe('size');
      expect((entry.message as Msg).method, method.slice(0, 20)).toBe(method);
    }
  });

  it('unit: methods longer than 256 characters or not strings are dropped', () => {
    for (const method of ['m'.repeat(257), 5, null, { a: 1 }]) {
      const entry = put(rec(1000), 'out', { jsonrpc: '2.0', method, params: { text: placeholderMessage } });
      expect('method' in (entry.message as object), String(method).slice(0, 20)).toBe(false);
      expect(entry.method).toBeUndefined();
      expect(entry.kind).toBe('notification');
    }
  });

  for (const [field, build] of [
    ['params', () => ({ jsonrpc: '2.0', id: 1, method: 'm', params: { text: placeholderMessage } })],
    ['result', () => ({ jsonrpc: '2.0', id: 1, result: { text: placeholderMessage } })],
    ['error.message', () => ({ jsonrpc: '2.0', id: 1, error: { code: 1, message: placeholderMessage } })],
    ['error.data', () => ({ jsonrpc: '2.0', id: 1, error: { code: 1, message: 'm', data: { text: placeholderMessage } } })],
  ] as const) {
    it(`unit: nothing from ${field} survives in the stored entry or its JSON`, () => {
      const recorder = rec(1000);
      const returned = put(recorder, 'in', build());
      expect(returned.omitted).toBe('size');
      expect(JSON.stringify(returned)).not.toContain('PAYLOAD_MARK');
      expect(JSON.stringify(recorder)).not.toContain('PAYLOAD_MARK');
    });
  }

  it('unit: kind is classified from the original message', () => {
    for (const kind of kinds) {
      const entry = put(rec(1000), 'out', sized(shapes[kind], 1500));
      expect(entry.kind).toBe(kind);
      expect(entry.omitted).toBe('size');
    }
  });

  it('unit: omitted is present on the returned entry, entries() and toJSON()', () => {
    const recorder = rec(1000);
    expect(put(recorder, 'in', sized(shapes.response, 1500)).omitted).toBe('size');
    expect((all(recorder)[0] as Entry).omitted).toBe('size');
    expect((recorder.toJSON()[0] as Entry).omitted).toBe('size');
    expect(JSON.parse(JSON.stringify(recorder))[0].omitted).toBe('size');
  });

  it('unit: entries stored whole carry no omitted key anywhere', () => {
    const recorder = rec(1000);
    put(recorder, 'out', shapes.request('small'));
    put(recorder, 'in', shapes.response('small'));
    expect(all(recorder).every((entry) => !('omitted' in entry))).toBe(true);
    expect(JSON.stringify(recorder)).not.toContain('"omitted"');
  });

  it('unit: default redaction is applied to the placeholder fields', () => {
    const entry = put(rec(1000), 'out', {
      jsonrpc: '2.0', id: 'sk-abcdefgh12345678', method: 'GET authorization: topsecretvalue', params: { text: placeholderMessage },
    });
    expect(entry.omitted).toBe('size');
    expect((entry.message as Msg).id).toBe('[REDACTED]');
    expect((entry.message as Msg).method).toBe('GET authorization: [REDACTED]');
    expect(JSON.stringify(entry)).not.toContain('topsecretvalue');
    expect(JSON.stringify(entry)).not.toContain('sk-abcdefgh');
  });

  it('unit: the custom redact hook receives the placeholder, never the large message', () => {
    const received: unknown[] = [];
    const recorder = rec(1000, { redact(message) { received.push(message); return message; } });
    put(recorder, 'out', { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { text: placeholderMessage } });
    expect(received).toHaveLength(1);
    expect(received[0]).toStrictEqual({ jsonrpc: '2.0', id: 9, method: 'tools/call' });
  });

  it('unit: the custom redact hook output is what is stored for a large message, still flagged omitted', () => {
    const recorder = rec(1000, { redact: (message) => ({ ...message, method: 'hooked' }) as JSONRPCMessage });
    const entry = put(recorder, 'out', { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { text: placeholderMessage } });
    expect(entry.message).toStrictEqual({ jsonrpc: '2.0', id: 9, method: 'hooked' });
    expect(entry.method).toBe('hooked');
    expect(entry.omitted).toBe('size');
  });

  it('unit: the custom redact hook still receives the whole message when it is within the limit', () => {
    const received: unknown[] = [];
    const recorder = rec(1000, { redact(message) { received.push(message); return message; } });
    const message = shapes.request('small payload');
    put(recorder, 'out', message);
    expect(received).toEqual([message]);
  });

  it('unit: the source message is not changed by recording a large message', () => {
    const message = shapes.request('x'.repeat(5000));
    const before = JSON.stringify(message);
    put(rec(1000), 'out', message);
    expect(JSON.stringify(message)).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// 4. Pairing
// ---------------------------------------------------------------------------
describe('pairing with size limits', () => {
  it('unit: a large request and a large response are paired with latency and method', () => {
    const recorder = rec(1000);
    put(recorder, 'out', { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { text: placeholderMessage } }, 10);
    put(recorder, 'in', { jsonrpc: '2.0', id: 5, result: { text: placeholderMessage } }, 25);
    const [request, response] = all(recorder);
    expect([request?.omitted, response?.omitted]).toEqual(['size', 'size']);
    expect(request?.pairSeq).toBe(response?.seq);
    expect(response?.pairSeq).toBe(request?.seq);
    expect([request?.latencyMs, response?.latencyMs]).toEqual([15, 15]);
    expect(response?.method).toBe('tools/call');
  });

  it('unit: a large error response is paired with its request', () => {
    const recorder = rec(1000);
    put(recorder, 'out', { jsonrpc: '2.0', id: 5, method: 'tools/call' }, 10);
    put(recorder, 'in', { jsonrpc: '2.0', id: 5, error: { code: -1, message: 'm', data: placeholderMessage } }, 30);
    const [request, response] = all(recorder);
    expect(response?.kind).toBe('error');
    expect(response?.omitted).toBe('size');
    expect(request?.pairSeq).toBe(response?.seq);
    expect(response?.latencyMs).toBe(20);
  });

  it('unit: a whole request and a large response are paired', () => {
    const recorder = rec(1000);
    put(recorder, 'out', { jsonrpc: '2.0', id: 0, method: 'tools/list' }, 1);
    put(recorder, 'in', { jsonrpc: '2.0', id: 0, result: { text: placeholderMessage } }, 4);
    const [request, response] = all(recorder);
    expect([request?.omitted, response?.omitted]).toEqual([undefined, 'size']);
    expect(request?.pairSeq).toBe(response?.seq);
    expect(response?.latencyMs).toBe(3);
  });

  it('unit: pairing uses the original id even when the stored id was redacted', () => {
    const recorder = rec(1000);
    const id = 'sk-abcdefgh12345678';
    put(recorder, 'out', { jsonrpc: '2.0', id, method: 'm', params: { text: placeholderMessage } }, 1);
    put(recorder, 'in', { jsonrpc: '2.0', id, result: { text: placeholderMessage } }, 2);
    const [request, response] = all(recorder);
    expect(request?.id).toBe('[REDACTED]');
    expect(request?.omitted).toBe('size');
    expect(request?.pairSeq).toBe(response?.seq);
  });

  it('unit: a 256-character string id is paired', () => {
    const recorder = rec(1000);
    const id = 'i'.repeat(256);
    put(recorder, 'out', { jsonrpc: '2.0', id, method: 'm' }, 1);
    put(recorder, 'in', { jsonrpc: '2.0', id, result: {} }, 2);
    const [request, response] = all(recorder);
    expect(request?.pairSeq).toBe(response?.seq);
  });

  it('unit: whole messages pair a 257-character string id and report elapsed time', () => {
    const recorder = rec(1000);
    const id = 'i'.repeat(257);
    put(recorder, 'out', { jsonrpc: '2.0', id, method: 'm' }, 1);
    put(recorder, 'in', { jsonrpc: '2.0', id, result: {} }, 2);
    const entries = all(recorder);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.id).toBe(id);
    expect(entries.map((entry) => entry.omitted)).toEqual([undefined, undefined]);
    expect(entries.map((entry) => entry.pairSeq)).toEqual([2, 1]);
    expect(entries.map((entry) => entry.latencyMs)).toEqual([1, 1]);
  });

  it('unit: a 257-character id on large messages is recorded but never paired', () => {
    const recorder = rec(1000);
    const id = 'i'.repeat(257);
    put(recorder, 'out', { jsonrpc: '2.0', id, method: 'm', params: { text: placeholderMessage } }, 1);
    put(recorder, 'in', { jsonrpc: '2.0', id, result: { text: placeholderMessage } }, 2);
    const entries = all(recorder);
    expect(entries.map((entry) => entry.omitted)).toEqual(['size', 'size']);
    expect(entries.map((entry) => entry.pairSeq)).toEqual([undefined, undefined]);
  });

  it('unit: evicting a request by byte budget forgets its pairing', () => {
    const recorder = createRecorder({ maxMessageBytes: 300, maxBytes: 300 });
    put(recorder, 'out', { jsonrpc: '2.0', id: 1, method: 'm' }, 1);
    put(recorder, 'out', sized(shapes.notification, 300), 2);
    expect(all(recorder).map((entry) => entry.seq)).toEqual([2]);
    put(recorder, 'in', { jsonrpc: '2.0', id: 1, result: {} }, 3);
    const response = all(recorder).at(-1)!;
    expect(response.kind).toBe('response');
    expect(response.pairSeq).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 5. Measure before copy; cyclic input
// ---------------------------------------------------------------------------
describe('measuring before copying', () => {
  for (const kind of kinds) {
    it(`unit: structuredClone never receives the large ${kind} or a container that holds it`, () => {
      const recorder = rec(1000);
      const message = shapes[kind]('x'.repeat(200_000));
      const control = vi.spyOn(globalThis, 'structuredClone');
      put(recorder, 'out', shapes.notification('control'));
      expect(control.mock.calls.length).toBeGreaterThan(0);
      control.mockClear();
      put(recorder, 'out', message);
      const args = control.mock.calls.map((call) => call[0]);
      control.mockRestore();
      for (const arg of args) {
        expect(arg).not.toBe(message);
        for (const value of Object.values(message)) {
          if (value && typeof value === 'object') expect(arg).not.toBe(value);
        }
        expect(lenOf(arg)).toBeLessThan(2000);
      }
    });
  }

  for (const kind of kinds) {
    it(`unit: JSON.stringify never receives the large ${kind} or its top-level containers`, () => {
      const recorder = rec(1000);
      const message = shapes[kind]('x'.repeat(200_000));
      const stringify = vi.spyOn(JSON, 'stringify');
      put(recorder, 'out', message);
      const args = stringify.mock.calls.map((call) => call[0]);
      stringify.mockRestore();
      expect(args).not.toContain(message);
      for (const value of Object.values(message)) {
        if (value && typeof value === 'object') expect(args).not.toContain(value);
      }
    });
  }

  it('unit: a cyclic object in params is recorded as a placeholder instead of failing', () => {
    const params: Msg = {};
    params.self = params;
    const recorder = rec(1000);
    let entry: Entry | undefined;
    expect(() => { entry = put(recorder, 'out', { jsonrpc: '2.0', id: 1, method: 'm', params }); }).not.toThrow();
    expect(entry?.omitted).toBe('size');
    expect(entry?.message).toStrictEqual({ jsonrpc: '2.0', id: 1, method: 'm' });
  });

  it('unit: a cyclic array in result is recorded as a placeholder instead of failing', () => {
    const items: unknown[] = [];
    items.push(items);
    const recorder = rec(1000);
    let entry: Entry | undefined;
    expect(() => { entry = put(recorder, 'in', { jsonrpc: '2.0', id: 1, result: { items } }); }).not.toThrow();
    expect(entry?.omitted).toBe('size');
    expect(entry?.message).toStrictEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  it('unit: two objects that refer to each other are recorded as a placeholder', () => {
    const first: Msg = { name: 'first' };
    const second: Msg = { name: 'second', first };
    first.second = second;
    const recorder = rec(1000);
    const entry = put(recorder, 'out', { jsonrpc: '2.0', method: 'm', params: { first, second } });
    expect(entry.omitted).toBe('size');
    expect(entry.message).toStrictEqual({ jsonrpc: '2.0', method: 'm' });
  });

  it('unit: a cyclic message keeps working with the default size limits', () => {
    const params: Msg = {};
    params.self = params;
    const recorder = createRecorder();
    const started = performance.now();
    const entry = put(recorder, 'out', { jsonrpc: '2.0', id: 1, method: 'm', params });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(entry.omitted).toBe('size');
  });

  it('unit: a cyclic message does not stop later recording', () => {
    const params: Msg = {};
    params.self = params;
    const recorder = rec(1000);
    put(recorder, 'out', { jsonrpc: '2.0', id: 1, method: 'm', params });
    const next = put(recorder, 'out', shapes.request('after'));
    expect(next.seq).toBe(2);
    expect(next.omitted).toBeUndefined();
  });

  it('unit: a large message holding a long repeated-pattern string is replaced without scanning the string', () => {
    const recorder = rec(1000);
    const message = { jsonrpc: '2.0', id: 1, result: { text: 'eyJ-'.repeat(50_000) } };
    const started = performance.now();
    const entry = put(recorder, 'in', message);
    const elapsed = performance.now() - started;
    expect(entry.omitted).toBe('size');
    expect(elapsed).toBeLessThan(500);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 6. Byte budget
// ---------------------------------------------------------------------------
describe('retention budget', () => {
  it('unit: private long ids count toward the retention budget after redaction', () => {
    const recorder = createRecorder({ maxMessageBytes: 500, maxBytes: 850, redact(message) {
      if ('id' in message) message.id = '[MASKED]';
      return message;
    } });
    const ids = ['a', 'b', 'c', 'd'].map((prefix) => prefix + 'i'.repeat(319));
    for (const id of ids) {
      const entry = recorder.record('out', { jsonrpc: '2.0', id, method: 'm' }, 10);
      expect(entry.omitted).toBeUndefined();
      expect(entry.id).toBe('[MASKED]');
    }
    expect(recorder.entries().map((entry) => entry.seq)).toEqual([3, 4]);
    const response = recorder.record('in', { jsonrpc: '2.0', id: ids[3]!, result: {} }, 15);
    expect(response).toMatchObject({ pairSeq: 4, latencyMs: 5 });
    expect(recorder.entries().map((entry) => entry.seq)).toEqual([4, 5]);
  });

  it('unit: a total exactly equal to maxBytes evicts nothing', () => {
    const recorder = createRecorder({ maxMessageBytes: 300, maxBytes: 900 });
    for (let i = 0; i < 3; i++) put(recorder, 'out', sized(shapes.notification, 300));
    expect(all(recorder).map((entry) => entry.seq)).toEqual([1, 2, 3]);
  });

  it('unit: a total one over maxBytes evicts the oldest entry', () => {
    const recorder = createRecorder({ maxMessageBytes: 300, maxBytes: 899 });
    for (let i = 0; i < 3; i++) put(recorder, 'out', sized(shapes.notification, 300));
    expect(all(recorder).map((entry) => entry.seq)).toEqual([2, 3]);
  });

  it('unit: one large entry evicts as many old entries as needed, not just one', () => {
    const recorder = createRecorder({ maxMessageBytes: 600, maxBytes: 1000 });
    // 100 each (the indented envelope is 93): 10 × 100 + 600 = 1600, so six old entries must go.
    const small = lenOf(sized(shapes.notification, 100));
    expect(small).toBe(100);
    for (let i = 0; i < 10; i++) put(recorder, 'out', sized(shapes.notification, 100));
    put(recorder, 'out', sized(shapes.notification, 600));
    expect(all(recorder).map((entry) => entry.seq)).toEqual([7, 8, 9, 10, 11]);
  });

  it('unit: the entry count limit still applies when the byte budget is far from full', () => {
    const recorder = createRecorder({ limit: 3, maxMessageBytes: 1000, maxBytes: 100_000 });
    for (let i = 0; i < 5; i++) put(recorder, 'out', shapes.notification('tiny'));
    expect(all(recorder).map((entry) => entry.seq)).toEqual([3, 4, 5]);
  });

  it('unit: the byte budget applies when the entry count is far from full', () => {
    const recorder = createRecorder({ limit: 500, maxMessageBytes: 300, maxBytes: 600 });
    for (let i = 0; i < 5; i++) put(recorder, 'out', sized(shapes.notification, 300));
    expect(all(recorder).map((entry) => entry.seq)).toEqual([4, 5]);
  });

  it('unit: the newest entry is kept even when it alone is larger than maxBytes', () => {
    const recorder = createRecorder({
      maxMessageBytes: 100,
      maxBytes: 100,
      redact: (message) => ({ ...message, params: { text: 'a'.repeat(500) } }) as JSONRPCMessage,
    });
    put(recorder, 'out', { jsonrpc: '2.0', method: 'm' });
    put(recorder, 'out', { jsonrpc: '2.0', method: 'm' });
    const entries = all(recorder);
    expect(entries.map((entry) => entry.seq)).toEqual([2]);
  });

  it('unit: retained size is the size of the stored placeholder, not of the original message', () => {
    const recorder = createRecorder({ maxMessageBytes: 1000, maxBytes: 3000 });
    for (let i = 0; i < 40; i++) {
      put(recorder, 'out', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { text: 'a'.repeat(5000) } });
    }
    expect(all(recorder)).toHaveLength(40);
  });

  it('unit: retained size is the size of the message after the custom redact hook', () => {
    const recorder = createRecorder({
      maxMessageBytes: 900,
      maxBytes: 2000,
      redact: () => ({ jsonrpc: '2.0', method: 'h' }) as JSONRPCMessage,
    });
    for (let i = 0; i < 30; i++) put(recorder, 'out', sized(shapes.notification, 800));
    expect(all(recorder)).toHaveLength(30);
  });

  it('unit: clear resets the retained total so the next entries are not evicted', () => {
    const recorder = createRecorder({ maxMessageBytes: 500, maxBytes: 1000 });
    put(recorder, 'out', sized(shapes.notification, 450));
    put(recorder, 'out', sized(shapes.notification, 450));
    recorder.clear();
    expect(all(recorder)).toEqual([]);
    put(recorder, 'out', sized(shapes.notification, 450));
    put(recorder, 'out', sized(shapes.notification, 450));
    expect(all(recorder).map((entry) => entry.seq)).toEqual([3, 4]);
  });

  it('unit: eviction by bytes keeps sequence numbers increasing and the newest entry last', () => {
    const recorder = createRecorder({ maxMessageBytes: 300, maxBytes: 600 });
    for (let i = 0; i < 12; i++) put(recorder, 'out', sized(shapes.notification, 300));
    const seqs = all(recorder).map((entry) => entry.seq);
    expect(seqs).toEqual([11, 12]);
  });
});

// ---------------------------------------------------------------------------
// 7. Linear-time redaction (acceptance families, 200,000 characters)
// ---------------------------------------------------------------------------
const N = 200_000;
const families: Record<string, (length: number) => string> = {
  'eyJ- repeated': (n) => 'eyJ-'.repeat(Math.ceil(n / 4)),
  'eyJ. repeated': (n) => 'eyJ.'.repeat(Math.ceil(n / 4)),
  'eyJa- repeated': (n) => 'eyJa-'.repeat(Math.ceil(n / 5)),
  'Bearer then a. repeated': (n) => 'Bearer ' + 'a.'.repeat(Math.ceil((n - 7) / 2)),
  'Bearer then spaces': (n) => 'Bearer' + ' '.repeat(n - 6),
  'authorization then spaces': (n) => 'authorization' + ' '.repeat(n - 13),
  'sk- repeated': (n) => 'sk-'.repeat(Math.ceil(n / 3)),
  'AKIA, 16 uppercase letters, a repeated': (n) => ('AKIA' + 'ABCDEFGHIJKLMNOP' + 'a').repeat(Math.ceil(n / 21)),
  'x-eyJ then a without dots': (n) => 'x-eyJ' + 'a'.repeat(n - 5),
};

describe('linear-time redaction', () => {
  for (const [name, build] of Object.entries(families)) {
    it(`unit: recording a ${N}-character string of family "${name}" finishes in under 500 ms`, () => {
      const text = build(N);
      expect(text.length).toBeGreaterThanOrEqual(N);
      const recorder = createRecorder();
      put(recorder, 'in', { jsonrpc: '2.0', id: 0, result: { text: 'warm up' } });
      const message = { jsonrpc: '2.0', id: 1, result: { text } };
      const started = performance.now();
      const entry = put(recorder, 'in', message);
      const elapsed = performance.now() - started;
      expect(entry.omitted).toBeUndefined();
      expect(elapsed).toBeLessThan(500);
    }, 60_000);
  }

  it('diff: every acceptance family at 4000 characters redacts exactly like the reference', () => {
    for (const [name, build] of Object.entries(families)) {
      const text = build(4000);
      const entry = put(createRecorder(), 'in', { jsonrpc: '2.0', id: 1, result: { text } });
      expect((entry.message as Msg).result.text, name).toBe(refRedact(text));
    }
  });

  it('diff: random short strings built from secret-shaped pieces redact exactly like the reference', () => {
    const rand = rng(20261205);
    const pieces = ['eyJ', '.', '-', '_', 'Bearer ', 'sk-', 'ghp_', 'github_pat_', 'AKIA', 'authorization:', 'cookie:',
      ' ', '\n', '\r', '\t', '=', 'a', 'B', '7', 'Z', 'q', '0', 'x', 'set-cookie: ', 'bearer\t'];
    let changed = 0;
    const recorder = createRecorder();
    for (let i = 0; i < 800; i++) {
      const target = int(rand, 0, 200);
      let text = '';
      while (text.length < target) text += pick(rand, pieces);
      text = text.slice(0, target);
      const entry = put(recorder, 'in', { jsonrpc: '2.0', id: 1, params: { v: text } });
      const expected = refRedact(text);
      expect((entry.message as Msg).params.v, JSON.stringify(text)).toBe(expected);
      if (expected !== text) changed++;
    }
    // Control: the generator reaches the masking rules, so equality is not trivially "unchanged".
    expect(changed).toBeGreaterThan(50);
  });

  it('prop: redaction output equals the reference for 300 strings built from repeated runs', () => {
    const rand = rng(77);
    const units = ['eyJ', 'eyJa', 'Bearer ', 'Bearer', 'sk-', 'AKIA', 'ghp_', 'a.', 'a-', '.', ' ', 'authorization', ':', 'ABCDEFGHIJKLMNOP', '9'];
    let changed = 0;
    for (let i = 0; i < 300; i++) {
      let text = '';
      for (let part = int(rand, 1, 8); part > 0; part--) text += pick(rand, units).repeat(int(rand, 1, 40));
      const entry = put(createRecorder(), 'in', { jsonrpc: '2.0', id: 1, params: { v: text } });
      const expected = refRedact(text);
      expect((entry.message as Msg).params.v, JSON.stringify(text)).toBe(expected);
      if (expected !== text) changed++;
    }
    expect(changed).toBeGreaterThan(20);
  });
});

// ---------------------------------------------------------------------------
// 8. Properties of the size boundary and of retention
// ---------------------------------------------------------------------------
describe('properties', () => {
  it('prop: a printable-ASCII message is stored whole exactly when its JSON length is at most maxMessageBytes (300 cases)', () => {
    const rand = rng(424242);
    let whole = 0;
    let omitted = 0;
    for (let i = 0; i < 300; i++) {
      const kind = pick(rand, kinds);
      const extra = genJson(rand, 3);
      const make: Make = (pad) => {
        const body = { extra, pad };
        if (kind === 'request') return { jsonrpc: '2.0', id: 5, method: 'm', params: body };
        if (kind === 'notification') return { jsonrpc: '2.0', method: 'm', params: body };
        if (kind === 'response') return { jsonrpc: '2.0', id: 5, result: body };
        return { jsonrpc: '2.0', id: 5, error: { code: -1, message: 'm', data: body } };
      };
      const base = lenOf(make(''));
      const max = base + int(rand, 5, 300);
      const total = max + int(rand, -3, 3);
      const message = make('a'.repeat(total - base));
      expect(lenOf(message)).toBe(total);
      // Control: the generated text holds nothing the default masking rules would change.
      expect(refRedact(JSON.stringify(message))).toBe(JSON.stringify(message));
      const entry = put(createRecorder({ maxMessageBytes: max, maxBytes: max * 3 }), 'out', message);
      if (total > max) {
        omitted++;
        expect(entry.omitted, `case ${i}: total ${total} max ${max}`).toBe('size');
        expect(lenOf(entry.message)).toBeLessThan(200);
      } else {
        whole++;
        expect(entry.omitted, `case ${i}: total ${total} max ${max}`).toBeUndefined();
        expect(entry.message).toEqual(message);
      }
    }
    expect(whole).toBeGreaterThan(50);
    expect(omitted).toBeGreaterThan(50);
  });

  it('prop: a message whose JSON length is at most maxMessageBytes is never omitted, whatever characters it holds (300 cases)', () => {
    const rand = rng(99);
    const chars = ['a', 'b', '"', '\\', '\n', '\t', 'あ', 'é', '😀', '\u0001', ' ', ' ', ',', '{', '}', '['];
    for (let i = 0; i < 300; i++) {
      let text = '';
      for (let n = int(rand, 0, 120); n > 0; n--) text += pick(rand, chars);
      let key = '';
      for (let n = int(rand, 1, 6); n > 0; n--) key += pick(rand, chars);
      const message = { jsonrpc: '2.0', id: 1, result: { text, [`k${key}`]: text.slice(0, 5) } };
      const max = lenOf(message) + int(rand, 0, 3);
      const entry = put(createRecorder({ maxMessageBytes: max, maxBytes: max * 3 }), 'in', message);
      expect(entry.omitted, JSON.stringify(message)).toBeUndefined();
      expect(entry.message).toEqual(message);
    }
  });

  it('prop: placeholders follow the field rules for random top-level fields (300 cases)', () => {
    const rand = rng(31337);
    const ids: Array<() => unknown> = [
      () => int(rand, -5, 5000), () => 1.5, () => 'i'.repeat(int(rand, 0, 256)), () => 'i'.repeat(int(rand, 257, 400)),
      () => null, () => ({ a: 1 }), () => true, () => undefined,
    ];
    const methods: Array<() => unknown> = [
      () => 'm'.repeat(int(rand, 0, 256)), () => 'm'.repeat(int(rand, 257, 300)), () => 5, () => null, () => 'tools/call',
    ];
    const codes = [-32603, 0, 7, 1.5, '3', null, 2 ** 53, NaN, undefined, -(2 ** 53 - 1)];
    const seen = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const kind = pick(rand, kinds);
      const id = pick(rand, ids)();
      const method = pick(rand, methods)();
      const code = pick(rand, codes);
      const payload = placeholderMessage + 'p'.repeat(int(rand, 0, 500));
      const message: Msg = { jsonrpc: '2.0' };
      const expected: Msg = { jsonrpc: '2.0' };
      if (kind === 'request' || kind === 'notification') {
        message.method = method;
        message.params = { text: payload };
        if (typeof method === 'string' && method.length <= 256) expected.method = method;
      }
      const hasId = kind === 'notification' ? false : kind === 'request' ? true : id !== undefined;
      const idValue = kind === 'request' && id === undefined ? 1 : id;
      const idKept = typeof idValue === 'number' || (typeof idValue === 'string' && idValue.length <= 256);
      if (hasId) {
        message.id = idValue;
        if (idKept) expected.id = idValue;
      }
      if (kind === 'response') { message.result = { text: payload }; expected.result = {}; }
      if (kind === 'error') {
        message.error = { code, message: payload, data: payload };
        expected.error = { code: Number.isSafeInteger(code) ? code : 0, message: PLACEHOLDER_ERROR_TEXT };
      }
      const entry = put(rec(1000), 'out', message);
      expect(entry.omitted, `case ${i} ${kind}`).toBe('size');
      expect(entry.message, `case ${i} ${kind}`).toStrictEqual(expected);
      expect(entry.kind).toBe(kind);
      seen.add(`${kind}:${hasId && idKept}`);
    }
    expect(seen.size).toBeGreaterThanOrEqual(6);
  });

  /** Random stream of messages around the per-message limit; returns the recorder and a model of retention. */
  function runStream(seed: number) {
    const rand = rng(seed);
    const maxMessageBytes = int(rand, 150, 400);
    const maxBytes = maxMessageBytes * int(rand, 1, 5) + int(rand, 0, 50);
    const limit = pick(rand, [2, 3, 5, 8, 500]);
    const recorder = createRecorder({ limit, maxMessageBytes, maxBytes });
    const model: Array<{ seq: number; size: number }> = [];
    const floor = lenOf(shapes.notification(''));
    const history: Array<{ maxBytes: number; limit: number; entries: Entry[] }> = [];
    for (let i = 0; i < 40; i++) {
      const size = int(rand, floor, maxMessageBytes * 2);
      const entry = put(recorder, pick(rand, ['in', 'out'] as const), sized(shapes.notification, size));
      model.push({ seq: entry.seq, size: lenOf(entry.message) });
      let total = model.reduce((sum, item) => sum + item.size, 0);
      while (total > maxBytes && model.length > 1) total -= model.shift()!.size;
      while (model.length > limit) model.shift();
      history.push({ maxBytes, limit, entries: all(recorder) });
      expect(all(recorder).map((e) => e.seq), `seed ${seed} step ${i}`).toEqual(model.map((item) => item.seq));
    }
    return history;
  }

  it('prop: retained entries match an independent model of count and byte eviction (250 streams)', () => {
    for (let seed = 1; seed <= 250; seed++) runStream(seed);
  });

  it('prop: after every record the retained total is within maxBytes unless a single entry remains (250 streams)', () => {
    for (let seed = 1001; seed <= 1250; seed++) {
      for (const step of runStream(seed)) {
        const total = step.entries.reduce((sum, entry) => sum + lenOf(entry.message), 0);
        expect(step.entries.length).toBeGreaterThanOrEqual(1);
        expect(step.entries.length).toBeLessThanOrEqual(step.limit);
        if (step.entries.length > 1) expect(total).toBeLessThanOrEqual(step.maxBytes);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 9. Real SDK traffic
// ---------------------------------------------------------------------------
function createServer() {
  const server = new McpServer({ name: 'limits-test', version: '1.0.0' }, { capabilities: { logging: {} } });
  server.registerTool('big', {
    description: 'Returns text of the requested length.',
    inputSchema: { size: z.number() },
  }, async ({ size }) => ({ content: [{ type: 'text', text: 'x'.repeat(size) }] }));
  server.registerTool('small', { description: 'Returns a short text.', inputSchema: {} }, async () => ({
    content: [{ type: 'text', text: 'short answer' }],
  }));
  return server;
}

async function connect(side: 'client' | 'server', options: RecorderOptions) {
  const server = createServer();
  const client = new Client({ name: 'limits-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const instrumentation = instrumentTransport(side === 'client' ? clientTransport : serverTransport, options);
  await server.connect(serverTransport);
  await client.connect(clientTransport, { timeout: 5000 });
  const close = async () => {
    await Promise.allSettled([client.close(), server.close()]);
    instrumentation.restore();
  };
  return { server, client, recorder: instrumentation.recorder, close };
}

describe('real SDK traffic with a large tool result', () => {
  it('e2e: a client-side recorder stores a large tool result as a placeholder while the client receives all of it', async () => {
    const { client, recorder, close } = await connect('client', { maxMessageBytes: 100_000, maxBytes: 1_000_000 });
    try {
      const result = await client.callTool({ name: 'big', arguments: { size: 300_000 } }, undefined, { timeout: 10_000 });
      expect((result.content as Array<{ text: string }>)[0]?.text).toHaveLength(300_000);
      const entries = all(recorder);
      const call = entries.find((entry) => entry.kind === 'request' && entry.method === 'tools/call');
      expect(call).toBeDefined();
      const response = entries.find((entry) => entry.seq === call?.pairSeq);
      expect(response).toBeDefined();
      expect(response?.direction).toBe('in');
      expect(response?.omitted).toBe('size');
      expect(response?.message).toStrictEqual({ jsonrpc: '2.0', id: call?.id, result: {} });
      expect(response?.method).toBe('tools/call');
      expect(response?.latencyMs).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(recorder)).not.toContain('xxxxxxxxxx');
    } finally {
      await close();
    }
  });

  it('e2e: a server-side recorder stores the large outgoing result as a placeholder and pairs it with the incoming request', async () => {
    const { client, recorder, close } = await connect('server', { maxMessageBytes: 100_000, maxBytes: 1_000_000 });
    try {
      const result = await client.callTool({ name: 'big', arguments: { size: 300_000 } }, undefined, { timeout: 10_000 });
      expect((result.content as Array<{ text: string }>)[0]?.text).toHaveLength(300_000);
      const entries = all(recorder);
      const call = entries.find((entry) => entry.kind === 'request' && entry.method === 'tools/call');
      expect(call?.direction).toBe('in');
      const response = entries.find((entry) => entry.seq === call?.pairSeq);
      expect(response?.direction).toBe('out');
      expect(response?.omitted).toBe('size');
      expect(response?.message).toStrictEqual({ jsonrpc: '2.0', id: call?.id, result: {} });
      expect(JSON.stringify(recorder)).not.toContain('xxxxxxxxxx');
    } finally {
      await close();
    }
  });

  it('e2e: messages below the limit stay whole and carry no omitted key', async () => {
    const { client, recorder, close } = await connect('client', { maxMessageBytes: 100_000, maxBytes: 1_000_000 });
    try {
      await client.callTool({ name: 'small', arguments: {} }, undefined, { timeout: 10_000 });
      const entries = all(recorder);
      expect(entries.length).toBeGreaterThanOrEqual(4);
      expect(entries.every((entry) => !('omitted' in entry))).toBe(true);
      expect(JSON.stringify(recorder)).toContain('short answer');
    } finally {
      await close();
    }
  });

  it('e2e: a large notification from the server is stored without its params', async () => {
    const { server, recorder, close } = await connect('client', { maxMessageBytes: 100_000, maxBytes: 1_000_000 });
    try {
      await server.server.sendLoggingMessage({ level: 'info', data: 'x'.repeat(300_000) });
      await vi.waitFor(() => expect(all(recorder).some((entry) => entry.method === 'notifications/message')).toBe(true));
      const entry = all(recorder).find((candidate) => candidate.method === 'notifications/message')!;
      expect(entry.kind).toBe('notification');
      expect(entry.direction).toBe('in');
      expect(entry.omitted).toBe('size');
      expect(entry.message).toStrictEqual({ jsonrpc: '2.0', method: 'notifications/message' });
    } finally {
      await close();
    }
  });

  it('e2e: repeated large results keep the retained total within maxBytes and the newest response last', async () => {
    const maxBytes = 200_000;
    const { client, recorder, close } = await connect('client', { maxMessageBytes: 100_000, maxBytes });
    try {
      for (let i = 0; i < 5; i++) {
        await client.callTool({ name: 'big', arguments: { size: 90_000 } }, undefined, { timeout: 10_000 });
      }
      const entries = all(recorder);
      const total = entries.reduce((sum, entry) => sum + lenOf(entry.message), 0);
      expect(entries.length).toBeGreaterThan(1);
      expect(total).toBeLessThanOrEqual(maxBytes);
      const last = entries.at(-1)!;
      expect(last.kind).toBe('response');
      expect(last.omitted).toBeUndefined();
      expect(JSON.stringify(last.message)).toContain('xxxxxxxxxx');
      const largeKept = entries.filter((entry) => entry.kind === 'response' && lenOf(entry.message) > 50_000);
      expect(largeKept.length).toBeLessThanOrEqual(2);
    } finally {
      await close();
    }
  });
});
