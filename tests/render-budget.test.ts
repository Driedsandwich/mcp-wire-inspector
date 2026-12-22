// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountInspector } from '../src/dom.js';
import { createRecorder } from '../src/recorder.js';
import type { Recorder, WireEntry } from '../src/recorder.js';

afterEach(() => {
  document.body.replaceChildren();
  document.head.replaceChildren();
  vi.restoreAllMocks();
  if (vi.isFakeTimers()) vi.clearAllTimers();
  vi.useRealTimers();
});

/** Lets queued microtasks run (queueMicrotask is not faked in these tests). */
const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const tick = (recorder: Recorder) => recorder.record('out', { jsonrpc: '2.0', method: 'notifications/tick' });

/**
 * A panel on a fake clock where every render costs `cost.value` milliseconds.
 * The `entries` spy is installed before mounting, so the initial render is timed too.
 */
function setup(initialCost = 60) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const cost = { value: initialCost };
  const recorder = createRecorder();
  recorder.record('out', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const original = recorder.entries.bind(recorder);
  const spy = vi.spyOn(recorder, 'entries').mockImplementation(() => {
    const result = original();
    vi.advanceTimersByTime(cost.value);
    return result;
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const timersBefore = vi.getTimerCount();
  const panel = mountInspector(host, recorder);
  const rows = () => host.querySelectorAll('li').length;
  return { recorder, host, panel, cost, spy, rows, timersBefore, original };
}

/** Sends notifications until one is not rendered in a microtask; returns whether that happened. */
async function exhaust(ctx: ReturnType<typeof setup>): Promise<boolean> {
  for (let i = 0; i < 12; i++) {
    const before = ctx.spy.mock.calls.length;
    tick(ctx.recorder);
    await flush();
    if (ctx.spy.mock.calls.length === before) return true;
  }
  return false;
}

async function expectExhausted(ctx: ReturnType<typeof setup>): Promise<void> {
  expect(await exhaust(ctx), 'a notification was still rendered in a microtask after 12 slow renders').toBe(true);
}

function stubRecorder(entries: WireEntry[]): Recorder {
  return {
    record() { throw new Error('read only'); },
    subscribe: () => () => {},
    entries: () => structuredClone(entries),
    clear() {},
    toJSON: () => structuredClone(entries),
  };
}
const stubEntry = (seq: number, extra: Record<string, unknown> = {}): WireEntry => ({
  seq, direction: 'in', at: seq,
  message: { jsonrpc: '2.0', id: seq, result: {} },
  kind: 'response', id: seq, ...extra,
}) as WireEntry;

describe('render budget: test controls', () => {
  it('unit: control, the fake clock advances performance.now and the timer count sees globalThis.setTimeout', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const start = globalThis.performance.now();
    vi.advanceTimersByTime(60);
    expect(globalThis.performance.now() - start).toBeGreaterThanOrEqual(60);
    const before = vi.getTimerCount();
    const timer = globalThis.setTimeout(() => {}, 1000);
    expect(vi.getTimerCount()).toBe(before + 1);
    globalThis.clearTimeout(timer);
    expect(vi.getTimerCount()).toBe(before);
  });

  it('unit: control, advancing the fake clock inside a timer callback moves performance.now', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let inner = 0;
    globalThis.setTimeout(() => {
      const start = globalThis.performance.now();
      vi.advanceTimersByTime(60);
      inner = globalThis.performance.now() - start;
    }, 10);
    vi.advanceTimersByTime(100);
    expect(inner).toBeGreaterThanOrEqual(60);
  });
});

