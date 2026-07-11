'use strict';

// RFRemover parser patch: official Instagram export blocks only.
extractStrictText = function (text, source = '') {
  const input = String(text || '').replace(/\u00a0/g, ' ');
  const out = [];
  const seen = new Set();
  const add = (username, evidence, timestamp = '') => {
    const item = makeCandidate(username, evidence, source, timestamp);
    if (!item) return;
    const key = `${item.username}|${item.evidence}|${item.timestamp}`;
    if (!seen.has(key)) { seen.add(key); out.push(item); }
  };

  let match;
  const urls = /https?:\/\/(?:www\.)?instagram\.com\/(?:_u\/)?([A-Za-z0-9._]{1,30})(?:\/)?(?:[?#][^\s<]*)?/gi;
  const labels = /\bUsername\b\s*[:\-]?\s*@?([A-Za-z0-9._]{1,30})\b/gi;
  const handles = /(^|[\s(>])@([A-Za-z0-9._]{1,30})(?=$|[\s)<,;:!?])/gm;
  while ((match = urls.exec(input))) add(match[1], 'profile-url');
  while ((match = labels.exec(input))) add(match[1], 'username-label');
  while ((match = handles.exec(input))) add(match[2], '@handle');

  const lines = input.split(/\r?\n/).map(v => v.trim()).filter(Boolean);
  for (let i = 0; i < lines.length; i += 1) {
    if (/^username\s*[:\-]?$/i.test(lines[i]) && lines[i + 1]) add(lines[i + 1], 'username-next-line');

    // Official export format: username -> instagram.com/_u/username -> date.
    const plain = normalizeUsername(lines[i]);
    const linked = lines[i + 1] ? usernameFromInstagramUrl(lines[i + 1]) : null;
    if (plain && linked && plain === linked) {
      const parsedDate = lines[i + 2] ? Date.parse(lines[i + 2]) : NaN;
      add(plain, 'verified-export-block', Number.isFinite(parsedDate) ? new Date(parsedDate).toISOString() : '');
    }
  }
  return out;
};

extractTxt = function (text, source) {
  return extractStrictText(text, source);
};

classifyFile = function (name, preview = '') {
  const path = String(name || '').toLowerCase().replace(/\\/g, '/');
  const base = path.split('/').pop() || path;
  const score = { followers: 0, following: 0, pending: 0, requests: 0 };

  if (/^followers?(?:_\d+)?\.(?:json|html?|txt|pdf)$/i.test(base)) score.followers += 150;
  if (/^following(?:_\d+)?\.(?:json|html?|txt|pdf)$/i.test(base)) score.following += 150;
  if (/pending[_\s-]*follow[_\s-]*requests?|follow[_\s-]*requests?[_\s-]*sent|sent[_\s-]*follow[_\s-]*requests?|pending_requests?/i.test(path)) score.pending += 170;
  if (/recent[_\s-]*follow[_\s-]*requests?|received[_\s-]*follow[_\s-]*requests?|follow[_\s-]*requests?[_\s-]*received/i.test(path)) score.requests += 170;
  else if (/^follow[_\s-]*requests?\.(?:json|html?|txt|pdf)$/i.test(base)) score.requests += 120;

  const content = String(preview || '').toLowerCase();
  if (/profiles that you choose to see content from|^\s*following\b/m.test(content)) score.following += 120;
  if (/profiles that follow you|^\s*followers\b/m.test(content)) score.followers += 120;
  if (/follow requests you've sent|pending follow requests|requests you sent/.test(content)) score.pending += 130;
  if (/recent follow requests|requests you received|follow requests received/.test(content)) score.requests += 130;

  const best = Object.entries(score).sort((a, b) => b[1] - a[1])[0];
  return best[1] >= 60 ? best[0] : 'unknown';
};

extractPdf = async function (file, source) {
  const pdfjs = await getPdfLibrary();
  const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
  const results = [];
  const preview = [];
  let pagesWithText = 0;

  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent({ disableNormalization: false });
    if (!content.items.length) continue;
    pagesWithText += 1;

    const linesByY = new Map();
    for (const item of content.items) {
      const value = String(item.str || '').trim();
      if (!value) continue;
      const y = Math.round((item.transform?.[5] || 0) / 3) * 3;
      if (!linesByY.has(y)) linesByY.set(y, []);
      linesByY.get(y).push(item);
    }

    const lines = [...linesByY.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([, items]) => items.sort((a, b) => (a.transform?.[4] || 0) - (b.transform?.[4] || 0)).map(item => item.str).join(' ').replace(/\s+/g, ' ').trim())
      .filter(Boolean);

    const sourceName = `${source} • page ${pageNumber}`;
    const pageText = lines.join('\n');
    const flatSpaced = content.items.map(item => String(item.str || '')).join(' ').replace(/\s+/g, ' ');
    const flatJoined = content.items.map(item => String(item.str || '')).join('');
    preview.push(...lines.slice(0, 100));
    results.push(...extractStrictText(pageText, sourceName));
    results.push(...extractStrictText(flatSpaced, sourceName));
    results.push(...extractStrictText(flatJoined, sourceName));
  }

  if (!pagesWithText) state.warnings.push(`${source}: no selectable text was found. Scanned-image PDFs are not supported.`);
  return { items: results, preview: preview.join('\n').slice(0, 16000) };
};

// Remove stale service workers/caches from older broken deployments.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then(list => list.forEach(registration => registration.unregister())).catch(() => {});
}
if ('caches' in window) caches.keys().then(keys => Promise.all(keys.map(key => caches.delete(key)))).catch(() => {});
