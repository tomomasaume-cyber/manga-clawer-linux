/**
 * PluginValidator - Validates JavaScript plugin structure and metadata
 * 
 * Ensures plugins meet security and structural requirements before loading.
 */

const vm = require('vm');

class PluginValidator {
  /**
   * Normalize plugin id for storage and connector registry (cross-platform file basename).
   * @param {unknown} raw
   * @returns {string}
   */
  static _normalizePluginId(raw) {
    let s = String(raw ?? '')
      .trim()
      .toLowerCase();
    if (!s) return '';
    // spaces and punctuation → single hyphen
    s = s.replace(/[^a-z0-9_-]+/g, '-').replace(/-+/g, '-');
    s = s.replace(/^-+|-+$/g, '');
    return s;
  }

  /**
   * Validate plugin source code
   * @param {string} source - Plugin source code
   * @returns {Object} Validation result { isValid, errorMessage, metadata }
   */
  validate(source) {
    if (!source || typeof source !== 'string') {
      return this._fail('Plugin source must be a non-empty string.');
    }

    if (Buffer.byteLength(source, 'utf8') > PluginValidator.MAX_PLUGIN_SOURCE_BYTES) {
      return this._fail(
        `Plugin source exceeds maximum allowed size (${PluginValidator.MAX_PLUGIN_SOURCE_BYTES} bytes).`,
      );
    }

    // Check for dangerous patterns & prototype sandbox escape vectors
    const dangerousPatterns = [
      /require\s*\(/,
      /process\./,
      /\bprocess\s*\[/,
      /child_process/,
      /fs\./,
      /eval\s*\(/,
      /Function\s*\(/,
      /__dirname/,
      /__filename/,
      /\.constructor\b/,
      /\bconstructor\s*\[/,
      /__proto__/,
      /\bglobalThis\b/,
      /\bReflect\b/,
      /\bProxy\b/,
      /\bWebAssembly\b/,
      /Object\s*\.\s*(?:getPrototypeOf|setPrototypeOf)\b/,
      /\bimport\s*\(/,
    ];

    for (const pattern of dangerousPatterns) {
      if (pattern.test(source)) {
        return this._fail(`Plugin contains forbidden pattern: ${pattern.source}`);
      }
    }

    // Try to parse and extract metadata
    try {
      const metadata = this._extractMetadata(source);
      return this._ok(metadata);
    } catch (e) {
      return this._fail(`Failed to extract metadata: ${e?.message || String(e)}`);
    }
  }

  /**
   * Extract and validate plugin metadata
   */
  _extractMetadata(source) {
    // Create a safe sandbox with string code generation disabled at V8 level
    const sandbox = {
      plugin: null,
      console: Object.freeze({
        log: () => {},
        warn: () => {},
        error: () => {}
      })
    };

    // Evaluate the plugin source in the sandbox
    const script = new vm.Script(source);
    const context = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
    });
    script.runInContext(context, { timeout: 1000 });

    // Top-level `const`/`let plugin = {...}` does not assign `sandbox.plugin` in vm
    // (only `var` does). Read the binding from the same context, matching mobile engines.
    const extractScript = new vm.Script(
      '(function(){ ' +
        'if (typeof plugin !== "undefined" && plugin !== null) return plugin; ' +
        'return null; ' +
        '})()'
    );
    const plugin = extractScript.runInContext(context, { timeout: 1000 });
    if (!plugin || typeof plugin !== 'object') {
      throw new Error('Plugin must export a "plugin" object at the top level.');
    }

    // Validate required fields
    const required = ['id', 'name', 'version', 'author', 'description', 'baseUrl'];
    for (const field of required) {
      if (!plugin[field] || typeof plugin[field] !== 'string') {
        throw new Error(`Plugin missing required field: ${field}`);
      }
    }

    // Normalize id (filename-safe, matches connector site ids); then validate
    const normalizedId = PluginValidator._normalizePluginId(plugin.id);
    if (!normalizedId) {
      throw new Error('Plugin id cannot be empty.');
    }
    if (normalizedId.length > PluginValidator.MAX_PLUGIN_ID_LENGTH) {
      throw new Error(`Plugin id exceeds maximum length (${PluginValidator.MAX_PLUGIN_ID_LENGTH} chars).`);
    }
    if (!/^[a-z0-9_-]+$/.test(normalizedId)) {
      throw new Error(
        'Plugin id must use only lowercase letters, digits, hyphen and underscore (e.g. my-site, site_v2).',
      );
    }

    // Validate version format
    if (!/^\d+\.\d+\.\d+$/.test(plugin.version)) {
      throw new Error('Plugin version must be in format major.minor.patch (e.g., 1.0.0)');
    }

    // Validate baseUrl is a valid HTTPS URL with hostname
    let parsedBaseUrl;
    try {
      parsedBaseUrl = new URL(plugin.baseUrl);
    } catch {
      parsedBaseUrl = null;
    }
    if (!parsedBaseUrl || parsedBaseUrl.protocol !== 'https:' || !parsedBaseUrl.hostname) {
      throw new Error('Plugin baseUrl must use HTTPS protocol.');
    }

    // Validate allowedDomains
    if (!Array.isArray(plugin.allowedDomains) || plugin.allowedDomains.length === 0) {
      throw new Error('Plugin must specify allowedDomains array with at least one domain.');
    }
    if (plugin.allowedDomains.length > PluginValidator.MAX_ALLOWED_DOMAINS) {
      throw new Error(`Plugin allowedDomains exceeds maximum count (${PluginValidator.MAX_ALLOWED_DOMAINS}).`);
    }
    const domains = plugin.allowedDomains.map((d) => (typeof d === 'string' ? d.trim() : ''));
    if (
      domains.some(
        (d) =>
          !d ||
          d.length > 253 ||
          /[\s/\\:?#@\u0000-\u001f\u007f]/.test(d) ||
          d.includes('..')
      )
    ) {
      throw new Error('Plugin allowedDomains must contain only valid non-empty domain strings.');
    }

    // Validate required functions
    const requiredFunctions = ['fetchManga', 'fetchChapterImages'];
    for (const funcName of requiredFunctions) {
      if (typeof plugin[funcName] !== 'function') {
        throw new Error(`Plugin must implement ${funcName} function.`);
      }
    }

    const rawRps = Number(plugin.requestsPerSecond);
    const requestsPerSecond =
      Number.isFinite(rawRps) && rawRps > 0 ? Math.min(50, Math.max(0.1, rawRps)) : 2.0;
    const rawBurst = Number(plugin.burstSize);
    const burstSize =
      Number.isFinite(rawBurst) && rawBurst > 0 ? Math.min(100, Math.max(1, Math.round(rawBurst))) : 5;
    const tags = Array.isArray(plugin.tags)
      ? plugin.tags
          .filter((t) => typeof t === 'string' && t.trim())
          .map((t) => t.trim().slice(0, 40))
          .slice(0, 20)
      : [];

    // Extract metadata
    return {
      id: normalizedId,
      name: plugin.name,
      version: plugin.version,
      author: plugin.author,
      description: plugin.description,
      baseUrl: plugin.baseUrl,
      allowedDomains: domains,
      icon: this._sanitizeOptionalUrl(plugin.icon),
      requestsPerSecond,
      burstSize,
      homepage: this._sanitizeOptionalUrl(plugin.homepage),
      supportUrl: this._sanitizeOptionalUrl(plugin.supportUrl),
      changelog: typeof plugin.changelog === 'string' ? plugin.changelog : null,
      tags,
      disabled: Boolean(plugin.disabled),
    };
  }

  _sanitizeOptionalUrl(val) {
    if (typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname) {
        return trimmed;
      }
    } catch {
      return null;
    }
    return null;
  }

  _ok(metadata) {
    return {
      isValid: true,
      metadata
    };
  }

  _fail(message, line = null) {
    return {
      isValid: false,
      errorMessage: message,
      errorLine: line
    };
  }
}

PluginValidator.MAX_PLUGIN_SOURCE_BYTES = 2 * 1024 * 1024;
PluginValidator.MAX_PLUGIN_ID_LENGTH = 64;
PluginValidator.MAX_ALLOWED_DOMAINS = 50;

module.exports = PluginValidator;
