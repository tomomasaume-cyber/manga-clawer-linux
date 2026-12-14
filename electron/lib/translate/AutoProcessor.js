/**
 * AutoProcessor — Chế độ tự động dịch và xuất file đệ quy toàn bộ folder / chapter.
 *
 * Tính năng chính:
 * 1. Quét đệ quy cây thư mục đầu vào, nhận diện tất cả file ảnh manga.
 * 2. Tái tạo 100% cấu trúc thư mục con tại thư mục đầu ra.
 * 3. Hỗ trợ "Skip Existing" — bỏ qua các file đã xuất trước đó (hỗ trợ resume khi ngắt quãng).
 * 4. Chạy TranslatePipeline hoàn chỉnh kèm Verification Gate (100% tiếng Việt, zero missing).
 * 5. Xuất ảnh đã dịch trực tiếp vào thư mục đầu ra.
 * 6. Tính toán ETA và phát progress real-time qua IPC tới UI.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const logger = require('../shared/logger');

const DARWIN_SYSTEM_SYMLINK_PARENTS = new Set(['/var', '/tmp', '/etc']);

function hasUnsafeParentDir(targetPath) {
  let cur = path.dirname(path.resolve(targetPath));
  while (true) {
    if (!((process.platform === 'darwin' || os.type() === 'Darwin') && DARWIN_SYSTEM_SYMLINK_PARENTS.has(cur))) {
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) return true;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') return true;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function isContainedRel(rel) {
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_PATH_LENGTH = 4096;
const MAX_SCAN_FILES = 20000;
const MAX_IMAGE_BYTES = 50 * 1024 * 1024;

function hasControlChars(raw) {
  return typeof raw === 'string' && CONTROL_CHAR_RE.test(raw);
}

function isSymlinkOnDisk(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

class AutoProcessor {
  /**
   * @param {import('./TranslatePipeline')} pipeline
   */
  constructor(pipeline) {
    this._pipeline = pipeline;
    this._isProcessing = false;
    this._cancelled = false;
    this._stats = {
      total: 0,
      current: 0,
      success: 0,
      skipped: 0,
      error: 0,
      startTime: null,
      currentFile: '',
      errors: [],
    };
  }

  /**
   * Quét đệ quy tất cả file ảnh trong thư mục.
   * Sắp xếp tự nhiên theo tên và đường dẫn.
   * @param {string} dirPath
   * @returns {string[]} danh sách absolute paths
   */
  static scanImagesRecursive(dirPath) {
    const images = [];
    if (!dirPath || typeof dirPath !== 'string' || hasControlChars(dirPath) || dirPath.trim().length > MAX_PATH_LENGTH) {
      return images;
    }
    const cleanRoot = dirPath.trim();
    if (hasUnsafeParentDir(cleanRoot)) {
      return images;
    }
    try {
      const rootStat = fs.lstatSync(cleanRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return images;
    } catch {
      return images;
    }

    const MAX_SCAN_DEPTH = 20;
    const visitedDirs = new Set();
    function walk(currentDir, depth = 0) {
      if (depth > MAX_SCAN_DEPTH || images.length >= MAX_SCAN_FILES) return;
      let dirStat;
      try {
        dirStat = fs.lstatSync(currentDir);
      } catch {
        return;
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
      const dirKey = `${dirStat.dev}:${dirStat.ino}`;
      if (visitedDirs.has(dirKey)) return;
      visitedDirs.add(dirKey);

      const entries = fs.readdirSync(currentDir, { withFileTypes: true });
      // Sắp xếp tự nhiên để Chapter 1 trước Chapter 2, 01.jpg trước 02.jpg
      entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

      for (const entry of entries) {
        if (images.length >= MAX_SCAN_FILES) break;
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue; // Bỏ qua file ẩn & symlink
        const fullPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath, depth + 1);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (IMAGE_EXTENSIONS.has(ext)) {
            images.push(fullPath);
          }
        }
      }
    }

    try {
      walk(cleanRoot, 0);
    } catch (err) {
      logger.error('[AutoProcessor] Scan error:', err.message);
    }
    return images;
  }

  /**
   * Tính toán đường dẫn file đầu ra đảm bảo giữ nguyên cấu trúc thư mục và tên folder gốc.
   * Nếu outputDir là thư mục chung (vd: xxx_translated), giữ lại tên folder nguồn (vd: Dragon Ball).
   * Nếu outputDir đã trùng tên với folder nguồn hoặc có hậu tố _translated, không lặp lại tên.
   *
   * @param {string} inputDir Thư mục nguồn (ví dụ: /path/to/Dragon Ball)
   * @param {string} outputDir Thư mục đích (ví dụ: /path/to/xxx_translated)
   * @param {string} filePath Đường dẫn file ảnh gốc (ví dụ: /path/to/Dragon Ball/chapter 1/01.jpg)
   * @returns {string} destPath (ví dụ: /path/to/xxx_translated/Dragon Ball/chapter 1/01.jpg)
   */
  static computeDestinationPath(inputDir, outputDir, filePath) {
    if (
      typeof inputDir !== 'string' || hasControlChars(inputDir)
      || typeof outputDir !== 'string' || hasControlChars(outputDir)
      || typeof filePath !== 'string' || hasControlChars(filePath)
    ) {
      throw new Error('Đường dẫn đầu vào hoặc đầu ra không hợp lệ.');
    }
    const cleanIn = inputDir.trim();
    const cleanOut = outputDir.trim();
    const cleanFile = filePath.trim();
    const resolvedIn = path.resolve(cleanIn);
    const resolvedOut = path.resolve(cleanOut);
    const resolvedFile = path.resolve(cleanFile);
    const relPath = path.relative(resolvedIn, resolvedFile);
    if (!isContainedRel(relPath)) {
      throw new Error(`Đường dẫn tệp nằm ngoài thư mục đầu vào: ${filePath}`);
    }

    const rootFolderName = path.basename(cleanIn);
    const outBase = path.basename(cleanOut);

    const isSameName = outBase.toLowerCase() === rootFolderName.toLowerCase();
    const isTranslatedSuffix = outBase.toLowerCase() === `${rootFolderName}_translated`.toLowerCase();

    const dest = (isSameName || isTranslatedSuffix)
      ? path.join(cleanOut, relPath)
      : path.join(cleanOut, rootFolderName, relPath);

    const outRel = path.relative(resolvedOut, path.resolve(dest));
    if (!isContainedRel(outRel)) {
      throw new Error(`Đường dẫn đầu ra không hợp lệ: ${dest}`);
    }
    return dest;
  }

  get isProcessing() {
    return this._isProcessing;
  }

  get stats() {
    return { ...this._stats };
  }

  cancel() {
    if (this._isProcessing) {
      this._cancelled = true;
      this._pipeline?.cancel?.();
      logger.info('[AutoProcessor] Hủy tiến trình Auto-Processing');
    }
  }

  /**
   * Bắt đầu xử lý đệ quy thư mục.
   * @param {string} inputDir Thư mục nguồn
   * @param {string} outputDir Thư mục đích
   * @param {object} settings Cài đặt pipeline & auto
   * @param {function} onProgress Callback cập nhật tiến trình
   */
  async process(inputDir, outputDir, settings, onProgress) {
    if (this._isProcessing) {
      throw new Error('Một tiến trình Auto-Processing khác đang chạy.');
    }

    if (!inputDir || typeof inputDir !== 'string' || hasControlChars(inputDir) || !inputDir.trim()) {
      throw new Error(`Thư mục đầu vào không hợp lệ: ${inputDir}`);
    }
    const cleanIn = inputDir.trim();
    if (hasUnsafeParentDir(cleanIn)) {
      throw new Error(`Đường dẫn đầu vào không phải thư mục hợp lệ: ${inputDir}`);
    }
    let inStat;
    try {
      inStat = fs.lstatSync(cleanIn);
    } catch {
      throw new Error(`Thư mục đầu vào không tồn tại: ${inputDir}`);
    }
    if (inStat.isSymbolicLink() || !inStat.isDirectory()) {
      throw new Error(`Đường dẫn đầu vào không phải thư mục hợp lệ: ${inputDir}`);
    }

    if (!outputDir || typeof outputDir !== 'string' || hasControlChars(outputDir) || !outputDir.trim()) {
      throw new Error('Thư mục đầu ra không hợp lệ.');
    }
    const cleanOut = outputDir.trim();
    if (isSymlinkOnDisk(cleanOut) || hasUnsafeParentDir(cleanOut)) {
      throw new Error('Thư mục đầu ra không được phép là symlink.');
    }

    const safeSettings = settings && typeof settings === 'object' ? settings : {};

    this._isProcessing = true;
    this._cancelled = false;

    // Quét toàn bộ ảnh
    const allFiles = AutoProcessor.scanImagesRecursive(cleanIn);
    const total = allFiles.length;

    this._stats = {
      total,
      current: 0,
      success: 0,
      skipped: 0,
      error: 0,
      startTime: Date.now(),
      currentFile: '',
      errors: [],
    };

    logger.info(`[AutoProcessor] Bắt đầu xử lý ${total} file từ "${cleanIn}" -> "${cleanOut}"`);

    const emit = (status, currentFile = '', detail = '', stepData = null) => {
      if (typeof onProgress !== 'function') return;

      const elapsedMs = Date.now() - this._stats.startTime;
      const doneCount = this._stats.success + this._stats.skipped + this._stats.error;
      let etaSeconds = 0;
      if (doneCount > 0 && doneCount < total) {
        const msPerItem = elapsedMs / doneCount;
        etaSeconds = Math.round(((total - doneCount) * msPerItem) / 1000);
      }

      const percent = total > 0 ? Math.round((doneCount / total) * 100) : 100;

      onProgress({
        status,
        total,
        current: doneCount,
        percent,
        currentFile,
        detail,
        successCount: this._stats.success,
        skippedCount: this._stats.skipped,
        errorCount: this._stats.error,
        etaSeconds,
        elapsedSeconds: Math.round(elapsedMs / 1000),
        stepData,
      });
    };

    emit('start', '', `Tìm thấy ${total} file ảnh trong thư mục.`);

    const skipExisting = safeSettings.autoProcessing?.skipExisting !== false;

    try {
      for (let i = 0; i < total; i++) {
        if (this._cancelled) {
          emit('cancelled', '', 'Người dùng đã dừng tiến trình Auto-Processing.');
          break;
        }

        const filePath = allFiles[i];
        const destPath = AutoProcessor.computeDestinationPath(cleanIn, cleanOut, filePath);
        const displayRelPath = path.relative(cleanOut, destPath);
        this._stats.current = i + 1;
        this._stats.currentFile = displayRelPath;

        // Kiểm tra Skip Existing (chỉ skip file thực, không skip symlink)
        if (skipExisting) {
          try {
            const stat = fs.lstatSync(destPath);
            if (!stat.isSymbolicLink() && stat.isFile() && stat.size > 500) {
              this._stats.skipped++;
              logger.info(`[AutoProcessor] Bỏ qua file đã tồn tại: ${displayRelPath}`);
              emit('processing', displayRelPath, `[${i + 1}/${total}] Bỏ qua file đã dịch: ${displayRelPath}`);
              continue;
            }
          } catch (_) {}
        }

        emit('processing', displayRelPath, `[${i + 1}/${total}] Đang dịch: ${displayRelPath}`);

        try {
          // Tạo thư mục cha tại output nếu chưa có
          const destDir = path.dirname(destPath);
          if (hasUnsafeParentDir(destPath) || isSymlinkOnDisk(destDir) || isSymlinkOnDisk(destPath)) {
            throw new Error('Không được phép ghi đè qua symlink');
          }
          if (!fs.existsSync(destDir)) {
            fs.mkdirSync(destDir, { recursive: true });
          }
          if (hasUnsafeParentDir(destPath) || isSymlinkOnDisk(cleanOut) || isSymlinkOnDisk(destDir)) {
            throw new Error('Không được phép ghi đè qua symlink');
          }

          if (hasUnsafeParentDir(filePath)) {
            throw new Error('File nguồn không hợp lệ hoặc vượt quá giới hạn kích thước');
          }
          const srcStat = fs.lstatSync(filePath);
          if (srcStat.isSymbolicLink() || !srcStat.isFile() || srcStat.size > MAX_IMAGE_BYTES) {
            throw new Error('File nguồn không hợp lệ hoặc vượt quá giới hạn kích thước');
          }
          const imageBuffer = fs.readFileSync(filePath);

          // Chạy pipeline cho trang này
          const pageResult = await this._pipeline.translatePage(
            imageBuffer,
            safeSettings,
            (stepProgress) => {
              emit('processing', displayRelPath, `[${i + 1}/${total}] ${displayRelPath}: ${stepProgress.detail || ''}`, stepProgress);
            }
          );

          if (this._cancelled) break;

          if (hasUnsafeParentDir(destPath) || isSymlinkOnDisk(destDir) || isSymlinkOnDisk(destPath)) {
            throw new Error('Không được phép ghi đè qua symlink');
          }
          // Lưu ảnh kết quả đã typeset vào destPath (atomic)
          const outBuffer = pageResult.finalImage || pageResult.cleanImage || imageBuffer;
          const tmpDest = `${destPath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
          let tmpCreated = false;
          try {
            fs.writeFileSync(tmpDest, outBuffer, { mode: 0o600, flag: 'wx' });
            tmpCreated = true;
            if (hasUnsafeParentDir(destPath) || isSymlinkOnDisk(destDir) || isSymlinkOnDisk(destPath)) {
              throw new Error('Không được phép ghi đè qua symlink');
            }
            fs.renameSync(tmpDest, destPath);
          } catch (writeErr) {
            if (tmpCreated && !isSymlinkOnDisk(tmpDest)) {
              try {
                fs.rmSync(tmpDest, { force: true });
              } catch {}
            }
            throw writeErr;
          }

          this._stats.success++;
          logger.info(`[AutoProcessor] Đã xuất thành công: ${destPath}`);
          emit('page_success', displayRelPath, `Đã xuất thành công: ${displayRelPath}`, {
            filePath,
            relPath: displayRelPath,
            destPath,
            layers: pageResult?.layers || [],
          });
        } catch (fileErr) {
          if (this._cancelled) break;
          this._stats.error++;
          this._stats.errors.push({ file: displayRelPath, error: fileErr.message });
          logger.error(`[AutoProcessor] Lỗi khi xử lý file "${displayRelPath}":`, fileErr.message);
        }
      }

      const finalStatus = this._cancelled ? 'cancelled' : 'completed';
      emit(
        finalStatus,
        '',
        finalStatus === 'completed'
          ? `Hoàn tất tự động dịch: ${this._stats.success} thành công, ${this._stats.skipped} bỏ qua, ${this._stats.error} lỗi.`
          : 'Tiến trình đã bị dừng.'
      );

      return {
        status: finalStatus,
        stats: { ...this._stats },
      };
    } finally {
      this._isProcessing = false;
    }
  }
}

module.exports = AutoProcessor;
