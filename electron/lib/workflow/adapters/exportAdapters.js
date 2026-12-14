'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const archiver = require('archiver');
const { finished } = require('stream/promises');
const { formatFolderName, trashSourceImagesDir } = require('./adapterHelpers');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_CBZ_FILES = 20_000;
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

function isSymlinkSync(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function isSafeRegularDirSync(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory() && !hasUnsafeParentDir(dirPath);
  } catch {
    return false;
  }
}

function assertSafePathString(raw, errorMsg) {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw) || !raw.trim()) {
    throw new Error(errorMsg);
  }
  return raw.trim();
}

function ensureSafeDestDir(destDir) {
  const clean = assertSafePathString(destDir, 'Thư mục xuất không hợp lệ');
  if (hasUnsafeParentDir(clean) || isSymlinkSync(clean)) {
    throw new Error('Từ chối xuất tệp vào thư mục symlink');
  }
  if (!fs.existsSync(clean)) {
    fs.mkdirSync(clean, { recursive: true });
  }
  if (!isSafeRegularDirSync(clean)) {
    throw new Error('Thư mục xuất không hợp lệ hoặc là symlink');
  }
  return clean;
}

function resolveValidatedOutputDir(nodeOutputDir, fallbackDir) {
  if (nodeOutputDir !== undefined && nodeOutputDir !== null && String(nodeOutputDir) !== '') {
    const cleanOut = assertSafePathString(String(nodeOutputDir), 'Thư mục xuất không hợp lệ');
    if (cleanOut) return ensureSafeDestDir(cleanOut);
  }
  return ensureSafeDestDir(fallbackDir);
}

