'use strict';

const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 1500;
const MAX_TEXT_CHARS = 20 * 1024 * 1024;
const PAGE_SIZE = 25;
const VALID_USERNAME = /^[A-Za-z0-9._]{1,30}$/;
const RESERVED_PATHS = new Set([
  'p','reel','reels','stories','explore','accounts','direct','about','developer',
  'legal','privacy','web','challenge','tv','directory','emails','push','api'
]);

const state = {
  followers: new Map(),
  following: new Map(),
  pending: new Map(),
  requests: new Map(),
  warnings: [],
  classified: [],
  ignored: [],
  active: 'followers',
  page: 1,
  busy: false
};

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

function normalizeUsername(raw) {
  if (raw == null) return null;
  let value = String(raw).trim();
  if (!value) return null;

  value = value.replace(/^@/, '');

  if (/^(?:https?:\/\/|www\.)/i.test(value)) {
    try {
      const url = new URL(/^www\./i.test(value) ? `https://${value}` : value);
      if (!/(^|\.)instagram\.com$/i.test(url.hostname)) return null;
      let parts = url.pathname.split('/').filter(Boolean);
      if (parts[0]?.toLowerCase() === '_u') parts = parts.slice(1);
      if (parts.length !== 1) return null;
      value = parts[0];
    } catch {
      return null;
    }
  }

  value = value.replace(/[?#].*$/, '').replace(/^\/+|\/+$/g, '').trim().toLowerCase();

  if (!VALID_USERNAME.test(value)) return null;
  if (value.startsWith('.') || value.endsWith('.')) return null;
  if (RESERVED_PATHS.has(value)) return null;
  return value;
}

function usernameFromInstagramUrl(raw) {
  try {
    const url = new URL(String(raw).trim());
    if (!/(^|\.)instagram\.com$/i.test(url.hostname)) return null;
    let parts = url.pathname.split('/').filter(Boolean);
    if (parts[0]?.toLowerCase() === '_u') parts = parts.slice(1);
    if (parts.length !== 1) return null;
    return normalizeUsername(parts[0]);
  } catch {
    return null;
  }
}

function makeCandidate(username, evidence, source, timestamp = '') {
  const normalized = normalizeUsername(username);
  if (!normalized) return null;
  return { username: normalized, evidence, source, timestamp: timestamp || '' };
}

function extractStrictText(text, source = '') {
  const input = String(text || '');
  const results = [];

  const urlRegex = /https?:\/\/(?:www\.)?instagram\.com\/(?:_u\/)?([A-Za-z0-9._]{1,30})(?:\/)?(?:[?#][^\s<]*)?/gi;
  const labelRegex = /\bUsername\b\s*[:\-]?\s*@?([A-Za-z0-9._]{1,30})\b/gi;
  const atRegex = /(^|[\s(>])@([A-Za-z0-9._]{1,30})(?=$|[\s)<,;:!?])/gm;

  let match;
  while ((match = urlRegex.exec(input))) {
    const candidate = makeCandidate(match[1], 'profile-url', source);
    if (candidate) results.push(candidate);
  }
  while ((match = labelRegex.exec(input))) {
    const candidate = makeCandidate(match[1], 'username-label', source);
    if (candidate) results.push(candidate);
  }
  while ((match = atRegex.exec(input))) {
    const candidate = makeCandidate(match[2], '@handle', source);
    if (candidate) results.push(candidate);
  }

  const lines = input.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = 0; index < lines.length - 1; index += 1) {
    if (/^username\s*[:\-]?$/i.test(lines[index])) {
      const candidate = makeCandidate(lines[index + 1].replace(/^@/, ''), 'username-next-line', source);
      if (candidate) results.push(candidate);
    }
  }

  return results;
}

function extractJson(data, source) {
  const results = [];

  function walk(node) {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!node || typeof node !== 'object') return;

    if (Array.isArray(node.string_list_data)) {
      for (const item of node.string_list_data) {
        const hrefUsername = usernameFromInstagramUrl(item?.href || '');
        const valueUsername = normalizeUsername(item?.value);
        const timestamp = Number.isFinite(Number(item?.timestamp))
          ? new Date(Number(item.timestamp) * 1000).toISOString()
          : '';

        let candidate = null;
        if (hrefUsername && valueUsername && hrefUsername === valueUsername) {
          candidate = makeCandidate(hrefUsername, 'json-url+value', source, timestamp);
        } else if (hrefUsername) {
          candidate = makeCandidate(hrefUsername, 'json-profile-url', source, timestamp);
        } else if (valueUsername) {
          candidate = makeCandidate(valueUsername, 'json-username-value', source, timestamp);
        }
        if (candidate) results.push(candidate);
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === 'string_list_data') continue;
      if (typeof value === 'string') {
        if (/^(username|user_name)$/i.test(key)) {
          const candidate = makeCandidate(value, 'json-username-key', source);
          if (candidate) results.push(candidate);
        } else {
          results.push(...extractStrictText(value, source));
        }
      } else {
        walk(value);
      }
    }
  }

  walk(data);
  return results;
}

function extractHtml(html, source) {
  const documentNode = new DOMParser().parseFromString(String(html), 'text/html');
  const results = [];

  for (const anchor of documentNode.querySelectorAll('a[href]')) {
    const username = usernameFromInstagramUrl(anchor.href || anchor.getAttribute('href') || '');
    const candidate = makeCandidate(username, 'html-profile-link', source);
    if (candidate) results.push(candidate);
  }

  results.push(...extractStrictText(documentNode.body?.innerText || '', source));
  return results;
}

function extractTxt(text, source) {
  const results = [];
  const lines = String(text).split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;

    const accepted =
      /^https?:\/\/(?:www\.)?instagram\.com\/(?:_u\/)?[A-Za-z0-9._]{1,30}\/?(?:[?#].*)?$/i.test(line) ||
      /^Username\s*[:\-]?\s*@?[A-Za-z0-9._]{1,30}$/i.test(line) ||
      /^@[A-Za-z0-9._]{1,30}$/.test(line);

    if (accepted) results.push(...extractStrictText(line, source));

    if (/^username\s*[:\-]?$/i.test(line) && index + 1 < lines.length) {
      const candidate = makeCandidate(lines[index + 1].trim(), 'username-next-line', source);
      if (candidate) results.push(candidate);
    }
  }

  return results;
}

function classifyFile(name, preview = '') {
  const path = String(name).toLowerCase();
  const base = path.split('/').pop() || path;
  const score = { followers: 0, following: 0, pending: 0, requests: 0 };

  if (/^followers?(?:_\d+)?\.(?:json|html?|txt|pdf)$/i.test(base)) score.followers += 100;
  if (/^following(?:_\d+)?\.(?:json|html?|txt|pdf)$/i.test(base)) score.following += 100;

  if (/pending[_\s-]*follow[_\s-]*requests?|follow[_\s-]*requests?[_\s-]*sent|sent[_\s-]*follow[_\s-]*requests?/i.test(path)) {
    score.pending += 120;
  }

  if (/recent[_\s-]*follow[_\s-]*requests?|received[_\s-]*follow[_\s-]*requests?|follow[_\s-]*requests?[_\s-]*received/i.test(path)) {
    score.requests += 120;
  } else if (/^follow[_\s-]*requests?\.(?:json|html?|txt|pdf)$/i.test(base)) {
    score.requests += 90;
  }

  const content = String(preview).toLowerCase();
  if (/pending/.test(content) && /follow request/.test(content)) score.pending += 40;
  if (/requests? (you )?sent/.test(content)) score.pending += 35;
  if (/recent follow requests?|requests? (you )?received/.test(content)) score.requests += 40;
  if (/\bfollowers\b/.test(content) && !/\bfollowing\b/.test(content)) score.followers += 25;
  if (/\bfollowing\b/.test(content) && !/\bfollowers\b/.test(content)) score.following += 25;

  const ranked = Object.entries(score).sort((a, b) => b[1] - a[1]);
  return ranked[0][1] >= 60 ? ranked[0][0] : 'unknown';
}

let pdfLibraryPromise = null;
async function getPdfLibrary() {
  if (!pdfLibraryPromise) {
    pdfLibraryPromise = (async () => {
      const sources = [
        {
          module: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.min.mjs',
          worker: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.worker.min.mjs'
        },
        {
          module: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs',
          worker: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs'
        }
      ];

      let lastError;
      for (const source of sources) {
        try {
          const library = await import(source.module);
          library.GlobalWorkerOptions.workerSrc = source.worker;
          return library;
        } catch (error) {
          lastError = error;
        }
      }
      throw new Error(`PDF reader could not load: ${lastError?.message || 'network error'}`);
    })();
  }
  return pdfLibraryPromise;
}

async function extractPdf(file, source) {
  const pdfjs = await getPdfLibrary();
  const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
  const results = [];
  const previewLines = [];
  let pagesWithText = 0;

  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const textContent = await page.getTextContent({ disableNormalization: false });
    if (!textContent.items.length) continue;
    pagesWithText += 1;

    const linesByY = new Map();
    for (const item of textContent.items) {
      const text = String(item.str || '').trim();
      if (!text) continue;
      const y = Math.round((item.transform?.[5] || 0) / 3) * 3;
      if (!linesByY.has(y)) linesByY.set(y, []);
      linesByY.get(y).push(item);
    }

    const lines = [...linesByY.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([, items]) => items
        .sort((a, b) => (a.transform?.[4] || 0) - (b.transform?.[4] || 0))
        .map((item) => item.str)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim())
      .filter(Boolean);

    previewLines.push(...lines.slice(0, 80));
    results.push(...extractStrictText(lines.join('\n'), `${source} • page ${pageNumber}`));
  }

  if (!pagesWithText) {
    state.warnings.push(`${source}: no selectable text was found. Scanned-image PDFs are not supported.`);
  }

  return { items: results, preview: previewLines.join('\n').slice(0, 12000) };
}

async function readTextSafely(file) {
  if (file.size > MAX_TEXT_CHARS) {
    throw new Error('Text file is too large to inspect safely. Use the official focused Instagram export.');
  }
  return file.text();
}

async function parseFile(file, forcedType = null, nameOverride = null) {
  if (file.size > MAX_FILE_BYTES) throw new Error(`${file.name} exceeds the 100 MB limit.`);

  const name = nameOverride || file.name;
  const extension = (name.split('.').pop() || '').toLowerCase();
  let items = [];
  let preview = '';

  if (extension === 'json') {
    const text = await readTextSafely(file);
    preview = text.slice(0, 12000);
    let parsed;
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
      throw new Error('Invalid JSON file. Download a fresh Instagram export and keep the ZIP unchanged.');
    }
    items = extractJson(parsed, name);
  } else if (extension === 'html' || extension === 'htm') {
    const text = await readTextSafely(file);
    preview = text.slice(0, 12000);
    items = extractHtml(text, name);
  } else if (extension === 'txt') {
    const text = await readTextSafely(file);
    preview = text.slice(0, 12000);
    items = extractTxt(text, name);
  } else if (extension === 'pdf') {
    const parsedPdf = await extractPdf(file, name);
    items = parsedPdf.items;
    preview = parsedPdf.preview;
  } else {
    return { type: 'unknown', items: [], name, reason: 'unsupported extension' };
  }

  return {
    type: forcedType || classifyFile(name, preview),
    items,
    name
  };
}

async function parseZip(file) {
  if (typeof window.JSZip === 'undefined') {
    throw new Error('ZIP reader failed to load. Confirm jszip.min.js is uploaded beside index.html.');
  }
  if (file.size > MAX_FILE_BYTES) throw new Error('ZIP exceeds the 100 MB limit.');

  let zip;
  try {
    zip = await window.JSZip.loadAsync(file, { checkCRC32: false });
  } catch {
    throw new Error('This ZIP is invalid or damaged. Download a fresh Instagram export and do not rename its internal files.');
  }

  const entries = Object.values(zip.files).filter((entry) => !entry.dir);
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP contains ${entries.length} files; maximum allowed is ${MAX_ZIP_ENTRIES}.`);
  }

  const parsed = [];
  for (const entry of entries) {
    const name = entry.name;
    if (name.includes('../') || name.startsWith('/') || name.includes('\\')) {
      state.warnings.push(`Skipped unsafe ZIP path: ${name}`);
      continue;
    }
    if (!/\.(json|html?|txt|pdf)$/i.test(name)) continue;

    try {
      const bytes = await entry.async('uint8array');
      if (bytes.byteLength > MAX_FILE_BYTES) {
        state.warnings.push(`${name}: skipped because its extracted size exceeds 100 MB.`);
        continue;
      }
      const blob = new Blob([bytes]);
      const innerFile = new File([blob], name.split('/').pop() || name);
      parsed.push(await parseFile(innerFile, null, name));
    } catch (error) {
      state.warnings.push(`${name}: ${error.message}`);
    }
  }

  return parsed;
}

function addCandidate(map, item) {
  if (!item) return;
  const existing = map.get(item.username) || {
    username: item.username,
    timestamp: item.timestamp || '',
    evidence: new Set(),
    sources: new Set()
  };
  existing.evidence.add(item.evidence);
  existing.sources.add(item.source);
  if (!existing.timestamp && item.timestamp) existing.timestamp = item.timestamp;
  map.set(item.username, existing);
}

function ingest(parsedFiles) {
  for (const parsed of parsedFiles) {
    if (parsed.type === 'unknown') {
      state.ignored.push(parsed.name);
      state.warnings.push(`${parsed.name}: list type could not be identified, so it was ignored.`);
      continue;
    }

    state.classified.push({ name: parsed.name, type: parsed.type, count: parsed.items.length });
    for (const item of parsed.items) addCandidate(state[parsed.type], item);

    if (!parsed.items.length) {
      state.warnings.push(`${parsed.name}: identified as ${labelForType(parsed.type)}, but no confirmed usernames were found.`);
    }
  }
}

function resetState() {
  state.followers = new Map();
  state.following = new Map();
  state.pending = new Map();
  state.requests = new Map();
  state.warnings = [];
  state.classified = [];
  state.ignored = [];
  state.active = 'followers';
  state.page = 1;
  $('#results').classList.add('hidden');
  $('#scanSummary').classList.add('hidden');
  $('#warnings').classList.add('hidden');
}

function setBusy(isBusy) {
  state.busy = isBusy;
  $$('button, input, select, textarea').forEach((element) => {
    if (element.closest('#supportModal')) return;
    element.disabled = isBusy;
  });
}

function setProgress(message, percent) {
  $('#progress').classList.remove('hidden');
  $('#status').textContent = message;
  $('#progressBar').style.width = `${Math.max(0, Math.min(100, percent))}%`;
}

async function runAutomatic(files) {
  if (state.busy || !files.length) return;
  resetState();
  setBusy(true);
  setProgress('Checking selected files…', 5);

  const parsed = [];
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    try {
      if (file.name.toLowerCase().endsWith('.zip')) parsed.push(...await parseZip(file));
      else parsed.push(await parseFile(file));
    } catch (error) {
      state.warnings.push(`${file.name}: ${error.message}`);
    }
    setProgress(`Analyzing ${index + 1} of ${files.length} selected file(s)…`, 10 + Math.round(((index + 1) / files.length) * 70));
  }

  ingest(parsed);
  finishAnalysis(parsed.length);
}

async function runManual() {
  if (state.busy) return;
  const groups = [
    ['followers', '#followersInput'],
    ['following', '#followingInput'],
    ['pending', '#pendingInput'],
    ['requests', '#requestsInput']
  ];
  const total = groups.reduce((sum, [, selector]) => sum + $(selector).files.length, 0);
  if (!total) {
    showToast('Choose at least one labelled file.', true);
    return;
  }

  resetState();
  setBusy(true);
  setProgress('Reading labelled files…', 5);
  const parsed = [];
  let done = 0;

  for (const [type, selector] of groups) {
    for (const file of $(selector).files) {
      try {
        parsed.push(await parseFile(file, type));
      } catch (error) {
        state.warnings.push(`${file.name}: ${error.message}`);
      }
      done += 1;
      setProgress(`Analyzing ${done} of ${total} labelled file(s)…`, 10 + Math.round((done / total) * 70));
    }
  }

  ingest(parsed);
  finishAnalysis(parsed.length);
}

function runPaste() {
  if (state.busy) return;
  const text = $('#pasteText').value;
  if (!text.trim()) {
    showToast('Paste the exported request list first.', true);
    return;
  }

  resetState();
  const target = $('#pasteType').value === 'requests' ? state.requests : state.pending;
  const candidates = extractStrictText(text, 'pasted text');
  candidates.forEach((candidate) => addCandidate(target, candidate));
  state.classified.push({ name: 'pasted text', type: $('#pasteType').value, count: candidates.length });
  if (!candidates.length) {
    state.warnings.push('No confirmed usernames were found. The text must contain Instagram profile URLs, Username labels, or @handles.');
  }
  finishAnalysis(1);
}

function finishAnalysis(inspected) {
  setProgress('Rechecking usernames and calculating reports…', 92);

  window.setTimeout(() => {
    const totalUnique = new Set([
      ...state.followers.keys(),
      ...state.following.keys(),
      ...state.pending.keys(),
      ...state.requests.keys()
    ]).size;

    $('#scanSummary').innerHTML = `
      <div class="summary-grid">
        <article><strong>${inspected}</strong><span>files inspected</span></article>
        <article><strong>${state.classified.length}</strong><span>files classified</span></article>
        <article><strong>${totalUnique}</strong><span>unique usernames</span></article>
        <article><strong>${state.warnings.length}</strong><span>scan notes</span></article>
      </div>
      ${state.classified.length ? `<details><summary>Detected files</summary><ul>${state.classified.map((item) => `<li><b>${escapeHtml(labelForType(item.type))}</b> — ${escapeHtml(item.name)} (${item.count})</li>`).join('')}</ul></details>` : ''}
    `;
    $('#scanSummary').classList.remove('hidden');

    const hasResults = state.followers.size || state.following.size || state.pending.size || state.requests.size;
    setProgress(hasResults ? 'Analysis complete.' : 'No usable Instagram usernames were found.', 100);
    renderResults();
    setBusy(false);
  }, 120);
}

function getReports() {
  const followersSet = new Set(state.followers.keys());
  const followingSet = new Set(state.following.keys());

  return {
    followers: [...state.followers.values()],
    following: [...state.following.values()],
    pending: [...state.pending.values()],
    followersNotFollowed: [...state.followers.values()].filter((item) => !followingSet.has(item.username)),
    notFollowingBack: [...state.following.values()].filter((item) => !followersSet.has(item.username)),
    requests: [...state.requests.values()]
  };
}

const LABELS = {
  followers: 'Followers',
  following: 'Following',
  pending: 'Pending requests',
  followersNotFollowed: 'Followers you don’t follow back',
  notFollowingBack: 'Following that don’t follow you',
  requests: 'Requests'
};

function labelForType(type) {
  return LABELS[type] || type;
}

function renderResults() {
  const reports = getReports();
  $('#results').classList.remove('hidden');
  $('#resultNotice').textContent = `${reports.followers.length} followers • ${reports.following.length} following • ${reports.pending.length} pending • ${reports.requests.length} requests`;

  $('#stats').innerHTML = Object.keys(LABELS)
    .map((key) => `<button class="stat-card ${state.active === key ? 'active' : ''}" data-stat-report="${key}"><span>${escapeHtml(LABELS[key])}</span><strong>${reports[key].length}</strong></button>`)
    .join('');

  $('#tabs').innerHTML = Object.keys(LABELS)
    .map((key) => `<button data-report="${key}" class="${state.active === key ? 'active' : ''}">${escapeHtml(LABELS[key])} <span>${reports[key].length}</span></button>`)
    .join('');

  if (state.warnings.length) {
    $('#warnings').classList.remove('hidden');
    $('#warnings').innerHTML = `<details open><summary>Scan notes (${state.warnings.length})</summary><ul>${state.warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join('')}</ul></details>`;
  } else {
    $('#warnings').classList.add('hidden');
  }

  renderList();
  $('#results').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function selectReport(key) {
  if (!LABELS[key]) return;
  state.active = key;
  state.page = 1;
  renderResults();
}

function getFilteredReport() {
  const query = $('#search').value.trim().toLowerCase();
  const sort = $('#sort').value;
  let items = [...getReports()[state.active]];

  if (query) items = items.filter((item) => item.username.includes(query));

  items.sort((a, b) => {
    if (sort === 'za') return b.username.localeCompare(a.username);
    if (sort === 'newest') return (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0);
    if (sort === 'oldest') return (Date.parse(a.timestamp) || 0) - (Date.parse(b.timestamp) || 0);
    return a.username.localeCompare(b.username);
  });

  return items;
}

function renderList() {
  const items = getFilteredReport();
  const totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  state.page = Math.min(Math.max(1, state.page), totalPages);
  const start = (state.page - 1) * PAGE_SIZE;
  const visible = items.slice(start, start + PAGE_SIZE);

  $('#currentReportTitle').textContent = LABELS[state.active];
  $('#currentReportCount').textContent = `${items.length} account${items.length === 1 ? '' : 's'}`;

  $('#list').innerHTML = visible.length
    ? visible.map((item, index) => {
        const url = `https://www.instagram.com/${encodeURIComponent(item.username)}/`;
        const date = item.timestamp ? new Date(item.timestamp).toLocaleDateString() : '';
        return `<article class="result-row">
          <span class="row-number">${start + index + 1}</span>
          <div class="row-main">
            <a href="${url}" target="_blank" rel="noopener noreferrer">@${escapeHtml(item.username)}</a>
            <small>${escapeHtml([...item.evidence].join(' • '))}${date ? ` • ${escapeHtml(date)}` : ''}</small>
          </div>
          <a class="open-profile" href="${url}" target="_blank" rel="noopener noreferrer">Open</a>
        </article>`;
      }).join('')
    : `<div class="empty-state"><strong>No accounts in this report.</strong><p>${emptyMessage(state.active)}</p></div>`;

  $('#pageInfo').textContent = `Page ${state.page} of ${totalPages}`;
  $('#prev').disabled = state.page <= 1;
  $('#next').disabled = state.page >= totalPages;
}

