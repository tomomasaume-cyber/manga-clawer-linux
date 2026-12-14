'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    if (!((process.platform === 'darwin' || os.type() === 'Darwin') && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur))) {
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) return true;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') return true;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

const VALID_MODES = new Set(['interval', 'daily', 'weekly']);
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_WORKFLOW_ID_LEN = 128;
const MAX_SCHEDULES = 200;
const MAX_SCHEDULES_FILE_BYTES = 5 * 1024 * 1024;
const MAX_GRAPH_NODES = 500;
const MAX_GRAPH_EDGES = 2000;
const DISALLOWED_WORKFLOW_IDS = new Set(['__proto__', 'constructor', 'prototype']);

function isValidWorkflowId(id) {
  if (typeof id !== 'string' || CONTROL_CHAR_RE.test(id)) return false;
  const trimmed = id.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_WORKFLOW_ID_LEN && !DISALLOWED_WORKFLOW_IDS.has(trimmed);
}

const DEFAULT_SCHEDULE_CONFIG = Object.freeze({
  enabled: false,
  mode: 'interval',
  intervalMinutes: 60,
  timeOfDay: '08:00',
  daysOfWeek: [1, 3, 5],
  notifyOnComplete: true,
  notifyOnError: true,
});

function normalizeScheduleInput(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const mode = VALID_MODES.has(input.mode) ? input.mode : DEFAULT_SCHEDULE_CONFIG.mode;

  const parsedInterval = Number(input.intervalMinutes);
  const intervalMinutes = Number.isFinite(parsedInterval)
    ? Math.max(5, Math.min(10080, Math.round(parsedInterval)))
    : DEFAULT_SCHEDULE_CONFIG.intervalMinutes;

  const rawTime = typeof input.timeOfDay === 'string' ? input.timeOfDay.trim() : '';
  const timeOfDay = TIME_RE.test(rawTime) ? rawTime : DEFAULT_SCHEDULE_CONFIG.timeOfDay;

  let daysOfWeek;
  if (Array.isArray(input.daysOfWeek)) {
    const unique = new Set();
    for (const d of input.daysOfWeek) {
      const n = Number(d);
      if (Number.isInteger(n) && n >= 0 && n <= 6) {
        unique.add(n);
      }
    }
    daysOfWeek = [...unique].sort((a, b) => a - b);
    if (daysOfWeek.length === 0) {
      daysOfWeek = mode === 'weekly' ? [1] : [...DEFAULT_SCHEDULE_CONFIG.daysOfWeek];
    }
  } else {
    daysOfWeek = [...DEFAULT_SCHEDULE_CONFIG.daysOfWeek];
  }

  return {
    enabled: Boolean(input.enabled),
    mode,
    intervalMinutes,
    timeOfDay,
    daysOfWeek,
    notifyOnComplete:
      input.notifyOnComplete === undefined
        ? DEFAULT_SCHEDULE_CONFIG.notifyOnComplete
        : Boolean(input.notifyOnComplete),
    notifyOnError:
      input.notifyOnError === undefined
        ? DEFAULT_SCHEDULE_CONFIG.notifyOnError
        : Boolean(input.notifyOnError),
  };
}

function parseTimeOfDay(timeOfDay) {
  const match = TIME_RE.exec(typeof timeOfDay === 'string' ? timeOfDay.trim() : '');
  if (!match) return { hours: 8, minutes: 0 };
  return { hours: Number(match[1]), minutes: Number(match[2]) };
}

function computeNextRunAt(config, fromMs = Date.now()) {
  if (!config || !config.enabled) return null;
  const baseMs = Number.isFinite(fromMs) ? fromMs : Date.now();
  const normalized = normalizeScheduleInput({ ...config, enabled: true });

  if (normalized.mode === 'interval') {
    return baseMs + normalized.intervalMinutes * 60_000;
  }

  const { hours, minutes } = parseTimeOfDay(normalized.timeOfDay);
  const candidate = new Date(baseMs);
  candidate.setSeconds(0, 0);
  candidate.setHours(hours, minutes, 0, 0);

  if (normalized.mode === 'daily') {
    if (candidate.getTime() <= baseMs) {
      candidate.setDate(candidate.getDate() + 1);
    }
    return candidate.getTime();
  }

  // weekly
  const allowedDays = new Set(normalized.daysOfWeek);
  for (let offset = 0; offset <= 7; offset += 1) {
    const probe = new Date(candidate.getTime());
    probe.setDate(candidate.getDate() + offset);
    if (allowedDays.has(probe.getDay()) && probe.getTime() > baseMs) {
      return probe.getTime();
    }
  }

  return null;
}

