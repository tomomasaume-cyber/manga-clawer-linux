'use strict';

const path = require('path');
const { app, BrowserWindow, Notification, ipcMain } = require('electron');
const { WorkflowEngine } = require('../lib/workflow/workflowEngine');
const { WorkflowScheduler } = require('../lib/workflow/workflowScheduler');
const { createAdapters } = require('../lib/workflow/adapters');

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CTRL_GLOBAL_RE = /[\x00-\x1f\x7f]/g;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ID_LENGTH = 128;
const MAX_TOKEN_LENGTH = 4096;

function isSafeOptionalId(val) {
  if (val === undefined || val === null || val === '') return true;
  return typeof val === 'string' && !CONTROL_CHAR_RE.test(val) && val.length <= MAX_ID_LENGTH;
}

function isSafeRequiredId(val) {
  return typeof val === 'string' && val.trim().length > 0 && !CONTROL_CHAR_RE.test(val) && val.length <= MAX_ID_LENGTH;
}

function sanitizePlainObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

let workflowEngine = null;
let workflowScheduler = null;

const {
  removeHandlerSafe: guardRemoveHandlerSafe,
  isWebContentsAlive,
  sendToSenderSafe: guardSendToSenderSafe,
} = require('./ipcGuards');

const removeHandlerSafe = (channel) => guardRemoveHandlerSafe(ipcMain, channel);
const sendToSenderSafe = (sender, channel, data) => guardSendToSenderSafe(sender, channel, data);

function getWorkflowEngine(ipc_context) {
  if (!workflowEngine) {
    const adapters = createAdapters({ connectors: ipc_context?.connectors, ipc_context });
    workflowEngine = new WorkflowEngine({ adapters });
  }
  return workflowEngine;
}

function getWorkflowScheduler(ipc_context) {
  if (!workflowScheduler) {
    workflowScheduler = new WorkflowScheduler({
      storagePath: path.join(app.getPath('userData'), 'workflow-schedules.json'),
      runWorkflow: (runId, graph, onEvent) => getWorkflowEngine(ipc_context).run(runId, graph, onEvent),
      onBroadcast: (payload) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (win && !win.isDestroyed() && isWebContentsAlive(win.webContents)) {
            try {
              win.webContents.send('workflow:scheduleUpdated', payload);
            } catch {
              /* ignore destroyed webContents send error */
            }
          }
        }
      },
      onNotify: ({ title, body }) => {
        try {
          if (Notification.isSupported()) {
            const safeTitle = String(title || '').replace(CTRL_GLOBAL_RE, ' ').trim().slice(0, 200);
            const safeBody = String(body || '').replace(CTRL_GLOBAL_RE, ' ').trim().slice(0, 500);
            new Notification({ title: safeTitle, body: safeBody }).show();
          }
        } catch {
          /* ignore notification errors */
        }
      },
    });
  }
  return workflowScheduler;
}

function stopWorkflowScheduler() {
  if (workflowScheduler) {
    workflowScheduler.stop();
  }
}