function emptyMessage(type) {
  if (type === 'pending') return 'The export may not include pending sent requests, or none were found.';
  if (type === 'requests') return 'The export may not include received requests, or none were found.';
  if ((type === 'followersNotFollowed' || type === 'notFollowingBack') && (!state.followers.size || !state.following.size)) {
    return 'Both Followers and Following data are required for this comparison.';
  }
  return 'No confirmed usernames matched this category.';
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
  })[character]);
}

function downloadBlob(blob, filename) {
  const anchor = document.createElement('a');
  anchor.href = URL.createObjectURL(blob);
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(anchor.href), 1500);
}

function exportCsv() {
  const items = getFilteredReport();
  const rows = [
    ['Username', 'Instagram URL', 'Date', 'Evidence', 'Sources'],
    ...items.map((item) => [
      item.username,
      `https://www.instagram.com/${item.username}/`,
      item.timestamp || '',
      [...item.evidence].join(' + '),
      [...item.sources].join(' + ')
    ])
  ];

  const csv = '\uFEFF' + rows.map((row) => row
    .map((value) => `"${String(value).replace(/"/g, '""')}"`)
    .join(','))
    .join('\r\n');

  downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `rfremover-${state.active}.csv`);
}

let jsPdfPromise = null;
function ensureJsPdf() {
  if (window.jspdf?.jsPDF) return Promise.resolve(window.jspdf);
  if (jsPdfPromise) return jsPdfPromise;

  jsPdfPromise = new Promise((resolve, reject) => {
    const urls = [
      'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
      'https://cdn.jsdelivr.net/npm/jspdf@2.5.1/dist/jspdf.umd.min.js'
    ];
    let index = 0;

    const tryNext = () => {
      if (index >= urls.length) {
        reject(new Error('PDF export library could not load.'));
        return;
      }
      const script = document.createElement('script');
      script.src = urls[index++];
      script.onload = () => window.jspdf?.jsPDF ? resolve(window.jspdf) : tryNext();
      script.onerror = tryNext;
      document.head.appendChild(script);
    };
    tryNext();
  });

  return jsPdfPromise;
}

