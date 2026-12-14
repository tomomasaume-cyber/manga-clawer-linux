/**
 * Tải 1 chương truyện chữ → <Truyện>/<Chương>/<Tên chương>.txt, ghi download_db,
 * bỏ qua chương đã tải và hẹn đóng gói EPUB/AZW3 cho cả truyện.
 * Dùng chung cho các connector truyện chữ (Tu Tiên, Mê Truyện Chữ, …).
 */
const fs = require('fs');
const path = require('path');
const cheerio = require('cheerio');
const { loadOrCreate } = require('../../platform/storage/downloadDb');
const { formatChapterTitle } = require('../../shared/mangaUtils');
const { resolveMangaDir, resolveChapterDir } = require('./connectorPathUtils');
const { downloadCoverIfNeeded } = require('./connectorDownloadUtils');
const { schedulePackNovel } = require('../../export/novel/novelPackager');

/** Tên file an toàn trên Windows/macOS/Linux. */
function safeFileBase(raw, fallback = 'chapter') {
  const cleaned = String(raw || '')
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 120)
    .trim();
  return cleaned || fallback;
}

function writeTextAtomic(filePath, text) {
  const tmp = `${filePath}.part-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, filePath);
}

/** Chuyển nội dung chương (HTML hoặc văn bản thô) thành văn bản thuần, giữ đoạn. */
function contentToPlainText(content) {
  const raw = String(content || '');
  if (!raw.trim()) return '';
  let text = raw;
  if (/<\s*(p|br|div|span|em|strong|i|b)\b/i.test(raw)) {
    const $ = cheerio.load(`<div id="__root">${raw}</div>`);
    $('script, style').remove();
    $('br').replaceWith('\n');
    $('p, div, h1, h2, h3, h4, li').each((_, el) => {
      $(el).prepend('\n').append('\n');
    });
    text = $('#__root').text();
  }
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/ /g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line, idx, arr) => line || (idx > 0 && arr[idx - 1]))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * @param {object} payload  payload downloadChapter chuẩn của connector
 * @param {object} opts
 * @param {string} opts.label            nhãn connector (ghi vào download_db)
 * @param {string} opts.referer          Referer khi tải ảnh bìa
 * @param {string} opts.userAgent
 * @param {(chapterUrl:string)=>Promise<{ok:boolean,title?:string,text?:string,error?:string,needsLogin?:boolean}>} opts.fetchChapterText
 * @param {()=>Promise<{author?:string,description?:string}>} [opts.resolveMeta]  thông tin cho EPUB
 */
async function downloadNovelChapter(payload, opts) {
  const {
    mangaTitle,
    mangaUrl,
    chapterUrl,
    chapterTitle,
    baseSaveDir,
    coverUrl,
    chapterFolderFormat,
    volume,
    onLog,
    onProgress,
    shouldAbort,
  } = payload || {};
  const { label, referer, userAgent, fetchChapterText, resolveMeta } = opts;
  const log = (msg, level = 'info') => {
    if (typeof onLog === 'function') onLog(msg, level);
  };
  const report = (p) => {
    if (typeof onProgress === 'function') onProgress(p);
  };
  const queuePack = (mangaDir) =>
    schedulePackNovel({ mangaDir, title: mangaTitle, sourceUrl: mangaUrl || '', onLog, resolveMeta });

  const mangaDir = resolveMangaDir(baseSaveDir, mangaTitle);
  const chapterDir = resolveChapterDir(baseSaveDir, mangaTitle, chapterTitle, chapterFolderFormat, volume);
  const dbChapterTitle = formatChapterTitle(chapterTitle);
  const fileName = `${safeFileBase(chapterTitle)}.txt`;
  const filePath = path.join(chapterDir, fileName);

  try {
    fs.mkdirSync(chapterDir, { recursive: true });
  } catch (err) {
    return {
      ok: false,
      fatal: true,
      errorType: 'INVALID_SAVE_PATH',
      error: `Không tạo được thư mục lưu chương — ${err?.message || err}`,
    };
  }

  await downloadCoverIfNeeded(coverUrl, mangaDir, referer, userAgent, log);

  if (typeof shouldAbort === 'function' && shouldAbort()) return { ok: false, aborted: true };

  const db = loadOrCreate(mangaDir, mangaTitle, mangaUrl, label);
  if (!db.record.mangaTitle) {
    db.record.mangaTitle = mangaTitle;
    db.record.mangaUrl = mangaUrl;
    db.record.connector = label;
    db.save();
  }
  const existing = db.record.chapters?.[dbChapterTitle];
  if (existing && existing.status === 'completed' && fs.existsSync(filePath) && fs.statSync(filePath).size > 0) {
    log('Chương đã tải, bỏ qua.', 'info');
    queuePack(mangaDir);
    return { ok: true, skipped: true };
  }

  if (typeof payload?.onChapterTotal === 'function') payload.onChapterTotal(1);
  report({ mangaTitle, chapterTitle, chapterUrl, current: 0, total: 1 });

  const fetched = await fetchChapterText(chapterUrl);
  if (!fetched.ok) {
    log(fetched.error, 'error');
    try {
      if (fs.readdirSync(chapterDir).length === 0) fs.rmdirSync(chapterDir);
    } catch {
      /* ignore */
    }
    return { ok: false, error: fetched.error, ...(fetched.needsLogin ? { fatal: true, errorType: 'AUTH_REQUIRED' } : {}) };
  }

  const heading = fetched.title || chapterTitle;
  // Nội dung thường đã mở đầu bằng tiêu đề chương → không lặp lại.
  const normalize = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const firstLine = fetched.text.split('\n', 1)[0];
  const body = normalize(firstLine) === normalize(heading) ? `${fetched.text}\n` : `${heading}\n\n${fetched.text}\n`;
  try {
    writeTextAtomic(filePath, body);
  } catch (err) {
    return { ok: false, error: `Không ghi được file: ${err?.message || err}` };
  }

  db.initChapter(dbChapterTitle, chapterUrl, 1, [{ index: 1, fileName, sourceUrl: chapterUrl, status: 'completed' }], {
    force: true,
  });
  db.markChapterCompleted(dbChapterTitle);

  log(`Đã lưu ${fileName} (${fetched.text.length.toLocaleString('vi-VN')} ký tự)`, 'success');
  report({ mangaTitle, chapterTitle, chapterUrl, current: 1, total: 1 });
  queuePack(mangaDir);
  return { ok: true, successCount: 1, totalPages: 1 };
}

module.exports = { safeFileBase, writeTextAtomic, contentToPlainText, downloadNovelChapter };
