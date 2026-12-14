'use strict';

/**
 * Workflow DAG Execution Engine
 * Manages run contexts, topological execution, passing outputs, checkpoints, and resume.
 */

const DISALLOWED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_RUN_HISTORY = 100;
const MAX_GRAPH_NODES = 500;
const MAX_GRAPH_EDGES = 2000;

class WorkflowEngine {
  constructor({ adapters = {} } = {}) {
    this.adapters = adapters && typeof adapters === 'object' ? adapters : {};
    this.runs = new Map(); // runId -> RunContext
    this.abortControllers = new Map(); // runId -> AbortController
  }

  _pruneOldRuns() {
    if (this.runs.size <= MAX_RUN_HISTORY) return;
    for (const [id, ctx] of this.runs.entries()) {
      if (this.runs.size <= MAX_RUN_HISTORY) break;
      if (ctx && ctx.status !== 'running' && !this.abortControllers.has(id)) {
        this.runs.delete(id);
      }
    }
  }

  getRun(runId) {
    return this.runs.get(runId) || null;
  }

  stop(runId) {
    if (!runId) {
      return false;
    }
    if (runId === 'all') {
      let stoppedAny = false;
      for (const [id, controller] of this.abortControllers.entries()) {
        controller.abort();
        const run = this.runs.get(id);
        if (run) {
          run.status = 'stopped';
        }
        stoppedAny = true;
      }
      return stoppedAny;
    }
    const controller = this.abortControllers.get(runId);
    if (controller) {
      controller.abort();
      const run = this.runs.get(runId);
      if (run) {
        run.status = 'stopped';
      }
      return true;
    }
    return false;
  }

  _computeTopologicalOrder(nodes, edges) {
    const inDegree = new Map();
    const adj = new Map();

    nodes.forEach((n) => {
      inDegree.set(n.id, 0);
      adj.set(n.id, []);
    });

    edges.forEach((e) => {
      if (inDegree.has(e.target)) {
        inDegree.set(e.target, inDegree.get(e.target) + 1);
      }
      if (adj.has(e.source)) {
        adj.get(e.source).push(e.target);
      }
    });

    const queue = nodes.filter((n) => inDegree.get(n.id) === 0).map((n) => n.id);
    const sorted = [];

    while (queue.length > 0) {
      const u = queue.shift();
      sorted.push(u);
      for (const v of adj.get(u) || []) {
        inDegree.set(v, inDegree.get(v) - 1);
        if (inDegree.get(v) === 0) {
          queue.push(v);
        }
      }
    }

    return sorted;
  }

  _sanitizeGraph(graph) {
    const safeGraph = graph && typeof graph === 'object' ? graph : {};
    const rawNodes = Array.isArray(safeGraph.nodes) ? safeGraph.nodes : [];
    const rawEdges = Array.isArray(safeGraph.edges) ? safeGraph.edges : [];
    const nodes = [];
    const seenNodeIds = new Set();
    for (const n of rawNodes) {
      if (nodes.length >= MAX_GRAPH_NODES) break;
      if (!n || typeof n !== 'object') continue;
      if (typeof n.id !== 'string' || !n.id || DISALLOWED_KEYS.has(n.id) || seenNodeIds.has(n.id)) continue;
      seenNodeIds.add(n.id);
      nodes.push(n);
    }
    const edges = [];
    for (const e of rawEdges) {
      if (edges.length >= MAX_GRAPH_EDGES) break;
      if (!e || typeof e !== 'object') continue;
      if (typeof e.source !== 'string' || typeof e.target !== 'string') continue;
      if (DISALLOWED_KEYS.has(e.source) || DISALLOWED_KEYS.has(e.target)) continue;
      edges.push(e);
    }
    return { nodes, edges };
  }

  _safeEmit(onEvent, payload) {
    if (typeof onEvent !== 'function') return;
    try {
      onEvent(payload);
    } catch {
      /* ignore event listener errors */
    }
  }

  _safeMergeObject(target, source) {
    if (!source || typeof source !== 'object') return;
    for (const key of Object.keys(source)) {
      if (DISALLOWED_KEYS.has(key)) continue;
      target[key] = source[key];
    }
  }