class WorkflowScheduler {
  constructor({
    storagePath,
    runWorkflow,
    onBroadcast = () => {},
    onNotify = () => {},
    logger = console,
    now = () => Date.now(),
    tickMs = 30_000,
    maxHistory = 20,
  } = {}) {
    if (typeof storagePath !== 'string' || !storagePath.trim() || CONTROL_CHAR_RE.test(storagePath)) {
      throw new Error('WorkflowScheduler requires a valid storagePath');
    }
    if (typeof runWorkflow !== 'function') {
      throw new Error('WorkflowScheduler requires runWorkflow function');
    }

    this.storagePath = path.resolve(storagePath.trim());
    this.runWorkflow = runWorkflow;
    this.onBroadcast = onBroadcast;
    this.onNotify = onNotify;
    this.logger = logger;
    this.now = now;
    const parsedTick = Number(tickMs);
    this.tickMs = Number.isFinite(parsedTick) && parsedTick >= 10 ? Math.floor(parsedTick) : 30_000;
    const parsedHistory = Number(maxHistory);
    this.maxHistory = Number.isFinite(parsedHistory) && parsedHistory >= 1 ? Math.floor(parsedHistory) : 20;

    this.schedules = new Map(); // workflowId -> record
    this.history = [];
    this.activeRuns = new Set();
    this.timer = null;
    this.loaded = false;
  }

  load() {
    this.schedules.clear();
    this.history = [];

    const storageDir = path.dirname(this.storagePath);
    if (isSymlinkSync(storageDir) || hasUnsafeParentDir(this.storagePath)) {
      this.logger?.warn?.('[WorkflowScheduler] Skipping symlinked schedules directory');
      this.loaded = true;
      return;
    }

    let st = null;
    try {
      st = fs.lstatSync(this.storagePath);
    } catch {
      st = null;
    }

    if (st) {
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SCHEDULES_FILE_BYTES) {
        this.logger?.warn?.('[WorkflowScheduler] Skipping unsafe or oversized schedules file');
        this.loaded = true;
        return;
      }
      try {
        const raw = fs.readFileSync(this.storagePath, 'utf8');
        const parsed = JSON.parse(raw);
        const nowMs = this.now();
        let dirty = false;

        if (parsed && typeof parsed.schedules === 'object' && parsed.schedules !== null && !Array.isArray(parsed.schedules)) {
          for (const [wfId, rec] of Object.entries(parsed.schedules)) {
            if (this.schedules.size >= MAX_SCHEDULES) break;
            if (!isValidWorkflowId(wfId) || !rec || typeof rec !== 'object') continue;
            const config = normalizeScheduleInput(rec);
            let nextRunAt = Number.isFinite(rec.nextRunAt) ? rec.nextRunAt : null;

            if (config.enabled && (!Number.isFinite(nextRunAt) || nextRunAt <= nowMs)) {
              nextRunAt = computeNextRunAt(config, nowMs);
              dirty = true;
            } else if (!config.enabled && nextRunAt !== null) {
              nextRunAt = null;
              dirty = true;
            }

            this.schedules.set(wfId, {
              workflowId: wfId,
              workflowName: typeof rec.workflowName === 'string' ? rec.workflowName : wfId,
              graph: rec.graph && typeof rec.graph === 'object'
                ? {
                    nodes: Array.isArray(rec.graph.nodes) ? rec.graph.nodes.slice(0, MAX_GRAPH_NODES) : [],
                    edges: Array.isArray(rec.graph.edges) ? rec.graph.edges.slice(0, MAX_GRAPH_EDGES) : [],
                  }
                : { nodes: [], edges: [] },
              ...config,
              nextRunAt,
              lastRunAt: Number.isFinite(rec.lastRunAt) ? rec.lastRunAt : null,
              lastRunStatus: rec.lastRunStatus || null,
              lastRunDurationMs: Number.isFinite(rec.lastRunDurationMs) ? rec.lastRunDurationMs : null,
              lastError: typeof rec.lastError === 'string' ? rec.lastError : null,
              updatedAt: Number.isFinite(rec.updatedAt) ? rec.updatedAt : nowMs,
            });
          }
        }

        if (Array.isArray(parsed?.history)) {
          this.history = parsed.history
            .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
            .slice(0, this.maxHistory);
        }

        if (dirty) {
          this._persist();
        }
      } catch (err) {
        this.logger?.warn?.('[WorkflowScheduler] Failed to load schedules:', err.message);
      }
    }

