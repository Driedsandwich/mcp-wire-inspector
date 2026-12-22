// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { createRecorder } from '../src/recorder.js';
import { mountInspector } from '../src/dom.js';

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function nested(depth: number, leaves: number): unknown {
  let value: unknown = Array(leaves).fill(1);
  for (let i = 0; i < depth; i++) value = [value];
  return value;
}
const message = (data: unknown) => ({ jsonrpc: '2.0', id: 1, result: { data } }) as unknown as JSONRPCMessage;

describe('size is measured as the indented display text', () => {
  it('unit: a deeply nested result that is small when compact but large when indented is stored as a placeholder', () => {
    const big = message(nested(300, 400));
    const compact = JSON.stringify(big).length;
    const indented = JSON.stringify(big, null, 2).length;
    const limit = Math.floor((compact + indented) / 2);
    expect(compact).toBeLessThan(limit);
    const recorder = createRecorder({ maxMessageBytes: limit, maxBytes: limit * 4 });
    expect(recorder.record('in', big).omitted).toBe('size');
  });

  it('unit: the boundary is the indented length (equal is kept, one more is omitted)', () => {
    const base = message('');
    const at = JSON.stringify(base, null, 2).length;
    const recorder = createRecorder({ maxMessageBytes: at + 10, maxBytes: (at + 10) * 4 });
    expect(recorder.record('in', message('x'.repeat(10))).omitted).toBeUndefined();
    expect(recorder.record('in', message('x'.repeat(11))).omitted).toBe('size');
  });

  it.each([
    ['quotes and backslashes', '"\\'],
    ['short control escapes', '\b\f\n\r\t'],
    ['other control characters', '\u0000\u0001\u001f'],
    ['unpaired surrogates', '\ud800A\udfff'],
  ])('unit: the exact JSON length counts %s in keys and strings', (_, text) => {
    for (const data of [{ [text]: 'value' }, { key: text }]) {
      const item = message({ ...data, unicode: '😀\u2028\u2029' });
      const size = JSON.stringify(item, null, 2).length;
      expect(createRecorder({ maxMessageBytes: size }).record('in', item).message).toEqual(item);
      expect(createRecorder({ maxMessageBytes: size - 1 }).record('in', item).omitted).toBe('size');
    }
  });

  it('unit: size counting stops at the limit without serializing the string', () => {
    const data = '\u0001'.repeat(100_000);
    const item = message(data);
    const recorder = createRecorder({ maxMessageBytes: data.length + 100 });
    const stringify = vi.spyOn(JSON, 'stringify');
    const original = String.prototype.charCodeAt;
    let scanned = 0;
    const charCodeAt = vi.spyOn(String.prototype, 'charCodeAt').mockImplementation(function (this: string, index) {
      if (this === data) scanned++;
      return original.call(this, index);
    });
    const entry = recorder.record('in', item);
    charCodeAt.mockRestore();
    const serialized = stringify.mock.calls.map(([value]) => value);
    stringify.mockRestore();
    expect(entry.omitted).toBe('size');
    expect(scanned).toBeGreaterThan(0);
    expect(scanned).toBeLessThan(100);
    expect(serialized).not.toContain(data);
    expect(serialized).not.toContain(item);
    expect(serialized).not.toContain('result' in item ? item.result : undefined);
  });

  it('unit: the retention total counts JSON escapes in the stored snapshot', () => {
    const item = message({ ['"\\\u0000']: '\u0001'.repeat(24) });
    const size = JSON.stringify(item, null, 2).length;
    const recorder = createRecorder({ maxMessageBytes: size, maxBytes: size * 2, redact: () => item });
    for (let i = 0; i < 4; i++) recorder.record('in', message('fixture'));
    expect(recorder.entries().map((entry) => entry.seq)).toEqual([3, 4]);
    expect(recorder.entries().map((entry) => entry.message)).toEqual([item, item]);
  });

  it('unit: the retention budget counts indented size, so many deep messages cannot exceed it', () => {
    const item = message(nested(40, 20));
    const each = JSON.stringify(item, null, 2).length;
    const recorder = createRecorder({ maxMessageBytes: each, maxBytes: each * 3 });
    for (let i = 0; i < 10; i++) recorder.record('in', item);
    const kept = recorder.entries();
    expect(kept).toHaveLength(3);
    const total = kept.reduce((sum, entry) => sum + JSON.stringify(entry.message, null, 2).length, 0);
    expect(total).toBeLessThanOrEqual(each * 3);
  });

  it('e2e: with default limits the panel never holds more display text than the retention budget', () => {
    const recorder = createRecorder();
    for (let i = 0; i < 6; i++) recorder.record('in', message(nested(300, 4000)));
    const host = document.createElement('div');
    document.body.appendChild(host);
    const panel = mountInspector(host, recorder);
    for (const toggle of host.querySelectorAll<HTMLButtonElement>('button[data-action="toggle"]')) toggle.click();
    const text = [...host.querySelectorAll('pre')].reduce((sum, pre) => sum + (pre.textContent ?? '').length, 0);
    expect(text).toBeLessThanOrEqual(4_194_304);
    panel.unmount();
  });
});

describe('render budget counts a render by its end time', () => {
  it('unit: after one render longer than the window, the next update waits for a timer instead of a microtask', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const recorder = createRecorder();
    recorder.record('out', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const panel = mountInspector(host, recorder);
    const realEntries = recorder.entries.bind(recorder);
    const entries = vi.spyOn(recorder, 'entries').mockImplementation(() => {
      vi.advanceTimersByTime(1500);
      return realEntries();
    });
    recorder.record('in', { jsonrpc: '2.0', id: 1, result: { tools: [] } });
    await Promise.resolve();
    expect(entries).toHaveBeenCalledTimes(1);
    recorder.record('out', { jsonrpc: '2.0', method: 'notifications/initialized' });
    await Promise.resolve();
    await Promise.resolve();
    expect(entries).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(entries).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('Messages: 3');
    panel.unmount();
  });
});
