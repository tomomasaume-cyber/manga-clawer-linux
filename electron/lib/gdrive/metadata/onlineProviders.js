'use strict';

const {
  titleSimilarity,
  normalizeStatus,
  parseRating,
  sanitizeMetadataEntry,
  withRequestSignal,
} = require('./normalize');

const MANGADEX_API = 'https://api.mangadex.org';
const ANILIST_API = 'https://graphql.anilist.co';

function sanitizeHttpUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    /* ignore */
  }
  return '';
}

function isSafeCoverFileSegment(fileName) {
  const s = String(fileName || '').trim();
  return Boolean(s) && s !== '.' && s !== '..' && !s.includes('/') && !s.includes('\\') && !s.includes('..') && !s.includes('\0');
}

function pickLocalizedText(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const lang of ['vi', 'en', 'ja-ro', 'ja']) {
    if (typeof obj[lang] === 'string' && obj[lang].trim()) return obj[lang].trim();
  }
  for (const val of Object.values(obj)) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function scoreMangaDexCandidate(queryTitle, item) {
  const attrs = item && item.attributes ? item.attributes : {};
  const candidates = [];
  if (attrs.title && typeof attrs.title === 'object') {
    candidates.push(...Object.values(attrs.title));
  }
  if (Array.isArray(attrs.altTitles)) {
    for (const altObj of attrs.altTitles) {
      if (altObj && typeof altObj === 'object') candidates.push(...Object.values(altObj));
    }
  }
  let best = 0;
  for (const c of candidates) {
    if (typeof c !== 'string' || !c.trim()) continue;
    const sc = titleSimilarity(queryTitle, c);
    if (sc > best) best = sc;
  }
  return best;
}

async function searchMangaDex(title, rawOpts = {}) {
  const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const { fetchImpl = fetch, signal } = opts;
  const q = String(title || '').trim();
  if (!q) return null;

  const params = new URLSearchParams({ title: q, limit: '5' });
  params.append('includes[]', 'author');
  params.append('includes[]', 'artist');
  params.append('includes[]', 'cover_art');
  params.append('contentRating[]', 'safe');
  params.append('contentRating[]', 'suggestive');
  params.append('contentRating[]', 'erotica');

  const url = `${MANGADEX_API}/manga?${params.toString()}`;
  const reqSignal = withRequestSignal(signal);
  const res = await fetchImpl(url, {
    headers: { Accept: 'application/json' },
    signal: reqSignal,
  });
  if (!res.ok) return null;
  let json;
  try {
    json = await res.json();
  } catch {
    return null;
  }
  const list = Array.isArray(json && json.data) ? json.data : [];
  if (!list.length) return null;

  let bestItem = null;
  let bestScore = 0;
  for (const item of list) {
    const score = scoreMangaDexCandidate(q, item);
    if (score > bestScore) {
      bestScore = score;
      bestItem = item;
    }
  }
  if (!bestItem || bestScore < 0.62) return null;

  const attrs = bestItem.attributes || {};
  const rels = Array.isArray(bestItem.relationships) ? bestItem.relationships : [];
  const authorSet = new Set();
  const authors = [];
  let coverFile = '';
  for (const rel of rels) {
    if (!rel) continue;
    if ((rel.type === 'author' || rel.type === 'artist') && rel.attributes && rel.attributes.name) {
      const name = String(rel.attributes.name).trim();
      const key = name.toLowerCase();
      if (name && !authorSet.has(key)) {
        authorSet.add(key);
        authors.push(name);
      }
    } else if (rel.type === 'cover_art' && rel.attributes && rel.attributes.fileName && !coverFile) {
      coverFile = String(rel.attributes.fileName).trim();
    }
  }

  let rating = null;
  try {
    const statRes = await fetchImpl(`${MANGADEX_API}/statistics/manga/${encodeURIComponent(bestItem.id)}`, {
      headers: { Accept: 'application/json' },
      signal: withRequestSignal(signal),
    });
    if (statRes.ok) {
      const statJson = await statRes.json();
      const stats = statJson && statJson.statistics && statJson.statistics[bestItem.id];
      const rawScore = stats && stats.rating ? (stats.rating.bayesian ?? stats.rating.average) : null;
      rating = parseRating(rawScore);
    }
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
  }

  const altTitles = [];
  if (attrs.title && typeof attrs.title === 'object') {
    for (const v of Object.values(attrs.title)) {
      if (typeof v === 'string' && v.trim()) altTitles.push(v.trim());
    }
  }
  if (Array.isArray(attrs.altTitles)) {
    for (const obj of attrs.altTitles) {
      if (obj && typeof obj === 'object') {
        for (const v of Object.values(obj)) {
          if (typeof v === 'string' && v.trim()) altTitles.push(v.trim());
        }
      }
    }
  }
  const mainTitle = pickLocalizedText(attrs.title);
  const filteredAlts = altTitles.filter((a) => a !== mainTitle);

  const genres = Array.isArray(attrs.tags)
    ? attrs.tags.map((tg) => pickLocalizedText(tg && tg.attributes && tg.attributes.name)).filter(Boolean)
    : [];

  return sanitizeMetadataEntry({
    title: mainTitle,
    altTitles: filteredAlts,
    author: authors.join(', '),
    rating,
    status: attrs.status || '',
    year: attrs.year || null,
    genres,
    description: pickLocalizedText(attrs.description),
    coverUrl: (coverFile && isSafeCoverFileSegment(coverFile))
      ? `https://uploads.mangadex.org/covers/${encodeURIComponent(bestItem.id)}/${encodeURIComponent(coverFile)}.256.jpg`
      : '',
    externalUrl: `https://mangadex.org/title/${encodeURIComponent(bestItem.id)}`,
    source: 'mangadex',
    manual: false,
  });
}

