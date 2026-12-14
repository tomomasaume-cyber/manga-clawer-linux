const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  redactSensitiveText,
  redactSensitiveObject,
  createDiagnosticLogger,
} = require('../../shared/diagnosticLogger');

describe('diagnosticLogger redaction and rolling log files', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crawler-diag-logger-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('redactSensitiveText masks private blocks, bearer tokens, cookies, query secrets, JWTs, and API keys', () => {
    const raw = [
      'hello <private>my-super-secret</private> world',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig12345',
      'Cookie: cf_clearance=secret_cf_val; session_id=abc123',
      'Set-Cookie: auth=xyz987; Path=/; HttpOnly',
      'https://api.example.com?api_key=MY_KEY_123&token=TOK_999&password=pass1234',
      'openai=sk-proj1234567890abcdef123456 google=AIzaSyA1234567890abcdefghij github=ghp_1234567890abcdefghij123456',
    ].join('\n');

    const redacted = redactSensitiveText(raw);
    expect(redacted).not.toContain('my-super-secret');
    expect(redacted).not.toContain('secret_cf_val');
    expect(redacted).not.toContain('abc123');
    expect(redacted).not.toContain('xyz987');
    expect(redacted).not.toContain('MY_KEY_123');
    expect(redacted).not.toContain('TOK_999');
    expect(redacted).not.toContain('pass1234');
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(redacted).not.toContain('sk-proj1234567890abcdef123456');
    expect(redacted).not.toContain('AIzaSyA1234567890abcdefghij');
    expect(redacted).not.toContain('ghp_1234567890abcdefghij123456');
    expect(redacted).toContain('[REDACTED]');
  });

  test('redactSensitiveObject redacts secret fields recursively without mutating input or failing on circular refs', () => {
    const input = {
      siteId: 'mangadex',
      cookie: 'session=secret',
      nested: {
        apiKey: 'secret-key',
        authorization: 'Bearer abc',
        serviceRoleKey: 'srk-123',
        retries: 3,
      },
    };
    input.nested.self = input;

    const clean = redactSensitiveObject(input);
    expect(input.cookie).toBe('session=secret');
    expect(clean.siteId).toBe('mangadex');
    expect(clean.cookie).toBe('[REDACTED]');
    expect(clean.nested.apiKey).toBe('[REDACTED]');
    expect(clean.nested.authorization).toBe('[REDACTED]');
    expect(clean.nested.serviceRoleKey).toBe('[REDACTED]');
    expect(clean.nested.retries).toBe(3);
    expect(clean.nested.self).toBe('[Circular]');
  });

  test('writes timestamped redacted daily log entries and rotates files over maxFileBytes', () => {
    const fixedDate = new Date('2026-11-26T10:15:30.000Z');
    const logger = createDiagnosticLogger(() => tmpDir, {
      now: () => fixedDate,
      maxFileBytes: 120,
      maxDays: 7,
    });

    logger.write('info', 'Starting sync with token=SECRET_TOKEN_XYZ');
    logger.write('warn', 'Cookie: cf_clearance=supersecretcookievalue');
    logger.write('error', 'Download retry limit reached for chapter 12 with Bearer supersecretjwtvaluehere');
    logger.write('info', 'Rotating into next diagnostic part cleanly');

    const files = logger.listLogFiles();
    expect(files.length).toBeGreaterThanOrEqual(2);
    expect(files[0].name).toMatch(/^app-2026-11-26.*\.log$/);

    const recent = logger.readRecentLogs({ maxBytes: 16384 });
    expect(recent).not.toContain('SECRET_TOKEN_XYZ');
    expect(recent).not.toContain('supersecretcookievalue');
    expect(recent).not.toContain('supersecretjwtvaluehere');
    expect(recent).toContain('[INFO]');
    expect(recent).toContain('[ERROR]');
    expect(recent).toContain('Download retry limit reached');
  });

  test('pruneOldLogs deletes expired log files older than maxDays and preserves recent or unrelated files', () => {
    const oldLog = path.join(tmpDir, 'app-2026-11-10.log');
    const recentLog = path.join(tmpDir, 'app-2026-11-25.log');
    const noteTxt = path.join(tmpDir, 'keep-me.txt');
    fs.writeFileSync(oldLog, 'old log\n', 'utf8');
    fs.writeFileSync(recentLog, 'recent log\n', 'utf8');
    fs.writeFileSync(noteTxt, 'note\n', 'utf8');

    const oldTime = new Date('2026-11-10T12:00:00.000Z');
    const recentTime = new Date('2026-11-25T12:00:00.000Z');
    fs.utimesSync(oldLog, oldTime, oldTime);
    fs.utimesSync(recentLog, recentTime, recentTime);

    const logger = createDiagnosticLogger(() => tmpDir, {
      now: () => new Date('2026-11-26T12:00:00.000Z'),
      maxDays: 7,
    });

    const removed = logger.pruneOldLogs();
    expect(removed).toEqual(['app-2026-11-10.log']);
    expect(fs.existsSync(oldLog)).toBe(false);
    expect(fs.existsSync(recentLog)).toBe(true);
    expect(fs.existsSync(noteTxt)).toBe(true);
  });

  test('buildDiagnosticBundle produces sanitized bundle with appInfo, settingsSummary, logFiles, and recentLogs', () => {
    const logger = createDiagnosticLogger(() => tmpDir, {
      now: () => new Date('2026-11-26T12:00:00.000Z'),
    });
    logger.write('info', 'Ready', { apiKey: 'raw-secret-api-key' });

    const bundle = logger.buildDiagnosticBundle({
      appInfo: { version: '3.0.57', platform: 'darwin', arch: 'arm64' },
      settingsSummary: {
        minimizeToTray: true,
        zoomFactor: 1,
        token: 'should-be-redacted',
      },
    });

    expect(bundle.generatedAt).toBe('2026-11-26T12:00:00.000Z');
    expect(bundle.app).toMatchObject({ version: '3.0.57', platform: 'darwin', arch: 'arm64' });
    expect(bundle.settings.minimizeToTray).toBe(true);
    expect(bundle.settings.token).toBe('[REDACTED]');
    expect(bundle.logs.files).toHaveLength(1);
    expect(bundle.logs.totalBytes).toBeGreaterThan(0);
    expect(bundle.logs.recent).not.toContain('raw-secret-api-key');
  });
});