function registerWorkflowIpc(ipc_context) {
  const scheduler = getWorkflowScheduler(ipc_context);
  scheduler.start();

  removeHandlerSafe('workflow:run');
  ipcMain.handle('workflow:run', async (event, payload) => {
    try {
      const { runId, graph } = payload && typeof payload === 'object' ? payload : {};
      if (!isSafeOptionalId(runId)) {
        return { ok: false, error: 'runId không hợp lệ' };
      }
      const engine = getWorkflowEngine(ipc_context);
      const actualRunId = runId || `run_${Date.now()}`;

      // Run asynchronously so handle returns immediately with runId
      engine.run(actualRunId, graph, (evt) => {
        sendToSenderSafe(event?.sender, 'workflow:event', evt);
      }).catch((err) => {
        sendToSenderSafe(event?.sender, 'workflow:event', {
          runId: actualRunId,
          event: 'run_error',
          error: String(err?.message || err),
        });
      });

      return { ok: true, runId: actualRunId };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe('workflow:resume');
  ipcMain.handle('workflow:resume', async (event, payload) => {
    try {
      const { runId, graph, fromNodeId } = payload && typeof payload === 'object' ? payload : {};
      const engine = getWorkflowEngine(ipc_context);
      if (!isSafeRequiredId(runId) || !isSafeRequiredId(fromNodeId)) {
        return { ok: false, error: 'Thiếu hoặc sai runId / fromNodeId' };
      }

      engine.resume(runId, graph, fromNodeId, (evt) => {
        sendToSenderSafe(event?.sender, 'workflow:event', evt);
      }).catch((err) => {
        sendToSenderSafe(event?.sender, 'workflow:event', {
          runId,
          event: 'run_error',
          error: String(err?.message || err),
        });
      });

      return { ok: true, runId };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe('workflow:stop');
  ipcMain.handle('workflow:stop', async (_event, payload) => {
    try {
      const { runId } = payload && typeof payload === 'object' ? payload : {};
      const engine = getWorkflowEngine(ipc_context);
      const stopped = engine.stop(runId);
      return { ok: true, stopped };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe('workflow:getRun');
  ipcMain.handle('workflow:getRun', async (_event, payload) => {
    try {
      const { runId } = payload && typeof payload === 'object' ? payload : {};
      const engine = getWorkflowEngine(ipc_context);
      const run = engine.getRun(runId);
      return { ok: true, run };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe('workflow:detectGoogleDrive');
  ipcMain.handle('workflow:detectGoogleDrive', async () => {
    try {
      const { detectGoogleDriveLocalPath } = require('../lib/workflow/adapters');
      const detectedPath = detectGoogleDriveLocalPath();
      return { ok: true, detectedPath };
    } catch (err) {
      return { ok: false, error: String(err?.message || err), detectedPath: null };
    }
  });

  removeHandlerSafe('workflow:testGoogleDriveToken');
  ipcMain.handle('workflow:testGoogleDriveToken', async (_event, payload) => {
    try {
      const { accessToken } = payload && typeof payload === 'object' ? payload : {};
      if (typeof accessToken !== 'string') {
        return { ok: false, error: 'Access token trống' };
      }
      const token = accessToken.trim().replace(/^Bearer\s+/i, '');
      if (!token) {
        return { ok: false, error: 'Access token trống' };
      }
      if (CONTROL_CHAR_RE.test(token) || /\s/.test(token) || token.length > MAX_TOKEN_LENGTH) {
        return { ok: false, error: 'Access token không hợp lệ' };
      }
      const https = require('https');
      const MAX_RESPONSE_BYTES = 1024 * 1024;
      return new Promise((resolve) => {
        let settled = false;
        const finish = (res) => {
          if (settled) return;
          settled = true;
          resolve(res);
        };
        const req = https.request(
          'https://www.googleapis.com/drive/v3/about?fields=user',
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${token}`,
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) manga-crawler/3.0.44',
            },
            timeout: 10000,
          },
          (res) => {
            let data = '';
            let bytes = 0;
            res.on('data', (chunk) => {
              bytes += Buffer.byteLength(chunk);
              if (bytes > MAX_RESPONSE_BYTES) {
                req.destroy();
                finish({ ok: false, error: 'Phản hồi từ Google API vượt quá giới hạn 1MB' });
                return;
              }
              data += chunk;
            });
            res.on('end', () => {
              if (settled) return;
              try {
                const parsed = JSON.parse(data);
                if (res.statusCode >= 200 && res.statusCode < 300 && parsed.user) {
                  finish({
                    ok: true,
                    displayName: parsed.user.displayName,
                    emailAddress: parsed.user.emailAddress,
                    photoLink: parsed.user.photoLink,
                  });
                } else {
                  const errMsg =
                    parsed.error?.message ||
                    `HTTP ${res.statusCode}: Token không hợp lệ hoặc đã hết hạn`;
                  finish({ ok: false, error: errMsg });
                }
              } catch (e) {
                finish({
                  ok: false,
                  error: `Phản hồi không hợp lệ từ Google API (HTTP ${res.statusCode})`,
                });
              }
            });
          }
        );
        req.on('error', (err) =>
          finish({ ok: false, error: String(err?.message || err) || 'Lỗi mạng khi kết nối Google API' })
        );
        req.on('timeout', () => {
          req.destroy();
          finish({ ok: false, error: 'Hết thời gian chờ phản hồi từ Google API (10s)' });
        });
        req.end();
      });
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe('workflow:scheduleList');
  ipcMain.handle('workflow:scheduleList', async () => {
    try {
      const scheduler = getWorkflowScheduler(ipc_context);
      return { ok: true, schedules: scheduler.listSchedules() };
    } catch (err) {
      return { ok: false, error: String(err?.message || err), schedules: [] };
    }
  });

  removeHandlerSafe('workflow:scheduleUpsert');
  ipcMain.handle('workflow:scheduleUpsert', async (_event, payload) => {
    try {
      const scheduler = getWorkflowScheduler(ipc_context);
      const schedule = scheduler.upsertSchedule(sanitizePlainObject(payload));
      return { ok: true, schedule };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe('workflow:scheduleSyncGraph');
  ipcMain.handle('workflow:scheduleSyncGraph', async (_event, payload) => {
    try {
      const scheduler = getWorkflowScheduler(ipc_context);
      const updated = scheduler.syncWorkflowGraph(sanitizePlainObject(payload));
      return { ok: true, updated };
    } catch (err) {
      return { ok: false, error: String(err?.message || err), updated: false };
    }
  });

  removeHandlerSafe('workflow:scheduleDelete');
  ipcMain.handle('workflow:scheduleDelete', async (_event, payload) => {
    try {
      const { workflowId } = payload && typeof payload === 'object' ? payload : {};
      const scheduler = getWorkflowScheduler(ipc_context);
      const removed = scheduler.removeSchedule(workflowId);
      return { ok: true, removed };
    } catch (err) {
      return { ok: false, error: String(err?.message || err), removed: false };
    }
  });

  removeHandlerSafe('workflow:scheduleRunNow');
  ipcMain.handle('workflow:scheduleRunNow', async (_event, payload) => {
    try {
      const { workflowId } = payload && typeof payload === 'object' ? payload : {};
      const scheduler = getWorkflowScheduler(ipc_context);
      return await scheduler.triggerNow(workflowId);
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });

  removeHandlerSafe('workflow:scheduleHistory');
  ipcMain.handle('workflow:scheduleHistory', async (_event, payload) => {
    try {
      const { workflowId } = payload && typeof payload === 'object' ? payload : {};
      const scheduler = getWorkflowScheduler(ipc_context);
      return { ok: true, history: scheduler.getHistory(workflowId || null) };
    } catch (err) {
      return { ok: false, error: String(err?.message || err), history: [] };
    }
  });

  removeHandlerSafe('workflow:scheduleClearHistory');
  ipcMain.handle('workflow:scheduleClearHistory', async (_event, payload) => {
    try {
      const { workflowId } = payload && typeof payload === 'object' ? payload : {};
      const scheduler = getWorkflowScheduler(ipc_context);
      scheduler.clearHistory(workflowId || null);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  });
}

module.exports = { registerWorkflowIpc, stopWorkflowScheduler };