async function exportPdf() {
  const items = getFilteredReport();
  if (!items.length) {
    showToast('There are no accounts to export.', true);
    return;
  }

  try {
    const { jsPDF } = await ensureJsPdf();
    const documentPdf = new jsPDF({ unit: 'pt', format: 'a4', compress: true });
    const pageWidth = documentPdf.internal.pageSize.getWidth();
    const pageHeight = documentPdf.internal.pageSize.getHeight();
    let y = 54;

    documentPdf.setFont('helvetica', 'bold');
    documentPdf.setFontSize(20);
    documentPdf.text('RFRemover', pageWidth / 2, y, { align: 'center' });
    y += 26;
    documentPdf.setFontSize(14);
    documentPdf.text(LABELS[state.active], pageWidth / 2, y, { align: 'center' });
    y += 20;
    documentPdf.setFont('helvetica', 'normal');
    documentPdf.setFontSize(9);
    documentPdf.text(`${items.length} accounts • ${new Date().toLocaleString()}`, pageWidth / 2, y, { align: 'center' });
    y += 28;

    items.forEach((item, index) => {
      if (y > pageHeight - 45) {
        documentPdf.addPage();
        y = 45;
      }
      const label = `${index + 1}. @${item.username}`;
      const url = `https://www.instagram.com/${item.username}/`;
      documentPdf.textWithLink(label, pageWidth / 2, y, { url, align: 'center' });
      y += 17;
    });

    documentPdf.save(`rfremover-${state.active}.pdf`);
  } catch (error) {
    showToast(`${error.message} Use CSV export or check your internet connection.`, true);
  }
}

