import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkForward, checkReverse, fixtures, options, stats } from '../scripts/benchmark.mjs';
import { convertBundle } from '../packages/core/src/convert.mjs';
import { convertOpenCode } from '../packages/core/src/reverse.mjs';

const script = fileURLToPath(new URL('../scripts/benchmark.mjs', import.meta.url));

test('性能夹具在相同规模下可复现，校验能捕获正文或历史工具结果丢失', () => {
  const { bundle, native } = fixtures(1, 2);
  assert.deepEqual({ bundle, native }, fixtures(1, 2));
  const forward = convertBundle(bundle, { directory: bundle.sessions[0].header.cwd, generation: 'v1' }).map(x => x.transcript);
  checkForward(forward, 1, 2);
  forward[0].messages[0].parts[0].text = '不同的正文';
  assert.throws(() => checkForward(forward, 1, 2), assert.AssertionError);
  const reverse = native.v2.map(x => convertOpenCode(x));
  checkReverse(reverse, 1, 2);
  reverse[0].session.events.find(e => e.type === 'tool/result').data.message.content = [];
  assert.throws(() => checkReverse(reverse, 1, 2), assert.AssertionError);
});

test('基准统计保留原始顺序并正确处理偶数样本与无效参数', () => {
  assert.deepEqual(stats([4, 1, 3, 2], 12), { samplesMs: [4, 1, 3, 2], minMs: 1, medianMs: 2.5, maxMs: 4, messagesPerSecond: 4800 });
  assert.equal(stats([4, 1, 3], 12).medianMs, 3);
  for (const args of [['--samples', '0'], ['--warmup', '1.5'], ['--sessions', '99', '--turns', '1000']]) assert.throws(() => options(args));
});

test('小样本覆盖双向两代及真实 CLI：成功生成可读 JSON，不用耗时判定正确性', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [script, '--sessions', '2', '--turns', '2', '--samples', '1', '--warmup', '0']);
  const { workload, cases } = JSON.parse(stdout);
  assert.equal(workload.messages, 8);
  assert.equal(workload.toolCalls, 2);
  assert.deepEqual(cases.map(c => c.name), ['core-dsh-to-v1', 'core-v1-to-dsh', 'core-dsh-to-v2', 'core-v2-to-dsh', 'cli-convert-v2']);
  for (const scenario of cases) {
    assert.equal(scenario.samplesMs.length, 1);
    assert.equal(scenario.samplesMs[0], scenario.medianMs);
    assert.ok(scenario.inputBytes > 0);
  }
});