function createExportAdapters({ ipc_context, safeTrashFolderOrFile }) {
  return {
    export_cbz: async (node, inputs, onProgress = () => {}, signal) => {
      const rawImagesDir =
        inputs.images_dir !== undefined && inputs.images_dir !== null
          ? inputs.images_dir
          : node.data?.folderPath;
      const imagesDir = assertSafePathString(rawImagesDir, 'Không tìm thấy thư mục ảnh để đóng gói CBZ');
      if (isSymlinkSync(imagesDir) || !isSafeRegularDirSync(imagesDir)) {
        throw new Error('Thư mục ảnh đóng gói CBZ không hợp lệ hoặc là symlink');
      }

      const mangaTitle = inputs.mangaTitle || path.basename(imagesDir);
      const safeTitle = formatFolderName(mangaTitle, 180) || 'Comic';
      const defaultDestDir =
        typeof inputs.baseSaveDir === 'string' &&
        !CONTROL_CHAR_RE.test(inputs.baseSaveDir) &&
        isSafeRegularDirSync(inputs.baseSaveDir)
          ? inputs.baseSaveDir.trim()
          : path.dirname(imagesDir);
      const destDir = resolveValidatedOutputDir(node.data?.outputDir, defaultDestDir);

      const cbzPath = path.join(destDir, `${safeTitle}.cbz`);
      if (isSymlinkSync(cbzPath)) {
        throw new Error('Từ chối ghi đè tệp CBZ qua symlink');
      }
      const mode = node.data?.packMode === 'sizeSplit' ? 'sizeSplit' : 'singleVolume';
      const maxMb = Number(node.data?.maxMbPerFile || 200);
      const maxBytes = Math.floor(Math.max(1, maxMb) * 1024 * 1024);
      const rotateDoublePage = Boolean(node.data?.rotateDoublePage);

      let generatedFiles = [];

      if (mode === 'sizeSplit' || rotateDoublePage) {
        let chaptersToExport = inputs.chapter_list;
        if (!Array.isArray(chaptersToExport) || !chaptersToExport.length) {
          const { loadOfflineMangaFromAbsolutePath } = require('../../reader/loaders/loadOfflineMangaFromDisk');
          const loaded = loadOfflineMangaFromAbsolutePath(imagesDir);
          if (loaded?.ok && Array.isArray(loaded.chapters) && loaded.chapters.length > 0) {
            chaptersToExport = loaded.chapters;
          } else {
            chaptersToExport = [{ title: mangaTitle, folderBasename: '.' }];
          }
        }

        const { exportChaptersToCbz } = require('../../export/exportCbz');
        generatedFiles = await exportChaptersToCbz({
          mode,
          baseSaveDir: inputs.baseSaveDir || path.dirname(imagesDir),
          mangaTitle,
          chapters: chaptersToExport,
          outputDir: destDir,
          outputFile: mode === 'singleVolume' ? cbzPath : undefined,
          maxBytes,
          rotateDoublePage,
          absoluteMangaDir: imagesDir,
          onProgress: (p) =>
            onProgress({ message: `Đang đóng gói CBZ: ${p.label || ''} (${p.done}/${p.total})` }),
        });
      } else {
        onProgress({ message: `Đang khởi tạo tệp CBZ: ${path.basename(cbzPath)}` });

        const tmpCbzPath = `${cbzPath}.part-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
        const output = fs.createWriteStream(tmpCbzPath, { flags: 'wx', mode: 0o600 });
        output.on('error', () => {});
        const archive = archiver('zip', { zlib: { level: 9 } });
        archive.pipe(output);

        archive.on('progress', (progress) => {
          const { entries } = progress;
          onProgress({
            message: `Đang nén CBZ (${entries.processed}/${entries.total})`,
            processed: entries.processed,
            total: entries.total,
          });
        });

        const MAX_CBZ_DEPTH = 16;
        let addedCount = 0;
        function addDirToArchive(currentDir, relativePrefix = '', depth = 0) {
          if (depth > MAX_CBZ_DEPTH || addedCount >= MAX_CBZ_FILES) return;
          const items = fs.readdirSync(currentDir, { withFileTypes: true });
          items.sort((a, b) =>
            a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
          );

          for (const item of items) {
            if (signal?.aborted || addedCount >= MAX_CBZ_FILES) break;
            if (item.isSymbolicLink()) continue;
            const fullPath = path.join(currentDir, item.name);
            if (fullPath === cbzPath || fullPath === tmpCbzPath) continue;

            const relPath = relativePrefix ? `${relativePrefix}/${item.name}` : item.name;
            if (item.isDirectory()) {
              addDirToArchive(fullPath, relPath, depth + 1);
            } else if (item.isFile()) {
              const ext = path.extname(item.name).toLowerCase();
              if (['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif'].includes(ext)) {
                addedCount += 1;
                archive.file(fullPath, { name: relPath.replace(/\\/g, '/') });
              }
            }
          }
        }

        try {
          addDirToArchive(imagesDir);

          if (signal?.aborted) {
            throw new Error('Đã hủy đóng gói CBZ');
          }

          await archive.finalize();
          await finished(output);
          if (hasUnsafeParentDir(cbzPath) || isSymlinkSync(cbzPath)) {
            throw new Error('Từ chối ghi đè tệp CBZ qua symlink');
          }
          fs.renameSync(tmpCbzPath, cbzPath);
          generatedFiles = [cbzPath];
        } catch (cbzErr) {
          try {
            archive.abort();
          } catch {}
          try {
            output.destroy();
          } catch {}
          try {
            if (!isSymlinkSync(tmpCbzPath)) fs.rmSync(tmpCbzPath, { force: true });
          } catch {}
          throw cbzErr;
        }
      }

      onProgress({ message: `Hoàn tất đóng gói CBZ: ${path.basename(generatedFiles[0] || cbzPath)}` });

      let primaryCbzPath = generatedFiles[0] || cbzPath;

      if (node.data?.trashSourceAfterExport && imagesDir && fs.existsSync(imagesDir)) {
        onProgress({
          message: 'Tự động chuyển thư mục ảnh tải về vào Thùng rác...',
          step: 'cbz',
          type: 'info',
        });
        const trashed = await trashSourceImagesDir(imagesDir, generatedFiles, safeTrashFolderOrFile);
        generatedFiles = trashed.generatedFiles;
        primaryCbzPath = trashed.primaryPath || primaryCbzPath;
        onProgress({
          message: `Đã đưa thư mục ảnh vào Thùng rác: ${trashed.resolvedImages}`,
          step: 'cbz',
          type: 'success',
        });
        return {
          book_file: { path: primaryCbzPath, files: generatedFiles, format: 'cbz' },
          images_dir: null,
          signal: { status: 'success' },
        };
      }

      return {
        book_file: { path: primaryCbzPath, files: generatedFiles, format: 'cbz' },
        images_dir: imagesDir,
        signal: { status: 'success' },
      };
    },

    export_pdf: async (node, inputs, onProgress = () => {}) => {
      const rawImagesDir =
        inputs.images_dir !== undefined && inputs.images_dir !== null
          ? inputs.images_dir
          : node.data?.folderPath;
      const imagesDir = assertSafePathString(rawImagesDir, 'Không tìm thấy thư mục ảnh để đóng gói PDF');
      if (isSymlinkSync(imagesDir) || !isSafeRegularDirSync(imagesDir)) {
        throw new Error('Thư mục ảnh đóng gói PDF không hợp lệ hoặc là symlink');
      }

      const mangaTitle = inputs.mangaTitle || path.basename(imagesDir);
      const safeTitle = formatFolderName(mangaTitle, 180) || 'Comic';
      const defaultDestDir =
        typeof inputs.baseSaveDir === 'string' &&
        !CONTROL_CHAR_RE.test(inputs.baseSaveDir) &&
        isSafeRegularDirSync(inputs.baseSaveDir)
          ? inputs.baseSaveDir.trim()
          : path.dirname(imagesDir);
      const destDir = resolveValidatedOutputDir(node.data?.outputDir, defaultDestDir);

      const mode = ['singleVolume', 'sizeSplit', 'chapterSplit'].includes(node.data?.packMode)
        ? node.data.packMode
        : 'singleVolume';
      const maxMb = Number(node.data?.maxMbPerFile || 200);
      const maxBytes = Math.floor(Math.max(1, maxMb) * 1024 * 1024);
      const rotateDoublePage = Boolean(node.data?.rotateDoublePage);
      const pdfSeamless = Boolean(node.data?.pdfSeamless);

      const defaultPdfPath = path.join(destDir, `${safeTitle}.pdf`);
      onProgress({ message: `Đang xuất tệp PDF: ${safeTitle} (${mode})...` });

      let chaptersToExport = inputs.chapter_list;
      if (!Array.isArray(chaptersToExport) || !chaptersToExport.length) {
        const { loadOfflineMangaFromAbsolutePath } = require('../../reader/loaders/loadOfflineMangaFromDisk');
        const loaded = loadOfflineMangaFromAbsolutePath(imagesDir);
        if (loaded?.ok && Array.isArray(loaded.chapters) && loaded.chapters.length > 0) {
          chaptersToExport = loaded.chapters;
        } else {
          chaptersToExport = [{ title: mangaTitle, folderBasename: '.' }];
        }
      }

      let generatedFiles = [];
      const { exportChaptersToPdf } = require('../../export/exportPdf');
      if (exportChaptersToPdf && chaptersToExport?.length) {
        generatedFiles = await exportChaptersToPdf({
          mode,
          maxBytes,
          baseSaveDir: inputs.baseSaveDir || path.dirname(imagesDir),
          mangaTitle,
          chapters: chaptersToExport,
          outputFile: mode === 'singleVolume' ? defaultPdfPath : undefined,
          outputDir: destDir,
          chapterFolderFormat: ipc_context?.getChapterFolderSettings
            ? ipc_context.getChapterFolderSettings()
            : undefined,
          rotateDoublePage,
          pdfSeamless,
          absoluteMangaDir: imagesDir,
          onProgress: (p) =>
            onProgress({ message: `Đang xuất PDF: ${p.label || ''} (${p.done}/${p.total})` }),
        });
      }

      if (!Array.isArray(generatedFiles) || generatedFiles.length === 0) {
        throw new Error('Không tạo được tệp PDF nào từ thư mục ảnh.');
      }

      let primaryPdfPath = generatedFiles[0] || defaultPdfPath;

      if (node.data?.trashSourceAfterExport && imagesDir && fs.existsSync(imagesDir)) {
        onProgress({
          message: 'Tự động đưa thư mục ảnh tải về vào Thùng rác sau khi xuất PDF...',
          step: 'pdf',
          type: 'info',
        });
        const trashed = await trashSourceImagesDir(imagesDir, generatedFiles, safeTrashFolderOrFile);
        generatedFiles = trashed.generatedFiles;
        primaryPdfPath = trashed.primaryPath || primaryPdfPath;
        onProgress({
          message: `Đã đưa thư mục ảnh vào Thùng rác: ${trashed.resolvedImages}`,
          step: 'pdf',
          type: 'success',
        });
        return {
          book_file: { path: primaryPdfPath, files: generatedFiles, format: 'pdf' },
          images_dir: null,
          signal: { status: 'success' },
        };
      }

      return {
        book_file: { path: primaryPdfPath, files: generatedFiles, format: 'pdf' },
        images_dir: imagesDir,
        signal: { status: 'success' },
      };
    },

    export_epub: async (node, inputs, onProgress = () => {}, signal) => {
      const rawImagesDir =
        inputs.images_dir !== undefined && inputs.images_dir !== null
          ? inputs.images_dir
          : node.data?.folderPath;
      const imagesDir = assertSafePathString(rawImagesDir, 'Không tìm thấy thư mục ảnh để đóng gói EPUB');
      if (isSymlinkSync(imagesDir) || !isSafeRegularDirSync(imagesDir)) {
        throw new Error('Thư mục ảnh đóng gói EPUB không hợp lệ hoặc là symlink');
      }

      const mangaTitle = inputs.mangaTitle || path.basename(imagesDir);
      const safeTitle = formatFolderName(mangaTitle, 180) || 'Comic';
      const defaultDestDir =
        typeof inputs.baseSaveDir === 'string' &&
        !CONTROL_CHAR_RE.test(inputs.baseSaveDir) &&
        isSafeRegularDirSync(inputs.baseSaveDir)
          ? inputs.baseSaveDir.trim()
          : path.dirname(imagesDir);
      const destDir = resolveValidatedOutputDir(node.data?.outputDir, defaultDestDir);

      const epubPath = path.join(destDir, `${safeTitle}.epub`);
      if (isSymlinkSync(epubPath)) {
        throw new Error('Từ chối ghi đè tệp EPUB qua symlink');
      }
      onProgress({ message: `Đang khởi tạo tệp EPUB: ${path.basename(epubPath)}` });

      const { findImagesRecursively } = require('../../export/converter/extractors');
      const images = findImagesRecursively(imagesDir);
      if (!images.length) {
        throw new Error('Không tìm thấy hình ảnh nào để đóng gói EPUB');
      }

      let imagesToUse = images;
      if (node.data?.rotateDoublePage) {
        const { processRotateDoublePage } = require('../../export/image/rotateDoublePage');
        const rotRes = await processRotateDoublePage(
          images.map((img) => ({ path: img.path, full: img.path, name: img.name })),
          true,
          1.2,
          (p) => onProgress({ message: `Đang xoay trang đôi EPUB (${p.done}/${p.total})...` })
        );
        if (rotRes?.processedItems) {
          imagesToUse = rotRes.processedItems.map((item) => ({ ...item, path: item.path || item.full }));
        }
      }

      const { buildEpubFromImages } = require('../../export/epub/exportEpubCore');
      await buildEpubFromImages({
        images: imagesToUse,
        outputPath: epubPath,
        metadata: { title: mangaTitle },
        onProgress,
        signal,
      });

      onProgress({ message: `Hoàn tất đóng gói EPUB: ${path.basename(epubPath)}` });

      return {
        book_file: { path: epubPath, files: [epubPath], format: 'epub' },
        images_dir: imagesDir,
        signal: { status: 'success' },
      };
    },

    export_mobi: async (node, inputs, onProgress = () => {}, signal) => {
      const imagesDir = assertSafePathString(
        inputs.images_dir,
        'Không tìm thấy thư mục ảnh để đóng gói MOBI'
      );
      if (isSymlinkSync(imagesDir) || !isSafeRegularDirSync(imagesDir)) {
        throw new Error('Thư mục ảnh đóng gói MOBI không hợp lệ hoặc là symlink');
      }

      const mangaTitle = inputs.mangaTitle || path.basename(imagesDir);
      const safeTitle = formatFolderName(mangaTitle, 180) || 'Comic';
      const defaultDestDir =
        typeof inputs.baseSaveDir === 'string' &&
        !CONTROL_CHAR_RE.test(inputs.baseSaveDir) &&
        isSafeRegularDirSync(inputs.baseSaveDir)
          ? inputs.baseSaveDir.trim()
          : path.dirname(imagesDir);
      const destDir = resolveValidatedOutputDir(node.data?.outputDir, defaultDestDir);

      const mobiPath = path.join(destDir, `${safeTitle}.mobi`);
      if (isSymlinkSync(mobiPath)) {
        throw new Error('Từ chối ghi đè tệp MOBI qua symlink');
      }
      onProgress({ message: `Đang khởi tạo tệp MOBI: ${path.basename(mobiPath)}` });

      const { findImagesRecursively } = require('../../export/converter/extractors');
      const images = findImagesRecursively(imagesDir);
      if (!images.length) {
        throw new Error('Không tìm thấy hình ảnh nào để đóng gói MOBI');
      }

      let imagesToUse = images;
      if (node.data?.rotateDoublePage) {
        const { processRotateDoublePage } = require('../../export/image/rotateDoublePage');
        const rotRes = await processRotateDoublePage(
          images.map((img) => ({ path: img.path, full: img.path, name: img.name })),
          true,
          1.2,
          (p) => onProgress({ message: `Đang xoay trang đôi MOBI (${p.done}/${p.total})...` })
        );
        if (rotRes?.processedItems) {
          imagesToUse = rotRes.processedItems.map((item) => ({ ...item, path: item.path || item.full }));
        }
      }

      const { buildMobiFromImages } = require('../../export/mobi/exportMobiCore');
      const res = await buildMobiFromImages({
        images: imagesToUse,
        outputPath: mobiPath,
        metadata: { title: mangaTitle },
        onProgress,
        signal,
      });

      if (!res.ok) {
        throw new Error(res.error || 'Lỗi đóng gói MOBI');
      }

      onProgress({ message: `Hoàn tất đóng gói MOBI: ${path.basename(mobiPath)}` });

      return {
        book_file: { path: mobiPath, files: [mobiPath], format: 'mobi' },
        images_dir: imagesDir,
        signal: { status: 'success' },
      };
    },

    convert_book: async (node, inputs, onProgress = () => {}, signal) => {
      const rawSourceBook = inputs.book_file?.path || inputs.images_dir;
      const sourceBook = assertSafePathString(
        rawSourceBook,
        'Không tìm thấy tệp sách hoặc thư mục nguồn để chuyển đổi định dạng'
      );
      let sourceStat = null;
      try {
        sourceStat = fs.lstatSync(sourceBook);
      } catch {
        sourceStat = null;
      }
      if (!sourceStat || sourceStat.isSymbolicLink() || hasUnsafeParentDir(sourceBook) || (!sourceStat.isFile() && !sourceStat.isDirectory())) {
        throw new Error('Nguồn chuyển đổi sách không hợp lệ hoặc là symlink');
      }

      const targetFormat = node.data?.targetFormat || 'epub';
      const defaultDestDir = path.dirname(sourceBook);
      const destDir = resolveValidatedOutputDir(node.data?.outputDir, defaultDestDir);

      onProgress({ message: `Đang chuyển đổi sách sang ${targetFormat.toUpperCase()}...` });

      const { convertSingleBook } = require('../../export/converter/formatConverter');
      const res = await convertSingleBook({
        inputPath: sourceBook,
        targetFormat,
        outputDir: destDir,
        options: node.data || {},
        onProgress,
        signal,
      });

      if (!res.ok) {
        throw new Error(res.error || 'Lỗi chuyển đổi sách');
      }

      return {
        book_file:
          targetFormat !== 'folder' && targetFormat !== 'images'
            ? { path: res.outputPath, format: targetFormat }
            : null,
        images_dir:
          targetFormat === 'folder' || targetFormat === 'images' ? res.outputPath : null,
        signal: { status: 'success' },
      };
    },
  };
}

module.exports = { createExportAdapters };