function showToast(message, isError = false) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.toggle('error', isError);
  toast.classList.add('show');
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => toast.classList.remove('show'), 2800);
}

function initializeEvents() {
  $$('.mode').forEach((button) => {
    button.addEventListener('click', () => {
      $$('.mode').forEach((item) => item.classList.remove('active'));
      button.classList.add('active');
      ['auto', 'manual', 'paste'].forEach((mode) => {
        $(`#${mode}Panel`).classList.toggle('hidden', mode !== button.dataset.mode);
      });
    });
  });

  $('#chooseAuto').addEventListener('click', () => $('#autoInput').click());
  $('#autoInput').addEventListener('change', (event) => runAutomatic([...event.target.files]));

  const dropzone = $('#dropzone');
  ['dragenter', 'dragover'].forEach((eventName) => dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropzone.classList.add('drag');
  }));
  ['dragleave', 'drop'].forEach((eventName) => dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropzone.classList.remove('drag');
  }));
  dropzone.addEventListener('drop', (event) => runAutomatic([...event.dataTransfer.files]));
  dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') $('#autoInput').click();
  });

  $('#manualAnalyze').addEventListener('click', runManual);
  $('#pasteAnalyze').addEventListener('click', runPaste);

  $('#stats').addEventListener('click', (event) => {
    const button = event.target.closest('[data-stat-report]');
    if (button) selectReport(button.dataset.statReport);
  });
  $('#tabs').addEventListener('click', (event) => {
    const button = event.target.closest('[data-report]');
    if (button) selectReport(button.dataset.report);
  });

  $('#search').addEventListener('input', () => { state.page = 1; renderList(); });
  $('#sort').addEventListener('change', () => { state.page = 1; renderList(); });
  $('#prev').addEventListener('click', () => { state.page -= 1; renderList(); });
  $('#next').addEventListener('click', () => { state.page += 1; renderList(); });

  $('#copyBtn').addEventListener('click', async () => {
    const text = getFilteredReport().map((item) => item.username).join('\n');
    if (!text) {
      showToast('There are no usernames to copy.', true);
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      showToast('Usernames copied.');
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
      showToast('Usernames copied.');
    }
  });

  $('#csvBtn').addEventListener('click', exportCsv);
  $('#pdfBtn').addEventListener('click', exportPdf);
  $('#resetBtn').addEventListener('click', () => {
    resetState();
    $('#progress').classList.add('hidden');
    $('#autoInput').value = '';
    ['followersInput','followingInput','pendingInput','requestsInput'].forEach((id) => { $(`#${id}`).value = ''; });
    $('#pasteText').value = '';
    showToast('Analyzer reset.');
  });

  const modal = $('#supportModal');
  const showModal = () => modal.classList.remove('hidden');
  const hideModal = () => modal.classList.add('hidden');
  $('#supportOpen').addEventListener('click', showModal);
  $('#supportFooter').addEventListener('click', showModal);
  $$('[data-close]').forEach((element) => element.addEventListener('click', hideModal));
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') hideModal(); });
}

initializeEvents();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
