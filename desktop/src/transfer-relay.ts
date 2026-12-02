// The two tools are always laid out source → destination, including reverse imports.
type Run = { id: string; direction?: string; status: string };
const labels = {
  idle: '待迁移', probing: '查找中', running: '迁移中', completed: '处理完成',
  partial: '部分需处理', failed: '需要处理', cancelled: '已停止', interrupted: '已中断', unknown: '查看记录', offline: '内核离线',
};
type Phase = keyof typeof labels;

const marks = {
  ready: '<path d="M174 22h8m-4-4 4 4-4 4"/>',
  completed: '<path d="m173 22 3 3 6-7"/>',
  attention: '<path d="M178 16v7m0 4v.3"/>',
  stopped: '<path d="M175.5 18v8m5-8v8"/>',
};

export function createTransferRelay(now = () => performance.now()) {
  let key = '', phase: Phase = 'idle', started = 0, landed = false;
  return {
    html(direction: string, probing: boolean, quick?: Run | null, offline = false) {
      const run = quick && (quick.direction ?? 'dsh-to-oc') === direction ? quick : null;
      let next: Phase = 'idle';
      if (offline) next = run?.status === 'interrupted' ? 'interrupted' : 'offline';
      else if (run?.status === 'running') next = 'running';
      else if (probing) next = 'probing';
      else if (run) next = Object.hasOwn(labels, run.status) ? run.status as Phase : 'unknown';
      const nextKey = direction + ':' + (run?.id ?? '');
      if (next !== phase || nextKey !== key) {
        // Reopening an old report must not replay the confirmation.
        landed = !!run?.id && next === 'completed' && phase === 'running' && nextKey === key;
        started = now(); phase = next; key = nextKey;
      }
      const mark = phase === 'completed' ? marks.completed : phase === 'partial' || phase === 'failed' ? marks.attention
        : phase === 'cancelled' || phase === 'interrupted' || phase === 'offline' ? marks.stopped : marks.ready;
      return `<div class="transfer-relay" data-state="${phase}"${landed ? ' data-landed' : ''}>
        <svg viewBox="0 0 192 44" aria-hidden="true" focusable="false">
          <path class="relay-return" d="M24 22h14l12 12h86l12-12h18"/>
          <path class="relay-track" d="M24 22h14l12-12h86l12 12h18"/>
          <path class="relay-ticks" d="M72 20v3m7-3v3m7-3v3m7-3v3m7-3v3m7-3v3m7-3v3"/>
          <g class="relay-port"><rect x="3" y="11" width="22" height="22" rx="5"/>
            <path class="relay-source" d="M9 18h7m-7 4h10m-10 4h7"/></g>
          <g class="relay-port relay-destination"><rect x="166" y="11" width="23" height="22" rx="5"/>
            <g class="relay-mark">${mark}</g></g>
          <g class="relay-packet"><path class="relay-trail" d="M-12 -1h5m-8 4h7"/>
            <path class="relay-sheet" d="M-4.5-6h6l3 3v9h-9z"/><path d="M.5-5v3h3m-6 2h4m-4 3h3"/></g>
        </svg><span class="relay-caption">${labels[phase]}</span>
      </div>`;
    },
    resume(element: HTMLElement | null) {
      // The desktop rebuilds its DOM on progress events. Seek the new CSS animation
      // to the same phase without an animation loop, even under a burst of snapshots.
      if (element && (phase === 'probing' || phase === 'running' || landed)) {
        element.style.setProperty('--relay-offset', `-${Math.max(0, Math.round(now() - started))}ms`);
      }
    },
  };
}
