const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  removeHandlerSafe,
  removeListenersSafe,
  resolveLiveWindow,
  isWebContentsAlive,
  sendToWindowSafe,
  sendToSenderSafe,
  showOpenDialogSafe,
  showSaveDialogSafe,
  writeTextAtomic,
  writeTextAtomicAsync,
} = require('../../../ipc/ipcGuards');

describe('electron/ipc/ipcGuards', () => {
  let tmpRoot;

  beforeAll(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-guards-test-'));
  });

  afterAll(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('removeHandlerSafe and removeListenersSafe ignore missing methods and throws', () => {
    expect(() => removeHandlerSafe(null, 'a:b')).not.toThrow();
    expect(() => removeHandlerSafe({}, 'a:b')).not.toThrow();
    expect(() => removeHandlerSafe({ removeHandler: () => { throw new Error('boom'); } }, 'a:b')).not.toThrow();

    const removedH = jest.fn();
    removeHandlerSafe({ removeHandler: removedH }, 'a:b');
    expect(removedH).toHaveBeenCalledWith('a:b');

    expect(() => removeListenersSafe(null, 'a:c')).not.toThrow();
    expect(() => removeListenersSafe({ removeAllListeners: () => { throw new Error('boom'); } }, 'a:c')).not.toThrow();

    const removedL = jest.fn();
    removeListenersSafe({ removeAllListeners: removedL }, 'a:c');
    expect(removedL).toHaveBeenCalledWith('a:c');
  });

  test('resolveLiveWindow and isWebContentsAlive handle destroyed states and missing isDestroyed functions', () => {
    expect(resolveLiveWindow(null)).toBeNull();
    expect(resolveLiveWindow(() => null)).toBeNull();
    expect(resolveLiveWindow(() => ({ isDestroyed: () => true }))).toBeNull();

    const liveWin = { isDestroyed: () => false };
    expect(resolveLiveWindow(() => liveWin)).toBe(liveWin);
    const noMethodWin = { id: 'win' };
    expect(resolveLiveWindow(() => noMethodWin)).toBe(noMethodWin);

    expect(isWebContentsAlive(null)).toBe(false);
    expect(isWebContentsAlive({ isDestroyed: () => true })).toBe(false);
    expect(isWebContentsAlive({ isDestroyed: () => false })).toBe(true);
    expect(isWebContentsAlive({ send: jest.fn() })).toBe(true);
  });

  test('sendToWindowSafe and sendToSenderSafe handle missing isDestroyed, destroyed targets, and throws', () => {
    const mockSend = jest.fn();
    const minimalWin = { isDestroyed: () => false, webContents: { send: mockSend } };
    sendToWindowSafe(() => minimalWin, 'ch:1', { n: 1 });
    expect(mockSend).toHaveBeenCalledWith('ch:1', { n: 1 });

    const deadWcWin = {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => true, send: jest.fn() },
    };
    sendToWindowSafe(() => deadWcWin, 'ch:2', { n: 2 });
    expect(deadWcWin.webContents.send).not.toHaveBeenCalled();

    const throwingSender = {
      isDestroyed: () => false,
      send: jest.fn(() => { throw new Error('closed'); }),
    };
    expect(() => sendToSenderSafe(throwingSender, 'ch:3', {})).not.toThrow();

    const deadSender = { isDestroyed: () => true, send: jest.fn() };
    sendToSenderSafe(deadSender, 'ch:4', {});
    expect(deadSender.send).not.toHaveBeenCalled();
  });

  test('showOpenDialogSafe and showSaveDialogSafe pass window only when live', async () => {
    const dialog = {
      showOpenDialog: jest.fn(async () => ({ canceled: true, filePaths: [] })),
      showSaveDialog: jest.fn(async () => ({ canceled: true, filePath: '' })),
    };
    const win = { id: 'live' };

    await showOpenDialogSafe(dialog, null, { properties: ['openFile'] });
    expect(dialog.showOpenDialog).toHaveBeenCalledWith({ properties: ['openFile'] });

    await showOpenDialogSafe(dialog, win, { properties: ['openFile'] });
    expect(dialog.showOpenDialog).toHaveBeenCalledWith(win, { properties: ['openFile'] });

    await showSaveDialogSafe(dialog, null, { defaultPath: 'a.json' });
    expect(dialog.showSaveDialog).toHaveBeenCalledWith({ defaultPath: 'a.json' });

    await showSaveDialogSafe(dialog, win, { defaultPath: 'a.json' });
    expect(dialog.showSaveDialog).toHaveBeenCalledWith(win, { defaultPath: 'a.json' });
  });

  test('writeTextAtomic and writeTextAtomicAsync persist via rename and clean up tmp on failure', async () => {
    const syncOut = path.join(tmpRoot, 'nested', 'sync.json');
    const asyncOut = path.join(tmpRoot, 'nested', 'async.json');

    writeTextAtomic(syncOut, '{"s":1}');
    await writeTextAtomicAsync(asyncOut, '{"a":2}');

    expect(fs.readFileSync(syncOut, 'utf8')).toBe('{"s":1}');
    expect(fs.readFileSync(asyncOut, 'utf8')).toBe('{"a":2}');
    expect(fs.readdirSync(path.join(tmpRoot, 'nested')).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });
});
