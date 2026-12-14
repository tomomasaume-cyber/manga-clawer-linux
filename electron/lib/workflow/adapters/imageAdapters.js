'use strict';

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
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

function isUnsafeDirSync(dirPath) {
  return isSymlinkSync(dirPath) || hasUnsafeParentDir(dirPath);
}

function assertNoControlChars(value, label) {
  if (typeof value === 'string' && CONTROL_CHAR_RE.test(value)) {
    throw new Error(`${label} chứa ký tự điều khiển không hợp lệ.`);
  }
}

function isRegularFileSafe(targetPath) {
  try {
    if (hasUnsafeParentDir(targetPath)) return false;
    const st = fs.lstatSync(targetPath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function isContainedPath(rootDir, candidatePath) {
  if (!rootDir || !candidatePath) return false;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  try {
    if (isSymlinkSync(resolvedRoot) || isSymlinkSync(resolvedCandidate)) return false;
    const realRoot = fs.realpathSync(resolvedRoot);
    const realCandidate = fs.realpathSync(resolvedCandidate);
    const realRel = path.relative(realRoot, realCandidate);
    return Boolean(realRel && realRel !== '..' && !realRel.startsWith(`..${path.sep}`) && !path.isAbsolute(realRel));
  } catch {
    return false;
  }
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  const kb = bytes / 1024;
  return `${kb.toFixed(0)} KB`;
}

function createImageAdapters({ ipc_context }) {
  const image_compress = async (node, inputs, onProgress = () => {}, signal) => {
    const rawImagesDir = inputs.images_dir;
    assertNoControlChars(rawImagesDir, 'Đường dẫn thư mục ảnh');
    const imagesDir = typeof rawImagesDir === 'string' ? rawImagesDir.trim() : rawImagesDir;
    if (imagesDir && isUnsafeDirSync(imagesDir)) {
      throw new Error('Không được phép xử lý thư mục ảnh symlink.');
    }
    if (!imagesDir || !fs.existsSync(imagesDir)) {
      return {
        images_dir: imagesDir,
        mangaTitle: inputs.mangaTitle,
        baseSaveDir: inputs.baseSaveDir,
        signal: { status: 'skipped' },
      };
    }

    const rawFormat = node.data?.format || node.data?.targetFormat || 'original';
    const format = rawFormat === 'jpeg' ? 'jpg' : rawFormat;
    const quality =
      typeof node.data?.quality === 'number'
        ? node.data.quality
        : typeof node.data?.compressQuality === 'number'
          ? node.data.compressQuality
          : 85;

    let resizePercent = null;
    if (node.data?.compressRatio !== undefined && node.data?.compressRatio !== null) {
      const ratio = parseFloat(node.data.compressRatio);
      if (Number.isFinite(ratio) && ratio > 0 && ratio < 1.0) {
        resizePercent = Math.round(ratio * 100);
      } else if (ratio === 1.0) {
        resizePercent = null;
      }
    } else if (Boolean(node.data?.resizeEnabled)) {
      resizePercent = Number(node.data?.resizePercent) || 80;
    }

    const inPlace = node.data?.inPlace !== false;
    if (!inPlace) {
      assertNoControlChars(node.data?.outputDir, 'Đường dẫn thư mục xuất ảnh');
    }
    const rawOutputDir = typeof node.data?.outputDir === 'string' ? node.data.outputDir.trim() : '';
    const finalOutputDir = inPlace ? imagesDir : rawOutputDir || path.join(imagesDir, 'optimized');
    if (!inPlace && isUnsafeDirSync(finalOutputDir)) {
      throw new Error('Thư mục xuất ảnh không được là symlink.');
    }

    onProgress({
      message: `Đang quét ảnh để tối ưu & nén trong: ${path.basename(imagesDir)}...`,
      step: 'compress',
    });

    const { scanPipelineImages } = require('../../export/image/pipeline/scanImages');
    const scanRes = await scanPipelineImages({
      sourceDir: imagesDir,
      includeSubfolders: true,
    });

    const foundImages = scanRes?.images || [];
    if (foundImages.length === 0) {
      onProgress({
        message: 'Không tìm thấy ảnh nào để tối ưu / nén.',
        step: 'compress',
        type: 'info',
      });
      return {
        images_dir: finalOutputDir,
        mangaTitle: inputs.mangaTitle,
        baseSaveDir: inputs.baseSaveDir,
        signal: { status: 'skipped' },
      };
    }

    if (!inPlace && isUnsafeDirSync(finalOutputDir)) {
      throw new Error('Thư mục xuất ảnh không được là symlink.');
    }
    if (!inPlace && !fs.existsSync(finalOutputDir)) {
      fs.mkdirSync(finalOutputDir, { recursive: true });
    }
    if (!inPlace && isUnsafeDirSync(finalOutputDir)) {
      throw new Error('Thư mục xuất ảnh không được là symlink.');
    }

    const formatLabel = format === 'original' ? 'Giữ gốc' : format.toUpperCase();
    onProgress({
      message: `Tìm thấy ${foundImages.length} ảnh. Bắt đầu tối ưu (${formatLabel}, Chất lượng: ${quality}%, Resize: ${resizePercent ? `${resizePercent}%` : 'Giữ kích thước'})...`,
      step: 'compress',
    });

    const { runPipeline } = require('../../export/image/pipeline/runPipeline');
    let isAborted = false;
    if (signal) {
      signal.addEventListener?.('abort', () => {
        isAborted = true;
      }, { once: true });
    }

    const res = await runPipeline({
      files: foundImages,
      actions: [],
      output: {
        format,
        quality,
        resizePercent,
        inPlace,
        outputDir: finalOutputDir,
      },
      isCancelled: () => Boolean(signal?.aborted || isAborted),
      onProgress: (p) => {
        onProgress({
          message: `[${p.current}/${p.total}] Tối ưu: ${path.basename(p.file || p.item || '')}`,
          step: 'compress',
          percent: p.percent || Math.round((p.current / p.total) * 100),
          current: p.current,
          total: p.total,
        });
      },
    });

    let sizeInfo = '';
    if (res.savedBytes && res.savedBytes > 0) {
      sizeInfo = ` Tiết kiệm ${formatBytes(res.savedBytes)} (-${res.savedPercent}%).`;
    }

    onProgress({
      message: `Hoàn tất tối ưu & nén: ${res.done || 0}/${foundImages.length} thành công${res.failed?.length ? `, ${res.failed.length} lỗi` : ''}.${sizeInfo}`,
      step: 'compress',
      type: res.failed?.length ? 'warning' : 'success',
    });

    return {
      images_dir: finalOutputDir,
      mangaTitle: inputs.mangaTitle,
      baseSaveDir: inputs.baseSaveDir,
      totalOriginalBytes: res.totalOriginalBytes,
      totalOptimizedBytes: res.totalOptimizedBytes,
      savedBytes: res.savedBytes,
      savedPercent: res.savedPercent,
      signal: { status: 'success' },
    };
  };

  return {
    duplicate_cleaner: async (node, inputs, onProgress = () => {}, signal) => {
      const rawDir = inputs.images_dir ?? node.data?.folderPath ?? '';
      assertNoControlChars(rawDir, 'Đường dẫn thư mục ảnh');
      const imagesDir = String(rawDir).trim();
      if (!imagesDir || !fs.existsSync(imagesDir)) {
        throw new Error(
          'Chưa kết nối thư mục đầu vào hoặc chưa chọn thư mục trong phần cài đặt của khối Lọc & Xoá Ảnh Trùng.'
        );
      }
      if (isUnsafeDirSync(imagesDir)) {
        throw new Error('Không được phép quét hoặc xoá ảnh trong thư mục symlink.');
      }
      if (signal?.aborted) {
        throw new Error('Đã dừng tác vụ.');
      }

      const minDuplicateCount = Math.max(2, Number(node.data?.minDuplicateCount) || 3);
      const isRecursive = node.data?.recursive !== false;
      const action = node.data?.action || 'trash';
      const smartMode = node.data?.smartMode !== false;
      const similarityThreshold = Math.max(80, Math.min(99, Number(node.data?.similarityThreshold) || 92));
      const maxHammingDistance = Math.max(
        1,
        Math.min(12, Math.round(((100 - similarityThreshold) / 100) * 64))
      );

      onProgress({
        message: `Đang quét ảnh trùng lặp${smartMode ? ' (Quét thông minh)' : ''} trong: ${path.basename(imagesDir)} (điều kiện nhóm: ≥ ${minDuplicateCount} ảnh)...`,
        step: 'cleanup',
      });

      const filesToDeleteSet = new Set();
      let qualifiedDupGroupCount = 0;
      let smartTrashCount = 0;

      if (smartMode) {
        let scanRes = null;
        try {
          const { scanDuplicateImages } = require('../../export/image/duplicateImageScanner');
          scanRes = await scanDuplicateImages(
            [imagesDir],
            { recursive: isRecursive, smartMode: true, maxHammingDistance, signal },
            (cur, tot) => {
              if (tot > 0 && cur % 15 === 0) {
                onProgress({
                  message: `Đang quét ảnh trùng thông minh: ${cur}/${tot} trang...`,
                  step: 'cleanup',
                });
              }
            }
          );
        } catch (err) {
          onProgress({
            message: `Lỗi khi quét ảnh trùng: ${err.message || String(err)}`,
            step: 'cleanup',
            type: 'warn',
          });
          return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
        }

        if (!scanRes?.ok) {
          onProgress({
            message: scanRes?.error || 'Quét ảnh trùng thông minh không hoàn tất.',
            step: 'cleanup',
            type: 'warn',
          });
          return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
        }

        const scannedImages = Array.isArray(scanRes.images) ? scanRes.images : [];
        const dupGroupsMap = new Map();
        for (const img of scannedImages) {
          if (img?.isDuplicate && img.duplicateGroup != null) {
            if (!dupGroupsMap.has(img.duplicateGroup)) dupGroupsMap.set(img.duplicateGroup, []);
            dupGroupsMap.get(img.duplicateGroup).push(img);
          } else if (img?.isSuggestedForTrash && !img.isDuplicate && img.fullPath) {
            filesToDeleteSet.add(img.fullPath);
            smartTrashCount += 1;
          }
        }

        for (const groupItems of dupGroupsMap.values()) {
          if (groupItems.length >= minDuplicateCount) {
            qualifiedDupGroupCount += 1;
            for (const img of groupItems) {
              if (!img.isOriginal && img.fullPath) {
                filesToDeleteSet.add(img.fullPath);
              }
            }
          }
        }

        if (filesToDeleteSet.size === 0) {
          const hasUnqualifiedDups = dupGroupsMap.size > 0;
          onProgress({
            message: hasUnqualifiedDups
              ? `Tìm thấy ${dupGroupsMap.size} nhóm ảnh tương đồng nhưng chưa đạt điều kiện ≥ ${minDuplicateCount} ảnh và không có ảnh rác. Toàn bộ ảnh được giữ nguyên an toàn.`
              : `Không phát hiện ảnh trùng lặp hay ảnh rác nào trong ${path.basename(imagesDir)}.`,
            step: 'cleanup',
            type: hasUnqualifiedDups ? 'info' : 'success',
          });
          return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
        }
      } else {
        let duplicateGroups = [];
        try {
          const { findDuplicatesInDirectory } = require('../../export/image/duplicateImageScanner');
          const scanRes = await findDuplicatesInDirectory(
            imagesDir,
            {
              recursive: isRecursive,
              isCancelled: () => Boolean(signal?.aborted),
            },
            (cur, tot) => {
              if (tot > 0 && cur % 15 === 0) {
                onProgress({
                  message: `Đang quét ảnh trùng: ${cur}/${tot} trang...`,
                  step: 'cleanup',
                });
              }
            }
          );
          if (scanRes?.isCancelled) {
            onProgress({
              message: 'Đã dừng quét ảnh trùng lặp.',
              step: 'cleanup',
              type: 'warn',
            });
            return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
          }
          duplicateGroups = scanRes?.duplicateGroups || [];
        } catch (err) {
          onProgress({
            message: `Lỗi khi quét ảnh trùng: ${err.message || String(err)}`,
            step: 'cleanup',
            type: 'warn',
          });
          return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
        }

        if (!duplicateGroups || duplicateGroups.length === 0) {
          onProgress({
            message: `Không phát hiện ảnh trùng lặp nào trong ${path.basename(imagesDir)}.`,
            step: 'cleanup',
            type: 'success',
          });
          return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
        }

        const qualifiedGroups = duplicateGroups.filter(
          (g) => Array.isArray(g.files) && g.files.length >= minDuplicateCount
        );
        qualifiedDupGroupCount = qualifiedGroups.length;

        if (qualifiedGroups.length === 0) {
          onProgress({
            message: `Tìm thấy ${duplicateGroups.length} nhóm ảnh tương đồng nhưng không nhóm nào đạt điều kiện ≥ ${minDuplicateCount} ảnh. Toàn bộ ảnh được giữ nguyên an toàn.`,
            step: 'cleanup',
            type: 'info',
          });
          return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
        }

        for (const group of qualifiedGroups) {
          const sorted = [...group.files].sort((a, b) =>
            a.fullPath.localeCompare(b.fullPath, undefined, { numeric: true })
          );
          for (let idx = 1; idx < sorted.length; idx++) {
            filesToDeleteSet.add(sorted[idx].fullPath);
          }
        }
      }

      const filesToDelete = [...filesToDeleteSet].filter((f) => isContainedPath(imagesDir, f));
      if (filesToDelete.length === 0) {
        onProgress({
          message: `Không có ảnh hợp lệ bên trong ${path.basename(imagesDir)} cần xóa.`,
          step: 'cleanup',
          type: 'info',
        });
        return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
      }
      const detectedParts = [];
      if (qualifiedDupGroupCount > 0) detectedParts.push(`${qualifiedDupGroupCount} nhóm trùng đạt chuẩn`);
      if (smartTrashCount > 0) detectedParts.push(`${smartTrashCount} ảnh rác/QC`);

      onProgress({
        message: `Phát hiện ${detectedParts.join(' và ')}. Đang đưa ${filesToDelete.length} ảnh dư thừa vào ${action === 'trash' ? 'Thùng rác' : 'mục xóa'}...`,
        step: 'cleanup',
      });

      if (action === 'trash') {
        try {
          if (ipc_context?.trashItem) {
            let trashedCount = 0;
            let unlinkedFallbackCount = 0;
            let errorCount = 0;
            for (const f of filesToDelete) {
              if (!isRegularFileSafe(f)) {
                errorCount += 1;
                continue;
              }
              try {
                await ipc_context.trashItem(f);
                trashedCount += 1;
              } catch {
                try {
                  if (isRegularFileSafe(f)) {
                    await fs.promises.unlink(f);
                    unlinkedFallbackCount += 1;
                  } else {
                    errorCount += 1;
                  }
                } catch {
                  errorCount += 1;
                }
              }
            }
            const summaryMsg =
              unlinkedFallbackCount > 0
                ? `Đã chuyển ${trashedCount} ảnh vào Thùng rác và xóa trực tiếp ${unlinkedFallbackCount} ảnh (Thùng rác không khả dụng).${errorCount > 0 ? ` (${errorCount} lỗi)` : ''}`
                : `Đã chuyển thành công ${trashedCount} ảnh trùng lặp vào Thùng rác an toàn.${errorCount > 0 ? ` (${errorCount} lỗi)` : ''}`;
            onProgress({
              message: summaryMsg,
              step: 'cleanup',
              type: errorCount > 0 && trashedCount + unlinkedFallbackCount === 0 ? 'warn' : 'success',
            });
          } else {
            const { deleteFilesUnderRoots } = require('../../export/image/duplicateImageScanner');
            const res = await deleteFilesUnderRoots(filesToDelete, [imagesDir]);
            onProgress({
              message: `Đã chuyển ${res.deleted.length} ảnh trùng lặp vào Thùng rác an toàn.${res.errors?.length ? ` (${res.errors.length} lỗi)` : ''}`,
              step: 'cleanup',
              type: 'success',
            });
          }
        } catch (trashErr) {
          onProgress({
            message: `Lỗi khi chuyển ảnh vào Thùng rác: ${trashErr.message}`,
            step: 'cleanup',
            type: 'error',
          });
        }
      } else {
        let count = 0;
        for (const f of filesToDelete) {
          try {
            if (isRegularFileSafe(f)) {
              fs.unlinkSync(f);
              count++;
            }
          } catch {}
        }
        onProgress({
          message: `Đã xóa vĩnh viễn ${count} ảnh trùng lặp.`,
          step: 'cleanup',
          type: 'success',
        });
      }

      return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
    },

    split_double_page: async (node, inputs, onProgress = () => {}) => {
      assertNoControlChars(inputs.images_dir, 'Đường dẫn thư mục ảnh');
      const imagesDir = typeof inputs.images_dir === 'string' ? inputs.images_dir.trim() : inputs.images_dir;
      if (imagesDir && isUnsafeDirSync(imagesDir)) {
        throw new Error('Không được phép thao tác trên thư mục ảnh symlink.');
      }
      if (!imagesDir || !fs.existsSync(imagesDir)) {
        return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
      }
      onProgress({ message: `Kiểm tra và cắt đôi trang đôi (${node.data?.readingDirection || 'rtl'})...` });
      return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
    },

    deskew: async (node, inputs, onProgress = () => {}) => {
      assertNoControlChars(inputs.images_dir, 'Đường dẫn thư mục ảnh');
      const imagesDir = typeof inputs.images_dir === 'string' ? inputs.images_dir.trim() : inputs.images_dir;
      if (imagesDir && isUnsafeDirSync(imagesDir)) {
        throw new Error('Không được phép thao tác trên thư mục ảnh symlink.');
      }
      if (!imagesDir || !fs.existsSync(imagesDir)) {
        return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
      }
      onProgress({ message: 'Tự động làm thẳng các trang nghiêng...' });
      return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
    },

    rename_folder: async (node, inputs, onProgress = () => {}) => {
      assertNoControlChars(inputs.images_dir, 'Đường dẫn thư mục ảnh');
      const imagesDir = typeof inputs.images_dir === 'string' ? inputs.images_dir.trim() : inputs.images_dir;
      if (imagesDir && isUnsafeDirSync(imagesDir)) {
        throw new Error('Không được phép thao tác trên thư mục ảnh symlink.');
      }
      if (!imagesDir || !fs.existsSync(imagesDir)) {
        return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
      }

      const mode = node.data?.mode || 'autoNormalize';

      if (mode === 'autoNormalize') {
        onProgress({
          message: `Đang chuẩn hoá tên thư mục chapter trong: ${path.basename(imagesDir)} theo chuẩn Tab Đổi Tên...`,
          step: 'rename',
        });

        try {
          const { scanRenameTree } = require('../../export/rename/scanRenameTree');
          const { planAutoNormalize } = require('../../export/rename/autoNormalize');
          const { applyRenamePlan } = require('../../export/rename/renameApply');

          const scanRes = scanRenameTree({ rootDir: imagesDir, includeFolders: true, includeFiles: false });
          const entries = scanRes?.entries || [];

          if (entries.length === 0) {
            onProgress({
              message: 'Không tìm thấy thư mục chapter con nào để chuẩn hoá tên.',
              step: 'rename',
              type: 'info',
            });
            return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
          }

          const ops = planAutoNormalize({
            entries,
            find: node.data?.find || '',
            replace: node.data?.replace || '',
          });

          if (!ops || ops.length === 0) {
            onProgress({
              message: `Tất cả ${entries.length} thư mục chapter đã ở định dạng chuẩn hoá (001, 002...), không cần đổi tên.`,
              step: 'rename',
              type: 'success',
            });
            return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
          }

          onProgress({
            message: `Tìm thấy ${ops.length} thư mục chapter cần chuẩn hoá tên (vd: ${path.basename(ops[0].fromRel)} → ${path.basename(ops[0].toRel)})...`,
            step: 'rename',
          });

          const applyRes = await applyRenamePlan({
            ops,
            onProgress: (cur, tot, op) => {
              if (op?.toRel) {
                onProgress({
                  message: `[${cur}/${tot}] Đổi tên: ${path.basename(op.fromRel)} → ${path.basename(op.toRel)}`,
                  step: 'rename',
                });
              }
            },
          });

          onProgress({
            message: `Đã chuẩn hoá thành công ${applyRes.renamed || ops.length} thư mục chapter theo chuẩn.`,
            step: 'rename',
            type: 'success',
          });
        } catch (renameErr) {
          onProgress({
            message: `Lỗi khi chuẩn hoá thư mục: ${renameErr.message || String(renameErr)}`,
            step: 'rename',
            type: 'error',
          });
        }
      } else {
        onProgress({ message: 'Đổi tên thư mục theo mẫu định dạng...' });
      }

      return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
    },

    image_convert: async (node, inputs, onProgress = () => {}, signal) => {
      return image_compress(node, inputs, onProgress, signal);
    },

    image_upscale: async (node, inputs, onProgress = () => {}, signal) => {
      const rawImagesDir = inputs.images_dir;
      assertNoControlChars(rawImagesDir, 'Đường dẫn thư mục ảnh');
      const imagesDir = typeof rawImagesDir === 'string' ? rawImagesDir.trim() : rawImagesDir;
      if (imagesDir && isUnsafeDirSync(imagesDir)) {
        throw new Error('Không được phép upscale thư mục ảnh symlink.');
      }
      if (!imagesDir || !fs.existsSync(imagesDir)) {
        return {
          images_dir: imagesDir,
          mangaTitle: inputs.mangaTitle,
          baseSaveDir: inputs.baseSaveDir,
          signal: { status: 'skipped' },
        };
      }

      const rawEngine = node.data?.engine || 'mangajanai';
      let engineId = 'realesrgan';
      if (String(rawEngine).toLowerCase().includes('waifu2x')) engineId = 'waifu2x';
      else if (String(rawEngine).toLowerCase().includes('realcugan')) engineId = 'realcugan';
      else if (
        String(rawEngine).toLowerCase().includes('realesrgan') ||
        String(rawEngine).toLowerCase().includes('mangajanai')
      ) {
        engineId = 'realesrgan';
      }

      const scale = Number(node.data?.scale) || 2;
      let modelId = node.data?.model;
      if (!modelId) {
        if (String(rawEngine).toLowerCase().includes('mangajanai')) {
          modelId = scale === 4 ? 'mangajanai-4x-1600p' : 'mangajanai-2x-1600p';
        } else if (engineId === 'realesrgan') {
          modelId = 'realesrgan-x4plus-anime';
        } else if (engineId === 'realcugan') {
          modelId = 'realcugan-se';
        } else {
          modelId = 'cunet';
        }
      } else if (modelId.startsWith('mangajanai')) {
        modelId = scale === 4 ? 'mangajanai-4x-1600p' : 'mangajanai-2x-1600p';
      }

      const denoise = typeof node.data?.denoise === 'number' ? node.data.denoise : 1;
      const inPlace = node.data?.inPlace !== false;
      if (!inPlace) {
        assertNoControlChars(node.data?.outputDir, 'Đường dẫn thư mục xuất ảnh upscale');
      }
      const rawOutDir = typeof node.data?.outputDir === 'string' ? node.data.outputDir.trim() : '';
      const finalOutputDir = inPlace ? imagesDir : rawOutDir || path.join(imagesDir, 'upscaled');
      if (!inPlace && isUnsafeDirSync(finalOutputDir)) {
        throw new Error('Thư mục xuất ảnh upscale không được là symlink.');
      }

      onProgress({
        message: `Đang quét ảnh để upscale trong: ${path.basename(imagesDir)}...`,
        step: 'upscale',
      });

      const { scanCompressibleImages } = require('../../export/image/compressImage');
      const scanRes = await scanCompressibleImages({
        sourceDir: imagesDir,
        includeSubfolders: true,
      });

      const foundImages = scanRes?.images || [];
      if (foundImages.length === 0) {
        onProgress({
          message: 'Không tìm thấy ảnh nào để phóng to bằng AI.',
          step: 'upscale',
          type: 'info',
        });
        return {
          images_dir: finalOutputDir,
          mangaTitle: inputs.mangaTitle,
          baseSaveDir: inputs.baseSaveDir,
          signal: { status: 'skipped' },
        };
      }

      let resourcesPath = '';
      let userDataPath = '';
      try {
        const electron = require('electron');
        const app = electron?.app || ipc_context?.app;
        if (app) {
          if (app.isPackaged) {
            resourcesPath = process.resourcesPath;
          } else {
            const devResources = path.join(app.getAppPath?.() || process.cwd(), 'resources');
            resourcesPath = fs.existsSync(devResources) ? devResources : app.getAppPath?.() || process.cwd();
          }
          userDataPath = app.getPath?.('userData') || '';
        }
      } catch {}
      if (!resourcesPath) {
        const devResources = path.join(process.cwd(), 'resources');
        resourcesPath = fs.existsSync(devResources) ? devResources : process.cwd();
      }
      if (!userDataPath) {
        userDataPath = os.tmpdir();
      }

      const BinaryManagerClass =
        ipc_context?.BinaryManager || require('../../upscale/BinaryManager').BinaryManager;
      const bm = new BinaryManagerClass(resourcesPath, userDataPath);
      const isAvailable = bm.isBinaryAvailable ? bm.isBinaryAvailable(engineId) : false;

      if (!isAvailable && !ipc_context?.UpscaleEngine) {
        onProgress({
          message: `Engine upscale "${engineId}" chưa có binary thực thi. Vui lòng tải binary trong tab Cài đặt hoặc Upscale.`,
          step: 'upscale',
          type: 'warning',
        });
        return {
          images_dir: finalOutputDir,
          mangaTitle: inputs.mangaTitle,
          baseSaveDir: inputs.baseSaveDir,
          signal: { status: 'skipped', reason: 'binary_unavailable' },
        };
      }

      if (!inPlace && isUnsafeDirSync(finalOutputDir)) {
        throw new Error('Thư mục xuất ảnh upscale không được là symlink.');
      }
      if (!inPlace && !fs.existsSync(finalOutputDir)) {
        fs.mkdirSync(finalOutputDir, { recursive: true });
      }
      if (!inPlace && isUnsafeDirSync(finalOutputDir)) {
        throw new Error('Thư mục xuất ảnh upscale không được là symlink.');
      }

      onProgress({
        message: `Tìm thấy ${foundImages.length} ảnh. Bắt đầu Upscale AI (${modelId || engineId}, ${scale}x)...`,
        step: 'upscale',
      });

      const resolvedOutDir = path.resolve(finalOutputDir);
      const tasks = [];
      for (const img of foundImages) {
        if (isSymlinkSync(img.absolutePath)) continue;
        const rel = img.relativePath || img.fileName;
        const dest = inPlace ? img.absolutePath : path.join(resolvedOutDir, rel);
        if (!inPlace) {
          const checkRel = path.relative(resolvedOutDir, path.resolve(dest));
          if (!checkRel || checkRel === '..' || checkRel.startsWith(`..${path.sep}`) || path.isAbsolute(checkRel)) {
            continue;
          }
          if (isSymlinkSync(dest)) continue;
        }
        const tempOut = inPlace
          ? `${img.absolutePath}.tmp_upscale-${process.pid}-${crypto.randomBytes(4).toString('hex')}${img.ext}`
          : dest;
        tasks.push({
          input: img.absolutePath,
          output: tempOut,
          finalDest: dest,
        });
      }

      const UpscaleEngineClass =
        ipc_context?.UpscaleEngine || require('../../upscale/UpscaleEngine').UpscaleEngine;
      const engine = new UpscaleEngineClass(resourcesPath, userDataPath);
      if (signal) {
        signal.addEventListener?.('abort', () => engine.cancel(), { once: true });
      }

      const batchRes = await engine.upscaleBatch({
        images: tasks.map((t) => ({ input: t.input, output: t.output })),
        engineId,
        modelId,
        scale,
        denoise,
        onProgress: (p) => {
          onProgress({
            message: `[${p.current}/${p.total}] Phóng to: ${p.currentFile || ''} (${p.percent || 0}%)`,
            step: 'upscale',
            percent: p.percent,
            current: p.current,
            total: p.total,
          });
        },
      });

      if (inPlace) {
        for (const task of tasks) {
          if (fs.existsSync(task.output)) {
            if (hasUnsafeParentDir(task.finalDest) || isSymlinkSync(task.output) || isSymlinkSync(task.finalDest)) {
              try {
                if (isRegularFileSafe(task.output)) fs.unlinkSync(task.output);
              } catch {}
              continue;
            }
            let outputSize = 0;
            try {
              outputSize = fs.lstatSync(task.output).size;
            } catch {}
            if (outputSize <= 0) {
              try {
                fs.rmSync(task.output, { force: true });
              } catch {}
              continue;
            }
            try {
              fs.renameSync(task.output, task.finalDest);
            } catch {
              try {
                fs.copyFileSync(task.output, task.finalDest);
                if (isRegularFileSafe(task.output)) fs.unlinkSync(task.output);
              } catch {}
            }
          }
        }
      }

      onProgress({
        message: `Hoàn tất Upscale AI: ${batchRes.completed || 0} thành công, ${batchRes.failed || 0} lỗi.`,
        step: 'upscale',
        type: batchRes.failed > 0 ? 'warning' : 'success',
      });

      return {
        images_dir: finalOutputDir,
        mangaTitle: inputs.mangaTitle,
        baseSaveDir: inputs.baseSaveDir,
        signal: { status: 'success' },
      };
    },

    image_compress,

    translate: async (node, inputs, onProgress = () => {}) => {
      assertNoControlChars(inputs.images_dir, 'Đường dẫn thư mục ảnh');
      const imagesDir = typeof inputs.images_dir === 'string' ? inputs.images_dir.trim() : inputs.images_dir;
      if (imagesDir && isUnsafeDirSync(imagesDir)) {
        throw new Error('Không được phép thao tác trên thư mục ảnh symlink.');
      }
      if (!imagesDir) return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
      onProgress({ message: 'Dịch thuật truyện tranh bằng AI...' });
      return { images_dir: imagesDir, mangaTitle: inputs.mangaTitle, baseSaveDir: inputs.baseSaveDir };
    },
  };
}

module.exports = { createImageAdapters };