  async run(runId, graph, onEvent = () => {}) {
    const { nodes, edges } = this._sanitizeGraph(graph);
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const sortedIds = this._computeTopologicalOrder(nodes, edges);

    const runContext = {
      runId,
      status: 'running',
      startTime: Date.now(),
      nodeStates: {},
    };

    nodes.forEach((n) => {
      runContext.nodeStates[n.id] = {
        status: 'idle',
        outputData: null,
        error: null,
      };
    });

    this.runs.set(runId, runContext);
    this._pruneOldRuns();
    const abortController = new AbortController();
    this.abortControllers.set(runId, abortController);

    return this._executeNodes(runContext, sortedIds, nodeMap, edges, onEvent, abortController.signal);
  }

  async resume(runId, graph, fromNodeId, onEvent = () => {}) {
    let runContext = this.runs.get(runId);
    const { nodes, edges } = this._sanitizeGraph(graph);
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const sortedIds = this._computeTopologicalOrder(nodes, edges);

    if (!runContext) {
      runContext = {
        runId,
        status: 'running',
        startTime: Date.now(),
        nodeStates: {},
      };
      nodes.forEach((n) => {
        runContext.nodeStates[n.id] = {
          status: 'idle',
          outputData: null,
          error: null,
        };
      });
      this.runs.set(runId, runContext);
      this._pruneOldRuns();
    } else {
      runContext.status = 'running';
    }

    // Reset status for fromNodeId and all downstream dependent nodes
    const downstream = new Set();
    function collectDownstream(nodeId) {
      if (!nodeId || downstream.has(nodeId)) return;
      downstream.add(nodeId);
      edges.filter((e) => e.source === nodeId).forEach((e) => collectDownstream(e.target));
    }
    collectDownstream(fromNodeId);

    downstream.forEach((nid) => {
      if (!DISALLOWED_KEYS.has(nid) && Object.prototype.hasOwnProperty.call(runContext.nodeStates, nid)) {
        runContext.nodeStates[nid].status = 'idle';
        runContext.nodeStates[nid].error = null;
      }
    });

    const abortController = new AbortController();
    this.abortControllers.set(runId, abortController);

    return this._executeNodes(runContext, sortedIds, nodeMap, edges, onEvent, abortController.signal);
  }

