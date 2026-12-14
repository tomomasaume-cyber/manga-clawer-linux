const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  WorkflowScheduler,
  DEFAULT_SCHEDULE_CONFIG,
  normalizeScheduleInput,
  computeNextRunAt,
} = require('../../workflow/workflowScheduler');

function makeTempStoragePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-scheduler-test-'));
  return {
    dir,
    storagePath: path.join(dir, 'workflow-schedules.json'),
  };
}

function makeSampleGraph(nodeCount = 2) {
  const nodes = Array.from({ length: nodeCount }, (_, idx) => ({
    id: `node_${idx + 1}`,
    type: idx === 0 ? 'folder_trigger' : 'pack_cbz',
    data: {},
  }));
  return { nodes, edges: [] };
}

describe('WorkflowScheduler helpers', () => {
  test('normalizeScheduleInput applies defaults and clamps/validates fields', () => {
    expect(DEFAULT_SCHEDULE_CONFIG).toMatchObject({
      enabled: false,
      mode: 'interval',
      intervalMinutes: 60,
      timeOfDay: '08:00',
      daysOfWeek: [1, 3, 5],
      notifyOnComplete: true,
      notifyOnError: true,
    });

    expect(normalizeScheduleInput()).toEqual(DEFAULT_SCHEDULE_CONFIG);

    expect(
      normalizeScheduleInput({
        enabled: true,
        mode: 'invalid_mode',
        intervalMinutes: 1,
        timeOfDay: '25:99',
        daysOfWeek: [9, 3, 1, 3, -1, 'x'],
        notifyOnComplete: false,
        notifyOnError: 0,
      })
    ).toEqual({
      enabled: true,
      mode: 'interval',
      intervalMinutes: 5,
      timeOfDay: '08:00',
      daysOfWeek: [1, 3],
      notifyOnComplete: false,
      notifyOnError: false,
    });

    expect(
      normalizeScheduleInput({
        mode: 'weekly',
        intervalMinutes: 999999,
        timeOfDay: '06:45',
        daysOfWeek: [],
      })
    ).toMatchObject({
      mode: 'weekly',
      intervalMinutes: 10080,
      timeOfDay: '06:45',
      daysOfWeek: [1],
    });
  });

  test('computeNextRunAt handles disabled, interval, daily, and weekly schedules', () => {
    expect(computeNextRunAt({ enabled: false, mode: 'interval', intervalMinutes: 30 }, Date.now())).toBeNull();

    const base = new Date(2026, 4, 15, 10, 30, 0, 0).getTime(); // Friday May 15 2026 10:30 local
    expect(computeNextRunAt({ enabled: true, mode: 'interval', intervalMinutes: 45 }, base)).toBe(
      base + 45 * 60_000
    );

    // Daily before timeOfDay -> same day
    const sameDayExpected = new Date(2026, 4, 15, 18, 15, 0, 0).getTime();
    expect(computeNextRunAt({ enabled: true, mode: 'daily', timeOfDay: '18:15' }, base)).toBe(
      sameDayExpected
    );

    // Daily at or after timeOfDay -> tomorrow
    const nextDayExpected = new Date(2026, 4, 16, 10, 30, 0, 0).getTime();
    expect(computeNextRunAt({ enabled: true, mode: 'daily', timeOfDay: '10:30' }, base)).toBe(
      nextDayExpected
    );

    // Weekly: today is Friday (5), target Monday (1) & Wednesday (3) -> next Monday (May 18)
    const nextMonExpected = new Date(2026, 4, 18, 9, 0, 0, 0).getTime();
    expect(
      computeNextRunAt(
        { enabled: true, mode: 'weekly', timeOfDay: '09:00', daysOfWeek: [1, 3] },
        base
      )
    ).toBe(nextMonExpected);

    // Weekly: today is Friday (5) in daysOfWeek and target is later today -> today
    const sameFriExpected = new Date(2026, 4, 15, 20, 0, 0, 0).getTime();
    expect(
      computeNextRunAt(
        { enabled: true, mode: 'weekly', timeOfDay: '20:00', daysOfWeek: [1, 5] },
        base
      )
    ).toBe(sameFriExpected);
  });
});

