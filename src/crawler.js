/**
 * crawler.js — Fase 1 Step 2
 * Scarica tutti i file HTML/HTM da benvanrijswijk.com/fontigenealogiche.htm
 * Rispetta rate limiting, gestisce .html e .htm (D26), salva in ./data/html/
 */

import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { JSDOM } from 'jsdom';
import { appendAnomaly } from './ingestion-report.js';

export const CRAWLER_VERSION = 'v1';

const BASE_URL  = 'https://www.benvanrijswijk.com';
const INDEX_URL = `${BASE_URL}/fontigenealogiche.htm`;
const DATA_DIR  = path.resolve('./data/html');
const DELAY_MS  = 1500;

const PROXY_URL = process.env.CRAWLER_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || null;

function buildAxiosConfig(extraConfig = {}) {
  const config = {
    timeout: 30000,
    responseType: 'arraybuffer',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'it-IT,it;q=0.9,en;q=0.8',
    },
    maxRedirects: 5,
    ...extraConfig,
  };

  if (PROXY_URL) {
    try {
      const p = new URL(PROXY_URL);
      config.proxy = {
        protocol: p.protocol.replace(':', ''),
        host: p.hostname,
        port: parseInt(p.port) || (p.protocol === 'https:' ? 443 : 80),
        ...(p.username ? { auth: { username: p.username, password: p.password } } : {}),
      };
      if (!buildAxiosConfig._logged) {
        console.log(`[crawler] ${CRAWLER_VERSION} — Proxy: ${p.protocol}//${p.hostname}:${p.port}`);
        buildAxiosConfig._logged = true;
      }
    } catch {
      console.warn(`[crawler] PROXY_URL non valida: ${PROXY_URL}`);
    }
  }

  return config;
}

async function fetchUrl(url) {
  const response = await axios.get(url, buildAxiosConfig());
  const buf = Buffer.from(response.data);
  const contentType = response.headers['content-type'] || '';
  let html = buf.toString('latin1');
  const metaCharset = html.match(/charset=["']?([\w-]+)/i);
  const declaredCharset = (metaCharset?.[1] || contentType.match(/charset=([\w-]+)/i)?.[1] || '').toLowerCase();
  if (declaredCharset.includes('utf')) html = buf.toString('utf-8');
  return html;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function extractFileLinks(indexHtml) {
  const dom = new JSDOM(indexHtml);
  const links = dom.window.document.querySelectorAll('a[href]');
  const results = [];
  const seen = new Set();

  for (const a of links) {
    const href = a.getAttribute('href');
    if (!href) continue;
    if (!href.match(/\.(html?|htm)$/i)) continue;
    if (href.includes('fontigenealogiche')) continue;

    let absoluteUrl;
    if (href.startsWith('http'))      absoluteUrl = href;
    else if (href.startsWith('/'))    absoluteUrl = `${BASE_URL}${href}`;
    else                              absoluteUrl = `${BASE_URL}/${href}`;

    const filename = path.basename(href);
    if (seen.has(filename)) continue;
    seen.add(filename);
    results.push({ url: absoluteUrl, filename });
  }

  return results;
}

// ────────────────────────────────────────────────────────────────────────────
// Main
// ────────────────────────────────────────────────────────────────────────────

export async function runCrawler({ force = false } = {}) {
  fs.mkdirSync(DATA_DIR, { recursive: true });

  const RUN_START = new Date();
  const formatTs = d => d.toISOString().replace('T',' ').slice(0,19);
  console.log(`[crawler] ${CRAWLER_VERSION} — scaricamento indice: ${INDEX_URL}`);
  console.log(`[crawler] Avvio: ${formatTs(RUN_START)}`);
  let indexHtml;
  try {
    indexHtml = await fetchUrl(INDEX_URL);
  } catch (err) {
    console.error(`[crawler] ERRORE scaricamento indice: ${err.message}`);
    process.exit(1);
  }

  const links = extractFileLinks(indexHtml);
  console.log(`[crawler] ${CRAWLER_VERSION} — trovati ${links.length} file da scaricare`);

  if (links.length === 0) {
    console.error('[crawler] Nessun link trovato — controllare la struttura della pagina indice.');
    process.exit(1);
  }

  const results = { total: links.length, downloaded: 0, skipped: 0, errors: 0, files: [] };

  for (let i = 0; i < links.length; i++) {
    const { url, filename } = links[i];
    const destPath = path.join(DATA_DIR, filename);
    const pct = ((i + 1) / links.length * 100).toFixed(1);
    const bar = '█'.repeat(Math.round((i + 1) / links.length * 20)).padEnd(20, '░');
    const label = filename.slice(0, 35).padEnd(35);

    if (!force && fs.existsSync(destPath)) {
      process.stdout.write(`\r[crawler] ${CRAWLER_VERSION} [${bar}] ${pct}% (${i + 1}/${links.length}) SKIP ${label}`);
      results.skipped++;
      results.files.push({ filename, url, status: 'skipped', path: destPath });
      continue;
    }

    process.stdout.write(`\r[crawler] ${CRAWLER_VERSION} [${bar}] ${pct}% (${i + 1}/${links.length}) GET  ${label}`);

    try {
      await sleep(DELAY_MS);
      const html = await fetchUrl(url);
      fs.writeFileSync(destPath, html, 'latin1');
      results.downloaded++;
      results.files.push({ filename, url, status: 'ok', path: destPath });
    } catch (err) {
      process.stdout.write('\n');
      console.error(`[crawler] ✗ ERRORE ${filename}: ${err.message}`);
      appendAnomaly({ type: 'download_error', file: filename, url, error: err.message });
      results.errors++;
      results.files.push({ filename, url, status: 'error', error: err.message });
    }
  }

  process.stdout.write('\n');
  const duration = ((Date.now() - RUN_START) / 1000 / 60).toFixed(1);
  console.log(`[crawler] ${CRAWLER_VERSION} — completato: ${results.downloaded} scaricati, ${results.skipped} saltati, ${results.errors} errori`);
  console.log(`[crawler] Fine: ${formatTs(new Date())} — durata: ${duration} minuti`);
  return results;
}

// Esecuzione diretta: node src/crawler.js [--force]
if (process.argv[1] && process.argv[1].endsWith('crawler.js')) {
  const force = process.argv.includes('--force');
  runCrawler({ force }).catch(err => {
    console.error('[crawler] ERRORE fatale:', err);
    process.exit(1);
  });
}