  async _executeNodes(runContext, sortedIds, nodeMap, edges, onEvent, signal) {
    const incomingEdges = new Map();
    edges.forEach((e) => {
      if (!incomingEdges.has(e.target)) incomingEdges.set(e.target, []);
      incomingEdges.get(e.target).push(e);
    });

    for (const nodeId of sortedIds) {
      if (signal.aborted) {
        runContext.status = 'stopped';
        break;
      }

      const state = Object.prototype.hasOwnProperty.call(runContext.nodeStates, nodeId)
        ? runContext.nodeStates[nodeId]
        : null;
      if (state && (state.status === 'completed' || state.status === 'skipped')) {
        // Node already completed or skipped in previous run / checkpoint
        continue;
      }

      const node = nodeMap.get(nodeId);
      if (!node || !state) continue;

      // Gather inputs from incoming edges
      const inputs = {};
      const edgesIn = incomingEdges.get(nodeId) || [];
      for (const edge of edgesIn) {
        const parentState = Object.prototype.hasOwnProperty.call(runContext.nodeStates, edge.source)
          ? runContext.nodeStates[edge.source]
          : null;
        if (parentState && parentState.outputData) {
          const out = parentState.outputData;
          const hasOwnSource = typeof edge.sourceHandle === 'string'
            && !DISALLOWED_KEYS.has(edge.sourceHandle)
            && typeof out === 'object'
            && out !== null
            && Object.prototype.hasOwnProperty.call(out, edge.sourceHandle);
          const val = hasOwnSource ? out[edge.sourceHandle] : out;

          if (edge.targetHandle) {
            if (typeof edge.targetHandle === 'string' && !DISALLOWED_KEYS.has(edge.targetHandle)) {
              inputs[edge.targetHandle] = val;
            }
          } else if (typeof val === 'object' && val !== null) {
            this._safeMergeObject(inputs, val);
          } else {
            inputs.value = val;
          }

          if (typeof out === 'object' && out !== null) {
            if (!inputs.mangaTitle && out.mangaTitle) inputs.mangaTitle = out.mangaTitle;
            if (!inputs.coverUrl && out.coverUrl) inputs.coverUrl = out.coverUrl;
            if (!inputs.url && out.url) inputs.url = out.url;
            if (!inputs.chapter_list && out.chapter_list) inputs.chapter_list = out.chapter_list;
            if (!inputs.images_dir && out.images_dir) inputs.images_dir = out.images_dir;
            if (!inputs.baseSaveDir && out.baseSaveDir) inputs.baseSaveDir = out.baseSaveDir;
            if (!inputs.siteId && out.siteId) inputs.siteId = out.siteId;
            if (!inputs.mangaUrl && out.mangaUrl) inputs.mangaUrl = out.mangaUrl;
          }
        }
      }

      if (node.data?.disabled) {
        const now = Date.now();
        state.status = 'skipped';
        state.startedAt = now;
        state.completedAt = now;
        state.outputData = { ...inputs };
        this._safeEmit(onEvent, {
          runId: runContext.runId,
          nodeId,
          event: 'skipped',
          data: {
            ...inputs,
            message: `Đã bỏ qua khối "${node.data?.mangaTitle || node.type}"`,
          },
          timestamp: now,
        });
        continue;
      }

      state.status = 'running';
      state.startedAt = Date.now();
      this._safeEmit(onEvent, { runId: runContext.runId, nodeId, event: 'running', timestamp: Date.now() });

      try {
        const hasAdapter = typeof node.type === 'string'
          && !DISALLOWED_KEYS.has(node.type)
          && Object.prototype.hasOwnProperty.call(this.adapters, node.type)
          && typeof this.adapters[node.type] === 'function';
        const adapter = hasAdapter ? this.adapters[node.type] : null;
        if (!adapter) {
          throw new Error(`Không tìm thấy adapter cho loại node: ${node.type}`);
        }

        const outputData = await adapter(node, inputs, (progress) => {
          this._safeEmit(onEvent, { runId: runContext.runId, nodeId, event: 'progress', data: progress });
        }, signal);

        state.status = 'completed';
        state.outputData = outputData;
        state.completedAt = Date.now();
        this._safeEmit(onEvent, { runId: runContext.runId, nodeId, event: 'completed', data: outputData, timestamp: Date.now() });
      } catch (err) {
        state.error = err.message || String(err);
        state.status = 'failed';
        state.completedAt = Date.now();
        this._safeEmit(onEvent, { runId: runContext.runId, nodeId, event: 'failed', error: state.error, timestamp: Date.now() });

        if (!node.data?.continueOnError) {
          runContext.status = 'failed';
          runContext.endTime = Date.now();
          this.abortControllers.delete(runContext.runId);
          this._safeEmit(onEvent, {
            runId: runContext.runId,
            event: 'run_error',
            nodeId,
            error: state.error,
            timestamp: Date.now(),
          });
          return runContext;
        }
      }
    }

    if (runContext.status === 'running') {
      runContext.status = 'completed';
      runContext.endTime = Date.now();

      let targetPath = null;
      for (const state of Object.values(runContext.nodeStates || {})) {
        if (state.outputData?.book_file?.path) {
          targetPath = state.outputData.book_file.path;
        } else if (state.outputData?.images_dir) {
          targetPath = state.outputData.images_dir;
        }
      }

      this._safeEmit(onEvent, {
        runId: runContext.runId,
        event: 'all_completed',
        targetPath,
        timestamp: Date.now(),
      });
    } else if (runContext.status === 'stopped') {
      this._safeEmit(onEvent, {
        runId: runContext.runId,
        event: 'stopped',
        timestamp: Date.now(),
      });
    }

    this.abortControllers.delete(runContext.runId);
    return runContext;
  }
}

module.exports = { WorkflowEngine, MAX_GRAPH_NODES, MAX_GRAPH_EDGES };