describe('Omitted flag', () => {
  it('unit: a row whose entry is omitted by size shows an Omitted flag with the flag classes', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const host = document.createElement('div');
    document.body.appendChild(host);
    mountInspector(host, stubRecorder([stubEntry(1), stubEntry(2, { omitted: 'size' })]));
    const rows = host.querySelectorAll('li');
    expect(rows).toHaveLength(2);
    const flags = [...rows[1]!.querySelectorAll('.mcp-wire-inspector-flag')].map((flag) => flag.textContent);
    expect(flags).toEqual(['Omitted']);
    const flag = rows[1]!.querySelector('.mcp-wire-inspector-flag')!;
    expect(flag.classList.contains('mcp-wire-inspector-flag')).toBe(true);
  });

  it('unit: a row stored whole has no Omitted flag', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const host = document.createElement('div');
    document.body.appendChild(host);
    mountInspector(host, stubRecorder([stubEntry(1), stubEntry(2, { omitted: 'size' })]));
    const first = host.querySelectorAll('li')[0]!;
    expect(first.textContent).not.toContain('Omitted');
    expect(first.querySelector('.mcp-wire-inspector-flag')).toBeNull();
  });

  it('unit: an omitted error entry shows both the Error flag and the Omitted flag', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const entry = stubEntry(3, {
      kind: 'error', omitted: 'size',
      message: { jsonrpc: '2.0', id: 3, error: { code: -1, message: '[omitted: message larger than maxMessageBytes]' } },
    });
    mountInspector(host, stubRecorder([entry]));
    const flags = [...host.querySelectorAll('li .mcp-wire-inspector-flag')].map((flag) => flag.textContent).sort();
    expect(flags).toEqual(['Error', 'Omitted']);
  });

  it('unit: the pre text of an omitted row is the stored placeholder message', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const entry = stubEntry(2, { omitted: 'size' });
    mountInspector(host, stubRecorder([entry]));
    host.querySelector<HTMLButtonElement>('button[data-action="toggle"]')!.click();
    expect(host.querySelector('li pre')?.textContent).toBe(JSON.stringify(entry.message, null, 2));
  });

  it('unit: a message above maxMessageBytes recorded through the real recorder is flagged Omitted in the panel', async () => {
    const recorder = createRecorder({ maxMessageBytes: 1000, maxBytes: 10_000 });
    recorder.record('out', { jsonrpc: '2.0', id: 1, method: 'tools/call' });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const panel = mountInspector(host, recorder);
    recorder.record('in', { jsonrpc: '2.0', id: 1, result: { text: 'a'.repeat(5000) } });
    await flush();
    const rows = host.querySelectorAll('li');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).not.toContain('Omitted');
    expect(rows[1]!.querySelector('.mcp-wire-inspector-flag')?.textContent).toBe('Omitted');
    panel.unmount();
  });
});

describe('render budget: light rendering', () => {
  it('unit: a burst of notifications renders once in a microtask and schedules no timer', async () => {
    const ctx = setup(0);
    expect(ctx.spy).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++) tick(ctx.recorder);
    expect(ctx.spy).toHaveBeenCalledTimes(1);
    await flush();
    expect(ctx.spy).toHaveBeenCalledTimes(2);
    expect(ctx.rows()).toBe(6);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore);
  });

  it('unit: fifty light bursts in a row each render once in a microtask and never use a timer', async () => {
    const ctx = setup(0);
    for (let i = 0; i < 50; i++) {
      const before = ctx.spy.mock.calls.length;
      tick(ctx.recorder);
      tick(ctx.recorder);
      await flush();
      expect(ctx.spy.mock.calls.length, `burst ${i}`).toBe(before + 1);
      expect(vi.getTimerCount()).toBe(ctx.timersBefore);
      vi.advanceTimersByTime(5);
    }
  });

  it('unit: a render that stays within the budget is followed by another microtask render', async () => {
    const ctx = setup(60);
    tick(ctx.recorder);
    await flush();
    expect(ctx.spy).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore);
  });
});

