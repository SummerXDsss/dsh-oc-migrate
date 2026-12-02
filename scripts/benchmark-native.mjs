// Compare the first real forward import from two source snapshots, never a user's OpenCode DB.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { fixture } from '../test/fixture.mjs';

const exec = promisify(execFile), self = fileURLToPath(import.meta.url);
const load = (root, relative) => import(pathToFileURL(path.join(root, relative)).href);
const sha = data => createHash('sha256').update(data).digest('hex');
const usage = 'node scripts/benchmark-native.mjs --baseline DIR --candidate DIR --v1 BINARY --v2 BINARY [--samples 3]';
const round = n => Number(n.toFixed(3));
function sampleInput() {
  const bundle = fixture({ id: 'bench-native-fresh' }), session = bundle.sessions[0];
  session.project = { name: '合成性能项目', directory: session.header.cwd };
  return bundle;
}

async function worker([source, binary, generation, directory]) {
  const home = process.env.HOME, db = path.join(home, 'opencode.db');
  assert.equal(process.env.OPENCODE_DB, db);
  assert.equal(process.env.XDG_DATA_HOME, path.join(home, 'data'));
  // Run the native discovery command first. No migration starts if the CLI points elsewhere.
  const query = generation === 'v1' ? ['db', 'path', '--pure'] : ['debug', 'paths', 'db'];
  const { stdout } = await exec(binary, query, { cwd: directory, timeout: 120000, windowsHide: true });
  assert.equal(path.normalize(stdout.trim()), path.normalize(db), '原生 CLI 数据库未指向指定临时文件');

  const { MigrationStore } = await load(source, 'packages/middleware/src/store.mjs');
  const { createCliClient, verifyTranscript } = await load(source, 'packages/opencode-client/src/index.mjs');
  const { convertBundle } = await load(source, 'packages/core/src/convert.mjs');
  const config = { directory, generation, binary, state: path.join(home, 'jobs') };
  const client = await createCliClient(config), store = new MigrationStore({ ...config, client });
  const originalExport = client.export.bind(client), probes = { missing: 0, found: 0 };
  client.export = async id => {
    const transcript = await originalExport(id);
    if (transcript === null) probes.missing++; else probes.found++;
    return transcript;
  };
  const bundle = sampleInput();
  const start = performance.now();
  const report = await store.receive(bundle, { importNow: true });
  const elapsed = performance.now() - start;

  // This additional independent read and full content comparison are outside the measured interval.
  assert.equal(report.status, 'imported', report.error);
  assert.equal(report.sessions.length, 1);
  const [session] = report.sessions;
  assert.equal(session.owned, true); assert.equal(session.status, 'verified');
  assert.equal(session.receipt.status, 'imported-verified');
  const [{ transcript: expected }] = convertBundle(bundle, { directory, generation });
  const actual = await originalExport(session.sessionID);
  assert.ok(actual);
  verifyTranscript(expected, actual);
  const projectID = actual.info.projectID;
  assert.ok(projectID); assert.equal(report.projectNames.length, 1); assert.equal(report.projectNames[0].id, projectID);
  const global = projectID === 'global';
  if (global) assert.equal(report.projectNames[0].status, 'global-preserved');
  else {
    // Some 2.x versions give a plain directory a native project ID rather than using 'global'.
    assert.ok(['verified', 'existing-verified'].includes(report.projectNames[0].status));
    const project = (await client.listProjects()).find(p => p.id === projectID);
    assert.equal(project?.name, bundle.sessions[0].project.name, '独立回读的项目名与夹具不符');
  }
  return {
    ms: round(elapsed), cliVersion: client.version, isolatedDB: true,
    receipt: session.receipt.status, projectReceipt: report.projectNames[0].status,
    internalExportCalls: probes.missing + probes.found, internalMissing: probes.missing, internalFound: probes.found,
    projectKind: global ? 'global' : 'named', externalVerifiedExports: 1, externalProjectReads: global ? 0 : 1, verifiedMessages: actual.messages.length,
  };
}

