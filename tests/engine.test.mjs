import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Run the actual embedded engine so the tests cannot drift to a separate build.
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const start = html.indexOf('function createEngine(');
const end = html.indexOf('function pulseApp(', start);
assert.ok(start > 0 && end > start, 'Missing embedded engine');
const createEngine = new Function(html.slice(start, end) + '\nreturn createEngine;')();

const base = 1740000000000;
const events = [
  { timestamp: base + 2000, level: 'ERROR', service: 'payment-api', status: 504,
    latency: 401, message: 'upstream timeout', traceId: 't1', spanId: 'db', parentSpanId: 'root' },
  { timestamp: base, level: 'WARN', service: 'gateway', status: 429,
    latency: 210, message: 'retry', traceId: 't1', spanId: 'root' },
  { timestamp: base + 1000, level: 'INFO', service: 'gateway', status: 200,
    latency: 92, message: 'ok', traceId: 't2', spans: [
      { id: 'a', service: 'gateway', offsetMs: 0, durationMs: 92 },
      { id: 'b', parent: 'a', service: 'cache', offsetMs: 8, durationMs: 10 }
    ] }
];

function client(cooperative = false) {
  let reply;
  const handle = createEngine(message => { reply = message; }, cooperative);
  async function send(type, options = {}, overrides = {}) {
    reply = null;
    const spec = { version: 1, q: '', regex: false, sort: 'time', dir: -1, ...overrides };
    await handle({ type, spec, ...options });
    assert.ok(reply, 'Engine did not respond to ' + type);
    return reply;
  }
  return {
    send,
    load: text => send('load', { file: new Blob([text]), cap: 50000, mode: 'auto' }),
    query: (q, opts) => send('query', {}, { q, ...opts })
  };
}

for (const cooperative of [false, true]) {
  test('Filtering, indexes and time order, cooperative=' + cooperative, async () => {
    const c = client(cooperative);
    const all = await c.load(JSON.stringify(events));
    assert.deepEqual([...all.slots], [0, 2, 1]);
    assert.deepEqual([all.p50, all.p95, all.p99], [210, 401, 401]);
    assert.equal(all.errors, 1);
    const filtered = await c.query('level:ERROR service:payment-api latency>250');
    assert.equal(filtered.candidates, 1);
    assert.deepEqual([...filtered.slots], [0]);
    assert.deepEqual([...(await c.query('status>=500 AND "timeout"')).slots], [0]);
    assert.deepEqual([...(await c.query('/TIMEOUT/i')).slots], [0]);
    assert.deepEqual([...(await c.query('retry|timeout', { regex: true })).slots], [0, 1]);
    assert.deepEqual([...(await c.query('level:ERROR OR service:gateway')).slots], [0, 2, 1]);
    assert.deepEqual([...(await c.query('NOT (level:WARN OR status>=500)')).slots], [2]);
    assert.deepEqual([...(await c.query('service:GATEWAY', { sort: 'latency', dir: 1 })).slots], [2, 1]);
    assert.deepEqual([...(await c.query('', { range: [base, base + 2000] })).slots], [2, 1]);
    for (const invalid of ['status>oops', 'level:', 'AND', 'unknown:1', '"open', '(level:INFO', '/(/i']) {
      assert.equal((await c.query(invalid)).type, 'error', invalid);
    }
  });
}

test('NDJSON, traces and export respect the current filter', async () => {
  const c = client();
  const all = await c.load(events.map(event => JSON.stringify(event)).join('\r\n'));
  assert.equal(all.size, 3);
  const linked = await c.send('inspect', { slot: 0, id: 1 });
  assert.equal(linked.spans.length, 2);
  assert.equal(linked.spans[1].start, 2000);
  const inline = await c.send('inspect', { slot: 2, id: 3 });
  assert.equal(inline.spans[1].start, 8);
  assert.equal(inline.spans[1].parent, 'a');
  await c.query('level:INFO');
  const json = await c.send('export', { format: 'json' });
  assert.deepEqual(JSON.parse(await json.blob.text()), [events[2]]);
});

test('Chunk boundaries preserve CSV quotes, line breaks and JSON strings', async () => {
  const c = client();
  const prefix = 'level,message,status\r\nWARN,"';
  const large = 'x'.repeat(131071 - prefix.length);
  const csv = prefix + large + '""end\nline",429\r\nINFO,"=1+1",200';
  assert.equal((await c.load(csv)).size, 2);
  const record = await c.send('inspect', { slot: 0, id: 1 });
  assert.equal(record.data.message, large + '"end\nline');
  const result = await c.send('export', { format: 'csv' });
  assert.ok((await result.blob.text()).includes("\"'=1+1\""));
  const obj = { message: 'x'.repeat(131064) + '}"more', tags: ['a', 'b'] };
  assert.equal((await c.load(JSON.stringify([obj]))).size, 1);
  assert.deepEqual((await c.send('inspect', { slot: 0, id: 1 })).data, obj);
});

test('An invalid replacement leaves the old dataset usable', async () => {
  const c = client();
  await c.load(JSON.stringify(events));
  for (const bad of ['[]', '[{}', '[{},]', '{"status":"bad"}', 'a,b\n"unfinished', 'a,b\none']) {
    assert.equal((await c.load(bad)).type, 'error', bad);
  }
  assert.equal((await c.query('')).size, events.length);
});

test('Latency and error spikes flag a single bucket with exact boundaries', async () => {
  const c = client();
  const input = Array.from({ length: 1200 }, (_, i) => {
    const spike = Math.floor(i / 10) === 60;
    return { timestamp: base + i, latency: spike ? 900 : 40, status: spike ? 503 : 200 };
  });
  const result = await c.load(JSON.stringify(input));
  assert.equal(result.alerts.length, 1);
  const [alert] = result.alerts;
  assert.deepEqual(alert.flags.map(flag => flag.name), ['Latency', 'Error rate']);
  assert.deepEqual([alert.start, alert.end], [base + 600, base + 610]);
  const zoom = await c.query('', { range: [alert.start, alert.end] });
  assert.equal(zoom.slots.length, 10);
  assert.equal(zoom.errors, 10);
});

test('250k slots, live eviction, stale IDs and capacity changes', async () => {
  const c = client();
  const initial = await c.send('load', { cap: 250000, total: 250000 });
  assert.equal(initial.slots.length, 250000);
  assert.equal(initial.slots[0], 249999);
  const after = await c.send('tick');
  assert.equal(after.size, 250000);
  assert.equal((await c.send('inspect', { slot: 0, id: 1 })).type, 'error');
  const current = await c.send('inspect', { slot: 0, id: 250001 });
  assert.ok(current.spans.length >= 6);
  const byLevel = await c.query('level:' + current.row.level);
  assert.ok(byLevel.slots.includes(0));
  assert.equal(byLevel.slots.length, byLevel.candidates);
  const reduced = await c.send('resize', { cap: 50000 });
  assert.equal(reduced.size, 50000);
  const expanded = await c.send('resize', { cap: 100000 });
  assert.equal(expanded.size, 50000);
  assert.equal(expanded.cap, 100000);
});
