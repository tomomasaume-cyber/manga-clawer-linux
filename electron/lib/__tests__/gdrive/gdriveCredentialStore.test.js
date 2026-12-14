const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCredentialStore } = require('../../gdrive/gdriveCredentialStore');

const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(`ENC:${s.split('').reverse().join('')}`),
  decryptString: (b) => {
    const s = b.toString();
    if (!s.startsWith('ENC:')) throw new Error('bad');
    return s.slice(4).split('').reverse().join('');
  },
};

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdcred-'));
  return path.join(dir, 'credentials.bin');
}

test('round-trip and persisted across instances', () => {
  const filePath = tmpFile();
  const a = createCredentialStore({ filePath, safeStorage: fakeSafeStorage });
  a.set('client_secret', 'SUPERSECRET');
  a.set('client_id', 'cid');
  const b = createCredentialStore({ filePath, safeStorage: fakeSafeStorage });
  expect(b.get('client_secret')).toBe('SUPERSECRET');
  expect(b.get('client_id')).toBe('cid');
  expect(fs.readFileSync(filePath, 'utf8')).not.toContain('SUPERSECRET');
});

test('delete and clear', () => {
  const filePath = tmpFile();
  const s = createCredentialStore({ filePath, safeStorage: fakeSafeStorage });
  s.set('a', '1');
  s.set('b', '2');
  s.delete('a');
  expect(s.get('a')).toBeNull();
  s.clear();
  expect(s.get('b')).toBeNull();
  expect(fs.existsSync(filePath)).toBe(false);
});

test('corrupt file yields empty store', () => {
  const filePath = tmpFile();
  fs.writeFileSync(filePath, 'garbage');
  const s = createCredentialStore({ filePath, safeStorage: fakeSafeStorage });
  expect(s.get('client_id')).toBeNull();
});

test('falls back to non-encrypted encoding when safeStorage unavailable', () => {
  const filePath = tmpFile();
  const s = createCredentialStore({ filePath, safeStorage: { isEncryptionAvailable: () => false }, logger: { warn() {} } });
  s.set('client_secret', 'SUPERSECRET');
  expect(fs.readFileSync(filePath, 'utf8')).not.toContain('SUPERSECRET');
  const s2 = createCredentialStore({ filePath, safeStorage: { isEncryptionAvailable: () => false }, logger: { warn() {} } });
  expect(s2.get('client_secret')).toBe('SUPERSECRET');
});