async function oneSample(source, binary, generation, directory, root) {
  const home = await mkdtemp(path.join(root, 'home-')), temp = path.join(home, 'tmp');
  try {
    // A clean child process prevents inherited provider tokens, custom config, or server endpoints
    // from reaching either candidate. Keep only variables needed to run native programs.
    const env = {};
    for (const key of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'LANG', 'LC_ALL']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    Object.assign(env, {
      HOME: home, DSH_HOME: path.join(home, '.dsh'), USERPROFILE: home,
      APPDATA: path.join(home, 'roaming'), LOCALAPPDATA: path.join(home, 'local'),
      XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'),
      XDG_STATE_HOME: path.join(home, 'state'), XDG_CACHE_HOME: path.join(home, 'cache'),
      XDG_RUNTIME_DIR: path.join(home, 'runtime'), TMPDIR: temp, TEMP: temp, TMP: temp,
      OPENCODE_DB: path.join(home, 'opencode.db'), OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_CONFIG_CONTENT: '{}', OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    });
    await mkdir(temp, { mode: 0o700 }); await mkdir(env.XDG_RUNTIME_DIR, { mode: 0o700 });
    const { stdout } = await exec(process.execPath, [self, '--isolated-worker', source, binary, generation, directory], {
      env, cwd: directory, windowsHide: true, timeout: 600000, maxBuffer: 1024 * 1024,
    });
    return JSON.parse(stdout);
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 5 }); }
}

function summarize(rows) {
  const sorted = rows.map(r => r.ms).sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  const medianMs = sorted.length % 2 ? sorted[mid] : round((sorted[mid - 1] + sorted[mid]) / 2);
  return { medianMs, samplesMs: rows.map(r => r.ms), internalExportCalls: rows.map(r => r.internalExportCalls) };
}

async function main() {
  const { values } = parseArgs({ options: Object.fromEntries(['baseline', 'candidate', 'v1', 'v2', 'samples'].map(k => [k, { type: 'string' }])) });
  for (const key of ['baseline', 'candidate', 'v1', 'v2']) if (!values[key]) throw Error(usage);
  const count = String(values.samples ?? '3');
  if (!/^([1-9]|[1-9]\d|100)$/.test(count)) throw Error('--samples 需要 1–100 的整数');
  const sources = { baseline: path.resolve(values.baseline), candidate: path.resolve(values.candidate) };
  const bins = { v1: await realpath(values.v1), v2: await realpath(values.v2) };
  const code = {};
  for (const [key, source] of Object.entries(sources)) {
    code[key] = Object.fromEntries(await Promise.all(['packages/middleware/src/store.mjs', 'packages/opencode-client/src/index.mjs'].map(async f => [f, sha(await readFile(path.join(source, f)))])));
  }
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'dsh-native-ab-'));
  try {
    // Same non-Git target path throughout the suite: session IDs and target metadata match A and B.
    const directory = path.join(root, 'project');
    const rows = [];
    for (let i = 0; i < Number(count); i++) {
      const order = i % 2 ? ['candidate', 'baseline'] : ['baseline', 'candidate'];
      for (const generation of ['v1', 'v2']) for (const side of order) {
        console.error(`第 ${i+1}/${count} 轮 · ${generation} · ${side}`);
        await rm(directory, { recursive: true, force: true }); await mkdir(directory);
        rows.push({ sample: i + 1, generation, side, ...await oneSample(sources[side], bins[generation], generation, directory, root) });
      }
    }
    const summary = {};
    for (const generation of ['v1', 'v2']) summary[generation] = Object.fromEntries(Object.keys(sources).map(key =>
      [key, summarize(rows.filter(r => r.generation === generation && r.side === key))]));
    return { schemaVersion: 1, fixtureSha256: sha(JSON.stringify(sampleInput())), sourceFileSha256: code,
      runtime: { node: process.version, platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model },
      timedOperation: 'MigrationStore.receive(importNow=true), fresh isolated DB; independent native export + verification excluded',
      samplesPerArm: Number(count), rows, summary };
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
}

try {
  const result = process.argv[2] === '--isolated-worker' ? await worker(process.argv.slice(3)) : await main();
  console.log(JSON.stringify(result, null, 2));
} catch (error) { console.error(error.stderr || error.message); process.exitCode = 1; }
