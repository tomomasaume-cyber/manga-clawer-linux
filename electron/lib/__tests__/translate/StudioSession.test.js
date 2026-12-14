const fs = require('fs');
const path = require('path');
const os = require('os');

// Mock electron app with mock-prefixed variable
const mockTmpDir = path.join(os.tmpdir(), `test-manga-session-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);

jest.mock('electron', () => ({
  app: {
    getPath: () => mockTmpDir,
  },
  ipcMain: {
    handle: jest.fn(),
  },
}));

const StudioSession = require('../../translate/StudioSession');

describe('StudioSession', () => {
  afterAll(() => {
    if (fs.existsSync(mockTmpDir)) {
      fs.rmSync(mockTmpDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    StudioSession.clearSession();
  });

  test('hasSession returns false when no session exists', () => {
    const res = StudioSession.hasSession();
    expect(res.hasSession).toBe(false);
  });

  test('saveSession writes session.json and stores dataUrls as blobs', () => {
    const sampleBase64 = Buffer.from('test-image-content').toString('base64');
    const sampleDataUrl = `data:image/png;base64,${sampleBase64}`;

    const sessionData = {
      activePageIndex: 0,
      pages: [
        {
          id: 'p1',
          filename: 'page1.png',
          imagePath: '/path/to/page1.png',
          cleanDataUrl: sampleDataUrl,
          layers: [
            {
              id: 'l1',
              text: 'Hello',
              translatedText: 'Xin chào',
            },
          ],
        },
      ],
    };

    const saveRes = StudioSession.saveSession(sessionData);
    expect(saveRes.success).toBe(true);
    expect(saveRes.pageCount).toBe(1);

    const hasRes = StudioSession.hasSession();
    expect(hasRes.hasSession).toBe(true);
    expect(hasRes.pageCount).toBe(1);

    // Verify session.json does NOT contain raw base64 dataUrl (content-addressed blob)
    const rawSession = JSON.parse(fs.readFileSync(StudioSession.getSessionFilePath(), 'utf-8'));
    expect(rawSession.pages[0].cleanDataUrl).toMatch(/^blob:\/\/[a-f0-9]{64}$/);

    // Verify loadSession restores original dataUrl
    const loadRes = StudioSession.loadSession();
    expect(loadRes.success).toBe(true);
    expect(loadRes.pages.length).toBe(1);
    expect(loadRes.pages[0].cleanDataUrl).toBe(sampleDataUrl);
    expect(loadRes.pages[0].layers[0].translatedText).toBe('Xin chào');
  });

  test('clearSession removes all session files', () => {
    StudioSession.saveSession({
      activePageIndex: 0,
      pages: [{ id: 'p1', filename: 'page1.png' }],
    });
    expect(StudioSession.hasSession().hasSession).toBe(true);

    const clearRes = StudioSession.clearSession();
    expect(clearRes.success).toBe(true);
    expect(StudioSession.hasSession().hasSession).toBe(false);
  });

  test('deletePageBlobs cleans unreferenced blobs', () => {
    const sampleBase64 = Buffer.from('blob-to-delete').toString('base64');
    const sampleDataUrl = `data:image/png;base64,${sampleBase64}`;

    const page = {
      id: 'p_del',
      imagePath: '/path/to/del.png',
      cleanDataUrl: sampleDataUrl,
    };

    StudioSession.saveSession({
      activePageIndex: 0,
      pages: [page],
    });

    const blobsDir = StudioSession.getBlobsDir();
    const hash = StudioSession.hashContent(sampleBase64);
    const blobPath = path.join(blobsDir, `${hash}.bin`);
    expect(fs.existsSync(blobPath)).toBe(true);

    // Now delete blobs for this page
    StudioSession.deletePageBlobs(page);
    expect(fs.existsSync(blobPath)).toBe(false);
  });

  test('saveSession with empty pages automatically clears session', () => {
    StudioSession.saveSession({
      activePageIndex: 0,
      pages: [{ id: 'p1', filename: 'page1.png' }],
    });
    expect(StudioSession.hasSession().hasSession).toBe(true);

    const emptyRes = StudioSession.saveSession({ pages: [] });
    expect(emptyRes.success).toBe(true);
    expect(StudioSession.hasSession().hasSession).toBe(false);
  });

  test('getDiskUsage returns size in bytes and cleans blobs when cleared', () => {
    const baseUsage = StudioSession.getDiskUsage();

    const sampleBase64 = Buffer.from('some-data-to-measure-with-a-larger-string-content-here').toString('base64');
    StudioSession.saveSession({
      activePageIndex: 0,
      pages: [{ id: 'p1', filename: 'p.png', cleanDataUrl: `data:image/png;base64,${sampleBase64}` }],
    });

    const withSessionUsage = StudioSession.getDiskUsage();
    expect(withSessionUsage).toBeGreaterThan(baseUsage);

    StudioSession.clearSession();
    expect(StudioSession.getDiskUsage()).toBeLessThan(withSessionUsage);
  });

  test('deletePageBlobs with remainingPages correctly protects shared blobs and deletes unreferenced', () => {
    const sharedBase64 = Buffer.from('shared-blob').toString('base64');
    const sharedDataUrl = `data:image/png;base64,${sharedBase64}`;
    const p1 = { id: 'p1', cleanDataUrl: sharedDataUrl };
    const p2 = { id: 'p2', cleanDataUrl: sharedDataUrl };

    StudioSession.saveSession({ pages: [p1, p2] });
    const blobsDir = StudioSession.getBlobsDir();
    const hash = StudioSession.hashContent(sharedBase64);
    const blobPath = path.join(blobsDir, `${hash}.bin`);
    expect(fs.existsSync(blobPath)).toBe(true);

    // Delete p1, with p2 remaining
    StudioSession.deletePageBlobs(p1, [p2]);
    expect(fs.existsSync(blobPath)).toBe(true); // Still exists because p2 references it

    // Delete p2 with empty remaining
    StudioSession.deletePageBlobs(p2, []);
    expect(fs.existsSync(blobPath)).toBe(false); // Deleted
  });

  test('Multi-Project: listProjects, createProject, switchProject, renameProject, deleteProject', () => {
    // 1. List initial projects
    const list1 = StudioSession.listProjects();
    expect(list1.projects.length).toBeGreaterThanOrEqual(1);
    const initialActiveId = list1.activeProjectId;

    // Save 1 page in initial project
    StudioSession.saveSession({
      activePageIndex: 0,
      pages: [{ id: 'page-proj1', filename: 'p1.png' }],
    });

    // 2. Create Project 2
    const createRes = StudioSession.createProject({ name: 'One Piece Chap 1' });
    expect(createRes.success).toBe(true);
    expect(createRes.project.name).toBe('One Piece Chap 1');
    expect(createRes.activeProjectId).toBe(createRes.project.id);
    expect(createRes.projects.length).toBe(list1.projects.length + 1);

    // Save pages in Project 2
    StudioSession.saveSession({
      activePageIndex: 0,
      pages: [
        { id: 'op-1', filename: '01.png' },
        { id: 'op-2', filename: '02.png' },
      ],
    });

    const opSession = StudioSession.loadSession(createRes.project.id);
    expect(opSession.pages.length).toBe(2);

    // 3. Switch back to initial project
    const switchRes = StudioSession.switchProject({ projectId: initialActiveId });
    expect(switchRes.success).toBe(true);
    expect(switchRes.activeProjectId).toBe(initialActiveId);
    expect(switchRes.session.pages.length).toBe(1);
    expect(switchRes.session.pages[0].id).toBe('page-proj1');

    // 4. Rename Project 2
    const renameRes = StudioSession.renameProject({
      projectId: createRes.project.id,
      name: 'One Piece Chapter 1090',
    });
    expect(renameRes.success).toBe(true);
    expect(renameRes.project.name).toBe('One Piece Chapter 1090');

    // 5. Delete Project 2
    const delRes = StudioSession.deleteProject({ projectId: createRes.project.id });
    expect(delRes.success).toBe(true);
    expect(delRes.projects.some((p) => p.id === createRes.project.id)).toBe(false);
  });

  test('Checkpoint & Resume: saves incremental page updates and identifies untranslated pages', () => {
    // Initial state: 3 pages, none translated
    const initialPages = [
      { id: 'p1', filename: '01.png', layers: [{ id: 'l1', text: '' }] },
      { id: 'p2', filename: '02.png', layers: [{ id: 'l2', text: '' }] },
      { id: 'p3', filename: '03.png', layers: [{ id: 'l3', text: '' }] },
    ];
    StudioSession.saveSession({ activePageIndex: 0, pages: initialPages });

    // Simulate batch translation streaming checkpoint: page 1 completes and gets check-pointed
    const page1Completed = [
      { id: 'p1', filename: '01.png', layers: [{ id: 'l1', text: 'Xin chào', originalText: 'こんにちは' }] },
      { id: 'p2', filename: '02.png', layers: [{ id: 'l2', text: '' }] },
      { id: 'p3', filename: '03.png', layers: [{ id: 'l3', text: '' }] },
    ];
    StudioSession.saveSession({ activePageIndex: 0, pages: page1Completed });

    // Load session to simulate app reboot / reload after crash
    const loaded = StudioSession.loadSession();
    expect(loaded.success).toBe(true);
    expect(loaded.pages.length).toBe(3);

    // Compute translated vs untranslated
    const translated = loaded.pages.filter((p) => p.layers?.some((l) => l.text?.trim()));
    const untranslated = loaded.pages.filter((p) => !p.layers?.some((l) => l.text?.trim()));

    expect(translated.length).toBe(1);
    expect(untranslated.length).toBe(2);
    expect(untranslated.map((p) => p.id)).toEqual(['p2', 'p3']);
  });

  test('rejects path-traversal projectId across path helpers and project/session APIs without touching outside dirs', () => {
    const outsideDir = path.join(StudioSession.getSessionDir(), 'outside-victim');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'keep.txt'), 'safe', 'utf-8');

    expect(() => StudioSession.getProjectDir('../outside-victim')).toThrow();
    expect(() => StudioSession.getProjectDir('bad/nested')).toThrow();

    expect(StudioSession.deleteProject({ projectId: '../outside-victim' }).success).toBe(false);
    expect(fs.existsSync(path.join(outsideDir, 'keep.txt'))).toBe(true);

    expect(StudioSession.switchProject({ projectId: '../outside-victim' }).success).toBe(false);
    expect(StudioSession.renameProject({ projectId: '../outside-victim', name: 'X' }).success).toBe(false);
    expect(StudioSession.saveSession({ pages: [] }, '../outside-victim').success).toBe(false);
    expect(StudioSession.loadSession('../outside-victim').success).toBe(false);
    expect(StudioSession.clearSession('../outside-victim').success).toBe(false);
    expect(StudioSession.hasSession('../outside-victim')).toEqual({ hasSession: false });

    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  test('guards against malformed or path-traversal blob:// hashes in loadSession and deletePageBlobs', () => {
    const outsideBin = path.join(StudioSession.getProjectsDir(), 'secret.bin');
    fs.mkdirSync(path.dirname(outsideBin), { recursive: true });
    fs.writeFileSync(outsideBin, Buffer.from('do-not-read-or-delete'));

    const sessionPath = StudioSession.getSessionFilePath();
    fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
    fs.writeFileSync(
      sessionPath,
      JSON.stringify({
        id: 'default',
        activePageIndex: 0,
        pages: [{ id: 'p1', cleanDataUrl: 'blob://../../secret' }],
      }),
      'utf-8'
    );

    const loaded = StudioSession.loadSession();
    expect(loaded.success).toBe(true);
    expect(loaded.pages[0].cleanDataUrl).toBeNull();

    StudioSession.deletePageBlobs({ id: 'p1', cleanDataUrl: 'blob://../../secret' }, []);
    expect(fs.existsSync(outsideBin)).toBe(true);

    fs.rmSync(outsideBin, { force: true });
  });

  test('saveSession overrides stale caller id/savedAt and avoids truncating oversized coverThumb base64', () => {
    const smallThumb = `data:image/png;base64,${Buffer.from('ok').toString('base64')}`;
    const oversizedDataUrl = `data:image/png;base64,${'A'.repeat(6000)}`;

    const saveLarge = StudioSession.saveSession({
      id: 'stale-caller-id',
      savedAt: '2000-01-01T00:00:00.000Z',
      pages: [{ id: 'p1', dataUrl: oversizedDataUrl }],
    });
    expect(saveLarge.success).toBe(true);

    const rawSession = JSON.parse(fs.readFileSync(StudioSession.getSessionFilePath(), 'utf-8'));
    expect(rawSession.id).toBe(saveLarge.projectId);
    expect(rawSession.savedAt).not.toBe('2000-01-01T00:00:00.000Z');

    const projMetaLarge = StudioSession.listProjects().projects.find((p) => p.id === saveLarge.projectId);
    expect(projMetaLarge.coverThumb).toBeNull();

    StudioSession.saveSession({
      pages: [{ id: 'p1', dataUrl: smallThumb }],
    });
    const projMetaSmall = StudioSession.listProjects().projects.find((p) => p.id === saveLarge.projectId);
    expect(projMetaSmall.coverThumb).toBe(smallThumb);
  });

  test('checkpointPage and checkpointPageStep match accurately without undefined===undefined and recreate missing blobs dir', () => {
    const base64Clean = Buffer.from('cleaned-page-1').toString('base64');
    const cleanDataUrl = `data:image/png;base64,${base64Clean}`;

    StudioSession.saveSession({
      pages: [
        { id: 'p0', index: 0, filename: '00.png' },
        { id: 'p1', index: 1, filename: '01.png', imagePath: '/manga/01.png' },
      ],
    });

    // Remove blobs directory before checkpointing to verify self-healing mkdir
    const blobsDir = StudioSession.getBlobsDir();
    if (fs.existsSync(blobsDir)) fs.rmSync(blobsDir, { recursive: true, force: true });

    // Empty imagePath with index: 1 must update page index 1, NOT page index 0!
    const cpRes = StudioSession.checkpointPage(undefined, '', {
      index: 1,
      cleanDataUrl,
      translations: [{ sourceText: 'こんにちは', text: 'Xin chào', bbox: [10, 20, 100, 40] }],
    });
    expect(cpRes.success).toBe(true);

    const afterCp = StudioSession.loadSession();
    expect(afterCp.pages[0].translations).toBeUndefined();
    expect(afterCp.pages[1].cleanDataUrl).toBe(cleanDataUrl);
    expect(afterCp.pages[1].layers[0].text).toBe('Xin chào');

    // Now exercise checkpointPageStep sequentially on page 0 by index
    expect(
      StudioSession.checkpointPageStep(undefined, '', {
        step: 'detect',
        pageIndex: 0,
        detections: [{ bbox: [5, 5, 50, 30], hasBubble: true }],
      }).success
    ).toBe(true);

    expect(
      StudioSession.checkpointPageStep(undefined, '', {
        step: 'ocr',
        pageIndex: 0,
        ocrResults: [{ text: 'おはよう' }],
      }).success
    ).toBe(true);

    const stepTransRes = StudioSession.checkpointPageStep(undefined, '', {
      step: 'translate',
      pageIndex: 0,
      translations: [{ sourceText: 'おはよう', translatedText: 'Chào buổi sáng', isTranslated: true }],
      cleanDataUrl,
    });
    expect(stepTransRes.success).toBe(true);

    const afterSteps = StudioSession.loadSession();
    expect(afterSteps.pages[0].layers[0]).toMatchObject({
      sourceText: 'おはよう',
      text: 'Chào buổi sáng',
      isTranslated: true,
    });
    expect(afterSteps.pages[0].cleanDataUrl).toBe(cleanDataUrl);
  });

  test('clearSession preserves existing project name and createdAt metadata', () => {
    const created = StudioSession.createProject({ name: 'Preserved Title' });
    expect(created.success).toBe(true);

    StudioSession.saveSession({
      pages: [{ id: 'p1', filename: '01.png' }],
    });

    const beforeRaw = JSON.parse(fs.readFileSync(StudioSession.getSessionFilePath(), 'utf-8'));
    expect(beforeRaw.createdAt).toBeTruthy();

    const cleared = StudioSession.clearSession();
    expect(cleared.success).toBe(true);

    const afterRaw = JSON.parse(fs.readFileSync(StudioSession.getSessionFilePath(), 'utf-8'));
    expect(afterRaw.pages).toEqual([]);
    expect(afterRaw.name).toBe('Preserved Title');
    expect(afterRaw.createdAt).toBe(beforeRaw.createdAt);
  });
});

