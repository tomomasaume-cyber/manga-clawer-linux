'use strict';

const crop = require('./actions/crop');
const desaturate = require('./actions/desaturate');
const deskew = require('./actions/deskew');
const splitPage = require('./actions/splitPage');

const ACTIONS = Object.freeze(Object.assign(Object.create(null), { crop, desaturate, deskew, splitPage }));
const MAX_PIPELINE_ACTIONS = 50;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function safePlainObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (UNSAFE_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function getAction(type) {
  return typeof type === 'string' && Object.prototype.hasOwnProperty.call(ACTIONS, type) ? ACTIONS[type] : null;
}

function listActionTypes() {
  return Object.keys(ACTIONS);
}

function normalizeActions(actions) {
  if (!Array.isArray(actions)) return [];
  return actions
    .filter((a) => a && typeof a === 'object' && getAction(a.type))
    .slice(0, MAX_PIPELINE_ACTIONS)
    .map((a, index) => {
      const def = getAction(a.type);
      return {
        id: String(a.id || `act_${index}`),
        type: a.type,
        enabled: a.enabled !== false,
        params: def.validate({ ...def.defaults, ...safePlainObject(a.params) }),
      };
    });
}

function resolveStepParams(action, override) {
  if (!action || typeof action !== 'object') {
    return { enabled: false, params: {} };
  }
  const def = getAction(action.type);
  if (!def) {
    return { enabled: false, params: {} };
  }
  const safeOverride = override && typeof override === 'object' ? override : null;
  const enabled = typeof safeOverride?.enabled === 'boolean' ? safeOverride.enabled : action.enabled !== false;
  const params = def.validate({
    ...def.defaults,
    ...safePlainObject(action.params),
    ...safePlainObject(safeOverride?.params),
  });
  return { enabled, params };
}

module.exports = { getAction, listActionTypes, normalizeActions, resolveStepParams, MAX_PIPELINE_ACTIONS };