describe('render budget: exhausted', () => {
  it('unit: once the budget is used up a notification renders nothing in a microtask', async () => {
    const ctx = setup(60);
    await expectExhausted(ctx);
    const calls = ctx.spy.mock.calls.length;
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(calls).toBeLessThanOrEqual(6);
  });

  it('unit: once the budget is used up exactly one timer is scheduled', async () => {
    const ctx = setup(60);
    await expectExhausted(ctx);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore + 1);
  });

  it('unit: notifications arriving while the timer is pending add no renders and no timers', async () => {
    const ctx = setup(60);
    await expectExhausted(ctx);
    const calls = ctx.spy.mock.calls.length;
    for (let i = 0; i < 10; i++) {
      tick(ctx.recorder);
      await flush();
    }
    expect(ctx.spy.mock.calls.length).toBe(calls);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore + 1);
  });

  it('unit: the pending render has not run shortly after the budget ran out', async () => {
    const ctx = setup(60);
    await expectExhausted(ctx);
    const calls = ctx.spy.mock.calls.length;
    vi.advanceTimersByTime(100);
    expect(ctx.spy.mock.calls.length).toBe(calls);
  });

  it('unit: the pending render runs once, within about a second, and shows the latest state', async () => {
    const ctx = setup(60);
    await expectExhausted(ctx);
    const calls = ctx.spy.mock.calls.length;
    for (let i = 0; i < 7; i++) tick(ctx.recorder);
    await flush();
    const total = ctx.original().length;
    expect(ctx.rows()).toBeLessThan(total);
    vi.advanceTimersByTime(1100);
    expect(ctx.spy.mock.calls.length).toBe(calls + 1);
    expect(ctx.rows()).toBe(total);
    expect(ctx.host.textContent).toContain(`Messages: ${total}`);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore);
  });

  it('unit: the pending render shows the recorder as it is when it runs, including after clear', async () => {
    const ctx = setup(60);
    await expectExhausted(ctx);
    ctx.recorder.clear();
    await flush();
    vi.advanceTimersByTime(1100);
    expect(ctx.rows()).toBe(0);
    expect(ctx.host.textContent).toContain('Messages: 0');
  });

  it('unit: a pending timer waits again when the remaining renders still fill the budget', async () => {
    const ctx = setup(120);
    tick(ctx.recorder);
    await flush();
    tick(ctx.recorder);
    await flush();
    expect(vi.getTimerCount()).toBe(ctx.timersBefore + 1);

    const select = ctx.host.querySelector('select')!;
    select.value = 'notification';
    select.dispatchEvent(new Event('change'));
    expect(ctx.spy).toHaveBeenCalledTimes(3);

    vi.advanceTimersToNextTimer();
    expect(ctx.spy).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore + 1);
    ctx.recorder.clear();
    tick(ctx.recorder);
    await flush();
    expect(ctx.spy).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore + 1);

    vi.advanceTimersToNextTimer();
    expect(ctx.spy).toHaveBeenCalledTimes(4);
    expect(ctx.rows()).toBe(1);
    expect(ctx.host.textContent).toContain('Messages: 1');
    expect(vi.getTimerCount()).toBe(ctx.timersBefore);
  });

  it('unit: after the pending render ran, the next exhausted notification schedules a new pending render', async () => {
    const ctx = setup(250);
    tick(ctx.recorder);
    await flush();
    expect(ctx.spy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore + 1);
    vi.advanceTimersToNextTimer();
    expect(ctx.spy).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore);
    tick(ctx.recorder);
    await flush();
    expect(ctx.spy).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore + 1);
    const total = ctx.original().length;
    vi.advanceTimersToNextTimer();
    expect(ctx.spy).toHaveBeenCalledTimes(3);
    expect(ctx.rows()).toBe(total);
  });

  it('unit: the budget is available again once the window has passed', async () => {
    const ctx = setup(60);
    await expectExhausted(ctx);
    vi.advanceTimersByTime(1100);
    const calls = ctx.spy.mock.calls.length;
    vi.advanceTimersByTime(1100);
    tick(ctx.recorder);
    await flush();
    expect(ctx.spy.mock.calls.length).toBe(calls + 1);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore);
  });

  it('unit: the initial render on mount counts toward the budget', async () => {
    const ctx = setup(250);
    expect(ctx.spy).toHaveBeenCalledTimes(1);
    tick(ctx.recorder);
    await flush();
    expect(ctx.spy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore + 1);
  });
});

describe('render budget: user-triggered renders', () => {
  it('unit: a queued microtask waits for budget and then renders the latest messages', async () => {
    const ctx = setup(120);
    tick(ctx.recorder);
    const input = ctx.host.querySelector('input')!;
    input.value = 'notifications/';
    input.dispatchEvent(new Event('input'));
    expect(ctx.spy).toHaveBeenCalledTimes(2);
    expect(ctx.rows()).toBe(1);

    await flush();
    expect(ctx.spy).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore + 1);
    tick(ctx.recorder);
    await flush();
    expect(ctx.rows()).toBe(1);

    vi.advanceTimersToNextTimer();
    expect(ctx.spy).toHaveBeenCalledTimes(3);
    expect(ctx.rows()).toBe(2);
    expect(ctx.host.textContent).toContain('Messages: 3');
    expect(vi.getTimerCount()).toBe(ctx.timersBefore);
  });

  it('unit: the method filter renders immediately even when the budget is used up', async () => {
    const ctx = setup(60);
    await expectExhausted(ctx);
    const calls = ctx.spy.mock.calls.length;
    const input = ctx.host.querySelector('input')!;
    input.value = 'tools';
    input.dispatchEvent(new Event('input'));
    expect(ctx.spy.mock.calls.length).toBe(calls + 1);
    expect(ctx.rows()).toBe(1);
  });

  it('unit: the kind select renders immediately even when the budget is used up', async () => {
    const ctx = setup(60);
    await expectExhausted(ctx);
    const calls = ctx.spy.mock.calls.length;
    const select = ctx.host.querySelector('select')!;
    select.value = 'request';
    select.dispatchEvent(new Event('change'));
    expect(ctx.spy.mock.calls.length).toBe(calls + 1);
    expect(ctx.rows()).toBe(1);
  });

  it('unit: user-triggered renders count toward the budget', async () => {
    const ctx = setup(60);
    const input = ctx.host.querySelector('input')!;
    const select = ctx.host.querySelector('select')!;
    input.value = 'tools';
    input.dispatchEvent(new Event('input'));
    select.value = 'request';
    select.dispatchEvent(new Event('change'));
    input.value = 'tool';
    input.dispatchEvent(new Event('input'));
    expect(ctx.spy).toHaveBeenCalledTimes(4);
    tick(ctx.recorder);
    await flush();
    expect(ctx.spy).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore + 1);
  });
});

