/**
 * Clean-Room Local Telemetry & Multi-Dimensional Token Analytics Engine
 * for Anti-Claude Prism Suite (MIT License, zero external npm dependencies).
 *
 * Security & Performance Invariants:
 * - Strictly read-only access to Antigravity trajectory SQLite files (`readOnly: true`),
 *   with safe temp-copy fallback on WSL UNC (`\\wsl.localhost\...`) paths.
 * - Zero credential access, zero network requests, zero prompt/content storage in ledger.
 * - Shared atomic ledger (`~/.gemini/antigravity/prism-suite/telemetry-ledger-v1.json`)
 *   indexed by `(dbPath, sig)` storing compact `(epochHour, modelSlug)` aggregates so
 *   Today / 24h / 7d / 14d / 30d / 26-week (182d) windows and Model / Workspace / Session
 *   leaderboards slice in < 3ms without re-scanning unchanged SQLite databases.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';

let DatabaseSync = null;
try {
  const req = createRequire(import.meta.url);
  ({ DatabaseSync } = req('node:sqlite'));
} catch {
  DatabaseSync = null;
}

export const TELEMETRY_LEDGER_SCHEMA = 2;
const DB_UUID_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i;
const UUID_ONLY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LEDGER_HORIZON_DAYS = 190; // Covers 26 weeks (182 days) + timezone buffer
const DEFAULT_CONTEXT_LIMIT = 512000;

/**
 * Clean-Room Reference Pricing Table (USD per 1,000,000 tokens, based on public vendor API docs).
 * Used strictly as an offline API-equivalent efficiency yardstick.
 * Includes scheduled Dec 1, 2026 standard rates for Gemini 4 Carbon / Argon.
 */
const OCT_7_2026_UTC_SEC = 1791331200; // 2026-10-07T00:00:00Z
const OCT_8_2026_UTC_SEC = 1791417600; // 2026-10-08T00:00:00Z
const DEC_1_2026_UTC_SEC = 1796083200; // 2026-12-01T00:00:00Z
const PUBLIC_PRICING_RULES = [
  // Anthropic / Claude 5.x (including Mythos / Fable / 5.5 series)
  { match: /mythos[-_.\s]*5/i, inPerM: 5.0, cachePerM: 0.5, outPerM: 25.0 },
  { match: /fable[-_.\s]*5/i, inPerM: 4.0, cachePerM: 0.2, outPerM: 20.0 },
  { match: /opus[-_.\s]*5[-_.\s]*5/i, inPerM: 4.0, cachePerM: 0.2, outPerM: 20.0 },
  { match: /opus[-_.\s]*(?:4\.6|4[-_.\s]*6|5)/i, inPerM: 5.0, cachePerM: 0.5, outPerM: 25.0 },
  { match: /opus/i, inPerM: 15.0, cachePerM: 1.5, outPerM: 75.0 },
  {
    match: /sonnet[-_.\s]*5[-_.\s]*5/i,
    inPerM: 2.0,
    cachePerM: 0.1,
    outPerM: 10.0,
    promoUntilSec: OCT_7_2026_UTC_SEC,
    promoInPerM: 2.0,
    promoCachePerM: 0.2,
    promoOutPerM: 10.0
  },
  { match: /sonnet/i, inPerM: 3.0, cachePerM: 0.3, outPerM: 15.0 },
  { match: /haiku/i, inPerM: 0.8, cachePerM: 0.08, outPerM: 4.0 },
  // Google / Gemini image models (no Context Caching discount -> cachePerM === inPerM)
  { match: /nano[-_.\s]*banana[-_.\s]*2\.1|3\.1[-_.\s]*flash[-_.\s]*lite[-_.\s]*image/i, inPerM: 0.25, cachePerM: 0.25, outPerM: 30.0 },
  { match: /gemini[-_.\s].*image|imagen/i, inPerM: 0.3, cachePerM: 0.3, outPerM: 30.0 },
  // Google / Gemini deprecated redirect boundaries & 4.x / 3.x text models
  {
    match: /gemini[-_.\s]*3\.5[-_.\s]*flash[-_.\s]*lite/i,
    inPerM: 0.1,
    cachePerM: 0.025,
    outPerM: 0.4
  },
  {
    match: /gemini[-_.\s]*3\.5[-_.\s]*flash/i,
    inPerM: 0.3,
    cachePerM: 0.075,
    outPerM: 2.5,
    promoUntilSec: OCT_8_2026_UTC_SEC,
    promoInPerM: 0.25,
    promoCachePerM: 0.0625,
    promoOutPerM: 2.0
  },
  {
    match: /gemini[-_.\s]*2\.5[-_.\s]*pro/i,
    inPerM: 0.3,
    cachePerM: 0.075,
    outPerM: 2.5,
    promoUntilSec: DEC_1_2026_UTC_SEC,
    promoInPerM: 1.25,
    promoCachePerM: 0.3125,
    promoOutPerM: 10.0
  },
  { match: /flash[-_.\s]*lite/i, inPerM: 0.1, cachePerM: 0.025, outPerM: 0.4 },
  { match: /flash/i, inPerM: 0.3, cachePerM: 0.075, outPerM: 2.5 },
  { match: /hydrogen/i, inPerM: 1.5, cachePerM: 0.075, outPerM: 7.5 },
  { match: /neon/i, inPerM: 3.0, cachePerM: 0.15, outPerM: 15.0 },
  {
    match: /carbon|argon|orchestrator/i,
    inPerM: 4.0,
    cachePerM: 0.2,
    outPerM: 20.0,
    promoUntilSec: DEC_1_2026_UTC_SEC,
    promoInPerM: 2.0,
    promoCachePerM: 0.1,
    promoOutPerM: 10.0
  },
  { match: /gemini[-_.\s]*(?:4|3|2\.5)/i, inPerM: 1.25, cachePerM: 0.3125, outPerM: 10.0, hiCtxInPerM: 2.5, hiCtxCachePerM: 0.625, hiCtxOutPerM: 15.0 },
  // OpenAI / GPT Dec 2026 public catalog
  { match: /gpt[-_.\s]*6\.2[-_.\s]*astra|astra/i, inPerM: 8.0, cachePerM: 0.4, outPerM: 40.0 },
  { match: /gpt[-_.\s]*6\.2[-_.\s]*sol/i, inPerM: 2.0, cachePerM: 0.1, outPerM: 10.0 },
  { match: /gpt[-_.\s]*(?:6|5\.6|5\.5)[-_.\s]*cyber/i, inPerM: 5.0, cachePerM: 0.5, outPerM: 30.0 },
  { match: /(?:gpt[-_.\s]*(?:5\.5|5\.4|5\.2|5)[-_.\s]*pro|o3[-_.\s]*pro)/i, inPerM: 15.0, cachePerM: 15.0, outPerM: 120.0 },
  {
    match: /gpt[-_.\s]*5\.6(?:[-_.\s]*sol)?/i,
    inPerM: 5.0,
    cachePerM: 0.5,
    outPerM: 30.0,
    promoUntilSec: DEC_1_2026_UTC_SEC,
    promoInPerM: 4.0,
    promoCachePerM: 0.4,
    promoOutPerM: 20.0
  },
  { match: /gpt[-_.\s]*(?:6|5|4\.1)|sol\b|o3\b/i, inPerM: 2.0, cachePerM: 0.5, outPerM: 8.0 },
  { match: /deepseek/i, inPerM: 0.27, cachePerM: 0.07, outPerM: 1.1 },
  { match: /glm/i, inPerM: 0.5, cachePerM: 0.1, outPerM: 2.0 }
];
const FALLBACK_PRICING = { inPerM: 1.25, cachePerM: 0.3125, outPerM: 10.0 };

export function resolvePricingRates(modelSlug = '', inTok = 0, cacheRead = 0, epochSec = 0) {
  const slug = String(modelSlug || '').toLowerCase();
  const inp = Math.max(0, Number(inTok) || 0);
  const cac = Math.max(0, Number(cacheRead) || 0);
  let rule = FALLBACK_PRICING;
  for (const r of PUBLIC_PRICING_RULES) {
    if (r.match.test(slug)) {
      rule = r;
      break;
    }
  }
  const tsSec = Number(epochSec) > 0 ? Number(epochSec) : Math.floor(Date.now() / 1000);
  if (rule.promoUntilSec && tsSec < rule.promoUntilSec) {
    return {
      inPerM: rule.promoInPerM,
      cachePerM: rule.promoCachePerM,
      outPerM: rule.promoOutPerM
    };
  }
  const hiCtx = inp + cac > 200000 && rule.hiCtxInPerM;
  return {
    inPerM: hiCtx ? rule.hiCtxInPerM : rule.inPerM,
    cachePerM: hiCtx ? rule.hiCtxCachePerM : rule.cachePerM,
    outPerM: hiCtx ? rule.hiCtxOutPerM : rule.outPerM
  };
}

export function estimateCacheSavedUsd(modelSlug = '', inTok = 0, cacheRead = 0, epochSec = 0) {
  const cac = Math.max(0, Number(cacheRead) || 0);
  if (cac === 0) return 0;
  const { inPerM, cachePerM } = resolvePricingRates(modelSlug, inTok, cac, epochSec);
  return Math.max(0, ((inPerM - cachePerM) * cac) / 1_000_000);
}

export function estimateTokenCostUsd(modelSlug = '', inTok = 0, cacheRead = 0, outTok = 0, epochSec = 0) {
  const inp = Math.max(0, Number(inTok) || 0);
  const cac = Math.max(0, Number(cacheRead) || 0);
  const out = Math.max(0, Number(outTok) || 0);
  if (inp === 0 && cac === 0 && out === 0) return 0;
  const { inPerM, cachePerM, outPerM } = resolvePricingRates(modelSlug, inp, cac, epochSec);
  return (inp * inPerM + cac * cachePerM + out * outPerM) / 1_000_000;
}

export function normalizeModelSlug(rawSlug = '', rawDisplay = '') {
  const cleanDisp = String(rawDisplay || '').trim();
  const cleanSlug = String(rawSlug || '').trim();
  if (cleanSlug && /-(?:low|medium|high|xhigh|max)$/i.test(cleanSlug)) {
    return cleanSlug.toLowerCase();
  }
  if (cleanDisp) {
    const effortMatch = cleanDisp.match(/\((low|medium|high|xhigh|max|thinking)\)/i);
    const effort = effortMatch ? effortMatch[1].toLowerCase() : '';
    const baseFromDisp = cleanDisp
      .replace(/\([^)]*\)/g, '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9.]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (baseFromDisp) {
      return effort && !baseFromDisp.endsWith(`-${effort}`) ? `${baseFromDisp}-${effort}` : baseFromDisp;
    }
  }
  if (cleanSlug) return cleanSlug.toLowerCase();
  return 'unknown';
}

export function formatCompactModelLabel(modelSlug = '') {
  const s = String(modelSlug || '').trim().toLowerCase();
  if (!s || s === 'unknown') return 'unknown';
  if (/nano[-_.\s]*banana[-_.\s]*2\.1/.test(s)) return 'nano-banana-2.1';
  // Version-first compact label for Gemini (e.g. gemini-4-neon-high -> 4-neon-high)
  if (s.startsWith('gemini-')) {
    return s.slice('gemini-'.length);
  }
  if (s.startsWith('claude-')) {
    return s.slice('claude-'.length).replace(/(\d+)-(\d+)(?=-|$)/, '$1.$2');
  }
  return s;
}

