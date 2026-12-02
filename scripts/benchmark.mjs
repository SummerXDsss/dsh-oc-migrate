// Isolated, synthetic migration benchmark. Only "cli-convert-v2" includes disk I/O and process startup.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { convertBundle } from '../packages/core/src/convert.mjs';
import { convertOpenCode } from '../packages/core/src/reverse.mjs';
import { FORMAT, foldSurface } from '../packages/core/src/protocol.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/dsh-oc-migrate.mjs', import.meta.url));
const target = path.join(path.parse(os.tmpdir()).root, 'dsh-synthetic-benchmark'); // Metadata only; never created.
const epoch = 1735689600000;
const block = text => ({ type: 'text', text });

function turnData(s, t) {
  const key = `${s}-${t}`;
  return {
    user: `第 ${key} 轮：请核对测试记录。\n记录仅用于本地性能测试。`,
    answer: `第 ${key} 轮已核对。\n${'这是一段合成正文。'.repeat(8)}`,
    reasoning: `核对样本 ${key}。`,
    call: t % 4 === 0 ? { id: `call-${key}`, input: { sample: key }, output: `样本 ${key} 匹配。` } : null,
  };
}

// The reverse direction starts from native-shaped OC records with no DSH restoration envelopes.
export function fixtures(sessions, turns) {
  const bundle = { format: FORMAT, version: 1, sessions: [] }, native = { v1: [], v2: [] };
  for (let s = 0; s < sessions; s++) {
    const id = `bench-${s}`, title = `合成会话 ${s}`, events = [], v1 = [], v2 = [];
    const event = (type, data, surface = false) => events.push({
      seq: events.length, time: epoch + events.length, type, data, ...(surface ? { surfaceOp: 'append' } : {}),
    });
    for (let t = 0; t < turns; t++) {
      const { user, answer, reasoning, call } = turnData(s, t);
      const userID = `user-${s}-${t}`, aid = `assistant-${s}-${t}`, turn = t + 1, step = 1;
      const time = { created: epoch + t * 10, completed: epoch + t * 10 + 1 };
      const chunks = [{ type: 'reasoning', text: reasoning }, block(answer)];
      const model = { providerID: 'deepseek', modelID: 'deepseek-chat' };
      const dshChunks = call ? [...chunks, { type: 'tool-call', id: call.id, name: 'lookup', arguments: JSON.stringify(call.input) }] : chunks;
      event('turn/start', { turn }); event('step/start', { turn, step });
      event('user/message', { id: userID, role: 'user', source: { kind: 'user' }, content: [block(user)] }, true);
      event('assistant/message', { turn, step, message: { id: aid, role: 'assistant', source: { kind: 'model', provider: model.providerID, model: model.modelID }, content: dshChunks }, stream: [] }, true);
      if (call) {
        event('tool/call', { turn, step, callId: call.id, name: 'lookup', arguments: JSON.stringify(call.input) });
        event('tool/result', { turn, step, message: { id: `result-${s}-${t}`, role: 'tool', toolCallId: call.id, source: { kind: 'tool', callId: call.id }, content: [block(call.output)] } }, true);
      }
      event('step/end', { turn, step }); event('turn/end', { turn, reason: { kind: 'completed' } });

      const v1part = (p, i, messageID) => ({ ...p, id: `${messageID}-p${i}`, sessionID: id, messageID });
      const v1chunks = call ? [...chunks, { type: 'tool', tool: 'lookup', callID: call.id, state: { status: 'completed', input: call.input, output: call.output, time: { start: time.created, end: time.completed }, title: 'lookup' } }] : chunks;
      const v2chunks = call ? [...chunks, { type: 'tool', name: 'lookup', id: call.id, executed: true, time, state: { status: 'completed', input: call.input, content: [block(call.output)] } }] : chunks;
      const tokens = { input: 24, output: 16, reasoning: 4, cache: { read: 0, write: 0 } }, finish = call ? 'tool-calls' : 'stop';
      v1.push({ info: { id: userID, role: 'user', sessionID: id, time: { created: time.created }, model, agent: 'build' }, parts: [v1part(block(user), 0, userID)] },
        { info: { id: aid, role: 'assistant', sessionID: id, parentID: userID, time, ...model, agent: 'build', mode: 'build', path: { cwd: target, root: target }, tokens, cost: 0, finish }, parts: v1chunks.map((p, i) => v1part(p, i, aid)) });
      v2.push({ id: userID, type: 'user', time: { created: time.created }, text: user },
        { id: aid, type: 'assistant', time, agent: 'build', model: { providerID: model.providerID, id: model.modelID }, tokens, cost: 0, finish, content: v2chunks });
    }
    bundle.sessions.push({ header: { id, version: 4, createdAt: epoch, isSeeded: false, cwd: target }, title, events, inheritedEventCount: 0, surfaceEventSeqs: foldSurface(events) });
    const info = { id, title, time: { created: epoch, updated: epoch + turns * 10 }, projectID: 'global' };
    native.v1.push({ info: { ...info, directory: target }, messages: v1 });
    native.v2.push({ info: { ...info, location: { directory: target } }, messages: v2 });
  }
  return { bundle, native };
}