const ANILIST_QUERY = `
query ($search: String) {
  Page(page: 1, perPage: 5) {
    media(search: $search, type: MANGA) {
      id
      siteUrl
      title { romaji english native }
      synonyms
      description(asHtml: false)
      genres
      averageScore
      status
      startDate { year }
      coverImage { large }
      staff(perPage: 10) {
        edges {
          role
          node { name { full } }
        }
      }
    }
  }
}
`;

function scoreAniListCandidate(queryTitle, media) {
  const candidates = [];
  if (media && media.title) {
    if (media.title.romaji) candidates.push(media.title.romaji);
    if (media.title.english) candidates.push(media.title.english);
    if (media.title.native) candidates.push(media.title.native);
  }
  if (Array.isArray(media && media.synonyms)) {
    candidates.push(...media.synonyms);
  }
  let best = 0;
  for (const c of candidates) {
    if (typeof c !== 'string' || !c.trim()) continue;
    const sc = titleSimilarity(queryTitle, c);
    if (sc > best) best = sc;
  }
  return best;
}

async function searchAniList(title, rawOpts = {}) {
  const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const { fetchImpl = fetch, signal } = opts;
  const q = String(title || '').trim();
  if (!q) return null;

  const res = await fetchImpl(ANILIST_API, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ query: ANILIST_QUERY, variables: { search: q } }),
    signal: withRequestSignal(signal),
  });
  if (!res.ok) return null;
  let json;
  try {
    json = await res.json();
  } catch {
    return null;
  }
  const list = (json && json.data && json.data.Page && json.data.Page.media) || [];
  if (!list.length) return null;

  let bestMedia = null;
  let bestScore = 0;
  for (const media of list) {
    const sc = scoreAniListCandidate(q, media);
    if (sc > bestScore) {
      bestScore = sc;
      bestMedia = media;
    }
  }
  if (!bestMedia || bestScore < 0.65) return null;

  const tObj = bestMedia.title || {};
  const mainTitle = String(tObj.english || tObj.romaji || tObj.native || '').trim();
  const altTitles = [tObj.romaji, tObj.english, tObj.native, ...(bestMedia.synonyms || [])]
    .map((x) => String(x || '').trim())
    .filter((x) => x && x !== mainTitle);

  const staffEdges = (bestMedia.staff && bestMedia.staff.edges) || [];
  const authorSet = new Set();
  const authors = [];
  for (const edge of staffEdges) {
    const role = String((edge && edge.role) || '').toLowerCase();
    const name = String((edge && edge.node && edge.node.name && edge.node.name.full) || '').trim();
    if (!name) continue;
    if (!role || /\b(story|art|author|original creator)\b/.test(role)) {
      const key = name.toLowerCase();
      if (!authorSet.has(key)) {
        authorSet.add(key);
        authors.push(name);
      }
    }
  }

  return sanitizeMetadataEntry({
    title: mainTitle,
    altTitles,
    author: authors.join(', '),
    rating: bestMedia.averageScore != null ? Number(bestMedia.averageScore) / 10 : null,
    status: normalizeStatus(bestMedia.status),
    year: (bestMedia.startDate && bestMedia.startDate.year) || null,
    genres: bestMedia.genres || [],
    description: bestMedia.description || '',
    coverUrl: sanitizeHttpUrl(bestMedia.coverImage && bestMedia.coverImage.large),
    externalUrl: sanitizeHttpUrl(bestMedia.siteUrl || (bestMedia.id ? `https://anilist.co/manga/${bestMedia.id}` : '')),
    source: 'anilist',
    manual: false,
  });
}

module.exports = {
  searchMangaDex,
  searchAniList,
};