describe('WorkflowScheduler lifecycle & execution', () => {
  const tempDirs = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('persists schedules atomically and recomputes stale nextRunAt on startup load', () => {
    const { dir, storagePath } = makeTempStoragePath();
    tempDirs.push(dir);

    let nowMs = new Date(2026, 4, 15, 10, 0, 0, 0).getTime();
    const s1 = new WorkflowScheduler({
      storagePath,
      now: () => nowMs,
      runWorkflow: async () => ({ status: 'completed' }),
    });
    s1.load();

    const saved = s1.upsertSchedule({
      workflowId: 'wf_1',
      workflowName: 'Daily Crawl',
      graph: makeSampleGraph(2),
      config: { enabled: true, mode: 'interval', intervalMinutes: 30 },
    });

    expect(saved.nextRunAt).toBe(nowMs + 30 * 60_000);
    expect(saved.graphNodeCount).toBe(2);
    expect(saved.graph).toBeUndefined();
    expect(fs.existsSync(storagePath)).toBe(true);

    // Simulate app restart 2 hours later (persisted nextRunAt is now in the past)
    nowMs += 120 * 60_000;
    const s2 = new WorkflowScheduler({
      storagePath,
      now: () => nowMs,
      runWorkflow: async () => ({ status: 'completed' }),
    });
    s2.load();

    const restored = s2.getSchedule('wf_1');
    expect(restored).not.toBeNull();
    expect(restored.nextRunAt).toBe(nowMs + 30 * 60_000);
  });

  test('tick() fires due workflows, prevents overlap, records history, and notifies', async () => {
    const { dir, storagePath } = makeTempStoragePath();
    tempDirs.push(dir);

    let nowMs = 1_000_000;
    let resolveRun;
    const runs = [];
    const broadcasts = [];
    const notifications = [];

    const scheduler = new WorkflowScheduler({
      storagePath,
      now: () => nowMs,
      runWorkflow: (runId, graph, onEvent) => {
        runs.push({ runId, graph });
        onEvent({ runId, event: 'all_completed', timestamp: nowMs });
        return new Promise((resolve) => {
          resolveRun = resolve;
        });
      },
      onBroadcast: (payload) => broadcasts.push(payload),
      onNotify: (note) => notifications.push(note),
    });
    scheduler.load();

    scheduler.upsertSchedule({
      workflowId: 'wf_due',
      workflowName: 'Auto Pack',
      graph: makeSampleGraph(2),
      config: { enabled: true, mode: 'interval', intervalMinutes: 10, notifyOnComplete: true },
    });

    scheduler.upsertSchedule({
      workflowId: 'wf_disabled',
      workflowName: 'Paused',
      graph: makeSampleGraph(2),
      config: { enabled: false, mode: 'interval', intervalMinutes: 10 },
    });

    scheduler.upsertSchedule({
      workflowId: 'wf_empty',
      workflowName: 'Empty',
      graph: makeSampleGraph(0),
      config: { enabled: true, mode: 'interval', intervalMinutes: 10 },
    });

    // Advance past due time (10m)
    nowMs += 10 * 60_000;
    const tickPromise = scheduler.tick();

    // nextRunAt advances immediately while execution is in progress & overlap is blocked
    expect(runs).toHaveLength(1);
    expect(scheduler.getSchedule('wf_due').isRunning).toBe(true);
    expect(scheduler.getSchedule('wf_due').nextRunAt).toBe(nowMs + 10 * 60_000);

    await scheduler.tick();
    expect(runs).toHaveLength(1);

    nowMs += 2500;
    resolveRun({ status: 'completed' });
    await tickPromise;

    const after = scheduler.getSchedule('wf_due');
    expect(after.isRunning).toBe(false);
    expect(after.lastRunStatus).toBe('success');
    expect(after.lastRunAt).toBe(nowMs);

    const history = scheduler.getHistory('wf_due');
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      workflowId: 'wf_due',
      trigger: 'schedule',
      status: 'success',
      durationMs: 2500,
    });

    expect(notifications).toHaveLength(1);
    expect(notifications[0].isError).toBe(false);
    expect(broadcasts.length).toBeGreaterThanOrEqual(2);
  });

  test('detects failure from both resolved failed runContext and rejected promises', async () => {
    const { dir, storagePath } = makeTempStoragePath();
    tempDirs.push(dir);

    let nowMs = 2_000_000;
    let mode = 'resolved_fail';
    const notifications = [];

    const scheduler = new WorkflowScheduler({
      storagePath,
      now: () => nowMs,
      runWorkflow: async (runId, _graph, onEvent) => {
        if (mode === 'resolved_fail') {
          onEvent({ runId, event: 'run_error', error: 'Node timeout' });
          return { runId, status: 'failed' };
        }
        throw new Error('Disk full');
      },
      onNotify: (note) => notifications.push(note),
    });
    scheduler.load();

    scheduler.upsertSchedule({
      workflowId: 'wf_err',
      workflowName: 'Failing Flow',
      graph: makeSampleGraph(1),
      config: { enabled: true, mode: 'interval', intervalMinutes: 15, notifyOnError: true },
    });

    nowMs += 15 * 60_000;
    await scheduler.tick();

    expect(scheduler.getSchedule('wf_err').lastRunStatus).toBe('error');
    expect(scheduler.getSchedule('wf_err').lastError).toBe('Node timeout');
    expect(notifications[0].isError).toBe(true);

    mode = 'reject';
    nowMs += 1000;
    const manualRes = await scheduler.triggerNow('wf_err');
    expect(manualRes.ok).toBe(true);
    expect(manualRes.status).toBe('error');

    const history = scheduler.getHistory('wf_err');
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({
      trigger: 'manual',
      status: 'error',
      error: 'Disk full',
    });
  });

  test('supports triggerNow guards, syncWorkflowGraph, removeSchedule, history cap, and clearHistory', async () => {
    const { dir, storagePath } = makeTempStoragePath();
    tempDirs.push(dir);

    let nowMs = 3_000_000;
    const scheduler = new WorkflowScheduler({
      storagePath,
      maxHistory: 2,
      now: () => nowMs,
      runWorkflow: async () => ({ status: 'completed' }),
    });
    scheduler.load();

    const missingRes = await scheduler.triggerNow('unknown');
    expect(missingRes.ok).toBe(false);

    // syncWorkflowGraph ignores unscheduled workflows
    expect(
      scheduler.syncWorkflowGraph({
        workflowId: 'unscheduled',
        workflowName: 'X',
        graph: makeSampleGraph(1),
      })
    ).toBe(false);
    expect(scheduler.listSchedules()).toHaveLength(0);

    scheduler.upsertSchedule({
      workflowId: 'wf_a',
      workflowName: 'Flow A',
      graph: makeSampleGraph(1),
      config: { enabled: false },
    });
    scheduler.upsertSchedule({
      workflowId: 'wf_b',
      workflowName: 'Flow B',
      graph: makeSampleGraph(1),
      config: { enabled: false },
    });

    expect(
      scheduler.syncWorkflowGraph({
        workflowId: 'wf_a',
        workflowName: 'Flow A Renamed',
        graph: makeSampleGraph(4),
      })
    ).toBe(true);
    expect(scheduler.getSchedule('wf_a')).toMatchObject({
      workflowName: 'Flow A Renamed',
      graphNodeCount: 4,
    });

    await scheduler.triggerNow('wf_a');
    nowMs += 100;
    await scheduler.triggerNow('wf_b');
    nowMs += 100;
    await scheduler.triggerNow('wf_a');

    // maxHistory = 2 keeps newest 2 entries
    expect(scheduler.getHistory()).toHaveLength(2);
    expect(scheduler.getHistory().map((h) => h.workflowId)).toEqual(['wf_a', 'wf_b']);

    scheduler.clearHistory('wf_a');
    expect(scheduler.getHistory()).toHaveLength(1);
    expect(scheduler.getHistory()[0].workflowId).toBe('wf_b');

    expect(scheduler.removeSchedule('wf_a')).toBe(true);
    expect(scheduler.removeSchedule('wf_a')).toBe(false);
    expect(scheduler.getSchedule('wf_a')).toBeNull();
  });
});