// Check the actual payload of every turn after (never during) each measured pass.
export function checkForward(transcripts, sessions, turns) {
  assert.equal(transcripts.length, sessions);
  assert.equal(new Set(transcripts.map(x => x.info.id)).size, sessions);
  for (const [s, transcript] of transcripts.entries()) {
    assert.equal(transcript.info.metadata.dshMigration.sourceID, `bench-${s}`);
    assert.equal(transcript.messages.length, 2 * turns);
    for (let t = 0; t < turns; t++) {
      const expected = turnData(s, t), [u, a] = transcript.messages.slice(2*t, 2*t+2);
      assert.equal(u.parts ? u.parts[0].text : u.text, expected.user);
      const parts = a.parts ?? a.content;
      assert.equal(parts.find(p => p.type === 'reasoning')?.text, expected.reasoning);
      assert.equal(parts.find(p => p.type === 'text')?.text, expected.answer);
      const tools = parts.filter(p => p.type === 'tool');
      assert.equal(tools.length, Number(!!expected.call));
      if (expected.call) {
        const tool = tools[0];
        assert.equal(tool.callID ?? tool.id, expected.call.id);
        assert.equal(tool.state.status, 'completed');
        assert.deepEqual(tool.state.input, expected.call.input);
        assert.equal(tool.state.output ?? tool.state.content[0].text, expected.call.output);
      }
    }
  }
}

export function checkReverse(results, sessions, turns) {
  assert.equal(results.length, sessions);
  for (const [s, { sourceID, session, bytes }] of results.entries()) {
    assert.equal(sourceID, `bench-${s}`);
    assert.ok(bytes.length > 0);
    const surface = session.surfaceEventSeqs.map(seq => session.events[seq]);
    let i = 0;
    for (let t = 0; t < turns; t++) {
      const { user, answer, reasoning, call } = turnData(s, t);
      const u = surface[i++], a = surface[i++];
      assert.equal(u.type, 'user/message'); assert.deepEqual(u.data.content, [block(user)]);
      assert.equal(a.type, 'assistant/message');
      const content = a.data.message.content;
      assert.deepEqual(content, [{ type: 'reasoning', text: reasoning }, block(answer), ...(call ? [{ type: 'tool-call', id: call.id, name: 'lookup', arguments: JSON.stringify(call.input) }] : [])]);
      if (call) {
        const r = surface[i++];
        assert.equal(r.type, 'tool/result'); assert.equal(r.data.message.toolCallId, call.id);
        assert.deepEqual(r.data.message.content, [block(call.output)]);
      }
    }
    assert.equal(i, surface.length);
  }
}

export function stats(samplesMs, messageCount) {
  const sorted = [...samplesMs].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  const medianMs = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid-1] + sorted[mid]) / 2;
  const round = x => Number(x.toFixed(3));
  return { samplesMs: samplesMs.map(round), minMs: round(sorted[0]), medianMs: round(medianMs), maxMs: round(sorted.at(-1)), messagesPerSecond: Math.round(1000 * messageCount / medianMs) };
}

async function sample(config, name, inputBytes, operation, verify) {
  const durations = [];
  for (let i = -config.warmup; i < config.samples; i++) {
    const start = performance.now();
    const result = await operation();
    const elapsed = performance.now() - start;
    await verify(result);
    if (i >= 0) durations.push(elapsed);
  }
  return { name, inputBytes, ...stats(durations, config.sessions * config.turns * 2) };
}

export function options(argv) {
  const bounds = { sessions: [6, 1, 100], turns: [24, 1, 1000], samples: [7, 1, 100], warmup: [2, 0, 20] };
  const { values } = parseArgs({ args: argv, options: Object.fromEntries(Object.keys(bounds).map(key => [key, { type: 'string' }])) });
  const config = {};
  for (const [key, [fallback, min, max]] of Object.entries(bounds)) {
    const raw = values[key] ?? String(fallback), n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max) throw Error(`--${key} 需要 ${min}–${max} 的整数`);
    config[key] = n;
  }
  if (config.sessions * config.turns > 10000) throw Error('总轮数上限为 10000');
  return config;
}

async function benchmark(config) {
  const { sessions, turns } = config, { bundle, native } = fixtures(sessions, turns);
  const input = JSON.stringify(bundle), bytes = Buffer.byteLength(input), cases = [];
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-synthetic-bench-'));
  try {
    const source = path.join(root, 'bundle.json');
    await writeFile(source, input);
    for (const generation of ['v1', 'v2']) {
      cases.push(await sample(config, `core-dsh-to-${generation}`, bytes,
        () => convertBundle(bundle, { generation, directory: target }), xs => checkForward(xs.map(x => x.transcript), sessions, turns)));
      const transcripts = native[generation];
      cases.push(await sample(config, `core-${generation}-to-dsh`, Buffer.byteLength(JSON.stringify(transcripts)),
        () => transcripts.map(x => convertOpenCode(x)), xs => checkReverse(xs, sessions, turns)));
    }

    let iteration = 0;
    cases.push(await sample(config, 'cli-convert-v2', bytes, async () => {
      const out = path.join(root, `out-${iteration++}`);
      const { stdout } = await run(process.execPath, [cli, 'convert', source, '--directory', target, '--out', out, '--generation', 'v2'], {
        cwd: root, timeout: 120000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
      });
      return { out, stdout };
    }, async ({ out, stdout }) => {
      const entries = JSON.parse(stdout);
      assert.equal((await readdir(out)).length, sessions);
      const xs = await Promise.all(entries.map(({ sessionID }) => readFile(path.join(out, `${sessionID}.json`), 'utf8').then(JSON.parse)));
      checkForward(xs, sessions, turns);
      await rm(out, { recursive: true, force: true });
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  return {
    schemaVersion: 1,
    runtime: { node: process.version, platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model },
    workload: { ...config, messages: sessions * turns * 2, dshEvents: bundle.sessions.reduce((n, s) => n + s.events.length, 0), toolCalls: sessions * Math.ceil(turns / 4) },
    cases,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { console.log(JSON.stringify(await benchmark(options(process.argv.slice(2))), null, 2)); }
  catch (error) { console.error(error); process.exitCode = 1; }
}
