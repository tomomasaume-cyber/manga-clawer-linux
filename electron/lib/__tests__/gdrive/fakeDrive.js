/**
 * In-memory fake of the subset of gdriveApi used by scanner/sync service.
 * Parses the queries built by gdriveIndexer.buildParentsQuery.
 */
const FOLDER = 'application/vnd.google-apps.folder';

function createFakeDrive(initialFiles = []) {
  const files = new Map(initialFiles.map((f) => [f.id, { ...f }]));
  const calls = { listAll: [], getFile: [], listChanges: [] };
  let changes = [];
  let tokenCounter = 1;
  const denied = new Set();

  function relevant(f) {
    return !f.trashed && (
      f.mimeType === FOLDER ||
      f.mimeType === 'application/vnd.google-apps.shortcut' ||
      /\.(cbz|mobi|pdf|epub|zip|cbr)$/i.test(f.name) ||
      String(f.mimeType).startsWith('image/')
    );
  }

  const api = {
    calls,
    async listAll(q, { signal, onPage } = {}) {
      if (signal && signal.aborted) {
        const e = new Error('aborted');
        e.name = 'AbortError';
        throw e;
      }
      calls.listAll.push(q);
      let out = [...files.values()].filter(relevant);
      const parents = [...q.matchAll(/'([^']+)' in parents/g)].map((m) => m[1]);
      if (parents.length) out = out.filter((f) => (f.parents || []).some((p) => parents.includes(p)));
      if (q.includes('sharedWithMe = true')) out = out.filter((f) => f.sharedWithMeTime);
      if (q.includes("mimeType = 'application/vnd.google-apps.folder' and")) out = out.filter((f) => f.mimeType === FOLDER);
      if (q.includes("'me' in owners")) out = out.filter((f) => f.ownedByMe);
      const since = q.match(/modifiedTime > '([^']+)'/);
      if (since) {
        const t = Date.parse(since[1]);
        out = out.filter((f) => Date.parse(f.modifiedTime || 0) > t || Date.parse(f.createdTime || 0) > t);
      }
      if (onPage) onPage(out);
      return out.map((f) => ({ ...f }));
    },
    async getFile(id) {
      calls.getFile.push(id);
      if (denied.has(id) || !files.has(id)) {
        const e = new Error('not found');
        e.code = 'GDRIVE_DENIED';
        throw e;
      }
      return { ...files.get(id) };
    },
    async getFileAccess(id) {
      return denied.has(id) || !files.has(id) ? 'denied' : 'ok';
    },
    async getStartPageToken() {
      return `T${tokenCounter}`;
    },
    async listChanges(token) {
      calls.listChanges.push(token);
      if (token === 'BAD') {
        const e = new Error('invalid');
        e.code = 'GDRIVE_INVALID_TOKEN';
        throw e;
      }
      const out = changes;
      changes = [];
      tokenCounter += 1;
      return { changes: out, newStartPageToken: `T${tokenCounter}` };
    },
    // test helpers
    add(f, { recordChange = true } = {}) {
      files.set(f.id, { ...f });
      if (recordChange) changes.push({ fileId: f.id, removed: false, file: { ...f } });
    },
    remove(id) {
      files.delete(id);
      changes.push({ fileId: id, removed: true });
    },
    deny(id) {
      denied.add(id);
    },
  };
  return api;
}

const T0 = '2026-01-01T00:00:00.000Z';
const folderF = (id, name, parent, extra = {}) => ({ id, name, mimeType: FOLDER, parents: parent ? [parent] : [], modifiedTime: T0, createdTime: T0, ...extra });
const cbzF = (id, name, parent, extra = {}) => ({ id, name, mimeType: 'application/zip', parents: [parent], size: '100', md5Checksum: `md5-${id}`, modifiedTime: T0, createdTime: T0, ...extra });
const imgF = (id, name, parent) => ({ id, name, mimeType: 'image/jpeg', parents: [parent], size: '10', modifiedTime: T0, createdTime: T0 });

/** Root "ROOTFOLDER01" > Naruto > Naruto (CBZ) > T01,T02 ; Naruto (Mobi) ; cover.jpg ; Bleach > v1.cbz */
function sampleLibrary() {
  return [
    folderF('ROOTFOLDER01', 'Manga', null),
    folderF('N', 'Naruto', 'ROOTFOLDER01'),
    folderF('NC', 'Naruto (CBZ)', 'N'),
    folderF('NM', 'Naruto (Mobi)', 'N'),
    cbzF('n1', 'Naruto T01.cbz', 'NC'),
    cbzF('n2', 'Naruto T02.cbz', 'NC'),
    { id: 'm1', name: 'Naruto T01.mobi', mimeType: 'application/x-mobipocket', parents: ['NM'] },
    imgF('ncov', 'cover.jpg', 'N'),
    folderF('B', 'Bleach', 'ROOTFOLDER01'),
    cbzF('b1', 'Bleach v1.cbz', 'B'),
    folderF('OUT', 'Unrelated', null),
    cbzF('o1', 'other.cbz', 'OUT'),
  ];
}

module.exports = { createFakeDrive, sampleLibrary, folderF, cbzF, imgF, FOLDER, T0 };