export function computeMedian(values = []) {
  const nums = [];
  for (const v of values) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) nums.push(n);
  }
  if (!nums.length) return 0;
  nums.sort((a, b) => a - b);
  const mid = nums.length >> 1;
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

export function computePercentile(values = [], p = 50) {
  const nums = [];
  for (const v of values) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) nums.push(n);
  }
  if (!nums.length) return 0;
  nums.sort((a, b) => a - b);
  const clamped = Math.max(0, Math.min(100, Number(p) || 0));
  if (clamped <= 0) return nums[0];
  if (clamped >= 100) return nums[nums.length - 1];
  if (clamped === 50) {
    const mid = nums.length >> 1;
    return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  }
  const pos = (clamped / 100) * (nums.length - 1);
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  if (lower === upper) return nums[lower];
  return nums[lower] + (pos - lower) * (nums[upper] - nums[lower]);
}

export function evaluatePureDecodeStep({ outTok = 0, ttftSec = 0, streamSec = 0 } = {}) {
  const out = Math.max(0, Number(outTok) || 0);
  const ttft = Math.max(0, Number(ttftSec) || 0);
  const stream = Math.max(0, Number(streamSec) || 0);
  const totDur = ttft + stream;
  const rawDecodeTps = stream > 0.05 ? out / stream : 0;
  const e2eTps = totDur > 0.05 ? out / totDur : 0;
  // Filter ultra-short decodes (<0.45s), tiny token bursts (<12 tok), and buffered spikes (>750 tok/s)
  const isPureSample =
    out >= 12 &&
    stream >= 0.45 &&
    rawDecodeTps > 0 &&
    rawDecodeTps <= 750 &&
    (totDur <= 0 || stream / totDur >= 0.1 || stream >= 1.5);
  const effectiveTps = isPureSample
    ? rawDecodeTps
    : (rawDecodeTps > 0 && rawDecodeTps <= 500 && stream >= 0.2 ? rawDecodeTps : e2eTps);
  return {
    isPureSample,
    pureTps: isPureSample ? rawDecodeTps : 0,
    effectiveTps: Number.isFinite(effectiveTps) && effectiveTps > 0 ? effectiveTps : 0,
    e2eTps: Number.isFinite(e2eTps) && e2eTps > 0 ? e2eTps : 0
  };
}

/* ---------------- Zero-Dep Protobuf Wire Decoder ---------------- */

export function parseProtoWire(buf) {
  const out = new Map();
  if (!buf || !buf.length) return out;
  const u8 = buf instanceof Uint8Array ? buf : Buffer.from(buf);
  let offset = 0;
  const len = u8.length;

  const readVarint = () => {
    let val = 0n;
    let shift = 0n;
    while (offset < len) {
      const b = u8[offset++];
      val |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return Number(val);
      shift += 7n;
      if (shift > 70n) return 0;
    }
    return 0;
  };

  while (offset < len) {
    const tag = readVarint();
    if (!tag) break;
    const fieldNo = tag >>> 3;
    const wireType = tag & 0x07;
    if (!fieldNo) break;
    if (wireType === 0) {
      out.set(fieldNo, readVarint());
    } else if (wireType === 2) {
      const subLen = readVarint();
      if (subLen < 0 || offset + subLen > len) break;
      out.set(fieldNo, u8.subarray(offset, offset + subLen));
      offset += subLen;
    } else if (wireType === 1) {
      if (offset + 8 > len) break;
      offset += 8;
    } else if (wireType === 5) {
      if (offset + 4 > len) break;
      offset += 4;
    } else {
      break;
    }
  }
  return out;
}

function readProtoUtf8(val) {
  if (!(val instanceof Uint8Array) || val.length === 0) return '';
  return Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('utf8');
}

export function parseTelemetryGenRow(row) {
  const top = parseProtoWire(row?.data);
  const chatRaw = top.get(1);
  const chat = chatRaw instanceof Uint8Array ? parseProtoWire(chatRaw) : new Map();
  const cfgRaw = top.get(3);
  const cfg = cfgRaw instanceof Uint8Array ? parseProtoWire(cfgRaw) : new Map();

  const usageRaw = chat.get(4);
  const usage = usageRaw instanceof Uint8Array ? parseProtoWire(usageRaw) : new Map();
  const chatStartRaw = chat.get(9);
  const chatStart = chatStartRaw instanceof Uint8Array ? parseProtoWire(chatStartRaw) : new Map();
  const ctxWinRaw = chatStart.get(10);
  const ctxWin = ctxWinRaw instanceof Uint8Array ? parseProtoWire(ctxWinRaw) : new Map();
  const ttftRaw = chat.get(11);
  const ttftMap = ttftRaw instanceof Uint8Array ? parseProtoWire(ttftRaw) : new Map();
  const streamRaw = chat.get(12);
  const streamMap = streamRaw instanceof Uint8Array ? parseProtoWire(streamRaw) : new Map();

  const inTok = Number(usage.get(2)) || 0;
  const outTok = Number(usage.get(3)) || 0;
  const cacheRead = Number(usage.get(5)) || 0;
  const thinkTok = Number(usage.get(9)) || 0;
  const respTok = Number(usage.get(10)) || 0;
  const maxCtx = Number(ctxWin.get(4)) || 0;
  const chatStartIdx = Number(chatStart.get(1)) || 0;

  const ttftSec = (Number(ttftMap.get(1)) || 0) + (Number(ttftMap.get(2)) || 0) / 1e9;
  const streamSec = (Number(streamMap.get(1)) || 0) + (Number(streamMap.get(2)) || 0) / 1e9;

  const cfgSlug = readProtoUtf8(cfg.get(28)).trim();
  const baseSlug = readProtoUtf8(chat.get(19)).trim();
  const displayModel = readProtoUtf8(chat.get(21)).trim();
  const modelSlug = normalizeModelSlug(cfgSlug || baseSlug, displayModel);
  const modelShort = formatCompactModelLabel(modelSlug);
  const decode = evaluatePureDecodeStep({ outTok, ttftSec, streamSec });
  const ctx = inTok + cacheRead;
  const costUsd = estimateTokenCostUsd(modelSlug, inTok, cacheRead, outTok);
  const cacheSavedUsd = estimateCacheSavedUsd(modelSlug, inTok, cacheRead);

  return {
    genIdx: Number(row?.idx) || 0,
    modelSlug,
    modelShort,
    modelDisplay: displayModel || modelShort,
    inTok,
    outTok,
    cacheRead,
    ctx,
    maxCtx,
    chatStartIdx,
    thinkTok,
    respTok,
    ttftSec,
    streamSec,
    totDurSec: ttftSec + streamSec,
    isPureSample: decode.isPureSample,
    pureTps: decode.pureTps,
    effectiveTps: decode.effectiveTps,
    cacheHitPct: ctx > 0 ? Number(((cacheRead / ctx) * 100).toFixed(1)) : 0,
    costUsd,
    cacheSavedUsd
  };
}

function parseStep15MetaRow(metaBlob) {
  if (!metaBlob) return { createdSec: 0, genIdx: -1 };
  const m = parseProtoWire(metaBlob);
  let createdSec = 0;
  const tsRaw = m.get(1);
  if (tsRaw instanceof Uint8Array) {
    const ts = parseProtoWire(tsRaw);
    createdSec = Number(ts.get(1)) || 0;
  }
  let genIdx = -1;
  const linkRaw = m.get(20);
  if (linkRaw instanceof Uint8Array) {
    const link = parseProtoWire(linkRaw);
    if (link.has(3)) genIdx = Number(link.get(3));
  }
  return { createdSec, genIdx };
}

/* ---------------- Safe Cross-Platform SQLite Reader ---------------- */

function isUncPath(p) {
  const s = String(p || '');
  return s.startsWith('\\\\') || s.startsWith('//');
}

function detectIsWsl(platform = process.platform) {
  if (platform !== 'linux') return false;
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try {
    return /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8'));
  } catch {
    return false;
  }
}

const crossHostDirsCache = new Map();
const CROSS_HOST_DIRS_TTL_MS = 180_000;
const UNC_LIVE_MIN_REFRESH_MS = 5_000;

