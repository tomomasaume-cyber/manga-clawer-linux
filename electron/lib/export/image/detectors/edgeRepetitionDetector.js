const { isSimilar, areAspectRatiosCompatible } = require('./fuzzyHashMatcher');

/**
 * Check if a 0-indexed page is near the start (first 2) or end (last 2) of a chapter.
 * @param {number} index
 * @param {number} totalPages
 * @returns {boolean}
 */
const MAX_EDGE_IMAGES = 10_000;

function isEdgePage(index, totalPages) {
  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0) return false;
  const total = Number(totalPages);
  if (!totalPages || !Number.isFinite(total) || total <= 0) return true;
  if (idx >= total) return false;
  if (total <= 3) return true;
  return idx <= 1 || idx >= total - 2;
}

/**
 * Detect recurring edge credit/recruit/outro pages across >= 2 distinct chapters.
 * Skips blank pages and enforces aspect ratio compatibility.
 * @param {Array<{ id: string, images: Array<{ fullPath: string, hash: string, index: number, totalPages: number, width?: number, height?: number, isBlank?: boolean }> }>} buckets
 * @returns {Set<string>}
 */
function detectEdgeCreditPages(buckets) {
  const creditPaths = new Set();
  if (!Array.isArray(buckets) || buckets.length < 2) return creditPaths;

  const edgeImages = [];
  for (const bucket of buckets) {
    if (!bucket || typeof bucket !== 'object' || !Array.isArray(bucket.images)) continue;
    for (const img of bucket.images) {
      if (!img || typeof img !== 'object' || img.isBlank || !img.hash) continue;
      if (isEdgePage(img.index, img.totalPages)) {
        edgeImages.push({ ...img, bucketId: bucket.id });
        if (edgeImages.length >= MAX_EDGE_IMAGES) break;
      }
    }
    if (edgeImages.length >= MAX_EDGE_IMAGES) break;
  }

  const clusters = [];
  for (const item of edgeImages) {
    let matchedCluster = null;
    for (const cluster of clusters) {
      if (
        isSimilar(item.hash, cluster.representativeHash, 4) &&
        areAspectRatiosCompatible(item, cluster.representativeItem, 0.35)
      ) {
        matchedCluster = cluster;
        break;
      }
    }

    if (matchedCluster) {
      matchedCluster.items.push(item);
      matchedCluster.bucketIds.add(item.bucketId);
    } else {
      clusters.push({
        representativeHash: item.hash,
        representativeItem: item,
        items: [item],
        bucketIds: new Set([item.bucketId]),
      });
    }
  }

  for (const cluster of clusters) {
    if (cluster.bucketIds.size >= 2) {
      for (const item of cluster.items) {
        creditPaths.add(item.fullPath);
      }
    }
  }

  return creditPaths;
}

module.exports = {
  isEdgePage,
  detectEdgeCreditPages,
  MAX_EDGE_IMAGES,
};