    this.loaded = true;
  }

  _persist() {
    const dir = path.dirname(this.storagePath);
    if (isSymlinkSync(dir) || hasUnsafeParentDir(this.storagePath)) {
      this.logger?.error?.('[WorkflowScheduler] Refusing to persist schedules inside symlinked directory');
      return;
    }
    try {
      const existingStat = fs.lstatSync(this.storagePath);
      if (existingStat.isSymbolicLink()) {
        this.logger?.error?.('[WorkflowScheduler] Refusing to overwrite symlinked schedules file');
        return;
      }
    } catch {
      /* file does not exist yet */
    }
    const tmpPath = `${this.storagePath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    let tmpCreated = false;
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (hasUnsafeParentDir(this.storagePath) || isSymlinkSync(dir) || isSymlinkSync(this.storagePath)) {
        this.logger?.error?.('[WorkflowScheduler] Refusing to persist schedules to symlinked target');
        return;
      }
      const payload = {
        version: 1,
        schedules: Object.fromEntries(this.schedules.entries()),
        history: this.history.slice(0, this.maxHistory),
      };
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      tmpCreated = true;
      if (hasUnsafeParentDir(this.storagePath) || isSymlinkSync(dir) || isSymlinkSync(this.storagePath)) {
        throw new Error('Refusing to overwrite symlinked schedules target');
      }
      fs.renameSync(tmpPath, this.storagePath);
    } catch (err) {
      if (tmpCreated && !isSymlinkSync(tmpPath)) {
        try { fs.rmSync(tmpPath, { force: true }); } catch {}
      }
      this.logger?.error?.('[WorkflowScheduler] Failed to persist schedules:', err.message);
    }
  }

  _toSummary(record) {
    if (!record) return null;
    const nodeCount = Array.isArray(record.graph?.nodes) ? record.graph.nodes.length : 0;
    return {
      workflowId: record.workflowId,
      workflowName: record.workflowName,
      enabled: record.enabled,
      mode: record.mode,
      intervalMinutes: record.intervalMinutes,
      timeOfDay: record.timeOfDay,
      daysOfWeek: [...(record.daysOfWeek || [])],
      notifyOnComplete: record.notifyOnComplete,
      notifyOnError: record.notifyOnError,
      nextRunAt: record.nextRunAt,
      lastRunAt: record.lastRunAt,
      lastRunStatus: record.lastRunStatus,
      lastRunDurationMs: record.lastRunDurationMs,
      lastError: record.lastError,
      updatedAt: record.updatedAt,
      graphNodeCount: nodeCount,
      isRunning: this.activeRuns.has(record.workflowId),
    };
  }

  _emitUpdate(reason = 'updated', workflowId = null) {
    try {
      this.onBroadcast({
        reason,
        workflowId,
        schedules: this.listSchedules(),
        history: this.history.slice(0, this.maxHistory),
      });
    } catch (err) {
      this.logger?.warn?.('[WorkflowScheduler] Broadcast error:', err.message);
    }
  }

  start() {
    if (!this.loaded) {
      this.load();
    }
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((err) => {
        this.logger?.error?.('[WorkflowScheduler] Tick failed:', err.message);
      });
    }, this.tickMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  listSchedules() {
    if (!this.loaded) this.load();
    return Array.from(this.schedules.values()).map((r) => this._toSummary(r));
  }

  getSchedule(workflowId) {
    if (!this.loaded) this.load();
    const rec = this.schedules.get(workflowId);
    return this._toSummary(rec);
  }

  upsertSchedule(input) {
    if (!this.loaded) this.load();
    const { workflowId, workflowName, graph, config } = input && typeof input === 'object' ? input : {};
    if (!workflowId || typeof workflowId !== 'string' || !workflowId.trim()) {
      throw new Error('workflowId is required');
    }
    if (!isValidWorkflowId(workflowId)) {
      throw new Error('workflowId is invalid');
    }

    const existing = this.schedules.get(workflowId);
    if (!existing && this.schedules.size >= MAX_SCHEDULES) {
      throw new Error('Maximum number of workflow schedules reached');
    }
    const nowMs = this.now();
    const normalized = normalizeScheduleInput(config !== undefined ? config : existing);
    const resolvedGraph = graph && typeof graph === 'object'
      ? {
          nodes: Array.isArray(graph.nodes) ? graph.nodes.slice(0, MAX_GRAPH_NODES) : [],
          edges: Array.isArray(graph.edges) ? graph.edges.slice(0, MAX_GRAPH_EDGES) : [],
        }
      : existing?.graph || { nodes: [], edges: [] };

    const record = {
      workflowId,
      workflowName:
        typeof workflowName === 'string' && workflowName.trim()
          ? workflowName.trim()
          : existing?.workflowName || workflowId,
      graph: resolvedGraph,
      ...normalized,
      nextRunAt: computeNextRunAt(normalized, nowMs),
      lastRunAt: existing?.lastRunAt ?? null,
      lastRunStatus: existing?.lastRunStatus ?? null,
      lastRunDurationMs: existing?.lastRunDurationMs ?? null,
      lastError: existing?.lastError ?? null,
      updatedAt: nowMs,
    };

    this.schedules.set(workflowId, record);
    this._persist();
    this._emitUpdate('upsert', workflowId);
    return this._toSummary(record);
  }

  syncWorkflowGraph(input) {
    if (!input || typeof input !== 'object') return false;
    const { workflowId, workflowName, graph } = input;
    if (!this.loaded) this.load();
    const existing = this.schedules.get(workflowId);
    if (!existing) return false;

    if (typeof workflowName === 'string' && workflowName.trim()) {
      existing.workflowName = workflowName.trim();
    }
    if (graph && typeof graph === 'object') {
      existing.graph = {
        nodes: Array.isArray(graph.nodes) ? graph.nodes.slice(0, MAX_GRAPH_NODES) : [],
        edges: Array.isArray(graph.edges) ? graph.edges.slice(0, MAX_GRAPH_EDGES) : [],
      };
    }
    existing.updatedAt = this.now();
    this._persist();
    this._emitUpdate('sync', workflowId);
    return true;
  }

  removeSchedule(workflowId) {
    if (!this.loaded) this.load();
    if (!workflowId || !this.schedules.has(workflowId)) return false;
    this.schedules.delete(workflowId);
    this._persist();
    this._emitUpdate('delete', workflowId);
    return true;
  }

  getHistory(workflowId = null) {
    if (!this.loaded) this.load();
    if (!workflowId) return [...this.history];
    return this.history.filter((entry) => entry.workflowId === workflowId);
  }

  clearHistory(workflowId = null) {
    if (!this.loaded) this.load();
    if (workflowId) {
      this.history = this.history.filter((entry) => entry.workflowId !== workflowId);
    } else {
      this.history = [];
    }
    this._persist();
    this._emitUpdate('clearHistory', workflowId);
  }

  async triggerNow(workflowId) {
    if (!this.loaded) this.load();
    const record = this.schedules.get(workflowId);
    if (!record) {
      return { ok: false, error: 'Schedule not found for workflow' };
    }
    if (!Array.isArray(record.graph?.nodes) || record.graph.nodes.length === 0) {
      return { ok: false, error: 'Workflow graph is empty' };
    }
    if (this.activeRuns.has(workflowId)) {
      return { ok: false, error: 'Workflow is already running' };
    }

    const result = await this._executeScheduledWorkflow(workflowId, 'manual');
    return { ok: true, ...result };
  }

  async tick() {
    if (!this.loaded) this.load();
    const nowMs = this.now();
    const dueIds = [];

    for (const record of this.schedules.values()) {
      if (!record.enabled) continue;
      if (this.activeRuns.has(record.workflowId)) continue;
      if (!Array.isArray(record.graph?.nodes) || record.graph.nodes.length === 0) continue;
      if (!Number.isFinite(record.nextRunAt) || record.nextRunAt > nowMs) continue;

      // Advance nextRunAt immediately before launching async execution to avoid duplicate triggers
      record.nextRunAt = computeNextRunAt(record, nowMs);
      dueIds.push(record.workflowId);
    }

    if (dueIds.length > 0) {
      this._persist();
    }

    await Promise.all(dueIds.map((wfId) => this._executeScheduledWorkflow(wfId, 'schedule')));
    return dueIds;
  }

  async _executeScheduledWorkflow(workflowId, trigger = 'schedule') {
    const record = this.schedules.get(workflowId);
    if (!record) {
      return { status: 'error', error: 'Schedule not found' };
    }

    const startMs = this.now();
    const runId = `sched_${workflowId}_${startMs}`;
    this.activeRuns.add(workflowId);
    this._emitUpdate('started', workflowId);

    let capturedError = null;
    let status = 'success';

    try {
      const result = await this.runWorkflow(runId, record.graph, (evt) => {
        if (!evt) return;
        if ((evt.event === 'run_error' || evt.event === 'failed') && evt.error) {
          capturedError = String(evt.error);
        }
      });

      if (result && (result.status === 'failed' || result.status === 'stopped')) {
        status = 'error';
        if (!capturedError) {
          capturedError = result.status === 'stopped' ? 'Workflow stopped' : 'Workflow execution failed';
        }
      }
    } catch (err) {
      status = 'error';
      capturedError = err?.message || String(err);
    } finally {
      this.activeRuns.delete(workflowId);
    }

    const finishMs = this.now();
    const durationMs = Math.max(0, finishMs - startMs);

    const latest = this.schedules.get(workflowId);
    if (latest) {
      latest.lastRunAt = finishMs;
      latest.lastRunStatus = status;
      latest.lastRunDurationMs = durationMs;
      latest.lastError = status === 'error' ? capturedError : null;
    }

    const entry = {
      id: `${runId}_${crypto.randomBytes(4).toString('hex')}`,
      workflowId,
      workflowName: latest?.workflowName || record.workflowName,
      runId,
      trigger,
      status,
      startedAt: startMs,
      finishedAt: finishMs,
      durationMs,
      error: status === 'error' ? capturedError : null,
    };

    this.history = [entry, ...this.history].slice(0, this.maxHistory);
    this._persist();
    this._emitUpdate('finished', workflowId);

    try {
      if (status === 'success' && (latest?.notifyOnComplete ?? record.notifyOnComplete)) {
        this.onNotify({
          isError: false,
          workflowId,
          title: `Workflow hoàn tất: ${entry.workflowName}`,
          body: `Đã chạy xong trong ${Math.round(durationMs / 1000)}s.`,
        });
      } else if (status === 'error' && (latest?.notifyOnError ?? record.notifyOnError)) {
        this.onNotify({
          isError: true,
          workflowId,
          title: `Workflow lỗi: ${entry.workflowName}`,
          body: capturedError || 'Đã xảy ra lỗi khi chạy định kỳ.',
        });
      }
    } catch (notifyErr) {
      this.logger?.warn?.('[WorkflowScheduler] Notify error:', notifyErr.message);
    }

    return { status, durationMs, error: capturedError };
  }
}

module.exports = {
  WorkflowScheduler,
  DEFAULT_SCHEDULE_CONFIG,
  normalizeScheduleInput,
  computeNextRunAt,
};