function discoverCrossHostConversationDirs({
  homeDir = os.homedir(),
  platform = process.platform,
  isWsl = detectIsWsl(platform),
  force = false
} = {}) {
  const cacheKey = `${homeDir}|${platform}|${isWsl ? 1 : 0}`;
  const now = Date.now();
  const hit = crossHostDirsCache.get(cacheKey);
  if (!force && hit && now - hit.at < CROSS_HOST_DIRS_TTL_MS) {
    return hit.dirs;
  }

  const dirs = [path.join(homeDir, '.gemini', 'antigravity', 'conversations')];
  if (isWsl) {
    try {
      const skip = new Set(['Public', 'Default', 'Default User', 'All Users']);
      if (fs.existsSync('/mnt/c/Users')) {
        for (const ent of fs.readdirSync('/mnt/c/Users', { withFileTypes: true })) {
          if (!ent.isDirectory() || skip.has(ent.name) || ent.name.startsWith('.')) continue;
          const cand = path.join('/mnt/c/Users', ent.name, '.gemini', 'antigravity', 'conversations');
          if (fs.existsSync(cand)) dirs.push(cand);
        }
      }
    } catch {}
  } else if (platform === 'win32') {
    try {
      const raw = execFileSync('wsl.exe', ['-l', '-q', '--running'], {
        encoding: 'utf16le',
        timeout: 1500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      const distros = String(raw || '')
        .replace(/\0/g, '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !/^docker-desktop/i.test(s));
      for (const d of distros.slice(0, 3)) {
        for (const rootPrefix of [`\\\\wsl.localhost\\${d}\\home`, `\\\\wsl$\\${d}\\home`]) {
          if (!fs.existsSync(rootPrefix)) continue;
          for (const u of fs.readdirSync(rootPrefix, { withFileTypes: true })) {
            if (!u.isDirectory() || u.name.startsWith('.')) continue;
            const cand = path.join(rootPrefix, u.name, '.gemini', 'antigravity', 'conversations');
            if (fs.existsSync(cand)) dirs.push(cand);
          }
          break;
        }
      }
    } catch {}
  }

  const out = [];
  const seen = new Set();
  for (const d of dirs) {
    if (!d) continue;
    let key = path.resolve(d);
    try {
      if (!isUncPath(d) && fs.existsSync(d)) key = fs.realpathSync(d);
    } catch {}
    const norm = process.platform === 'win32' ? key.toLowerCase() : key;
    if (seen.has(norm)) continue;
    seen.add(norm);
    if (fs.existsSync(d)) out.push(d);
  }
  crossHostDirsCache.set(cacheKey, { at: now, dirs: out });
  return out;
}

export function resolveLargeDbLiveCooldownMs(totalBytes = 0) {
  const bytes = Number(totalBytes) || 0;
  if (bytes >= 48 * 1024 * 1024) return 15_000;
  if (bytes >= 16 * 1024 * 1024) return 8_000;
  if (bytes >= 1 * 1024 * 1024) return 3_000;
  return 0;
}

export function getDbSignature(dbPath) {
  try {
    const st = fs.statSync(dbPath, { throwIfNoEntry: false });
    if (!st || !st.isFile()) return null;
    const wst = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
    // Normalize missing and 0-byte SQLite WAL files to the same cache stamp (avoids Windows read-only WAL churn)
    const walHasData = Boolean(wst && wst.isFile() && wst.size > 0);
    const walSig = walHasData ? `${wst.size}:${Math.floor(wst.mtimeMs)}` : '0:0';
    return {
      dbPath,
      mtimeMs: Math.max(st.mtimeMs, walHasData ? wst.mtimeMs : 0),
      totalBytes: st.size + (walHasData ? wst.size : 0),
      sig: `${st.size}:${Math.floor(st.mtimeMs)}|${walSig}`
    };
  } catch {
    return null;
  }
}

let tempCopySeq = 0;
function withReadOnlySqlite(dbPath, timeoutMs, fn) {
  if (!DatabaseSync) throw new Error('sqlite_unavailable');
  if (!isUncPath(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: timeoutMs });
    try {
      return fn(db);
    } finally {
      try { db.close(); } catch {}
    }
  }
  tempCopySeq = (tempCopySeq + 1) % 100000;
  const tmpDbPath = path.join(os.tmpdir(), `prism-tel-${process.pid}-${Date.now()}-${tempCopySeq}.db`);
  let tmpDb = null;
  try {
    const walPath = `${dbPath}-wal`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const beforeSig = getDbSignature(dbPath);
      fs.copyFileSync(dbPath, tmpDbPath);
      if (fs.existsSync(walPath)) {
        try { fs.copyFileSync(walPath, `${tmpDbPath}-wal`); } catch {}
      } else {
        try { fs.rmSync(`${tmpDbPath}-wal`, { force: true }); } catch {}
      }
      const afterSig = getDbSignature(dbPath);
      if (!beforeSig || !afterSig || beforeSig.sig === afterSig.sig) break;
    }
    tmpDb = new DatabaseSync(tmpDbPath, { readOnly: true, timeout: timeoutMs });
    return fn(tmpDb);
  } finally {
    try { tmpDb?.close(); } catch {}
    for (const sfx of ['', '-wal', '-shm']) {
      try { fs.rmSync(`${tmpDbPath}${sfx}`, { force: true }); } catch {}
    }
  }
}

export function extractWorkspaceLabelFromUris(rawWorkspaceUris = '') {
  const s = String(rawWorkspaceUris || '').trim();
  if (!s) return { workspaceName: '未关联工作区', workspacePath: '' };
  let firstUri = '';
  try {
    const arr = JSON.parse(s);
    if (Array.isArray(arr) && typeof arr[0] === 'string') firstUri = arr[0].trim();
  } catch {
    firstUri = s;
  }
  if (!firstUri) return { workspaceName: '未关联工作区', workspacePath: '' };
  let decoded = firstUri;
  try {
    decoded = decodeURIComponent(firstUri);
  } catch {}
  const cleaned = decoded
    .replace(/^file:\/\/\/?/i, (m) => (m.length === 8 && /^[A-Za-z]:/.test(decoded.slice(8)) ? '' : '/'))
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  const normalizedPath = /^\/[A-Za-z]:\//.test(cleaned) ? cleaned.slice(1) : cleaned;
  const parts = normalizedPath.split('/').filter(Boolean);
  const name = parts[parts.length - 1] || normalizedPath || '未关联工作区';
  return { workspaceName: name, workspacePath: normalizedPath };
}

/* ---------------- Context Channel Attribution ---------------- */

const CHANNEL_DEFS = [
  { key: 'tools', labelZh: '工具调用与输出', color: '#0ea5e9' },
  { key: 'model', labelZh: '模型回复与思考', color: '#10b981' },
  { key: 'system', labelZh: '系统指令 / 规则 / MCP', color: '#6366f1' },
  { key: 'summary', labelZh: '上下文压缩摘要', color: '#8b5cf6' },
  { key: 'subagents', labelZh: '子代理与后台通知', color: '#f59e0b' },
  { key: 'user', labelZh: '用户提问与输入', color: '#f43f5e' }
];

export function computeContextChannelBreakdown({
  usedTokens = 0,
  limitTokens = DEFAULT_CONTEXT_LIMIT,
  firstWindowCtxTokens = 0,
  stepBytesByType = []
} = {}) {
  const used = Math.max(0, Math.round(Number(usedTokens) || 0));
  const limit = Math.max(1, Math.round(Number(limitTokens) || DEFAULT_CONTEXT_LIMIT));
  if (used <= 0) {
    return {
      usedTokens: 0,
      limitTokens: limit,
      remainTokens: limit,
      overCapacity: false,
      pct: 0,
      pctLabel: '0%',
      channels: []
    };
  }

  let rawBytesTools = 0;
  let rawBytesModel = 0;
  let rawBytesSummary = 0;
  let rawBytesSub = 0;
  let rawBytesUser = 0;

  for (const row of stepBytesByType) {
    const st = Number(row?.step_type ?? row?.stepType) || 0;
    const bytes = Math.max(0, Number(row?.bytes) || 0);
    if (!bytes) continue;
    if (st === 132) rawBytesTools += bytes;
    else if (st === 15) rawBytesModel += bytes;
    else if (st === 23) rawBytesSummary += bytes;
    else if (st === 101 || st === 17) rawBytesSub += bytes;
    else if (st === 14) rawBytesUser += bytes;
    else rawBytesTools += bytes * 0.5;
  }

  const totalStepBytes = rawBytesTools + rawBytesModel + rawBytesSummary + rawBytesSub + rawBytesUser;
  // Estimate fixed system/MCP/skills/rules base overhead from initial turn floor (bounded to 8%..85% of used)
  let systemFloor = firstWindowCtxTokens > 0
    ? Math.min(Math.round(used * 0.85), Math.max(Math.round(firstWindowCtxTokens * 0.88), 4000))
    : Math.min(24000, Math.round(used * 0.35));
  if (totalStepBytes === 0) {
    systemFloor = used;
  } else if (systemFloor > used - 256 && used > 2048) {
    systemFloor = Math.round(used * 0.4);
  }

  const dynamicPool = Math.max(0, used - systemFloor);
  const byKey = {
    system: systemFloor,
    tools: 0,
    model: 0,
    summary: 0,
    subagents: 0,
    user: 0
  };

  if (dynamicPool > 0 && totalStepBytes > 0) {
    const rawShares = [
      { k: 'tools', v: (rawBytesTools / totalStepBytes) * dynamicPool },
      { k: 'model', v: (rawBytesModel / totalStepBytes) * dynamicPool },
      { k: 'summary', v: (rawBytesSummary / totalStepBytes) * dynamicPool },
      { k: 'subagents', v: (rawBytesSub / totalStepBytes) * dynamicPool },
      { k: 'user', v: (rawBytesUser / totalStepBytes) * dynamicPool }
    ];
    let sumFloored = 0;
    for (const item of rawShares) {
      const fl = Math.floor(item.v);
      byKey[item.k] = fl;
      item.rem = item.v - fl;
      sumFloored += fl;
    }
    let remTokens = Math.max(0, dynamicPool - sumFloored);
    rawShares.sort((a, b) => b.rem - a.rem);
    for (let idx = 0; idx < rawShares.length && remTokens > 0; idx++) {
      byKey[rawShares[idx].k] += 1;
      remTokens -= 1;
    }
  }

  const barDenom = Math.max(limit, used);
  const channels = [];
  for (const def of CHANNEL_DEFS) {
    const tok = Math.max(0, byKey[def.key] || 0);
    if (tok <= 0) continue;
    channels.push({
      key: def.key,
      labelZh: def.labelZh,
      color: def.color,
      tokens: tok,
      pctOfUsed: Number(((tok / used) * 100).toFixed(1)),
      pctOfLimit: Number(((tok / limit) * 100).toFixed(2)),
      barWidthPct: Number(((tok / barDenom) * 100).toFixed(2))
    });
  }
  channels.sort((a, b) => b.tokens - a.tokens);

  const rawPct = (used / limit) * 100;
  const pct = Number(rawPct.toFixed(1));
  const pctLabel = used > 0 && rawPct < 0.1 ? '<0.1%' : `${pct}%`;

  return {
    usedTokens: used,
    limitTokens: limit,
    remainTokens: Math.max(0, limit - used),
    overCapacity: used > limit,
    pct,
    pctLabel,
    channels
  };
}

/* ---------------- Date & Formatting Helpers ---------------- */

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatLocalDateKey(epochMs) {
  const d = new Date(epochMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatLocalTimeHms(epochSec) {
  if (!epochSec || epochSec <= 0) return '--:--:--';
  const d = new Date(epochSec * 1000);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/* ---------------- Main Telemetry Engine Factory ---------------- */

/* ---------------- Clean-Room Opt-In Read-Only Local Codex Quota ---------------- */
// Security invariant: ONLY reads bounded tail bytes (64 KiB) of `sessions/**/rollout-*.jsonl`.
// NEVER opens, enumerates, or touches `~/.codex/auth.json`, `config.toml`, or any credential file.
const CODEX_ROLLOUT_NAME_RE = /^rollout-.*\.jsonl$/i;
const CODEX_TAIL_BYTES = 65536;
const CODEX_QUOTA_CACHE_TTL_MS = 25000;
let codexQuotaCache = { key: '', at: 0, value: null };

function discoverCodexSessionRoots({ homeDir = os.homedir(), platform = process.platform, env = process.env } = {}) {
  const roots = [];
  const seen = new Set();
  const pushSessionsDir = (codexHome) => {
    const clean = String(codexHome || '').trim();
    if (!clean) return;
    const sessDir = path.join(clean, 'sessions');
    const norm = sessDir.toLowerCase();
    if (seen.has(norm)) return;
    seen.add(norm);
    try {
      const st = fs.statSync(sessDir, { throwIfNoEntry: false });
      if (st && st.isDirectory()) roots.push(sessDir);
    } catch {}
  };
  if (env && env.CODEX_HOME) pushSessionsDir(env.CODEX_HOME);
  pushSessionsDir(path.join(homeDir, '.codex'));
  if (platform === 'linux') {
    const wslUsersDir = '/mnt/c/Users';
    try {
      if (fs.existsSync(wslUsersDir)) {
        for (const ent of fs.readdirSync(wslUsersDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          if (/^(all users|default|default user|public)$/i.test(ent.name)) continue;
          pushSessionsDir(path.join(wslUsersDir, ent.name, '.codex'));
        }
      }
    } catch {}
  }
  return roots;
}

function collectLatestCodexRollouts(sessionRoots, maxFiles = 3) {
  const found = [];
  const scanDir = (dirPath, depth) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    const subDirs = [];
    for (const ent of entries) {
      if (ent.isFile() && CODEX_ROLLOUT_NAME_RE.test(ent.name)) {
        const full = path.join(dirPath, ent.name);
        try {
          const st = fs.statSync(full, { throwIfNoEntry: false });
          if (st && st.isFile() && st.size > 0) {
            found.push({ filePath: full, mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch {}
      } else if (ent.isDirectory() && /^\d{2,4}$/.test(ent.name)) {
        subDirs.push(ent.name);
      }
    }
    subDirs.sort((a, b) => b.localeCompare(a));
    for (const d of subDirs.slice(0, 2)) {
      scanDir(path.join(dirPath, d), depth + 1);
    }
  };
  for (const r of sessionRoots) scanDir(r, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, Math.max(1, maxFiles));
}

function parseCodexRateLimitWindow(winObj) {
  if (!winObj || typeof winObj !== 'object') return null;
  const usedRaw = winObj.used_percent ?? winObj.usedPercent;
  const remRaw = winObj.remaining_percent ?? winObj.remainingPercent;
  let remainingPct = null;
  let usedPct = null;
  if (usedRaw !== undefined && usedRaw !== null && Number.isFinite(Number(usedRaw))) {
    usedPct = Math.max(0, Math.min(100, Math.round(Number(usedRaw) * 10) / 10));
    remainingPct = Math.max(0, Math.min(100, Math.round((100 - usedPct) * 10) / 10));
  } else if (remRaw !== undefined && remRaw !== null && Number.isFinite(Number(remRaw))) {
    remainingPct = Math.max(0, Math.min(100, Math.round(Number(remRaw) * 10) / 10));
    usedPct = Math.max(0, Math.min(100, Math.round((100 - remainingPct) * 10) / 10));
  }
  if (remainingPct === null) return null;
  const rawReset = winObj.resets_at ?? winObj.resetsAt ?? winObj.reset_at ?? winObj.resetAt;
  let resetAt = '';
  if (typeof rawReset === 'number' && Number.isFinite(rawReset) && rawReset > 0) {
    const ms = rawReset < 1e12 ? rawReset * 1000 : rawReset;
    resetAt = new Date(ms).toISOString();
  } else if (typeof rawReset === 'string' && rawReset.trim() && Number.isFinite(Date.parse(rawReset))) {
    resetAt = new Date(Date.parse(rawReset)).toISOString();
  }
  const winMin = Number(winObj.window_minutes ?? winObj.windowMinutes ?? 0) || 0;
  return { usedPct, remainingPct, resetAt, windowMinutes: winMin };
}

export function readLocalCodexQuotaReadOnly(opts = {}) {
  const now = Date.now();
  const explicitDirs = Array.isArray(opts.codexDirs) ? opts.codexDirs.filter(Boolean) : null;
  const cacheKey = explicitDirs ? explicitDirs.join('|') : `${opts.homeDir || os.homedir()}|${opts.platform || process.platform}`;
  if (!opts.force && codexQuotaCache.value && codexQuotaCache.key === cacheKey && now - codexQuotaCache.at < CODEX_QUOTA_CACHE_TTL_MS) {
    return codexQuotaCache.value;
  }

  const sessionRoots = explicitDirs
    ? explicitDirs.map((d) => (path.basename(d).toLowerCase() === 'sessions' ? d : path.join(d, 'sessions')))
    : discoverCodexSessionRoots(opts);
  const rollouts = collectLatestCodexRollouts(sessionRoots, 3);
  for (const item of rollouts) {
    let fd = null;
    try {
      fd = fs.openSync(item.filePath, 'r');
      const readLen = Math.min(item.size, CODEX_TAIL_BYTES);
      const startPos = Math.max(0, item.size - readLen);
      const buf = Buffer.alloc(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, startPos);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      const lines = text.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line || !line.includes('rate_limits')) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        const rl =
          obj?.payload?.rate_limits ||
          obj?.payload?.info?.rate_limits ||
          obj?.info?.rate_limits ||
          obj?.rate_limits ||
          null;
        if (!rl || typeof rl !== 'object') continue;
        const primary = parseCodexRateLimitWindow(rl.primary);
        const secondary = parseCodexRateLimitWindow(rl.secondary);
        if (!primary && !secondary) continue;
        const res = {
          ok: true,
          available: true,
          primary,
          secondary,
          observedAt: new Date(item.mtimeMs).toISOString(),
          source: 'codex-rollout-tail'
        };
        codexQuotaCache = { key: cacheKey, at: now, value: res };
        return res;
      }
    } catch {
      // ignore single unreadable rollout
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }
  const miss = { ok: true, available: false, primary: null, secondary: null, observedAt: '', source: 'none' };
  codexQuotaCache = { key: cacheKey, at: now, value: miss };
  return miss;
}

export function createTelemetryEngine({
  homeDir = os.homedir(),
  stateDir = path.join(homeDir, '.gemini', 'antigravity', 'prism-suite'),
  conversationsDirs = null,
  platform = process.platform,
  isWsl = detectIsWsl(platform)
} = {}) {
  const ledgerFile = path.join(path.resolve(stateDir), 'telemetry-ledger-v1.json');
  const summariesCacheByDir = new Map(); // sumDbPath -> { sig, checkedAt, map, recentRoots }
  const dirDbListCache = new Map(); // dir -> { at, items }
  const subagentsCacheByRoot = new Map(); // `${convDir}|${rootId}` -> { sumSig, at, ids }
  const liveCursorByDbPath = new Map(); // dbPath -> generation-anchored incremental state
  const liveSessionCache = new Map(); // cacheKey -> { sig, at, payload }
  let inMemoryLedger = { mtimeMs: -1, size: -1, entries: new Map() };
  const readBackoffUntil = new Map();

  function getConversationDirs(overrideDirs = null) {
    const injected = Array.isArray(overrideDirs) && overrideDirs.length
      ? overrideDirs
      : (typeof conversationsDirs === 'function' ? conversationsDirs() : conversationsDirs);
    if (Array.isArray(injected)) {
      const out = [];
      const seen = new Set();
      for (const d of injected) {
        if (typeof d !== 'string' || !d.trim()) continue;
        const norm = process.platform === 'win32' ? d.trim().toLowerCase() : d.trim();
        if (seen.has(norm)) continue;
        seen.add(norm);
        if (fs.existsSync(d)) out.push(d);
      }
      return out;
    }
    return discoverCrossHostConversationDirs({ homeDir, platform, isWsl });
  }

  function loadSummariesForDir(convDir, { bypassStatTtl = false } = {}) {
    const sumDbPath = path.join(path.dirname(convDir), 'conversation_summaries.db');
    const now = Date.now();
    const cached = summariesCacheByDir.get(sumDbPath);
    if (!bypassStatTtl && cached && now - (cached.checkedAt || 0) < 3000) {
      return cached;
    }
    const stat = getDbSignature(sumDbPath);
    if (!stat) return { sig: '', checkedAt: now, map: new Map(), recentRoots: [] };
    if (cached && cached.sig === stat.sig) {
      cached.checkedAt = now;
      return cached;
    }

    const map = new Map();
    const recentRoots = [];
    try {
      withReadOnlySqlite(sumDbPath, 50, (db) => {
        let hasStepCountCol = false;
        try {
          const cols = db.prepare('PRAGMA table_info(conversation_summaries)').all();
          hasStepCountCol = cols.some((c) => String(c?.name || '').toLowerCase() === 'step_count');
        } catch {}
        const rows = db
          .prepare(
            hasStepCountCol
              ? `SELECT conversation_id, title, workspace_uris, status, agent_name, parent_conversation_id, not_fully_idle, killed, last_modified_time, step_count
                 FROM conversation_summaries`
              : `SELECT conversation_id, title, workspace_uris, status, agent_name, parent_conversation_id, not_fully_idle, killed, last_modified_time
                 FROM conversation_summaries`
          )
          .all();
        for (const r of rows) {
          const cid = String(r.conversation_id || '').trim();
          if (!UUID_ONLY_RE.test(cid)) continue;
          const ws = extractWorkspaceLabelFromUris(r.workspace_uris);
          const parentId = String(r.parent_conversation_id || '').trim();
          const status = String(r.status || '').trim();
          const killed = Boolean(Number(r.killed));
          const running = Boolean(!killed && (Number(r.not_fully_idle) === 1 || /RUNNING|IN_PROGRESS|ACTIVE/i.test(status)));
          const stepCount = hasStepCountCol && r.step_count !== undefined && r.step_count !== null
            ? Math.max(0, Number(r.step_count) || 0)
            : null;
          const title = String(r.title || '').trim();
          const isZeroStepIdle = !running && stepCount === 0;
          const isSetupProbeSession = !running && (stepCount === null || stepCount <= 1) && /^(?:t3\s+setup\s+probe|setup\s+probe)$/i.test(title);
          const item = {
            id: cid,
            title,
            workspaceName: ws.workspaceName,
            workspacePath: ws.workspacePath,
            agentName: String(r.agent_name || '').trim(),
            parentId,
            running,
            killed,
            stepCount,
            lastModifiedIso: String(r.last_modified_time || '')
          };
          map.set(cid, item);
          if (!parentId && !isZeroStepIdle && !isSetupProbeSession) recentRoots.push(item);
        }
      });
    } catch {}

    recentRoots.sort((a, b) => String(b.lastModifiedIso).localeCompare(String(a.lastModifiedIso)));
    const snap = { sig: stat.sig, checkedAt: now, map, recentRoots: recentRoots.slice(0, 32) };
    summariesCacheByDir.set(sumDbPath, snap);
    return snap;
  }

  function findDbForCascade(cascadeId, dirs) {
    if (!UUID_ONLY_RE.test(String(cascadeId || ''))) return null;
    let best = null;
    for (const dir of dirs) {
      const cand = path.join(dir, `${cascadeId}.db`);
      const st = getDbSignature(cand);
      if (st && (!best || st.mtimeMs > best.st.mtimeMs)) {
        best = { dir, dbPath: cand, st };
      }
    }
    return best;
  }

  function findMostRecentRootCascade(dirs) {
    let best = null;
    for (const dir of dirs) {
      const { map, recentRoots } = loadSummariesForDir(dir);
      // Fast path: check top 6 recent root conversations from summary index (6 stats vs 600+ stats)
      for (const r of recentRoots.slice(0, 6)) {
        const dbPath = path.join(dir, `${r.id}.db`);
        const st = getDbSignature(dbPath);
        if (st && (!best || st.mtimeMs > best.st.mtimeMs)) {
          best = { cascadeId: r.id, dir, dbPath, st };
        }
      }
      if (recentRoots.length > 0) continue;
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const name of names) {
        const m = name.match(DB_UUID_FILE_RE);
        if (!m) continue;
        const cid = m[1];
        const sum = map.get(cid);
        if (sum?.parentId) continue; // Prefer root conversation over subagent
        const dbPath = path.join(dir, name);
        const st = getDbSignature(dbPath);
        if (st && (!best || st.mtimeMs > best.st.mtimeMs)) {
          best = { cascadeId: cid, dir, dbPath, st };
        }
      }
    }
    return best;
  }

  function collectSubagentIds(rootCascadeId, convDir, summaryMap, sumSig = '') {
    const cacheKey = `${convDir}|${rootCascadeId}`;
    const now = Date.now();
    const cached = subagentsCacheByRoot.get(cacheKey);
    if (cached && cached.sumSig === sumSig && now - cached.at < (isUncPath(convDir) ? 15000 : 4000)) {
      return cached.ids;
    }

    const children = [];
    for (const [cid, item] of summaryMap.entries()) {
      if (item.parentId === rootCascadeId && cid !== rootCascadeId) {
        children.push(cid);
      }
    }
    // Transitive descendants
    const visited = new Set(children);
    const queue = [...children];
    while (queue.length) {
      const cur = queue.shift();
      for (const [cid, item] of summaryMap.entries()) {
        if (item.parentId === cur && !visited.has(cid) && cid !== rootCascadeId) {
          visited.add(cid);
          queue.push(cid);
        }
      }
    }
    // Only scan unindexed trajectory_metadata_blob on fast local filesystems (never copy 12 unindexed DBs over 9P UNC)
    if (!isUncPath(convDir)) {
      try {
        const names = fs.readdirSync(convDir);
        const recentDbs = [];
        for (const n of names) {
          const m = n.match(DB_UUID_FILE_RE);
          if (!m || m[1] === rootCascadeId || visited.has(m[1]) || summaryMap.has(m[1])) continue;
          const st = getDbSignature(path.join(convDir, n));
          if (st) recentDbs.push({ cid: m[1], dbPath: st.dbPath, mtimeMs: st.mtimeMs });
        }
        recentDbs.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const cand of recentDbs.slice(0, 8)) {
          try {
            withReadOnlySqlite(cand.dbPath, 20, (db) => {
              const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
              if (!row?.data) return;
              const meta = parseProtoWire(row.data);
              const pId = readProtoUtf8(meta.get(5)).trim();
              const rId = readProtoUtf8(meta.get(6)).trim();
              if (pId === rootCascadeId || rId === rootCascadeId) visited.add(cand.cid);
            });
          } catch {}
        }
      } catch {}
    }
    const ids = Array.from(visited);
    subagentsCacheByRoot.set(cacheKey, { sumSig, at: now, ids });
    if (subagentsCacheByRoot.size > 96) {
      const first = subagentsCacheByRoot.keys().next().value;
      if (first) subagentsCacheByRoot.delete(first);
    }
    return ids;
  }

  function parseSingleDbLiveDetail(dbPath, fallbackMtimeMs, limitSteps = 36) {
    return withReadOnlySqlite(dbPath, 90, (db) => {
      const genAnchor = db
        .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(idx), -1) AS maxIdx FROM gen_metadata')
        .get();
      const genCount = Number(genAnchor?.cnt) || 0;
      const maxGenIdx = Number(genAnchor?.maxIdx ?? -1);
      if (genCount <= 0 || maxGenIdx < 0) {
        liveCursorByDbPath.delete(dbPath);
        return { hasData: false };
      }

      const firstGenRow = db
        .prepare('SELECT idx, LENGTH(data) AS len FROM gen_metadata ORDER BY idx ASC LIMIT 1')
        .get();
      const firstGenSig = firstGenRow ? `${firstGenRow.idx}:${firstGenRow.len}` : 'none';
      const stepAnchor = db
        .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(idx), -1) AS maxIdx FROM steps')
        .get();
      const stepCount = Number(stepAnchor?.cnt) || 0;
      const maxStepIdx = Number(stepAnchor?.maxIdx ?? -1);

      const prev = liveCursorByDbPath.get(dbPath);
      let prevMaxAnchorMatches = false;
      if (
        prev &&
        prev.firstGenSig === firstGenSig &&
        genCount >= prev.genCount &&
        maxGenIdx >= prev.maxGenIdx &&
        stepCount >= prev.stepCount &&
        maxStepIdx >= prev.maxStepByteIdx
      ) {
        if (prev.prevMaxGenSig) {
          const anchorRow = db
            .prepare('SELECT LENGTH(data) AS len, HEX(SUBSTR(data, 1, 12)) AS head FROM gen_metadata WHERE idx = ?')
            .get(prev.maxGenIdx);
          const curAnchorSig = anchorRow ? `${prev.maxGenIdx}:${anchorRow.len}:${anchorRow.head || ''}` : '';
          prevMaxAnchorMatches = curAnchorSig === prev.prevMaxGenSig;
        } else {
          prevMaxAnchorMatches = true;
        }
      }
      const canIncremental = prevMaxAnchorMatches;

      const createdByGenIdx = canIncremental ? new Map(prev.createdByGenIdx) : new Map();
      const orderedStepSecs = canIncremental ? prev.orderedStepSecs.slice() : [];
      let nextMaxStep15Idx = canIncremental ? prev.maxStep15Idx : -1;

      const step15Rows = canIncremental
        ? db.prepare('SELECT idx, metadata FROM steps WHERE step_type = 15 AND idx > ? ORDER BY idx ASC').all(prev.maxStep15Idx)
        : db.prepare('SELECT idx, metadata FROM steps WHERE step_type = 15 ORDER BY idx ASC').all();
      for (const sr of step15Rows) {
        const sIdx = Number(sr.idx) || 0;
        if (sIdx > nextMaxStep15Idx) nextMaxStep15Idx = sIdx;
        const meta = parseStep15MetaRow(sr.metadata);
        if (meta.createdSec > 0) {
          orderedStepSecs.push(meta.createdSec);
          if (meta.genIdx >= 0) createdByGenIdx.set(meta.genIdx, meta.createdSec);
        }
      }

      const fallbackSec = Math.floor((fallbackMtimeMs || Date.now()) / 1000);
      const steps = canIncremental ? prev.steps.slice() : [];
      const genOffset = canIncremental ? prev.genCount : 0;
      const genRows = canIncremental
        ? db.prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC').all(prev.maxGenIdx)
        : db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();

      for (let i = 0; i < genRows.length; i++) {
        const parsed = parseTelemetryGenRow(genRows[i]);
        if (parsed.ctx <= 0 && parsed.outTok <= 0) continue;
        const ordIdx = genOffset + i;
        const epochSec =
          createdByGenIdx.get(parsed.genIdx) ||
          orderedStepSecs[Math.min(ordIdx, Math.max(0, orderedStepSecs.length - 1))] ||
          fallbackSec;
        const datedCostUsd = estimateTokenCostUsd(parsed.modelSlug, parsed.inTok, parsed.cacheRead, parsed.outTok, epochSec);
        const datedCacheSavedUsd = estimateCacheSavedUsd(parsed.modelSlug, parsed.inTok, parsed.cacheRead, epochSec);
        const prevStep = steps.length > 0 ? steps[steps.length - 1] : null;
        const sameCtxWindow = Boolean(prevStep && (prevStep.chatStartIdx || 0) === (parsed.chatStartIdx || 0));
        const sameModel = Boolean(prevStep && prevStep.modelSlug && prevStep.modelSlug === parsed.modelSlug);
        const dtSec = prevStep ? epochSec - (Number(prevStep.epochSec) || 0) : -1;
        const dropRaw = prevStep ? (Number(prevStep.cacheHitPct) || 0) - parsed.cacheHitPct : 0;
        const isCacheBust = Boolean(
          sameCtxWindow &&
          sameModel &&
          dtSec >= 0 &&
          dtSec <= 300 &&
          (Number(prevStep.cacheHitPct) || 0) >= 60 &&
          (Number(prevStep.ctx) || 0) >= 8000 &&
          parsed.cacheHitPct < 25 &&
          dropRaw >= 35 &&
          parsed.inTok >= 4000
        );
        steps.push({
          ...parsed,
          costUsd: datedCostUsd,
          cacheSavedUsd: datedCacheSavedUsd,
          cacheBust: isCacheBust,
          cacheDropPct: isCacheBust ? Math.round(dropRaw * 10) / 10 : 0,
          stepNum: steps.length + 1,
          epochSec,
          timeLabel: formatLocalTimeHms(epochSec)
        });
      }
      if (!steps.length) {
        liveCursorByDbPath.delete(dbPath);
        return { hasData: false };
      }

      const maxGenSigRow = db
        .prepare('SELECT LENGTH(data) AS len, HEX(SUBSTR(data, 1, 12)) AS head FROM gen_metadata WHERE idx = ?')
        .get(maxGenIdx);
      const nextPrevMaxGenSig = maxGenSigRow ? `${maxGenIdx}:${maxGenSigRow.len}:${maxGenSigRow.head || ''}` : '';

      const last = steps[steps.length - 1];
      const lastOutputStep = [...steps].reverse().find((s) => s.outTok > 0) || last;
      const activeStartIdx = last.chatStartIdx > 0 ? last.chatStartIdx : 0;
      const firstActiveStep = steps.find((s) => s.chatStartIdx === activeStartIdx) || steps[0];

      let stepBytesMap = null;
      if (canIncremental && prev.activeStartIdx === activeStartIdx && prev.stepBytesMap instanceof Map) {
        stepBytesMap = new Map(prev.stepBytesMap);
        if (maxStepIdx > prev.maxStepByteIdx) {
          const deltaRows = db
            .prepare(
              'SELECT step_type, SUM(COALESCE(LENGTH(step_payload), 0)) AS bytes FROM steps WHERE idx > ? AND idx >= ? GROUP BY step_type'
            )
            .all(prev.maxStepByteIdx, activeStartIdx);
          for (const r of deltaRows) {
            const stKey = Number(r.step_type) || 0;
            stepBytesMap.set(stKey, (stepBytesMap.get(stKey) || 0) + (Number(r.bytes) || 0));
          }
        }
      } else {
        stepBytesMap = new Map();
        const fullRows = db
          .prepare(
            'SELECT step_type, SUM(COALESCE(LENGTH(step_payload), 0)) AS bytes FROM steps WHERE idx >= ? GROUP BY step_type'
          )
          .all(activeStartIdx);
        for (const r of fullRows) {
          stepBytesMap.set(Number(r.step_type) || 0, Number(r.bytes) || 0);
        }
      }

      const stepBytesByType = Array.from(stepBytesMap.entries()).map(([step_type, bytes]) => ({ step_type, bytes }));

      // Atomically commit cursor only after all SQLite reads succeed
      liveCursorByDbPath.set(dbPath, {
        firstGenSig,
        prevMaxGenSig: nextPrevMaxGenSig,
        genCount,
        maxGenIdx,
        stepCount,
        maxStepByteIdx: maxStepIdx,
        maxStep15Idx: nextMaxStep15Idx,
        activeStartIdx,
        createdByGenIdx,
        orderedStepSecs,
        steps,
        stepBytesMap
      });
      if (liveCursorByDbPath.size > 32) {
        const oldest = liveCursorByDbPath.keys().next().value;
        if (oldest && oldest !== dbPath) liveCursorByDbPath.delete(oldest);
      }

      const limitTokens = last.maxCtx > 0 ? last.maxCtx : DEFAULT_CONTEXT_LIMIT;
      const context = computeContextChannelBreakdown({
        usedTokens: last.ctx,
        limitTokens,
        firstWindowCtxTokens: firstActiveStep?.ctx || 0,
        stepBytesByType
      });

      const pureTpsList = steps.filter((s) => s.isPureSample).map((s) => s.pureTps);
      const fallbackTpsList = steps.filter((s) => s.outTok > 0).map((s) => s.effectiveTps).filter((v) => v > 0);
      const medianDecodeTps = Number((pureTpsList.length ? computeMedian(pureTpsList) : computeMedian(fallbackTpsList)).toFixed(1));
      const ttftSampleList = steps.filter((s) => s.outTok > 0 && s.ttftSec > 0).map((s) => s.ttftSec);
      const ttftBasis = ttftSampleList.length ? ttftSampleList : steps.map((s) => s.ttftSec);
      const medianTtftSec = Number(computeMedian(ttftBasis).toFixed(2));
      const p50TtftSec = medianTtftSec;
      const p90TtftSec = Number(computePercentile(ttftBasis, 90).toFixed(2));

      let totalIn = 0;
      let totalCache = 0;
      let totalOut = 0;
      let totalThink = 0;
      let totalCostUsd = 0;
      let totalCacheSavedUsd = 0;
      let cacheBustCount = 0;
      const modelsSet = new Set();
      for (const s of steps) {
        totalIn += s.inTok;
        totalCache += s.cacheRead;
        totalOut += s.outTok;
        totalThink += s.thinkTok;
        totalCostUsd += s.costUsd;
        totalCacheSavedUsd += s.cacheSavedUsd || 0;
        if (s.cacheBust) cacheBustCount += 1;
        if (s.modelShort && s.modelShort !== 'unknown') modelsSet.add(s.modelShort);
      }
      const totalPrompt = totalIn + totalCache;
      const sessionCacheHitPct = totalPrompt > 0 ? Number(((totalCache / totalPrompt) * 100).toFixed(1)) : 0;

      return {
        hasData: true,
        totalCalls: steps.length,
        pureSampleCount: pureTpsList.length,
        medianDecodeTps,
        latestDecodeTps: Number((lastOutputStep.pureTps || lastOutputStep.effectiveTps || 0).toFixed(1)),
        medianTtftSec,
        p50TtftSec,
        p90TtftSec,
        latestTtftSec: Number((lastOutputStep.ttftSec || 0).toFixed(2)),
        sessionCacheHitPct,
        latestCacheHitPct: last.cacheHitPct,
        sessionCostUsd: Number(totalCostUsd.toFixed(4)),
        latestCostUsd: Number(last.costUsd.toFixed(4)),
        sessionCacheSavedUsd: Number(totalCacheSavedUsd.toFixed(4)),
        latestCacheSavedUsd: Number((last.cacheSavedUsd || 0).toFixed(4)),
        cacheBustCount,
        totalInTokens: totalIn,
        totalCacheTokens: totalCache,
        totalOutTokens: totalOut,
        totalThinkTokens: totalThink,
        latestModelShort: last.modelShort,
        modelsUsed: Array.from(modelsSet),
        context,
        recentSteps: steps.slice(-Math.max(12, Math.min(80, Number(limitSteps) || 36))).reverse()
      };
    });
  }

  function getTelemetryLive({ cascadeId = '', targetAgentId = '', limitSteps = 36, force = false, convDirs = null, includeCodexQuota = false, sinceRev = '' } = {}) {
    if (!DatabaseSync) return { ok: false, error: 'sqlite_unavailable' };
    const dirs = getConversationDirs(convDirs);
    if (!dirs.length) return { ok: true, hasData: false, recentConversations: [] };

    const allRecentRoots = [];
    for (const d of dirs) {
      const { recentRoots } = loadSummariesForDir(d);
      for (const r of recentRoots) {
        if (!allRecentRoots.some((x) => x.id === r.id)) allRecentRoots.push(r);
      }
    }
    allRecentRoots.sort((a, b) => String(b.lastModifiedIso).localeCompare(String(a.lastModifiedIso)));

    const rootMatch = cascadeId ? findDbForCascade(cascadeId, dirs) : findMostRecentRootCascade(dirs);
    if (!rootMatch) {
      return { ok: true, hasData: false, recentConversations: allRecentRoots.slice(0, 20) };
    }
    const effectiveRootId = cascadeId || rootMatch.cascadeId;
    const { sig: sumSig, map: sumMap } = loadSummariesForDir(rootMatch.dir);
    const rootSummary = sumMap.get(effectiveRootId) || {
      id: effectiveRootId,
      title: `会话 ${effectiveRootId.slice(0, 8)}`,
      workspaceName: '当前工作区',
      workspacePath: '',
      running: false
    };

    const subIds = collectSubagentIds(effectiveRootId, rootMatch.dir, sumMap, sumSig || '');
    const subagents = [];
    for (const sid of subIds.slice(0, 24)) {
      const st = getDbSignature(path.join(rootMatch.dir, `${sid}.db`));
      if (!st) continue;
      const sm = sumMap.get(sid);
      subagents.push({
        id: sid,
        shortId: sid.slice(0, 8),
        title: sm?.title || sm?.agentName || `子代理 ${sid.slice(0, 6)}`,
        agentName: sm?.agentName || 'subagent',
        running: Boolean(sm?.running),
        killed: Boolean(sm?.killed),
        sig: st.sig,
        dbPath: st.dbPath,
        mtimeMs: st.mtimeMs,
        totalBytes: st.totalBytes || 0
      });
    }

    const wantedAgent = targetAgentId && targetAgentId !== 'main'
      ? subagents.find((s) => s.id === targetAgentId)
      : null;
    const activeTargetPath = wantedAgent ? wantedAgent.dbPath : rootMatch.dbPath;
    const activeTargetSig = wantedAgent ? wantedAgent.sig : rootMatch.st.sig;
    const activeTargetMtime = wantedAgent ? wantedAgent.mtimeMs : rootMatch.st.mtimeMs;
    const activeTargetTotalBytes = wantedAgent ? (wantedAgent.totalBytes || 0) : (rootMatch.st.totalBytes || 0);
    const isTargetRunning = Boolean(wantedAgent ? wantedAgent.running : rootSummary.running);
    const cacheKey = `${activeTargetPath}|${limitSteps}`;

    const nowMs = Date.now();
    let detail = null;
    const cached = liveSessionCache.get(cacheKey);
    const cacheElapsedMs = cached ? (nowMs - (cached.at || 0)) : -1;
    const withinUncThrottle = Boolean(
      !force &&
      cached &&
      cached.payload?.hasData &&
      isUncPath(activeTargetPath) &&
      cacheElapsedMs >= 0 &&
      cacheElapsedMs < UNC_LIVE_MIN_REFRESH_MS
    );
    const largeDbCooldownMs = resolveLargeDbLiveCooldownMs(activeTargetTotalBytes);
    const withinLargeDbThrottle = Boolean(
      !force &&
      cached &&
      cached.payload?.hasData &&
      isTargetRunning &&
      largeDbCooldownMs > 0 &&
      cacheElapsedMs >= 0 &&
      cacheElapsedMs < largeDbCooldownMs
    );
    let servedSig = activeTargetSig;
    if (!force && cached && (cached.sig === activeTargetSig || withinUncThrottle || withinLargeDbThrottle)) {
      detail = cached.payload;
      servedSig = cached.sig || activeTargetSig;
    } else {
      try {
        detail = parseSingleDbLiveDetail(activeTargetPath, activeTargetMtime, limitSteps);
        if (detail?.hasData) {
          liveSessionCache.set(cacheKey, { sig: activeTargetSig, at: nowMs, payload: detail });
          if (liveSessionCache.size > 64) {
            const oldestKey = liveSessionCache.keys().next().value;
            if (oldestKey) liveSessionCache.delete(oldestKey);
          }
        } else if (cached?.payload?.hasData) {
          // Never let a transient empty/mid-write SQLite read clobber an already valid live snapshot
          detail = cached.payload;
          servedSig = cached.sig || activeTargetSig;
        }
      } catch (err) {
        if (cached?.payload?.hasData) {
          detail = cached.payload;
          servedSig = cached.sig || activeTargetSig;
        } else {
          return { ok: false, error: String(err?.message || err) };
        }
      }
    }

    const runningSubCount = subagents.filter((s) => s.running).length;
    const rev = `${effectiveRootId}:${wantedAgent ? wantedAgent.id : 'main'}:${servedSig}:${runningSubCount}:${detail?.totalCalls || 0}`;
    if (sinceRev && sinceRev === rev && !includeCodexQuota) {
      return { ok: true, unchanged: true, rev };
    }
    const codexQuota = includeCodexQuota ? readLocalCodexQuotaReadOnly({ homeDir, platform }) : undefined;
    return {
      ok: true,
      rev,
      hasData: Boolean(detail?.hasData),
      cascadeId: effectiveRootId,
      targetAgentId: wantedAgent ? wantedAgent.id : 'main',
      title: rootSummary.title || `会话 ${effectiveRootId.slice(0, 8)}`,
      workspaceName: rootSummary.workspaceName,
      workspacePath: rootSummary.workspacePath,
      running: Boolean(rootSummary.running || runningSubCount > 0),
      runningCount: (rootSummary.running ? 1 : 0) + runningSubCount,
      subagents: subagents.map(({ id, shortId, title, agentName, running, killed }) => ({
        id,
        shortId,
        title,
        agentName,
        running,
        killed
      })),
      recentConversations: allRecentRoots.slice(0, 20).map((c) => ({
        id: c.id,
        title: c.title || `会话 ${c.id.slice(0, 8)}`,
        workspaceName: c.workspaceName,
        running: c.running
      })),
      ...(codexQuota ? { codexQuota } : {}),
      ...(detail?.hasData ? detail : {})
    };
  }

  /* ---------------- Persistent Hourly + Per-Model Ledger ---------------- */

  function loadDiskLedger() {
    try {
      const st = fs.statSync(ledgerFile, { throwIfNoEntry: false });
      if (!st || !st.isFile()) {
        inMemoryLedger = { mtimeMs: -1, size: -1, entries: new Map() };
        return inMemoryLedger.entries;
      }
      if (st.mtimeMs === inMemoryLedger.mtimeMs && st.size === inMemoryLedger.size) {
        return inMemoryLedger.entries;
      }
      const parsed = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
      const map = new Map();
      if (parsed && parsed.schema === TELEMETRY_LEDGER_SCHEMA && parsed.entries && typeof parsed.entries === 'object') {
        for (const [k, v] of Object.entries(parsed.entries)) {
          if (v && typeof v === 'object' && typeof v.sig === 'string' && Array.isArray(v.buckets)) {
            map.set(k, v);
          }
        }
      }
      inMemoryLedger = { mtimeMs: st.mtimeMs, size: st.size, entries: map };
      return map;
    } catch {
      inMemoryLedger = { mtimeMs: -1, size: -1, entries: new Map() };
      return inMemoryLedger.entries;
    }
  }

  function saveDiskLedger(entriesMap) {
    let tmp = '';
    try {
      const dir = path.dirname(ledgerFile);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const obj = {};
      for (const [k, v] of entriesMap.entries()) obj[k] = v;
      const text = `${JSON.stringify({ schema: TELEMETRY_LEDGER_SCHEMA, updatedAt: Date.now(), entries: obj })}\n`;
      tmp = `${ledgerFile}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(tmp, text, { mode: 0o600 });
      fs.renameSync(tmp, ledgerFile);
      const st = fs.statSync(ledgerFile, { throwIfNoEntry: false });
      if (st) inMemoryLedger = { mtimeMs: st.mtimeMs, size: st.size, entries: entriesMap };
    } catch {
      if (tmp) {
        try { fs.rmSync(tmp, { force: true }); } catch {}
      }
    }
  }

  function extractDbHourlyBuckets(dbPath, fallbackMtimeMs, cutoffEpochSec) {
    return withReadOnlySqlite(dbPath, 70, (db) => {
      const genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
      if (!genRows.length) return [];
      const step15Rows = db.prepare('SELECT metadata FROM steps WHERE step_type = 15 ORDER BY idx ASC').all();
      const createdByGenIdx = new Map();
      const orderedSecs = [];
      for (const sr of step15Rows) {
        const meta = parseStep15MetaRow(sr.metadata);
        if (meta.createdSec > 0) {
          orderedSecs.push(meta.createdSec);
          if (meta.genIdx >= 0) createdByGenIdx.set(meta.genIdx, meta.createdSec);
        }
      }
      const fallbackSec = Math.floor((fallbackMtimeMs || Date.now()) / 1000);
      const bucketMap = new Map(); // `${epochHour}|${modelSlug}`

      for (let i = 0; i < genRows.length; i++) {
        const p = parseTelemetryGenRow(genRows[i]);
        const tot = p.inTok + p.cacheRead + p.outTok;
        if (tot <= 0) continue;
        const sec = createdByGenIdx.get(p.genIdx) || orderedSecs[Math.min(i, orderedSecs.length - 1)] || fallbackSec;
        if (sec < cutoffEpochSec) continue;
        const epochHour = Math.floor(sec / 3600);
        const key = `${epochHour}|${p.modelSlug}`;
        let b = bucketMap.get(key);
        if (!b) {
          b = {
            h: epochHour,
            m: p.modelSlug,
            i: 0,
            c: 0,
            o: 0,
            u: 0,
            saved: 0,
            n: 0,
            tpsSum: 0,
            tpsCnt: 0,
            ttftSum: 0,
            ttftCnt: 0
          };
          bucketMap.set(key, b);
        }
        const datedUsd = estimateTokenCostUsd(p.modelSlug, p.inTok, p.cacheRead, p.outTok, sec);
        const datedSaved = estimateCacheSavedUsd(p.modelSlug, p.inTok, p.cacheRead, sec);
        b.i += p.inTok;
        b.c += p.cacheRead;
        b.o += p.outTok;
        b.u = Number((b.u + datedUsd).toFixed(6));
        b.saved = Number((b.saved + datedSaved).toFixed(6));
        b.n += 1;
        if (p.outTok > 0) {
          const tps = p.pureTps || p.effectiveTps;
          if (tps > 0) {
            b.tpsSum = Number((b.tpsSum + tps).toFixed(2));
            b.tpsCnt += 1;
          }
          if (p.ttftSec > 0) {
            b.ttftSum = Number((b.ttftSum + p.ttftSec).toFixed(3));
            b.ttftCnt += 1;
          }
        }
      }
      return Array.from(bucketMap.values());
    });
  }

  function getTelemetryAnalytics({
    window: rawWindow = 'today',
    nowMs: injectedNowMs = 0,
    maxUncachedBatch = 48,
    force = false,
    convDirs = null,
    filterModel: rawFilterModel = '',
    filterWorkspace: rawFilterWorkspace = '',
    includeCodexQuota = false,
    sinceRev = ''
  } = {}) {
    if (!DatabaseSync) return { ok: false, error: 'sqlite_unavailable' };
    const nowMs = injectedNowMs > 0 ? Number(injectedNowMs) : Date.now();
    const win = ['today', '24h', '7d', '14d', '30d', 'all'].includes(rawWindow) ? rawWindow : 'today';
    const filterModel = typeof rawFilterModel === 'string' ? rawFilterModel.trim() : '';
    const filterModelLower = filterModel.toLowerCase();
    const filterWorkspace = typeof rawFilterWorkspace === 'string' ? rawFilterWorkspace.trim() : '';
    const dirs = getConversationDirs(convDirs);

    const horizonCutoffMs = nowMs - MAX_LEDGER_HORIZON_DAYS * 86400000;
    const horizonCutoffSec = Math.floor(horizonCutoffMs / 1000);

    const ledger = loadDiskLedger();
    const summaryByUuid = new Map();
    const discovered = [];
    const liveDbPaths = new Set();

    const realNowMs = Date.now();
    const useListTtl = !force && !(injectedNowMs > 0);
    for (const dir of dirs) {
      const { map: sMap } = loadSummariesForDir(dir, { bypassStatTtl: Boolean(force) });
      for (const [k, v] of sMap.entries()) {
        if (!summaryByUuid.has(k)) summaryByUuid.set(k, v);
      }
      const cachedDirList = dirDbListCache.get(dir);
      let dirItems = null;
      if (useListTtl && cachedDirList && realNowMs - cachedDirList.at < 12000) {
        dirItems = cachedDirList.items;
      } else {
        dirItems = [];
        let names = [];
        try { names = fs.readdirSync(dir); } catch { continue; }
        const unc = isUncPath(dir) || /^\/mnt\/[a-z]\//i.test(dir);
        for (const name of names) {
          const m = name.match(DB_UUID_FILE_RE);
          if (!m) continue;
          const dbPath = path.join(dir, name);
          const st = getDbSignature(dbPath);
          if (!st) continue;
          dirItems.push({ uuid: m[1], dbPath, st, unc });
        }
        dirDbListCache.set(dir, { at: realNowMs, items: dirItems });
      }
      for (const item of dirItems) {
        liveDbPaths.add(item.dbPath);
        if (item.st.mtimeMs < horizonCutoffMs) continue;
        discovered.push(item);
      }
    }

    discovered.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
    const effectiveBatch = discovered.some((d) => d.unc) ? Math.min(12, maxUncachedBatch) : maxUncachedBatch;

    let scanned = 0;
    let remainingUncached = 0;
    let dirty = false;

    for (const item of discovered) {
      const cur = ledger.get(item.dbPath);
      const isActiveOrWal = !item.st.sig.endsWith('|0:0') || nowMs - item.st.mtimeMs <= 86_400_000;
      if (cur && cur.sig === item.st.sig && (!force || !isActiveOrWal)) continue;
      if ((readBackoffUntil.get(item.dbPath) || 0) > nowMs) continue;
      if (scanned >= effectiveBatch) {
        remainingUncached += 1;
        continue;
      }
      scanned += 1;
      try {
        const buckets = extractDbHourlyBuckets(item.dbPath, item.st.mtimeMs, horizonCutoffSec);
        ledger.set(item.dbPath, {
          uuid: item.uuid,
          sig: item.st.sig,
          mtimeMs: item.st.mtimeMs,
          buckets
        });
        readBackoffUntil.delete(item.dbPath);
        dirty = true;
      } catch {
        readBackoffUntil.set(item.dbPath, nowMs + 60000);
      }
    }

    let ledgerDirty = dirty;
    for (const [fp, entry] of Array.from(ledger.entries())) {
      if ((dirs.length > 0 && !liveDbPaths.has(fp)) || (Number(entry?.mtimeMs) || 0) < horizonCutoffMs) {
        ledger.delete(fp);
        ledgerDirty = true;
      }
    }
    if (ledgerDirty) saveDiskLedger(ledger);

    // Compute exact window bounds & time-series slots
    const todayMidnight = new Date(nowMs);
    todayMidnight.setHours(0, 0, 0, 0);
    const currentHourFloorSec = Math.floor(nowMs / 3600000) * 3600;

    let startSec = 0;
    let granularity = 'day'; // 'hour' | 'day'
    const seriesSlots = [];
    const slotIndexByKey = new Map();

    if (win === 'today') {
      granularity = 'hour';
      startSec = Math.floor(todayMidnight.getTime() / 1000);
      for (let h = 0; h < 24; h++) {
        const slotHour = Math.floor((todayMidnight.getTime() + h * 3600000) / 3600000);
        const label = `${pad2(h)}:00`;
        slotIndexByKey.set(slotHour, seriesSlots.length);
        seriesSlots.push({ key: String(slotHour), label, totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, cacheSavedUsd: 0, calls: 0 });
      }
    } else if (win === '24h') {
      granularity = 'hour';
      const firstHour = Math.floor(currentHourFloorSec / 3600) - 23;
      startSec = firstHour * 3600;
      for (let i = 0; i < 24; i++) {
        const slotHour = firstHour + i;
        const d = new Date(slotHour * 3600000);
        const label = `${pad2(d.getHours())}:00`;
        slotIndexByKey.set(slotHour, seriesSlots.length);
        seriesSlots.push({ key: String(slotHour), label, totalTokens: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, cacheSavedUsd: 0, calls: 0 });
      }
    } else {
      granularity = 'day';
      const numDays = win === '7d' ? 7 : win === '14d' ? 14 : win === '30d' ? 30 : 182;
      const baseY = todayMidnight.getFullYear();
      const baseM = todayMidnight.getMonth();
      const baseD = todayMidnight.getDate();
      const startDayDate = new Date(baseY, baseM, baseD - (numDays - 1));
      startSec = Math.floor(startDayDate.getTime() / 1000);
      for (let i = 0; i < numDays; i++) {
        const dayMs = new Date(baseY, baseM, baseD - (numDays - 1) + i).getTime();
        const dateKey = formatLocalDateKey(dayMs);
        slotIndexByKey.set(dateKey, seriesSlots.length);
        seriesSlots.push({
          key: dateKey,
          date: dateKey,
          label: dateKey.slice(5).replace('-', '/'),
          totalTokens: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          cacheSavedUsd: 0,
          calls: 0,
          activeSessions: 0
        });
      }
    }

    let totalInput = 0;
    let totalCache = 0;
    let totalOutput = 0;
    let totalCostUsd = 0;
    let totalCacheSavedUsd = 0;
    let totalCalls = 0;
    let globalTpsWeightedSum = 0;
    let globalTpsCnt = 0;
    let globalTtftWeightedSum = 0;
    let globalTtftCnt = 0;
    let modelScopeTotalTokens = 0;
    let workspaceScopeTotalTokens = 0;

    const modelAgg = new Map();
    const workspaceAgg = new Map();
    const sessionAgg = new Map();
    const activeRootSessions = new Set();

    const resolveRootConversationId = (startUuid) => {
      let cur = startUuid;
      const seen = new Set([cur]);
      for (let depth = 0; depth < 8; depth++) {
        const meta = summaryByUuid.get(cur);
        const pid = meta?.parentId;
        if (!pid || !summaryByUuid.has(pid) || seen.has(pid)) break;
        seen.add(pid);
        cur = pid;
      }
      return cur;
    };

    for (const item of discovered) {
      const entry = ledger.get(item.dbPath);
      if (!entry || !Array.isArray(entry.buckets) || !entry.buckets.length) continue;

      const sumMeta = summaryByUuid.get(item.uuid);
      // Roll multi-depth subagent usage up to its root conversation for Session & Workspace rankings
      const rootUuid = resolveRootConversationId(item.uuid);
      const rootMeta = summaryByUuid.get(rootUuid) || sumMeta;
      const wsName = rootMeta?.workspaceName || '未关联工作区';
      const wsPath = rootMeta?.workspacePath || '';
      const wsKey = wsPath || wsName;
      const sessTitle = rootMeta?.title || `会话 ${rootUuid.slice(0, 8)}`;
      const touchedDaysForThisDb = new Set();
      const passWorkspace =
        !filterWorkspace ||
        wsKey === filterWorkspace ||
        wsName === filterWorkspace ||
        wsPath === filterWorkspace;

      const tomorrowMidnight = new Date(todayMidnight.getFullYear(), todayMidnight.getMonth(), todayMidnight.getDate() + 1);
      const endCutoffSec = Math.floor(tomorrowMidnight.getTime() / 1000);
      for (const b of entry.buckets) {
        const bucketSec = Number(b.h) * 3600;
        if (bucketSec < startSec || bucketSec >= endCutoffSec) continue;
        const inp = Number(b.i) || 0;
        const cac = Number(b.c) || 0;
        const out = Number(b.o) || 0;
        const tot = inp + cac + out;
        if (tot <= 0) continue;
        const mSlug = b.m || 'unknown';
        const passModel = !filterModel || mSlug === filterModel || mSlug === filterModelLower;
        if (!passModel && !passWorkspace) continue;

        const usd = b.u !== undefined && Number.isFinite(Number(b.u))
          ? Number(b.u)
          : estimateTokenCostUsd(mSlug, inp, cac, out, bucketSec);
        const savedUsd = b.saved !== undefined ? (Number(b.saved) || 0) : estimateCacheSavedUsd(mSlug, inp, cac, bucketSec);
        const calls = Number(b.n) || 1;

        // 1. Model leaderboard (filtered by filterWorkspace, keeping all models selectable)
        if (passWorkspace) {
          modelScopeTotalTokens += tot;
          let ma = modelAgg.get(mSlug);
          if (!ma) {
            ma = {
              modelSlug: mSlug,
              modelShort: formatCompactModelLabel(mSlug),
              totalTokens: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              costUsd: 0,
              cacheSavedUsd: 0,
              calls: 0,
              tpsSum: 0,
              tpsCnt: 0,
              ttftSum: 0,
              ttftCnt: 0
            };
            modelAgg.set(mSlug, ma);
          }
          ma.totalTokens += tot;
          ma.inputTokens += inp;
          ma.cacheReadTokens += cac;
          ma.outputTokens += out;
          ma.costUsd += usd;
          ma.cacheSavedUsd += savedUsd;
          ma.calls += calls;
          ma.tpsSum += Number(b.tpsSum) || 0;
          ma.tpsCnt += Number(b.tpsCnt) || 0;
          ma.ttftSum += Number(b.ttftSum) || 0;
          ma.ttftCnt += Number(b.ttftCnt) || 0;
        }

        // 2. Workspace leaderboard (filtered by filterModel, keeping all workspaces selectable)
        if (passModel) {
          workspaceScopeTotalTokens += tot;
          let wa = workspaceAgg.get(wsKey);
          if (!wa) {
            wa = {
              key: wsKey,
              workspaceName: wsName,
              workspacePath: wsPath,
              totalTokens: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              costUsd: 0,
              cacheSavedUsd: 0,
              calls: 0,
              tpsSum: 0,
              tpsCnt: 0,
              sessionsSet: new Set()
            };
            workspaceAgg.set(wsKey, wa);
          }
          wa.totalTokens += tot;
          wa.inputTokens += inp;
          wa.cacheReadTokens += cac;
          wa.outputTokens += out;
          wa.costUsd += usd;
          wa.cacheSavedUsd += savedUsd;
          wa.calls += calls;
          wa.tpsSum += Number(b.tpsSum) || 0;
          wa.tpsCnt += Number(b.tpsCnt) || 0;
          wa.sessionsSet.add(rootUuid);
        }

        // 3. Totals, Series / Heatmap & Session leaderboard (strictly filtered by both filterModel & filterWorkspace)
        if (passModel && passWorkspace) {
          totalInput += inp;
          totalCache += cac;
          totalOutput += out;
          totalCostUsd += usd;
          totalCacheSavedUsd += savedUsd;
          totalCalls += calls;
          globalTpsWeightedSum += Number(b.tpsSum) || 0;
          globalTpsCnt += Number(b.tpsCnt) || 0;
          globalTtftWeightedSum += Number(b.ttftSum) || 0;
          globalTtftCnt += Number(b.ttftCnt) || 0;
          activeRootSessions.add(rootUuid);

          if (granularity === 'hour') {
            const sIdx = slotIndexByKey.get(Number(b.h));
            if (sIdx !== undefined) {
              const slot = seriesSlots[sIdx];
              slot.totalTokens += tot;
              slot.inputTokens += inp;
              slot.cacheReadTokens += cac;
              slot.outputTokens += out;
              slot.costUsd = Number((slot.costUsd + usd).toFixed(4));
              slot.cacheSavedUsd = Number((slot.cacheSavedUsd + savedUsd).toFixed(4));
              slot.calls += calls;
            }
          } else {
            const dayKey = formatLocalDateKey(bucketSec * 1000);
            const sIdx = slotIndexByKey.get(dayKey);
            if (sIdx !== undefined) {
              const slot = seriesSlots[sIdx];
              slot.totalTokens += tot;
              slot.inputTokens += inp;
              slot.cacheReadTokens += cac;
              slot.outputTokens += out;
              slot.costUsd = Number((slot.costUsd + usd).toFixed(4));
              slot.cacheSavedUsd = Number((slot.cacheSavedUsd + savedUsd).toFixed(4));
              slot.calls += calls;
              if (!touchedDaysForThisDb.has(dayKey)) {
                touchedDaysForThisDb.add(dayKey);
                slot.activeSessions += 1;
              }
            }
          }

          let sa = sessionAgg.get(rootUuid);
          if (!sa) {
            sa = {
              cascadeId: rootUuid,
              shortId: rootUuid.slice(0, 8),
              title: sessTitle,
              workspaceName: wsName,
              lastEpochSec: bucketSec,
              totalTokens: 0,
              inputTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              costUsd: 0,
              cacheSavedUsd: 0,
              calls: 0,
              tpsSum: 0,
              tpsCnt: 0,
              ttftSum: 0,
              ttftCnt: 0
            };
            sessionAgg.set(rootUuid, sa);
          }
          if (bucketSec > sa.lastEpochSec) sa.lastEpochSec = bucketSec;
          sa.totalTokens += tot;
          sa.inputTokens += inp;
          sa.cacheReadTokens += cac;
          sa.outputTokens += out;
          sa.costUsd += usd;
          sa.cacheSavedUsd += savedUsd;
          sa.calls += calls;
          sa.tpsSum += Number(b.tpsSum) || 0;
          sa.tpsCnt += Number(b.tpsCnt) || 0;
          sa.ttftSum += Number(b.ttftSum) || 0;
          sa.ttftCnt += Number(b.ttftCnt) || 0;
        }
      }
    }

    const grandTotal = totalInput + totalCache + totalOutput;
    const totalPrompt = totalInput + totalCache;
    const cacheHitPct = totalPrompt > 0 ? Number(((totalCache / totalPrompt) * 100).toFixed(1)) : 0;
    const avgDecodeTps = globalTpsCnt > 0 ? Number((globalTpsWeightedSum / globalTpsCnt).toFixed(1)) : 0;
    const avgTtftSec = globalTtftCnt > 0 ? Number((globalTtftWeightedSum / globalTtftCnt).toFixed(2)) : 0;

    let peakSlot = null;
    for (const s of seriesSlots) {
      if (s.totalTokens > 0 && (!peakSlot || s.totalTokens > peakSlot.totalTokens)) {
        peakSlot = { label: s.label, totalTokens: s.totalTokens, costUsd: Number(s.costUsd.toFixed(2)), cacheSavedUsd: Number(s.cacheSavedUsd.toFixed(2)) };
      }
    }

    const byModel = Array.from(modelAgg.values())
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .map((m) => {
        const prompt = m.inputTokens + m.cacheReadTokens;
        return {
          modelSlug: m.modelSlug,
          modelShort: m.modelShort,
          sharePct: modelScopeTotalTokens > 0 ? Number(((m.totalTokens / modelScopeTotalTokens) * 100).toFixed(1)) : 0,
          totalTokens: m.totalTokens,
          inputTokens: m.inputTokens,
          cacheReadTokens: m.cacheReadTokens,
          outputTokens: m.outputTokens,
          costUsd: Number(m.costUsd.toFixed(3)),
          cacheSavedUsd: Number(m.cacheSavedUsd.toFixed(3)),
          cacheHitPct: prompt > 0 ? Number(((m.cacheReadTokens / prompt) * 100).toFixed(1)) : 0,
          avgTps: m.tpsCnt > 0 ? Number((m.tpsSum / m.tpsCnt).toFixed(1)) : 0,
          avgTtftSec: m.ttftCnt > 0 ? Number((m.ttftSum / m.ttftCnt).toFixed(2)) : 0,
          calls: m.calls
        };
      });

    const byWorkspace = Array.from(workspaceAgg.values())
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .map((w) => {
        const prompt = w.inputTokens + w.cacheReadTokens;
        return {
          key: w.key,
          workspaceName: w.workspaceName,
          workspacePath: w.workspacePath,
          sharePct: workspaceScopeTotalTokens > 0 ? Number(((w.totalTokens / workspaceScopeTotalTokens) * 100).toFixed(1)) : 0,
          totalTokens: w.totalTokens,
          costUsd: Number(w.costUsd.toFixed(3)),
          cacheSavedUsd: Number(w.cacheSavedUsd.toFixed(3)),
          cacheHitPct: prompt > 0 ? Number(((w.cacheReadTokens / prompt) * 100).toFixed(1)) : 0,
          avgTps: w.tpsCnt > 0 ? Number((w.tpsSum / w.tpsCnt).toFixed(1)) : 0,
          sessions: w.sessionsSet.size,
          calls: w.calls
        };
      });

    const bySession = Array.from(sessionAgg.values())
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, 30)
      .map((s) => {
        const prompt = s.inputTokens + s.cacheReadTokens;
        return {
          cascadeId: s.cascadeId,
          shortId: s.shortId,
          title: s.title,
          workspaceName: s.workspaceName,
          lastActiveIso: new Date(s.lastEpochSec * 1000).toISOString(),
          sharePct: grandTotal > 0 ? Number(((s.totalTokens / grandTotal) * 100).toFixed(1)) : 0,
          totalTokens: s.totalTokens,
          costUsd: Number(s.costUsd.toFixed(3)),
          cacheSavedUsd: Number(s.cacheSavedUsd.toFixed(3)),
          cacheHitPct: prompt > 0 ? Number(((s.cacheReadTokens / prompt) * 100).toFixed(1)) : 0,
          avgTps: s.tpsCnt > 0 ? Number((s.tpsSum / s.tpsCnt).toFixed(1)) : 0,
          avgTtftSec: s.ttftCnt > 0 ? Number((s.ttftSum / s.ttftCnt).toFixed(2)) : 0,
          calls: s.calls
        };
      });

    const rev = `${win}:${filterModel || ''}:${filterWorkspace || ''}:${grandTotal}:${totalCalls}:${remainingUncached}`;
    if (sinceRev && sinceRev === rev && !includeCodexQuota) {
      return { ok: true, unchanged: true, rev, window: win };
    }
    const codexQuota = includeCodexQuota ? readLocalCodexQuotaReadOnly({ homeDir, platform }) : undefined;

    return {
      ok: true,
      rev,
      window: win,
      granularity,
      partial: remainingUncached > 0,
      remainingUncached,
      activeFilters: {
        model: filterModel || '',
        workspace: filterWorkspace || ''
      },
      ...(codexQuota ? { codexQuota } : {}),
      totals: {
        totalTokens: grandTotal,
        inputTokens: totalInput,
        cacheReadTokens: totalCache,
        outputTokens: totalOutput,
        costUsd: Number(totalCostUsd.toFixed(2)),
        cacheSavedUsd: Number(totalCacheSavedUsd.toFixed(2)),
        cacheHitPct,
        avgDecodeTps,
        avgTtftSec,
        calls: totalCalls,
        activeSessions: activeRootSessions.size
      },
      peak: peakSlot,
      series: seriesSlots,
      byModel,
      byWorkspace,
      bySession
    };
  }

  return {
    getTelemetryLive,
    getTelemetryAnalytics
  };
}

/* ---------------- Optional Dedicated Background Worker Entrypoint ---------------- */
if (!isMainThread && parentPort && workerData && workerData.prismTelemetryWorker === true) {
  const workerEngine = createTelemetryEngine({
    homeDir: workerData.homeDir || os.homedir(),
    stateDir: workerData.stateDir || path.join(workerData.homeDir || os.homedir(), '.gemini', 'antigravity', 'prism-suite'),
    platform: workerData.platform || process.platform
  });
  parentPort.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const { id, method, payload } = msg;
    try {
      const result = method === 'getTelemetryAnalytics'
        ? workerEngine.getTelemetryAnalytics(payload || {})
        : workerEngine.getTelemetryLive(payload || {});
      parentPort.postMessage({ id, ok: true, result });
    } catch (err) {
      parentPort.postMessage({ id, ok: false, error: String(err?.message || err || 'worker_error') });
    }
  });
}