describe('render budget: unmount', () => {
  it('unit: unmount cancels the pending timer', async () => {
    const ctx = setup(60);
    await expectExhausted(ctx);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore + 1);
    ctx.panel.unmount();
    expect(vi.getTimerCount()).toBe(ctx.timersBefore);
  });

  it('unit: no render runs after unmount even when time passes', async () => {
    const ctx = setup(60);
    await expectExhausted(ctx);
    const calls = ctx.spy.mock.calls.length;
    ctx.panel.unmount();
    vi.advanceTimersByTime(5000);
    await flush();
    expect(ctx.spy.mock.calls.length).toBe(calls);
    expect(ctx.host.children).toHaveLength(0);
  });

  it('unit: notifications after unmount schedule neither a microtask nor a timer', async () => {
    const ctx = setup(60);
    await expectExhausted(ctx);
    ctx.panel.unmount();
    const calls = ctx.spy.mock.calls.length;
    tick(ctx.recorder);
    await flush();
    vi.advanceTimersByTime(5000);
    expect(ctx.spy.mock.calls.length).toBe(calls);
    expect(vi.getTimerCount()).toBe(ctx.timersBefore);
  });
});

describe('render budget: properties', () => {
  it('prop: renders started by notifications respect the 200 ms per 1000 ms budget and the last state is shown (200 scenarios)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let state = 987654321;
    const rand = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const costs = [0, 10, 60, 250];
    let throttled = 0;
    let sawPending = false;
    for (let scenario = 0; scenario < 200; scenario++) {
      const costPerRender = costs[Math.floor(rand() * costs.length)]!;
      const recorder = createRecorder();
      const original = recorder.entries.bind(recorder);
      const renders: Array<{ start: number; end: number }> = [];
      vi.spyOn(recorder, 'entries').mockImplementation(() => {
        const start = globalThis.performance.now();
        const result = original();
        vi.advanceTimersByTime(costPerRender);
        renders.push({ start, end: globalThis.performance.now() });
        return result;
      });
      const host = document.createElement('div');
      document.body.appendChild(host);
      const panel = mountInspector(host, recorder);
      sawPending = false;
      for (let step = 0; step < 24; step++) {
        const burst = 1 + Math.floor(rand() * 3);
        for (let i = 0; i < burst; i++) tick(recorder);
        await flush();
        if (vi.getTimerCount() === 1) sawPending = true;
        const gap = Math.floor(rand() * 400);
        vi.advanceTimersByTime(gap);
        expect(vi.getTimerCount(), `scenario ${scenario} step ${step}`).toBeLessThanOrEqual(1);
      }
      // Every render after the mount render was started by a notification (no user events here).
      for (let index = 1; index < renders.length; index++) {
        const current = renders[index]!;
        const used = renders.slice(0, index)
          .filter((render) => render.start > current.start - 1000)
          .reduce((sum, render) => sum + (render.end - render.start), 0);
        expect(used, `scenario ${scenario} render ${index}`).toBeLessThanOrEqual(200);
      }
      if (sawPending) throttled++;
      // Let any pending render run, then the panel must show the latest recorder state.
      vi.advanceTimersByTime(5000);
      await flush();
      vi.advanceTimersByTime(5000);
      const total = original().length;
      expect(host.querySelectorAll('li').length, `scenario ${scenario}`).toBe(total);
      expect(host.textContent).toContain(`Messages: ${total}`);
      expect(vi.getTimerCount()).toBe(0);
      panel.unmount();
      host.remove();
      vi.restoreAllMocks();
    }
    // Control: some scenarios really had a pending render, so the checks above are not vacuous.
    expect(throttled).toBeGreaterThan(20);
  }, 120_000);
});
