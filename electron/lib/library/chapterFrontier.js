const { extractChapterNumberString } = require('../shared/mangaUtils');

const MAX_FRONTIER_CHAPTERS = 50_000;

function boundList(items) {
  return Array.isArray(items) ? items.slice(0, MAX_FRONTIER_CHAPTERS) : [];
}

function normalizeFrontier(frontier) {
  if (frontier === null || frontier === undefined || frontier === '') return null;
  const n = Number(frontier);
  return Number.isFinite(n) ? n : null;
}

function chapterNumberFromTitle(title) {
  const raw = extractChapterNumberString(title);
  if (raw == null) return null;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : null;
}

/** Highest parsed chapter number among locally downloaded chapter titles. */
function highestDownloadedChapterNumber(localTitles) {
  const list = boundList(localTitles);
  let max = null;
  for (const title of list) {
    const n = chapterNumberFromTitle(title);
    if (n == null) continue;
    if (max == null || n > max) max = n;
  }
  return max;
}

function highestChapterNumberFromList(chapters) {
  const list = boundList(chapters);
  let max = null;
  for (const ch of list) {
    const n = chapterNumberFromTitle(ch?.title);
    if (n == null) continue;
    if (max == null || n > max) max = n;
  }
  return max;
}

function countChaptersNewerThan(frontier, chapters) {
  const list = boundList(chapters).filter((ch) => ch && typeof ch === 'object');
  const norm = normalizeFrontier(frontier);
  if (norm == null) return list.length;
  let count = 0;
  for (const ch of list) {
    const n = chapterNumberFromTitle(ch.title);
    if (n != null && n > norm) count += 1;
  }
  return count;
}

function chaptersNewerThan(frontier, chapters) {
  const list = boundList(chapters).filter((ch) => ch && typeof ch === 'object');
  const norm = normalizeFrontier(frontier);
  if (norm == null) return [...list];
  return list.filter((ch) => {
    const n = chapterNumberFromTitle(ch.title);
    return n != null && n > norm;
  });
}

function normalizeTitleKey(title) {
  return String(title ?? '')
    .trim()
    .toLowerCase();
}

function newestDownloadedChapterIndexInRemote(localTitles, remoteChapters) {
  const localKeys = new Set(
    boundList(localTitles)
      .map((t) => normalizeTitleKey(t))
      .filter(Boolean),
  );
  if (localKeys.size === 0) return -1;
  let last = -1;
  const remote = boundList(remoteChapters);
  for (let i = 0; i < remote.length; i++) {
    const key = normalizeTitleKey(remote[i]?.title);
    if (key && localKeys.has(key)) last = i;
  }
  return last;
}

function remoteChaptersAfterLatestLocalDownload(localTitles, remoteChapters) {
  const remote = boundList(remoteChapters);
  const local = boundList(localTitles);
  const frontier = highestDownloadedChapterNumber(local);
  if (frontier != null) {
    return chaptersNewerThan(frontier, remote);
  }
  if (remote.length === 0) return [];
  let start = newestDownloadedChapterIndexInRemote(local, remote) + 1;
  if (start < 0) start = 0;
  if (start >= remote.length) return [];
  return remote.slice(start);
}

function pendingNewChapterCount(localTitles, remoteChapters) {
  const remote = boundList(remoteChapters);
  const local = boundList(localTitles);
  const frontier = highestDownloadedChapterNumber(local);
  if (frontier != null) {
    return countChaptersNewerThan(frontier, remote);
  }
  const lastIdx = newestDownloadedChapterIndexInRemote(local, remote);
  if (lastIdx < 0) {
    return remote.length;
  }
  const start = lastIdx + 1;
  if (start >= remote.length) return 0;
  return remote.length - start;
}

module.exports = {
  chapterNumberFromTitle,
  highestDownloadedChapterNumber,
  highestChapterNumberFromList,
  countChaptersNewerThan,
  chaptersNewerThan,
  newestDownloadedChapterIndexInRemote,
  remoteChaptersAfterLatestLocalDownload,
  pendingNewChapterCount,
  MAX_FRONTIER_CHAPTERS,
};
