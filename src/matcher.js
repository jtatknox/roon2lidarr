'use strict';

const LETTERS = { ø: 'o', æ: 'ae', œ: 'oe', ß: 'ss', đ: 'd', ł: 'l' };
const EDITION = 'deluxe|expanded|remaster|remastered|edition|anniversary|bonus|reissue|mono|stereo|soundtrack';
const EDITION_WORD = new RegExp(`\\b(?:${EDITION})\\b`, 'i');
// These name a different recording, even next to an edition word.
const OTHER_RECORDING = /\b(?:live|remix|remixes|remixed|acoustic|demo|demos|instrumental|instrumentals)\b/i;
// "Deluxe Version" is an edition; "Taylor's Version" is another album.
const EDITION_VERSION = new RegExp(`\\b(?:${EDITION}) version\\b`, 'gi');
const YEAR = /^\s*(?:19|20)\d{2}\s*$/;
const ARTIST_SEPARATORS = /, | & | and | feat\. | ft\. | featuring | with /i;
const TYPE_RANK = { album: 0, ep: 1, single: 2 };
const FUZZY_MIN_LENGTH = 8;
const FUZZY_MIN_SIMILARITY = 0.9;

function normalize(s) {
  if (s === null || s === undefined) return '';
  const input = String(s);
  const result = input
    .normalize('NFKD')
    // Only Latin-style accents: other marks, such as Japanese voicing, carry meaning.
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[øæœßđł]/g, (letter) => LETTERS[letter])
    .replace(/&/g, ' and ')
    .replace(/['’‘`]/g, '')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();
  // Names made of symbols only ("!!!", "÷") must stay distinct and not empty.
  return result || input.trim().toLowerCase();
}

function albumKey({ artist, title }) {
  const artists = String(artist ?? '').split('/').map(normalize).filter(Boolean).sort();
  return `${artists.join(';') || 'unknown'}|${normalize(title)}`;
}

function isEditionNote(note) {
  if (YEAR.test(note)) return true;
  if (!EDITION_WORD.test(note) || OTHER_RECORDING.test(note)) return false;
  return !/\bversion\b/i.test(note.replace(EDITION_VERSION, ''));
}

// Splits off a last "(…)", "[…]" or " - …" part.
function splitSuffix(title) {
  const text = title.trimEnd();
  const close = text.at(-1);
  if (close === ')' || close === ']') {
    const open = close === ')' ? '(' : '[';
    let depth = 0;
    for (let i = text.length - 1; i >= 0; i -= 1) {
      if (text[i] === close) depth += 1;
      else if (text[i] === open) depth -= 1;
      if (depth === 0) return { base: text.slice(0, i).trimEnd(), note: text.slice(i + 1, -1) };
    }
    return null;
  }
  const dash = text.lastIndexOf(' - ');
  return dash === -1 ? null : { base: text.slice(0, dash).trimEnd(), note: text.slice(dash + 3) };
}

// years lists the year-only suffixes removed: they narrow which release is wanted.
function stripEditions(title) {
  let text = title;
  const years = [];
  for (;;) {
    const parts = splitSuffix(text);
    if (!parts || !parts.base || !isEditionNote(parts.note)) return { text, years };
    if (YEAR.test(parts.note)) years.push(Number(parts.note));
    text = parts.base;
  }
}

// Each variant is { text, prefix, years }; prefix is set for composer variants only.
function describeVariants(title) {
  const original = String(title ?? '');
  if (!original.trim()) return [];
  const plain = [{ text: original, years: [] }, stripEditions(original)]
    .map((variant) => ({ ...variant, prefix: null }));
  const composer = [];
  for (const { text, years } of plain) {
    const found = /^([^:([]+):\s+(\S.*)$/.exec(text);
    if (found) composer.push({ text: found[2], prefix: found[1].trim(), years });
  }
  const seen = new Set();
  return [...plain, ...composer].filter(({ text }) => !seen.has(text) && seen.add(text));
}

function titleVariants(title) {
  return describeVariants(title).map((variant) => variant.text);
}

// primary marks the full string and the "/" parts, the only candidates trusted for fuzzy titles.
function describeCandidates(artist) {
  const full = String(artist ?? '').trim();
  if (!full) return [];
  const slashParts = full.split('/').map((part) => part.trim()).filter(Boolean);
  const primary = [full, ...slashParts];
  const secondary = slashParts.flatMap((part) => part.split(ARTIST_SEPARATORS)).map((part) => part.trim());
  const seen = new Set();
  return [
    ...primary.map((text) => ({ text, primary: true })),
    ...secondary.map((text) => ({ text, primary: false })),
  ].filter(({ text }) => text && !seen.has(text) && seen.add(text));
}

function artistCandidates(artist) {
  return describeCandidates(artist).map((candidate) => candidate.text);
}

function similarity(a, b) {
  const x = [...a];
  const y = [...b];
  let previous = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= y.length; j += 1) {
      const substitution = previous[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1);
      current.push(Math.min(substitution, previous[j] + 1, current[j - 1] + 1));
    }
    previous = current;
  }
  return 1 - previous[y.length] / Math.max(x.length, y.length);
}

// Digits and Roman numerals tell volumes apart, which similarity alone does not.
function numbering(normalized) {
  const digits = normalized.match(/\p{N}+/gu) ?? [];
  const romans = normalized.split(' ').filter((word) => /^[ivx]+$/.test(word));
  return `${digits.join(',')}/${romans.join(',')}`;
}

function isClose(a, b) {
  return [...a].length >= FUZZY_MIN_LENGTH
    && [...b].length >= FUZZY_MIN_LENGTH
    && numbering(a) === numbering(b)
    && similarity(a, b) >= FUZZY_MIN_SIMILARITY;
}

function creditNames(credits) {
  return credits.flatMap((credit) => [credit?.name, credit?.artist?.name]).map(normalize).filter(Boolean);
}

// A missing date gives NaN, which is near no year.
function isNearYears(date, years) {
  const released = Number(/^\d{4}/.exec(date ?? '')?.[0] ?? NaN);
  return years.every((year) => Math.abs(released - year) <= 1);
}

// The best (fuzzy, variant, candidate, stripped) combination by which a group is acceptable, or null.
function rankMatch(variants, candidates, group) {
  const credits = Array.isArray(group['artist-credit']) ? group['artist-credit'] : [];
  const names = creditNames(credits);
  const fullCredit = normalize(credits.map((c) => `${c?.name ?? c?.artist?.name ?? ''}${c?.joinphrase ?? ''}`).join(''));
  const accepted = new Set([...names, fullCredit].filter(Boolean));

  const fullTitle = normalize(group.title);
  const titles = describeVariants(group.title)
    .filter((variant) => variant.prefix === null)
    .map((variant) => normalize(variant.text))
    .filter(Boolean);

  const artists = candidates
    .map((candidate, index) => ({ ...candidate, index }))
    .filter((candidate) => accepted.has(normalize(candidate.text)));
  if (artists.length === 0 || titles.length === 0) return null;

  const usable = variants
    .map((variant, index) => ({ ...variant, index, normalized: normalize(variant.text) }))
    .filter(({ normalized, prefix, years }) => {
      if (!normalized || !isNearYears(group['first-release-date'], years)) return false;
      if (prefix === null) return true;
      const wanted = ` ${normalize(prefix)} `;
      return names.some((name) => ` ${name} `.includes(wanted));
    });

  const exact = usable.find((variant) => titles.includes(variant.normalized));
  if (exact) {
    const stripped = Number(exact.normalized !== fullTitle);
    return { fuzzy: 0, variant: exact.index, candidate: artists[0].index, stripped };
  }

  const trusted = artists.find((candidate) => candidate.primary);
  const close = usable.find((variant) => variant.prefix === null
    && titles.some((title) => isClose(variant.normalized, title)));
  if (!trusted || !close) return null;
  const stripped = Number(!isClose(close.normalized, fullTitle));
  return { fuzzy: 1, variant: close.index, candidate: trusted.index, stripped };
}

function compare(a, b) {
  const typeRank = (group) => TYPE_RANK[String(group['primary-type']).toLowerCase()] ?? 3;
  const secondary = (group) => group['secondary-types']?.length ?? 0;
  // "~" sorts after every digit, so a missing date is last.
  const date = (group) => group['first-release-date'] || '~';
  return a.rank.fuzzy - b.rank.fuzzy
    || a.rank.variant - b.rank.variant
    || a.rank.candidate - b.rank.candidate
    || a.rank.stripped - b.rank.stripped
    || typeRank(a.group) - typeRank(b.group)
    || secondary(a.group) - secondary(b.group)
    || (date(a.group) < date(b.group) ? -1 : Number(date(a.group) > date(b.group)))
    || (Number(b.group.score) || 0) - (Number(a.group.score) || 0);
}

function selectReleaseGroup({ artist, title }, releaseGroups) {
  const variants = describeVariants(title);
  let candidates = describeCandidates(artist);
  if (normalize(artist) === 'various artists') candidates = candidates.slice(0, 1);

  const [best] = (Array.isArray(releaseGroups) ? releaseGroups : [])
    .filter((group) => group?.id)
    .map((group) => ({ group, rank: rankMatch(variants, candidates, group) }))
    .filter((match) => match.rank)
    .sort(compare);
  if (!best) return null;

  const { group } = best;
  const first = group['artist-credit'][0];
  return {
    releaseGroupId: group.id,
    artistId: first?.artist?.id ?? null,
    artistName: first?.artist?.name ?? first?.name ?? null,
    title: group.title,
    type: group['primary-type'] ?? null,
    firstReleaseDate: group['first-release-date'] || null,
  };
}

module.exports = { normalize, albumKey, titleVariants, artistCandidates, selectReleaseGroup };
