import test from 'node:test';
import assert from 'node:assert/strict';
import { createTransferRelay } from '../desktop/src/transfer-relay.ts';

const forward = 'dsh-to-oc', reverse = 'oc-to-dsh';
const run = (status, id = 'job-a', direction = forward) => ({ id, status, direction });

test('只有当前方向的活动任务才进入传输态；检测与历史任务彼此独立', () => {
  const view = createTransferRelay();
  assert.match(view.html(forward, false), /data-state="idle"/);
  assert.match(view.html(reverse, true, run('completed')), /data-state="probing"/);
  assert.match(view.html(reverse, false, run('running')), /data-state="idle"/);
  assert.match(view.html(reverse, false, run('running', 'job-a', reverse)), /data-state="running"/);
  assert.match(view.html(forward, false, { id: 'v1', status: 'running' }), /data-state="running"/);
  assert.match(view.html(forward, true, run('running')), /data-state="running"/);
});

test('快照重绘和进度事件沿用同一条动画时间线；新任务从零开始', () => {
  let t = 10;
  const view = createTransferRelay(() => t);
  const styles = new Map(), node = { style: { setProperty: (k, v) => styles.set(k, v) } };
  const draw = (id, finished) => {
    view.html(forward, false, { ...run('running', id), finished });
    view.resume(node);
    return styles.get('--relay-offset');
  };
  assert.equal(draw('job-a', 0), '-0ms');
  t = 460; assert.equal(draw('job-a', 1), '-450ms');
  t = 1010; assert.equal(draw('job-a', 1), '-1000ms');
  t = 2070; assert.equal(draw('job-b', 0), '-0ms');
  assert.doesNotThrow(() => view.resume(null));
});

test('只在亲眼看到同一任务从运行到完成时落下确认标记', () => {
  const view = createTransferRelay();
  assert.doesNotMatch(view.html(forward, false, run('completed')), /data-landed/);
  view.html(forward, false, run('running'));
  assert.match(view.html(forward, false, run('completed')), /data-landed/);
  view.html(forward, false, run('running'));
  assert.doesNotMatch(view.html(forward, false, run('completed', 'other')), /data-landed/);
});

test('失败、部分结果、停止、中断以及未知状态不渲染成功图标，保留静态文字', () => {
  for (const [phase, copy] of [['failed', '需要处理'], ['partial', '部分需处理'], ['cancelled', '已停止'], ['interrupted', '已中断'], ['<invalid>', '查看记录']]) {
    const view = createTransferRelay();
    view.html(forward, false, run('running'));
    const html = view.html(forward, false, run(phase));
    assert.ok(html.includes(`<span class="relay-caption">${copy}</span>`));
    assert.doesNotMatch(html, /m173 22 3 3 6-7|data-landed|<invalid>|role="progressbar"/);
    assert.match(html, /aria-hidden="true" focusable="false"/);
    assert.match(html, /data-state="(?:failed|partial|cancelled|interrupted|unknown)"/);
  }
});
