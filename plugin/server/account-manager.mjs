/**
 * Primary / Backup Multi-Account Relay Manager for Anti-Claude Prism Suite (v0.5.0).
 *
 * Design guarantees:
 * - Default OFF (enabled: false). Requires explicit opt-in before capturing/switching credentials.
 * - Credentials NEVER touch accounts.json, switch.lock, or handoff-snapshot.json; only metadata & hashes live here.
 * - Cross-process exclusive switch.lock prevents concurrent switches.
 * - Pre-switch ownership verification prevents overwriting the wrong backup slot when user switches manually outside UI.
 * - Read-only verifyDataIntegrity() inspects workspace/brain health without ever writing SQLite or brain transcripts.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAccountVault, deriveAccountIdFromEmail, sanitizeAccountId } from './account-vault.mjs';
import { redactMemoryText } from './handoff-memory.mjs';
import { validateEnvVarName, validateHttpEndpointUrl } from './prism-profile.mjs';

const STALE_LOCK_MS = 120000;
const PENDING_SWITCH_TTL_MS = 5 * 60 * 1000;
const EXTERNAL_QUOTA_VAULT_KEY = 'external-quota-source';
const MAX_EXTERNAL_QUOTA_BYTES = 2 * 1024 * 1024;
const DEFAULT_EXTERNAL_QUOTA_TIMEOUT_MS = 8000;

function clampInt(val, min, max, fallback) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function defaultAutoSwitchPolicy() {
  return {
    enabled: false,
    enable5h: true,
    threshold5hPct: 5,
    enable7d: true,
    threshold7dPct: 5,
    countdownSeconds: 15,
    waitForIdle: true,
    autoResumeAfterRelaunch: true,
    resumePrompt: '继续',
    cooldownMinutes: 10,
    lastAutoSwitchAt: '',
    lastAutoSwitchFrom: '',
    lastAutoSwitchTo: ''
  };
}

function normalizeAutoSwitchPolicy(raw, prev = null) {
  const base = prev && typeof prev === 'object' ? { ...defaultAutoSwitchPolicy(), ...prev } : defaultAutoSwitchPolicy();
  if (!raw || typeof raw !== 'object') return base;
  const cleanPrompt = raw.resumePrompt !== undefined
    ? redactMemoryText(String(raw.resumePrompt || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120))
    : base.resumePrompt;
  const cleanIso = (v, fb) => {
    if (v === undefined) return fb;
    const s = String(v || '').trim();
    return s && Number.isFinite(Date.parse(s)) ? new Date(Date.parse(s)).toISOString() : '';
  };
  return {
    enabled: raw.enabled === undefined ? Boolean(base.enabled) : Boolean(raw.enabled),
    enable5h: raw.enable5h === undefined ? base.enable5h !== false : Boolean(raw.enable5h),
    threshold5hPct: raw.threshold5hPct === undefined ? clampInt(base.threshold5hPct, 0, 50, 5) : clampInt(raw.threshold5hPct, 0, 50, 5),
    enable7d: raw.enable7d === undefined ? base.enable7d !== false : Boolean(raw.enable7d),
    threshold7dPct: raw.threshold7dPct === undefined ? clampInt(base.threshold7dPct, 0, 50, 5) : clampInt(raw.threshold7dPct, 0, 50, 5),
    countdownSeconds: raw.countdownSeconds === undefined ? clampInt(base.countdownSeconds, 5, 60, 15) : clampInt(raw.countdownSeconds, 5, 60, 15),
    waitForIdle: raw.waitForIdle === undefined ? base.waitForIdle !== false : Boolean(raw.waitForIdle),
    autoResumeAfterRelaunch: raw.autoResumeAfterRelaunch === undefined ? base.autoResumeAfterRelaunch !== false : Boolean(raw.autoResumeAfterRelaunch),
    resumePrompt: cleanPrompt || '继续',
    cooldownMinutes: raw.cooldownMinutes === undefined ? clampInt(base.cooldownMinutes, 3, 60, 10) : clampInt(raw.cooldownMinutes, 3, 60, 10),
    lastAutoSwitchAt: cleanIso(raw.lastAutoSwitchAt, base.lastAutoSwitchAt || ''),
    lastAutoSwitchFrom: raw.lastAutoSwitchFrom === undefined ? String(base.lastAutoSwitchFrom || '') : String(raw.lastAutoSwitchFrom || '').slice(0, 64),
    lastAutoSwitchTo: raw.lastAutoSwitchTo === undefined ? String(base.lastAutoSwitchTo || '') : String(raw.lastAutoSwitchTo || '').slice(0, 64)
  };
}

function defaultExternalQuotaSource() {
  return {
    enabled: false,
    provider: 'agm',
    baseUrl: '',
    tokenEnv: '',
    hasVaultToken: false,
    autoSyncMinutes: 5,
    lastSyncAt: '',
    lastError: '',
    lastMatchedCount: 0,
    lastRemoteCount: 0
  };
}

function normalizeExternalQuotaSource(raw, prev = null) {
  const base = prev && typeof prev === 'object'
    ? { ...defaultExternalQuotaSource(), ...prev }
    : defaultExternalQuotaSource();
  if (!raw || typeof raw !== 'object') return base;
  const cleanIso = (v, fb) => {
    if (v === undefined) return fb;
    const s = String(v || '').trim();
    return s && Number.isFinite(Date.parse(s)) ? new Date(Date.parse(s)).toISOString() : '';
  };
  let baseUrl = base.baseUrl || '';
  if (raw.baseUrl !== undefined) {
    const trimmed = String(raw.baseUrl || '').trim();
    baseUrl = trimmed ? validateHttpEndpointUrl(trimmed).replace(/\/+$/, '') : '';
  }
  let tokenEnv = base.tokenEnv || '';
  if (raw.tokenEnv !== undefined) {
    const trimmed = String(raw.tokenEnv || '').trim();
    tokenEnv = trimmed ? validateEnvVarName(trimmed) : '';
  }
  return {
    enabled: raw.enabled === undefined ? Boolean(base.enabled) : Boolean(raw.enabled),
    provider: 'agm',
    baseUrl,
    tokenEnv,
    hasVaultToken: raw.hasVaultToken === undefined ? Boolean(base.hasVaultToken) : Boolean(raw.hasVaultToken),
    autoSyncMinutes: raw.autoSyncMinutes === undefined
      ? clampInt(base.autoSyncMinutes, 1, 60, 5)
      : clampInt(raw.autoSyncMinutes, 1, 60, 5),
    lastSyncAt: cleanIso(raw.lastSyncAt, base.lastSyncAt || ''),
    lastError: raw.lastError === undefined
      ? String(base.lastError || '').slice(0, 240)
      : redactMemoryText(String(raw.lastError || '').replace(/[\r\n]+/g, ' ').trim()).slice(0, 240),
    lastMatchedCount: raw.lastMatchedCount === undefined
      ? clampInt(base.lastMatchedCount, 0, 1000, 0)
      : clampInt(raw.lastMatchedCount, 0, 1000, 0),
    lastRemoteCount: raw.lastRemoteCount === undefined
      ? clampInt(base.lastRemoteCount, 0, 1000, 0)
      : clampInt(raw.lastRemoteCount, 0, 1000, 0)
  };
}

export function normalizeAgmAccountsEndpoint(rawBaseUrl) {
  const validated = validateHttpEndpointUrl(String(rawBaseUrl || '').trim());
  const parsed = new URL(validated);
  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (/\/api\/accounts$/i.test(pathname)) {
    // Already points directly to /api/accounts
  } else if (/\/api$/i.test(pathname)) {
    pathname = `${pathname}/accounts`;
  } else if (/\/v1$/i.test(pathname)) {
    pathname = `${pathname.slice(0, -3)}/api/accounts`;
  } else {
    pathname = `${pathname}/api/accounts`;
  }
  parsed.pathname = pathname.replace(/\/{2,}/g, '/');
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

function normalizeAgmTierName(rawTier) {
  const s = String(rawTier || '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  if (low === 'pro' || low === 'g1-pro-tier' || low === 'google_ai_pro') return 'Google AI Pro';
  if (low === 'ultra' || low === 'g1-ultra-tier' || low === 'google_ai_ultra') return 'Google AI Ultra';
  if (low === 'free' || low === 'starter' || low === 'standard-tier' || low === 'legacy-tier') {
    return 'Antigravity Starter Quota';
  }
  return s.slice(0, 48);
}

function classifyAgmModelFamily(name) {
  const low = String(name || '').trim().toLowerCase();
  if (!low) return '';
  if (/(gemini|gemma|imagen|veo|nano-banana|banana)/.test(low)) return 'gemini';
  if (/(claude|anthropic|sonnet|opus|haiku|mythos|fable|gpt|openai|codex|astra|sol|\bo3\b|\bo4\b)/.test(low)) {
    return 'claude';
  }
  return '';
}

function normalizeRemoteFlags(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const banned = Boolean(raw.banned);
  const disabled = Boolean(raw.disabled);
  const validationBlocked = Boolean(raw.validationBlocked ?? raw.validation_blocked);
  const isForbidden = Boolean(raw.isForbidden ?? raw.is_forbidden);
  if (!banned && !disabled && !validationBlocked && !isForbidden) return null;
  return { banned, disabled, validationBlocked, isForbidden };
}

function isRemoteAccountBlocked(account) {
  const flags = account && typeof account.remoteFlags === 'object' ? account.remoteFlags : null;
  if (!flags) return false;
  return Boolean(flags.banned || flags.isForbidden || flags.validationBlocked);
}

export function mapAgmAccountToQuota(remoteAcc, nowMs = Date.now()) {
  if (!remoteAcc || typeof remoteAcc !== 'object') return null;
  const email = String(remoteAcc.email || '').trim().toLowerCase();
  if (!email) return null;

  const q = remoteAcc.quota && typeof remoteAcc.quota === 'object' ? remoteAcc.quota : null;
  const remoteFlags = normalizeRemoteFlags({
    banned: remoteAcc.banned,
    disabled: remoteAcc.disabled,
    validationBlocked: remoteAcc.validation_blocked,
    isForbidden: q?.is_forbidden
  });

  if (!q) {
    return { email, quota: null, remoteFlags };
  }

  const families = {};
  const recordPool = (famKey, pctRaw, resetRaw, windowHint = '') => {
    if (!famKey) return;
    if (pctRaw === undefined || pctRaw === null || typeof pctRaw === 'boolean' || (typeof pctRaw === 'string' && pctRaw.trim() === '')) return;
    const pctNum = Number(pctRaw);
    if (!Number.isFinite(pctNum)) return;
    const rawPct = Math.max(0, Math.min(100, Math.round(pctNum * 10) / 10));
    const resetMs = typeof resetRaw === 'string' && resetRaw.trim() ? Date.parse(resetRaw.trim()) : NaN;
    const isExpired = Number.isFinite(resetMs) && resetMs <= nowMs;
    const pct = isExpired ? 100 : rawPct;
    const resetIso = Number.isFinite(resetMs) && !isExpired ? new Date(resetMs).toISOString() : '';
    const winLow = String(windowHint || '').trim().toLowerCase();
    let is7d = false;
    if (/(7d|week|weekly|168h)/.test(winLow)) {
      is7d = true;
    } else if (/(5h|short|session|hour)/.test(winLow)) {
      is7d = false;
    } else if (Number.isFinite(resetMs) && !isExpired) {
      is7d = (resetMs - nowMs) > 6 * 3600000;
    }

    const rec = families[famKey] || {};
    if (is7d) {
      if (rec.pct7d === undefined || pct < rec.pct7d) {
        rec.pct7d = pct;
        if (resetIso) rec.reset7dAt = resetIso;
      } else if (!rec.reset7dAt && resetIso) {
        rec.reset7dAt = resetIso;
      }
    } else {
      if (rec.pct5h === undefined || pct < rec.pct5h) {
        rec.pct5h = pct;
        if (resetIso) rec.reset5hAt = resetIso;
      } else if (!rec.reset5hAt && resetIso) {
        rec.reset5hAt = resetIso;
      }
    }
    families[famKey] = rec;
  };

  if (Array.isArray(q.quota_groups)) {
    for (const grp of q.quota_groups) {
      if (!grp || typeof grp !== 'object') continue;
      const famKey = classifyAgmModelFamily(grp.display_name || grp.name || '');
      if (!famKey || !Array.isArray(grp.buckets)) continue;
      for (const b of grp.buckets) {
        if (!b || typeof b !== 'object') continue;
        if (b.remaining_fraction === undefined || b.remaining_fraction === null || typeof b.remaining_fraction === 'boolean' || (typeof b.remaining_fraction === 'string' && b.remaining_fraction.trim() === '')) continue;
        const frac = Number(b.remaining_fraction);
        if (!Number.isFinite(frac)) continue;
        const pct = frac <= 1 ? frac * 100 : frac;
        recordPool(famKey, pct, b.reset_time || '', b.window || b.bucket_id || '');
      }
    }
  }

  if (Array.isArray(q.models)) {
    for (const m of q.models) {
      if (!m || typeof m !== 'object') continue;
      const famKey = classifyAgmModelFamily(m.name || m.model || '');
      if (!famKey) continue;
      const hasPct = m.percentage !== undefined && m.percentage !== null && typeof m.percentage !== 'boolean' && !(typeof m.percentage === 'string' && m.percentage.trim() === '');
      const hasFrac = m.remaining_fraction !== undefined && m.remaining_fraction !== null && typeof m.remaining_fraction !== 'boolean' && !(typeof m.remaining_fraction === 'string' && m.remaining_fraction.trim() === '');
      const rawPct = hasPct ? m.percentage : (hasFrac ? Number(m.remaining_fraction) * 100 : NaN);
      recordPool(famKey, rawPct, m.reset_time || '', m.window || '');
    }
  }

  let window5hPct = null;
  let reset5hAt = '';
  let window7dPct = null;
  let reset7dAt = '';
  for (const fam of Object.values(families)) {
    if (fam.pct5h !== undefined && (window5hPct === null || fam.pct5h < window5hPct)) {
      window5hPct = fam.pct5h;
      reset5hAt = fam.reset5hAt || reset5hAt;
    }
    if (fam.pct7d !== undefined && (window7dPct === null || fam.pct7d < window7dPct)) {
      window7dPct = fam.pct7d;
      reset7dAt = fam.reset7dAt || reset7dAt;
    }
  }

  let observedAt = new Date(nowMs).toISOString();
  const rawLastUpdated = Number(q.last_updated);
  if (Number.isFinite(rawLastUpdated) && rawLastUpdated > 0) {
    const tsMs = rawLastUpdated < 1e12 ? rawLastUpdated * 1000 : rawLastUpdated;
    if (Number.isFinite(tsMs) && tsMs > 946684800000) {
      observedAt = new Date(tsMs).toISOString();
    }
  }

  const tierName = normalizeAgmTierName(q.subscription_tier);
  const hasAnyQuota = window5hPct !== null || window7dPct !== null || Object.keys(families).length > 0 || Boolean(tierName);
  if (!hasAnyQuota) {
    return { email, quota: null, remoteFlags };
  }

  return {
    email,
    quota: {
      window5hPct,
      window7dPct,
      reset5hAt,
      reset7dAt,
      tierName,
      families: Object.keys(families).length ? families : undefined,
      source: 'agm-readonly',
      observedAt
    },
    remoteFlags
  };
}

function defaultAccountState(stateDir) {
  return {
    version: 1,
    enabled: false,
    countdownSeconds: 5,
    primaryHysteresisPct: 20,
    autoRelaunchAfterSwitch: true,
    autoSwitch: defaultAutoSwitchPolicy(),
    externalQuotaSource: defaultExternalQuotaSource(),
    activeAccountId: '',
    accounts: [],
    pendingSwitch: null,
    lastSnapshotAt: '',
    stateDir
  };
}

function writeJsonAtomic0600(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.prism-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  const text = `${JSON.stringify(obj, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, text, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

function isPidAliveLocal(pid) {
  const p = Number(pid);
  if (!Number.isInteger(p) || p <= 0) return false;
  try {
    process.kill(p, 0);
    return true;
  } catch (err) {
    return err && err.code !== 'ESRCH';
  }
}

function readGitSummaryReadOnly(cwd) {
  const cleanCwd = cwd ? path.resolve(cwd) : '';
  if (!cleanCwd || !fs.existsSync(cleanCwd)) {
    return { isRepo: false, branch: '', head: '', dirtyCount: 0 };
  }
  const baseGitArgs = [
    '-C',
    cleanCwd,
    '--no-optional-locks',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null'
  ];
  const runGit = (args) =>
    execFileSync('git', [...baseGitArgs, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      windowsHide: true
    }).trim();
  try {
    const inside = runGit(['rev-parse', '--is-inside-work-tree']);
    if (inside !== 'true') return { isRepo: false, branch: '', head: '', dirtyCount: 0 };
    const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']) || 'HEAD';
    const head = runGit(['rev-parse', '--short', 'HEAD']) || '';
    const porcelain = runGit(['status', '--porcelain']);
    const dirtyCount = porcelain ? porcelain.split(/\r?\n/).filter(Boolean).length : 0;
    return { isRepo: true, branch, head, dirtyCount };
  } catch {
    return { isRepo: false, branch: '', head: '', dirtyCount: 0 };
  }
}

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function parseDurationToFutureIso(durationText, nowMs = Date.now()) {
  const s = String(durationText || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? new Date(t).toISOString() : '';
  }
  let totalMs = 0;
  const dayM = s.match(/(\d+(?:\.\d+)?)\s*(?:d|day|days|天)/i);
  const hourM = s.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours|小时|时)/i);
  const minM = s.match(/(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes|分钟|分)/i);
  if (dayM) totalMs += Number(dayM[1]) * 86400000;
  if (hourM) totalMs += Number(hourM[1]) * 3600000;
  if (minM) totalMs += Number(minM[1]) * 60000;
  if (totalMs > 0 && Number.isFinite(totalMs)) {
    return new Date(nowMs + totalMs).toISOString();
  }
  return '';
}

export function parseQuotaText(rawText, nowMs = Date.now()) {
  const txt = String(rawText || '').trim();
  if (!txt) return {};
  const out = {};
  const extractRem = (re) => {
    const m = txt.match(re);
    if (!m) return null;
    const v = Number(m[1]);
    if (!Number.isFinite(v)) return null;
    const isUsed = /已用|used/i.test(m[0]);
    return Math.max(0, Math.min(100, Math.round((isUsed ? 100 - v : v) * 10) / 10));
  };
  const p5 = extractRem(/(?:5\s*(?:小时|h)|short)\s*[:：\-]?\s*[^\d%]{0,18}(\d{1,3}(?:\.\d+)?)\s*%\s*(?:已用|used|剩余|left)?/i);
  const p7 = extractRem(/(?:每周|周限额|周额度|weekly|7\s*d)\s*[:：\-]?\s*[^\d%]{0,18}(\d{1,3}(?:\.\d+)?)\s*%\s*(?:已用|used|剩余|left)?/i);
  if (p5 !== null) out.window5hPct = p5;
  if (p7 !== null) out.window7dPct = p7;

  const r5M = txt.match(/(?:5\s*(?:小时|h)[^;\n]{0,40}?)(\d+\s*(?:h|小时)(?:\s*\d+\s*(?:m|分))?|\d+\s*(?:m|分钟?)|\d{4}-\d{2}-\d{2}T[\d:.+-Z]+)/i);
  const r7M = txt.match(/(?:(?:每周|周限额|weekly|7\s*d)[^;\n]{0,40}?)(\d+\s*(?:d|天)(?:\s*\d+\s*(?:h|小时))?|\d+\s*(?:h|小时)|\d{4}-\d{2}-\d{2}T[\d:.+-Z]+)/i);
  if (r5M) {
    const iso = parseDurationToFutureIso(r5M[1], nowMs);
    if (iso) out.reset5hAt = iso;
  }
  if (r7M) {
    const iso = parseDurationToFutureIso(r7M[1], nowMs);
    if (iso) out.reset7dAt = iso;
  }
  return out;
}

function toFinitePctOrNull(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string' && v.trim() === '') return null;
  if (typeof v === 'boolean') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function normalizeFamilyQuotaMap(families) {
  if (!families || typeof families !== 'object') return null;
  const out = {};
  for (const key of ['gemini', 'claude', 'gpt', 'other']) {
    const item = families[key];
    if (!item || typeof item !== 'object') continue;
    const targetKey = key === 'gpt' ? 'claude' : key;
    const prev = out[targetKey] || {};
    const rec = { ...prev };
    const p5 = toFinitePctOrNull(item.pct5h);
    if (p5 !== null) {
      if (rec.pct5h === undefined || p5 < rec.pct5h) {
        rec.pct5h = p5;
        if (typeof item.reset5hAt === 'string' && Number.isFinite(Date.parse(item.reset5hAt))) {
          rec.reset5hAt = new Date(Date.parse(item.reset5hAt)).toISOString();
        }
      }
    }
    if (!rec.reset5hAt && typeof item.reset5hAt === 'string' && Number.isFinite(Date.parse(item.reset5hAt))) {
      rec.reset5hAt = new Date(Date.parse(item.reset5hAt)).toISOString();
    }
    const p7 = toFinitePctOrNull(item.pct7d);
    if (p7 !== null) {
      if (rec.pct7d === undefined || p7 < rec.pct7d) {
        rec.pct7d = p7;
        if (typeof item.reset7dAt === 'string' && Number.isFinite(Date.parse(item.reset7dAt))) {
          rec.reset7dAt = new Date(Date.parse(item.reset7dAt)).toISOString();
        }
      }
    }
    if (!rec.reset7dAt && typeof item.reset7dAt === 'string' && Number.isFinite(Date.parse(item.reset7dAt))) {
      rec.reset7dAt = new Date(Date.parse(item.reset7dAt)).toISOString();
    }
    if (Object.keys(rec).length) out[targetKey] = rec;
  }
  return Object.keys(out).length ? out : null;
}

function classifyQuotaWindow(quota = {}, nowMs = Date.now()) {
  const parsed = quota.rawText ? parseQuotaText(quota.rawText, nowMs) : {};
  const merged = { ...parsed, ...quota };
  const normalizePct = (v) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
  };
  const normalizeIso = (v, fallbackHours) => {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      return new Date(nowMs + v * 3600000).toISOString();
    }
    if (typeof v === 'string' && v.trim()) {
      const t = Date.parse(v.trim());
      if (Number.isFinite(t)) return new Date(t).toISOString();
      const rel = parseDurationToFutureIso(v, nowMs);
      if (rel) return rel;
    }
    if (fallbackHours && Number.isFinite(Number(fallbackHours)) && Number(fallbackHours) > 0) {
      return new Date(nowMs + Number(fallbackHours) * 3600000).toISOString();
    }
    return '';
  };

  const out = {
    window5hPct: normalizePct(merged.window5hPct),
    window7dPct: normalizePct(merged.window7dPct),
    reset5hAt: normalizeIso(merged.reset5hAt, merged.reset5hInHours),
    reset7dAt: normalizeIso(merged.reset7dAt, merged.reset7dInHours),
    resetsAt: merged.resetsAt ? String(merged.resetsAt).slice(0, 64) : '',
    modelFamily: merged.modelFamily ? String(merged.modelFamily).slice(0, 48).toLowerCase() : '',
    tierName: merged.tierName ? String(merged.tierName).trim().slice(0, 48) : '',
    families: normalizeFamilyQuotaMap(merged.families),
    source: merged.source ? String(merged.source).slice(0, 32) : '',
    observedAt: normalizeIso(merged.observedAt, 0) || new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString()
  };

  if (out.resetsAt && merged.pct !== undefined && merged.pct !== null) {
    const resetMs = Date.parse(out.resetsAt);
    const pct = normalizePct(merged.pct);
    if (Number.isFinite(resetMs) && pct !== null) {
      const diffHours = (resetMs - nowMs) / 3600000;
      if (diffHours > 6) {
        out.window7dPct = pct;
        if (!out.reset7dAt) out.reset7dAt = new Date(resetMs).toISOString();
      } else {
        out.window5hPct = pct;
        if (!out.reset5hAt) out.reset5hAt = new Date(resetMs).toISOString();
      }
    }
  }
  return out;
}

export function computeEffectiveQuota(lastQuota, nowMs = Date.now()) {
  if (!lastQuota || typeof lastQuota !== 'object') return null;
  const updatedMs = Date.parse(lastQuota.updatedAt || '');
  const r5Ms = Date.parse(lastQuota.reset5hAt || '');
  const r7Ms = Date.parse(lastQuota.reset7dAt || '');

  const rawTop5 = toFinitePctOrNull(lastQuota.window5hPct);
  const rawTop7 = toFinitePctOrNull(lastQuota.window7dPct);

  const reset5hPassed = Number.isFinite(r5Ms)
    ? nowMs >= r5Ms
    : (Number.isFinite(updatedMs) && rawTop5 !== null && nowMs - updatedMs >= FIVE_HOURS_MS);
  const reset7dPassed = Number.isFinite(r7Ms)
    ? nowMs >= r7Ms
    : (Number.isFinite(updatedMs) && rawTop7 !== null && nowMs - updatedMs >= SEVEN_DAYS_MS);

  const effective5hPct = reset5hPassed ? 100 : rawTop5;
  const effective7dPct = reset7dPassed ? 100 : rawTop7;

  let effectiveFamilies = null;
  if (lastQuota.families && typeof lastQuota.families === 'object') {
    effectiveFamilies = {};
    for (const [famKey, fam] of Object.entries(lastQuota.families)) {
      if (!fam || typeof fam !== 'object') continue;
      const fR5Ms = Date.parse(fam.reset5hAt || '');
      const fR7Ms = Date.parse(fam.reset7dAt || '');
      const fam5Passed = Number.isFinite(fR5Ms)
        ? nowMs >= fR5Ms
        : (reset5hPassed && !fam.reset5hAt);
      const fam7Passed = Number.isFinite(fR7Ms)
        ? nowMs >= fR7Ms
        : (reset7dPassed && !fam.reset7dAt);
      const nextFam = { ...fam };
      const base5 = toFinitePctOrNull(fam.rawPct5h !== undefined ? fam.rawPct5h : fam.pct5h);
      if (base5 !== null) {
        nextFam.rawPct5h = base5;
        nextFam.pct5h = fam5Passed ? 100 : base5;
        nextFam.reset5hPassed = Boolean(fam5Passed);
      } else {
        delete nextFam.pct5h;
        delete nextFam.rawPct5h;
        delete nextFam.reset5hPassed;
      }
      const base7 = toFinitePctOrNull(fam.rawPct7d !== undefined ? fam.rawPct7d : fam.pct7d);
      if (base7 !== null) {
        nextFam.rawPct7d = base7;
        nextFam.pct7d = fam7Passed ? 100 : base7;
        nextFam.reset7dPassed = Boolean(fam7Passed);
      } else {
        delete nextFam.pct7d;
        delete nextFam.rawPct7d;
        delete nextFam.reset7dPassed;
      }
      if (!nextFam.reset5hAt && lastQuota.reset5hAt) nextFam.reset5hAt = lastQuota.reset5hAt;
      if (!nextFam.reset7dAt && lastQuota.reset7dAt) nextFam.reset7dAt = lastQuota.reset7dAt;
      if (nextFam.pct5h !== undefined || nextFam.pct7d !== undefined) {
        effectiveFamilies[famKey] = nextFam;
      }
    }
    if (!Object.keys(effectiveFamilies).length) effectiveFamilies = null;
  }

  return {
    ...lastQuota,
    families: effectiveFamilies,
    effective5hPct,
    effective7dPct,
    reset5hPassed,
    reset7dPassed
  };
}

function normalizeModelList(arr) {
  if (!Array.isArray(arr)) return [];
  const clean = [];
  const seen = new Set();
  for (const raw of arr) {
    const s = String(raw || '').trim().toLowerCase().slice(0, 48);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    clean.push(s);
  }
  return clean.slice(0, 12);
}

function accountSupportsModel(account, activeModel) {
  const model = String(activeModel || '').trim().toLowerCase();
  if (!model) return true;
  const list = Array.isArray(account.modelsSupported) ? account.modelsSupported : [];
  if (list.length === 0) return true;
  return list.some((m) => model.includes(m) || m.includes(model));
}

function resolveAntigravityLocalStorageDirs({ localStorageDir = '', platform = process.platform, homeDir = os.homedir() } = {}) {
  const dirs = [];
  const pushUnique = (p) => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };
  if (localStorageDir) {
    pushUnique(localStorageDir);
    return dirs;
  }
  if (platform === 'win32') {
    const appData = process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    pushUnique(path.join(appData, 'Antigravity', 'Local Storage', 'leveldb'));
    return dirs;
  }
  if (platform === 'darwin') {
    pushUnique(path.join(homeDir, 'Library', 'Application Support', 'Antigravity', 'Local Storage', 'leveldb'));
    return dirs;
  }
  // Linux / WSL2: check Windows host AppData first when running in WSL, then native Linux config
  const winUsersRoot = '/mnt/c/Users';
  if (fs.existsSync(winUsersRoot)) {
    const preferredUsers = [];
    if (process.env.PRISM_WIN_USER) preferredUsers.push(process.env.PRISM_WIN_USER);
    try {
      const curUser = os.userInfo().username;
      if (curUser) preferredUsers.push(curUser);
    } catch {}
    preferredUsers.push('Administrator');
    const skip = new Set(['Public', 'Default', 'Default User', 'All Users']);
    for (const u of preferredUsers) {
      if (!u || skip.has(u)) continue;
      pushUnique(path.join(winUsersRoot, u, 'AppData', 'Roaming', 'Antigravity', 'Local Storage', 'leveldb'));
    }
    try {
      for (const ent of fs.readdirSync(winUsersRoot, { withFileTypes: true })) {
        if (!ent.isDirectory() || skip.has(ent.name) || ent.name.startsWith('.')) continue;
        pushUnique(path.join(winUsersRoot, ent.name, 'AppData', 'Roaming', 'Antigravity', 'Local Storage', 'leveldb'));
      }
    } catch {}
  }
  pushUnique(path.join(homeDir, '.config', 'Antigravity', 'Local Storage', 'leveldb'));
  return dirs;
}

function extractBalancedJsonObjectsAfterMarker(str, marker, maxObjChars = 16384) {
  const results = [];
  let pos = 0;
  while (pos < str.length) {
    const hit = str.indexOf(marker, pos);
    if (hit === -1) break;
    pos = hit + marker.length;
    const searchLimit = Math.min(str.length, pos + 96);
    const jStart = str.indexOf('{', pos);
    if (jStart === -1 || jStart > searchLimit) continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    const endLimit = Math.min(str.length, jStart + maxObjChars);
    for (let i = jStart; i < endLimit; i++) {
      const c = str[i];
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end > jStart) {
      try {
        results.push(JSON.parse(str.slice(jStart, end)));
      } catch {}
      pos = end;
    }
  }
  return results;
}

function parseAntiClaudeQuotaSnapshotObject(obj) {
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.groups) || obj.groups.length === 0) return null;
  const ts = Number(obj.ts);
  const validTs = Number.isFinite(ts) && ts > 1_000_000_000_000 ? ts : Date.now();
  const rawKey = String(obj.accountKey || '').trim();
  const keyFirst = rawKey.split('|')[0].trim().toLowerCase();
  const email = keyFirst.includes('@') && keyFirst.length <= 254 ? keyFirst : '';
  const tierName = String(obj.tierName || '').trim().slice(0, 48);

  let min5h = null;
  let min7d = null;
  let reset5hAt = '';
  let reset7dAt = '';
  const families = {};

  const evalNowMs = Math.max(validTs, Date.now());
  for (const g of obj.groups) {
    if (!g || !Array.isArray(g.buckets)) continue;
    const gName = String(g.displayName || '').toLowerCase();
    const famKey = /gemini/i.test(gName) ? 'gemini' : (/claude|gpt/i.test(gName) ? 'claude' : 'other');
    let g5 = null;
    let g7 = null;
    let g5Reset = '';
    let g7Reset = '';
    for (const b of g.buckets) {
      if (!b || typeof b !== 'object') continue;
      if (b.remainingFraction === undefined || b.remainingFraction === null || typeof b.remainingFraction === 'boolean' || (typeof b.remainingFraction === 'string' && b.remainingFraction.trim() === '')) continue;
      const frac = Number(b.remainingFraction);
      if (!Number.isFinite(frac)) continue;
      const rawPct = Math.max(0, Math.min(100, Math.round(frac * 1000) / 10));
      const win = `${b.window || ''} ${b.displayName || ''} ${b.description || ''}`.toLowerCase();
      const secRaw = b.resetTime && b.resetTime.seconds !== undefined ? Number(b.resetTime.seconds) : NaN;
      const resetMs = Number.isFinite(secRaw) && secRaw > 1_000_000_000 ? secRaw * 1000 : NaN;
      const isExpired = Number.isFinite(resetMs) && resetMs <= evalNowMs;
      const pct = isExpired ? 100 : rawPct;
      const rstIso = Number.isFinite(resetMs) && !isExpired ? new Date(resetMs).toISOString() : '';
      if (/5\s*h|5\s*hour|5\s*小时/i.test(win)) {
        if (g5 === null || pct < g5) {
          g5 = pct;
          g5Reset = rstIso;
        } else if (!g5Reset && rstIso) {
          g5Reset = rstIso;
        }
        if (min5h === null || pct < min5h) {
          min5h = pct;
          reset5hAt = rstIso;
        } else if (!reset5hAt && rstIso) {
          reset5hAt = rstIso;
        }
      } else if (/week|7\s*d|周/i.test(win)) {
        if (g7 === null || pct < g7) {
          g7 = pct;
          g7Reset = rstIso;
        } else if (!g7Reset && rstIso) {
          g7Reset = rstIso;
        }
        if (min7d === null || pct < min7d) {
          min7d = pct;
          reset7dAt = rstIso;
        } else if (!reset7dAt && rstIso) {
          reset7dAt = rstIso;
        }
      }
    }
    if (g5 !== null || g7 !== null) {
      const prev = families[famKey] || {};
      const nextFam = { ...prev };
      if (g5 !== null && (prev.pct5h === undefined || g5 < prev.pct5h)) {
        nextFam.pct5h = g5;
        if (g5Reset) nextFam.reset5hAt = g5Reset;
      } else if (!nextFam.reset5hAt && g5Reset) {
        nextFam.reset5hAt = g5Reset;
      }
      if (g7 !== null && (prev.pct7d === undefined || g7 < prev.pct7d)) {
        nextFam.pct7d = g7;
        if (g7Reset) nextFam.reset7dAt = g7Reset;
      } else if (!nextFam.reset7dAt && g7Reset) {
        nextFam.reset7dAt = g7Reset;
      }
      families[famKey] = nextFam;
    }
  }

  if (min5h === null && min7d === null && Object.keys(families).length === 0) return null;
  return {
    email,
    ts: validTs,
    tierName,
    window5hPct: min5h,
    window7dPct: min7d,
    reset5hAt,
    reset7dAt,
    families: Object.keys(families).length ? families : null,
    observedAt: new Date(validTs).toISOString()
  };
}

export function getSubscriptionTierRank(tierName) {
  const hay = String(tierName || '').trim().toLowerCase();
  if (!hay) return 0;
  if (/\bultra\b|g1-ultra/i.test(hay)) return 5;
  if (/\b(enterprise|team|business)\b/i.test(hay)) return 4;
  if (/\bpro\b|g1-pro/i.test(hay)) return 3;
  if (/\b(plus|advanced)\b/i.test(hay)) return 2;
  if (/\b(starter|free)\b|free-tier/i.test(hay)) return 1;
  return 2;
}

export function hasPaidQuotaSignals(quotaData) {
  if (!quotaData || typeof quotaData !== 'object') return false;
  const fams = quotaData.families && typeof quotaData.families === 'object' ? quotaData.families : null;
  if (fams) {
    const cl = fams.claude;
    if (cl && (typeof cl.pct5h === 'number' || typeof cl.pct7d === 'number')) return true;
    const gm = fams.gemini;
    if (gm && typeof gm.pct5h === 'number' && typeof gm.pct7d === 'number') return true;
  }
  const has5h = typeof quotaData.window5hPct === 'number' && Number.isFinite(quotaData.window5hPct);
  const has7d = typeof quotaData.window7dPct === 'number' && Number.isFinite(quotaData.window7dPct);
  return has5h && has7d;
}

export function isLowTierStarterAccount(quotaData) {
  if (!quotaData || typeof quotaData !== 'object') return false;
  const rank = getSubscriptionTierRank(quotaData.tierName || '');
  if (rank !== 1) return false;
  return !hasPaidQuotaSignals(quotaData);
}

export function mergeSubscriptionTierName(incomingTier, prevTier, quotaData = null) {
  const inc = String(incomingTier || '').trim().slice(0, 48);
  const prev = String(prevTier || '').trim().slice(0, 48);
  if (!inc) return prev;
  if (!prev) return inc;
  const inRank = getSubscriptionTierRank(inc);
  const prevRank = getSubscriptionTierRank(prev);
  // Protect paid accounts (Pro/Ultra/Team) from transient cold-start "Antigravity Starter Quota" placeholders
  // whenever paid quota windows (Claude/GPT family or dual 5h+7d windows) are present.
  if (prevRank >= 2 && inRank === 1 && hasPaidQuotaSignals(quotaData)) {
    return prev;
  }
  return inc;
}

export function readLocalAntigravityQuotaCache(options = {}) {
  const candidateDirs = resolveAntigravityLocalStorageDirs(options);
  const byEmail = new Map();
  const bestPaidTierByEmail = new Map();
  const tierHintsByEmail = new Map();
  let latest = null;
  let matchedDir = '';
  const MAX_SCAN_BYTES = 16 * 1024 * 1024;
  const MARKER = 'ag_claude_ux_quota_cache_v1';
  const ACCOUNT_KEY_RE = /"accountKey"\s*:\s*"([^"|\r\n]{3,254})\|([^"|\r\n]{1,64})\|([^"|\r\n]{2,48})"/g;

  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir)) continue;
    let files = [];
    try {
      files = fs.readdirSync(dir)
        .filter((f) => /\.(log|ldb)$/i.test(f))
        .map((f) => {
          const full = path.join(dir, f);
          try {
            const st = fs.statSync(full);
            return { name: f, full, size: st.size, mtimeMs: st.mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((x) => x && x.size > 0 && x.size <= MAX_SCAN_BYTES)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch {
      continue;
    }
    if (!files.length) continue;
    matchedDir = dir;

    for (const file of files) {
      let buf;
      try {
        buf = fs.readFileSync(file.full);
      } catch {
        continue;
      }
      const latin1 = buf.toString('latin1');
      if (latin1.includes('"accountKey"')) {
        ACCOUNT_KEY_RE.lastIndex = 0;
        let km;
        while ((km = ACCOUNT_KEY_RE.exec(latin1)) !== null) {
          const em = String(km[1] || '').trim().toLowerCase();
          const tid = String(km[2] || '').trim();
          const tname = String(km[3] || '').trim();
          if (!em.includes('@') || /[\x00-\x1f\x7f-\xff]/.test(tname) || /[\x00-\x1f\x7f-\xff]/.test(em)) continue;
          const rank = getSubscriptionTierRank(`${tname} ${tid}`);
          if (rank >= 2) {
            const prevHint = tierHintsByEmail.get(em);
            if (!prevHint || rank > prevHint.rank) {
              tierHintsByEmail.set(em, { tierName: tname, rank, mtimeMs: file.mtimeMs });
            }
          }
        }
      }
      const candidates = [];
      if (buf.includes(Buffer.from(MARKER, 'latin1'))) {
        candidates.push(...extractBalancedJsonObjectsAfterMarker(latin1, MARKER));
      }
      if (!candidates.length && buf.includes(Buffer.from(MARKER, 'utf16le'))) {
        candidates.push(...extractBalancedJsonObjectsAfterMarker(buf.toString('utf16le'), MARKER));
      }
      for (const rawObj of candidates) {
        const parsed = parseAntiClaudeQuotaSnapshotObject(rawObj);
        if (!parsed) continue;
        if (!latest || parsed.ts > latest.ts) latest = parsed;
        if (parsed.email) {
          const rank = getSubscriptionTierRank(parsed.tierName);
          if (rank >= 2) {
            const prevBest = bestPaidTierByEmail.get(parsed.email);
            if (!prevBest || parsed.ts > prevBest.ts || (parsed.ts === prevBest.ts && rank > prevBest.rank)) {
              bestPaidTierByEmail.set(parsed.email, { tierName: parsed.tierName, rank, ts: parsed.ts });
            }
          }
          const prev = byEmail.get(parsed.email);
          if (!prev || parsed.ts > prev.ts) {
            byEmail.set(parsed.email, parsed);
          }
        }
      }
    }
    if (byEmail.size > 0 || tierHintsByEmail.size > 0 || latest) break;
  }

  for (const [email, snap] of byEmail.entries()) {
    const paidRec = bestPaidTierByEmail.get(email) || tierHintsByEmail.get(email);
    if (paidRec && getSubscriptionTierRank(snap.tierName) <= 1 && hasPaidQuotaSignals(snap)) {
      byEmail.set(email, { ...snap, tierName: paidRec.tierName });
    }
  }
  if (latest && latest.email && byEmail.has(latest.email)) {
    const healed = byEmail.get(latest.email);
    if (healed.ts === latest.ts && healed.tierName !== latest.tierName) {
      latest = { ...latest, tierName: healed.tierName };
    }
  }

  return { dir: matchedDir, byEmail, tierHintsByEmail, latest };
}

const PRISM_UI_ENUM_VALIDATORS = Object.freeze({
  lightPalette: new Set(['default', 'crystal', 'alabaster', 'sage']),
  darkPalette: new Set(['default', 'obsidian', 'basalt', 'marine']),
  performanceMode: new Set(['power-save', 'balanced', 'vivid']),
  mascotCountMode: new Set(['fixed', 'agents']),
  mascotStyle: new Set(['trio', 'zoo', 'cyber', 'crab', 'cat', 'penguin', 'fox', 'shiba', 'robot', 'owlet', 'axolotl', 'bunny', 'frog', 'chick', 'slime']),
  mascotVibe: new Set(['calm', 'lively']),
  thoughtMode: new Set(['off', 'bilingual', 'immersive']),
  composerBorderFx: new Set(['off', 'smart', 'beam', 'static']),
  outlineRailMode: new Set(['smart', 'right', 'off']),
  outlinePreviewStyle: new Set(['detailed', 'compact']),
  tokenUnit: new Set(['wan', 'kmb']),
  borderBeamMode: new Set(['always', 'busy']),
  borderBeamPalette: new Set(['theme', 'gemini', 'aurora', 'prism', 'neon', 'quota']),
  quotaRingPeriod: new Set(['auto', 'weekly', '5h']),
  thinkingOrbMode: new Set(['both', 'replace']),
  bubbleTintPreset: new Set(['accent', 'sky', 'emerald', 'amber', 'violet']),
  sidebarSessions: new Set(['default', '10', 'all']),
  i18nExtraMode: new Set(['off', 'zh-CN', 'zh-TW', 'en']),
  telemetryCapsuleMode: new Set(['topbar', 'both', 'composer', 'off']),
  telCurrency: new Set(['USD', 'CNY']),
  telCapsuleSlots: new Set(['all', 'compact', 'minimal'])
});

const PRISM_UI_BOOL_KEYS = new Set([
  'outline', 'usageExtra', 'inkStream', 'mascot', 'mascotRoam',
  'borderBeam', 'quotaRing', 'thinkingOrb', 'bubbleTint', 'compactLayout',
  'unreadBadge', 'keepOverviewOpen', 'alwaysOutlineRail', 'switchReturnHelper',
  'switchAutoReturn', 'autoDismissOnboarding', 'quotaHandoffAlert',
  'imageContextMenu', 'cleanCopy', 'sshPaste', 'inlineEditHelper', 'sessionFork', 'composerFileDrop', 'longPasteToTxt', 'wslExplorerRevealFix',
  'showWorkbenchBtn', 'fastWindowRestore', 'ignoreReducedMotion',
  'opticalFacets', 'semanticAfterglow', 'compactQuotaPill', 'composerIntentSuggest',
  'promptEnhancer'
]);

const PRISM_UI_FONT_KEYS = Object.freeze(['chatFontFamily', 'codeFontFamily']);
const UNSAFE_FONT_FAMILY_RE = /[\x00-\x1f\x7f;{}<>\\]|\/\*|url\s*\(|expression\s*\(|@import/i;
const hasBalancedFontQuotes = (s) => ((s.match(/"/g) || []).length % 2 === 0) && ((s.match(/'/g) || []).length % 2 === 0);

export function sanitizePrismUiPrefs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.prefs && typeof raw.prefs === 'object' && !Array.isArray(raw.prefs))
    ? raw.prefs
    : raw;
  const out = {};
  let recognized = 0;
  for (const [k, allowed] of Object.entries(PRISM_UI_ENUM_VALIDATORS)) {
    if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
    const v = src[k];
    if (typeof v === 'string' && allowed.has(v)) {
      out[k] = v;
      recognized++;
    }
  }
  for (const k of PRISM_UI_BOOL_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
    if (typeof src[k] === 'boolean') {
      out[k] = src[k];
      recognized++;
    }
  }
  if (Object.prototype.hasOwnProperty.call(src, 'mascotMinCount') && Number.isFinite(Number(src.mascotMinCount))) {
    out.mascotMinCount = clampInt(src.mascotMinCount, 1, 3, 1);
    recognized++;
  }
  if (Object.prototype.hasOwnProperty.call(src, 'mascotSize') && Number.isFinite(Number(src.mascotSize))) {
    const stepped = Math.round(Number(src.mascotSize) / 2) * 2;
    out.mascotSize = Math.max(16, Math.min(36, stepped));
    recognized++;
  }
  if (Object.prototype.hasOwnProperty.call(src, 'bubbleTintStrength') && Number.isFinite(Number(src.bubbleTintStrength))) {
    out.bubbleTintStrength = clampInt(src.bubbleTintStrength, 10, 100, 22);
    recognized++;
  }
  if (Object.prototype.hasOwnProperty.call(src, 'longPasteThreshold') && Number.isFinite(Number(src.longPasteThreshold))) {
    out.longPasteThreshold = clampInt(src.longPasteThreshold, 500, 100000, 2000);
    recognized++;
  }
  for (const fk of PRISM_UI_FONT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(src, fk)) continue;
    const v = src[fk];
    if (typeof v !== 'string') continue;
    const trimmedFont = v.trim();
    if (trimmedFont.length > 160 || UNSAFE_FONT_FAMILY_RE.test(trimmedFont) || !hasBalancedFontQuotes(trimmedFont)) continue;
    out[fk] = trimmedFont;
    recognized++;
  }
  if (recognized === 0) return null;
  const MIN_USER_TS = 1_700_000_000_000;
  const updatedAtRaw = typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
    ? Date.parse(raw.updatedAt.trim())
    : (typeof src.updatedAt === 'string' && src.updatedAt.trim() ? Date.parse(src.updatedAt.trim()) : NaN);
  const rawTs = src._ts !== undefined && src._ts !== null
    ? Number(src._ts)
    : (raw._ts !== undefined && raw._ts !== null ? Number(raw._ts) : updatedAtRaw);
  const tsOriginCandidate = src._tsOrigin ?? raw._tsOrigin;
  const isExplicit = tsOriginCandidate !== 'legacy' && Number.isFinite(rawTs) && rawTs >= MIN_USER_TS;
  out._ts = isExplicit ? Math.round(rawTs) : 0;
  out._tsOrigin = isExplicit ? 'explicit' : 'legacy';
  const legacyMtime = src._legacyMtime ?? raw._legacyMtime;
  if (!isExplicit && Number.isFinite(Number(legacyMtime)) && Number(legacyMtime) > 0) {
    out._legacyMtime = Math.round(Number(legacyMtime));
  }
  return out;
}

function readLevelDbWindow(filePath) {
  const MiB = 1024 * 1024;
  const MAX_FULL_BYTES = 16 * MiB;
  const TAIL_WINDOW_BYTES = 8 * MiB;
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return null;
    const start = stat.size > MAX_FULL_BYTES ? stat.size - TAIL_WINDOW_BYTES : 0;
    const len = stat.size - start;
    const buf = Buffer.allocUnsafe(len);
    let used = 0;
    while (used < len) {
      const n = fs.readSync(fd, buf, used, len - used, start + used);
      if (!n) break;
      used += n;
    }
    return { buf: buf.subarray(0, used), mtimeMs: stat.mtimeMs };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

export function readLocalPrismPrefsFromLevelDb(options = {}) {
  const candidateDirs = resolveAntigravityLocalStorageDirs(options);
  const MARKER = 'ag_prism_suite_prefs_v1';
  const MARKER_LATIN1 = Buffer.from(MARKER, 'latin1');
  const MARKER_UTF16_PROBE = Buffer.from('a\x00g\x00_\x00p\x00r\x00i\x00s\x00m\x00', 'latin1');
  let best = null;
  let seq = 0;
  let matchedDir = '';

  const beatsCandidate = (cand, cur) => {
    if (!cur) return true;
    if (cand.hasExplicitTs !== cur.hasExplicitTs) return cand.hasExplicitTs;
    if (cand.hasExplicitTs) {
      if (cand.prefs._ts !== cur.prefs._ts) return cand.prefs._ts > cur.prefs._ts;
      return cand.seq > cur.seq;
    }
    if (cand.mtimeMs !== cur.mtimeMs) return cand.mtimeMs > cur.mtimeMs;
    return cand.seq > cur.seq;
  };

  for (const dir of new Set(candidateDirs)) {
    if (!fs.existsSync(dir)) continue;
    let files = [];
    try {
      files = fs.readdirSync(dir)
        .filter((f) => /\.(log|ldb)$/i.test(f))
        .map((f) => {
          const full = path.join(dir, f);
          try {
            const st = fs.statSync(full);
            return st.isFile() && st.size > 0 ? { name: f, full, mtimeMs: Math.round(st.mtimeMs) } : null;
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name));
    } catch {
      continue;
    }

    for (const file of files) {
      let win;
      try {
        win = readLevelDbWindow(file.full);
      } catch {
        continue;
      }
      if (!win || !win.buf.length) continue;

      const { buf } = win;
      const mtimeMs = Math.round(win.mtimeMs || file.mtimeMs || 1);
      const rawObjs = [];
      if (buf.includes(MARKER_LATIN1)) {
        rawObjs.push(...extractBalancedJsonObjectsAfterMarker(buf.toString('latin1'), MARKER, 8192));
      }
      // LevelDB variable-length headers allow UTF-16LE payloads to start at either even (0) or odd (1) byte offset
      if (buf.includes(MARKER_UTF16_PROBE)) {
        for (const offset of [0, 1]) {
          const pairs = Math.floor((buf.length - offset) / 2);
          if (pairs > 0) {
            rawObjs.push(...extractBalancedJsonObjectsAfterMarker(buf.toString('utf16le', offset, offset + pairs * 2), MARKER, 8192));
          }
        }
      }

      for (const obj of rawObjs) {
        const clean = sanitizePrismUiPrefs(obj);
        if (!clean) continue;
        seq++;
        const hasExplicitTs = clean._tsOrigin === 'explicit' && clean._ts > 0;
        const prefsOut = hasExplicitTs
          ? { ...clean }
          : { ...clean, _ts: 0, _tsOrigin: 'legacy', _legacyMtime: mtimeMs };
        const cand = {
          prefs: prefsOut,
          hasExplicitTs,
          mtimeMs,
          seq,
          file: file.name,
          dir
        };
        if (beatsCandidate(cand, best)) {
          best = cand;
          matchedDir = dir;
        }
      }
    }
  }

  return best
    ? { found: true, dir: matchedDir, file: best.file, hasExplicitTs: best.hasExplicitTs, mtimeMs: best.mtimeMs, prefs: best.prefs }
    : { found: false, dir: matchedDir, file: '', hasExplicitTs: false, mtimeMs: 0, prefs: null };
}

function resolveAntiClaudeExtensionDirs({ homeDir = os.homedir(), platform = process.platform, extraExtensionDirs = [] } = {}) {
  const dirs = [];
  const pushUnique = (p) => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };
  if (Array.isArray(extraExtensionDirs)) {
    for (const d of extraExtensionDirs) pushUnique(d);
  }
  pushUnique(path.join(homeDir, '.gemini', 'antigravity', 'anti-claude', 'user', 'extensions'));
  if (platform !== 'win32' && platform !== 'darwin' && fs.existsSync('/mnt/c/Users')) {
    const skip = new Set(['Public', 'Default', 'Default User', 'All Users']);
    const preferred = [process.env.PRISM_WIN_USER, 'Administrator'].filter(Boolean);
    try {
      const u = os.userInfo().username;
      if (u) preferred.unshift(u);
    } catch {}
    for (const u of preferred) {
      if (!skip.has(u)) pushUnique(path.join('/mnt/c/Users', u, '.gemini', 'antigravity', 'anti-claude', 'user', 'extensions'));
    }
    try {
      for (const ent of fs.readdirSync('/mnt/c/Users', { withFileTypes: true })) {
        if (!ent.isDirectory() || skip.has(ent.name) || ent.name.startsWith('.')) continue;
        pushUnique(path.join('/mnt/c/Users', ent.name, '.gemini', 'antigravity', 'anti-claude', 'user', 'extensions'));
      }
    } catch {}
  }
  return dirs;
}

function buildPrismPrefsSeedJs(cleanPrefs) {
  return [
    '/* Auto-generated by Anti-Claude Prism Suite — cross-port UI preferences seed (zero credentials) */',
    '(() => {',
    `  const seed = ${JSON.stringify(cleanPrefs)};`,
    '  window.__agPrismDiskPrefs = seed;',
    "  if (window.__agPrismBus && typeof window.__agPrismBus.hydrateDiskPrefs === 'function') {",
    '    try { window.__agPrismBus.hydrateDiskPrefs(seed); } catch {}',
    '  }',
    '})();',
    ''
  ].join('\n');
}

export function evaluateQuotaPoolHealth(eff, activeModel = '') {
  if (!eff || typeof eff !== 'object') {
    return {
      minPct: null,
      avgPct: null,
      min5hPct: null,
      avg5hPct: null,
      min7dPct: null,
      avg7dPct: null,
      hasKnown: false
    };
  }
  const model = String(activeModel || '').trim().toLowerCase();
  const targetFam = /claude|sonnet|opus|haiku|mythos|fable|gpt|o3|o4|astra|sol/.test(model)
    ? 'claude'
    : (/gemini/.test(model) ? 'gemini' : '');
  const vals = [];
  const vals5h = [];
  const vals7d = [];
  const push5h = (v) => {
    const n = toFinitePctOrNull(v);
    if (n !== null) {
      vals.push(n);
      vals5h.push(n);
    }
  };
  const push7d = (v) => {
    const n = toFinitePctOrNull(v);
    if (n !== null) {
      vals.push(n);
      vals7d.push(n);
    }
  };

  const fams = eff.families && typeof eff.families === 'object' ? eff.families : null;
  if (targetFam) {
    if (fams && fams[targetFam]) {
      push5h(fams[targetFam].pct5h);
      push7d(fams[targetFam].pct7d);
    }
  } else if (fams && (fams.gemini || fams.claude || fams.other)) {
    for (const fk of ['gemini', 'claude', 'other']) {
      if (!fams[fk]) continue;
      push5h(fams[fk].pct5h);
      push7d(fams[fk].pct7d);
    }
  }
  if (!vals.length) {
    push5h(eff.effective5hPct);
    push7d(eff.effective7dPct);
  }
  if (!vals.length) {
    return {
      minPct: null,
      avgPct: null,
      min5hPct: null,
      avg5hPct: null,
      min7dPct: null,
      avg7dPct: null,
      hasKnown: false
    };
  }
  const minPct = Math.min(...vals);
  const avgPct = vals.reduce((acc, x) => acc + x, 0) / vals.length;
  const min5hPct = vals5h.length ? Math.min(...vals5h) : null;
  const avg5hPct = vals5h.length ? vals5h.reduce((acc, x) => acc + x, 0) / vals5h.length : null;
  const min7dPct = vals7d.length ? Math.min(...vals7d) : null;
  const avg7dPct = vals7d.length ? vals7d.reduce((acc, x) => acc + x, 0) / vals7d.length : null;
  return { minPct, avgPct, min5hPct, avg5hPct, min7dPct, avg7dPct, hasKnown: true };
}

export function createAccountManager(options = {}) {
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const stateDir = path.resolve(options.stateDir || path.join(homeDir, '.gemini', 'antigravity', 'prism-suite'));
  const brainDir = path.resolve(options.brainDir || path.join(homeDir, '.gemini', 'antigravity', 'brain'));
  const localStorageDir = options.localStorageDir ? path.resolve(options.localStorageDir) : '';
  const disableLocalQuotaScan = Boolean(options.disableLocalQuotaScan);
  const accountsFile = path.join(stateDir, 'accounts.json');
  const lockFile = path.join(stateDir, 'switch.lock');
  const snapshotFile = path.join(stateDir, 'handoff-snapshot.json');
  const uiPrefsFile = path.join(stateDir, 'ui-prefs.json');
  const extraExtensionDirs = Array.isArray(options.extensionDirs) ? options.extensionDirs : [];

  const curPlatform = String(options.platform || process.platform);
  const curWslDistro = options.wslDistro !== undefined
    ? String(options.wslDistro || '')
    : (curPlatform === 'linux' ? String(process.env.WSL_DISTRO_NAME || '') : '');
  const vault = options.vault || createAccountVault({
    platform: options.platform,
    isWsl: options.isWsl,
    wslDistro: options.wslDistro,
    homeDir,
    runCmd: options.runCmd
  });
  const handoffMemory = options.handoffMemory || null;
  const externalQuotaFetch = typeof options.externalQuotaFetch === 'function'
    ? options.externalQuotaFetch
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const externalQuotaSecretStore = options.externalQuotaSecretStore || (
    typeof vault.asProviderSecretStore === 'function' ? vault.asProviderSecretStore() : null
  );
  let externalQuotaConfigGen = 0;

  function externalQuotaSourceIdentity(extCfg) {
    const c = extCfg && typeof extCfg === 'object' ? extCfg : {};
    return `${c.enabled ? 1 : 0}|${String(c.baseUrl || '')}|${String(c.tokenEnv || '')}|${c.hasVaultToken ? 1 : 0}`;
  }

  async function readBoundedResponseText(resp, maxBytes) {
    const declaredLen = Number(resp?.headers?.get?.('content-length') || 0);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      try { await resp?.body?.cancel?.(); } catch {}
      throw new Error('AGM 响应体积超过 2MB 安全上限');
    }
    if (resp?.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            try { await reader.cancel(); } catch {}
            throw new Error('AGM 响应体积超过 2MB 安全上限');
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      }
      return Buffer.concat(chunks, totalBytes).toString('utf8');
    }
    const rawText = await resp.text();
    if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
      throw new Error('AGM 响应体积超过 2MB 安全上限');
    }
    return rawText;
  }
  const serverPid = Number(options.serverPid) || process.pid;
  const serverBootMs = Number.isFinite(Number(options.serverBootMs))
    ? Number(options.serverBootMs)
    : Math.round(Date.now() - Math.max(0, process.uptime()) * 1000);
  let lastAccountsMtimeMs = -1;
  let lastLoadFailedSig = '';
  let localQuotaCacheSig = '';
  let localQuotaCacheResult = null;

  function readLocalQuotaCached(force = false) {
    if (disableLocalQuotaScan) return { dir: '', byEmail: new Map(), latest: null };
    try {
      const dirs = resolveAntigravityLocalStorageDirs({ localStorageDir, platform: options.platform || process.platform, homeDir });
      const activeDir = dirs.find((d) => fs.existsSync(d)) || '';
      if (!activeDir) return { dir: '', byEmail: new Map(), latest: null };
      const sigParts = [];
      for (const name of fs.readdirSync(activeDir)) {
        if (!/\.(log|ldb)$/i.test(name)) continue;
        try {
          const st = fs.statSync(path.join(activeDir, name));
          sigParts.push(`${name}:${st.size}:${Math.round(st.mtimeMs)}`);
        } catch {}
      }
      const sig = `${activeDir}|${sigParts.sort().join(',')}`;
      if (!force && localQuotaCacheResult && sig === localQuotaCacheSig) {
        return localQuotaCacheResult;
      }
      const res = readLocalAntigravityQuotaCache({ localStorageDir: activeDir, platform: options.platform || process.platform, homeDir });
      localQuotaCacheSig = sig;
      localQuotaCacheResult = res;
      return res;
    } catch {
      return { dir: '', byEmail: new Map(), latest: null };
    }
  }

  function hydrateAccountsFromLocalQuotaCache(state, { force = false } = {}) {
    if (!state || !Array.isArray(state.accounts) || state.accounts.length === 0) return false;
    const scanned = readLocalQuotaCached(force);
    const hasByEmail = Boolean(scanned && scanned.byEmail && scanned.byEmail.size > 0);
    const hasHints = Boolean(scanned && scanned.tierHintsByEmail && scanned.tierHintsByEmail.size > 0);
    if (!hasByEmail && !hasHints) return false;
    let dirty = false;
    for (let i = 0; i < state.accounts.length; i++) {
      const acc = state.accounts[i];
      const em = String(acc.email || '').trim().toLowerCase();
      if (!em) continue;
      const snap = hasByEmail ? scanned.byEmail.get(em) : null;
      const prev = acc.lastQuota || null;
      if (!snap) {
        const hint = hasHints ? scanned.tierHintsByEmail.get(em) : null;
        if (
          hint &&
          prev &&
          getSubscriptionTierRank(prev.tierName || '') <= 1 &&
          hint.rank >= 2 &&
          hasPaidQuotaSignals(prev)
        ) {
          state.accounts[i] = { ...acc, lastQuota: { ...prev, tierName: hint.tierName } };
          dirty = true;
        }
        continue;
      }
      const prevObservedMs = prev ? Date.parse(prev.observedAt || prev.updatedAt || '') : 0;
      const resolvedTier = mergeSubscriptionTierName(snap.tierName, prev?.tierName || '', {
        ...snap,
        families: snap.families || prev?.families || null
      });
      const tierUpgradeAvailable =
        getSubscriptionTierRank(resolvedTier) > getSubscriptionTierRank(prev?.tierName || '') &&
        resolvedTier !== (prev?.tierName || '');
      const shouldApply = !prev || !Number.isFinite(prevObservedMs) || snap.ts > prevObservedMs + 500 || tierUpgradeAvailable;
      if (!shouldApply) continue;
      if (tierUpgradeAvailable && prev && Number.isFinite(prevObservedMs) && snap.ts <= prevObservedMs + 500) {
        state.accounts[i] = { ...acc, lastQuota: { ...prev, tierName: resolvedTier } };
        dirty = true;
        continue;
      }
      const nextQuota = classifyQuotaWindow({
        window5hPct: snap.window5hPct,
        window7dPct: snap.window7dPct,
        reset5hAt: snap.reset5hAt,
        reset7dAt: snap.reset7dAt,
        tierName: resolvedTier,
        families: snap.families || prev?.families || null,
        observedAt: snap.observedAt,
        source: 'anti-claude-cache'
      }, snap.ts);
      state.accounts[i] = { ...acc, lastQuota: nextQuota };
      dirty = true;
    }
    if (dirty) {
      try { saveState(state); } catch {}
    }
    return dirty;
  }

  function syncPrismPrefsSeed({ writeExtensionSeed = false, allowBareExtensionDir = false } = {}) {
    let saved = null;
    if (fs.existsSync(uiPrefsFile)) {
      try {
        const parsed = sanitizePrismUiPrefs(JSON.parse(fs.readFileSync(uiPrefsFile, 'utf8').replace(/^\uFEFF/, '')));
        if (parsed) {
          const explicit = parsed._tsOrigin === 'explicit' && parsed._ts > 0;
          const mtimeMs = Number.isFinite(parsed._legacyMtime)
            ? parsed._legacyMtime
            : Math.round(fs.statSync(uiPrefsFile).mtimeMs || 1);
          saved = { prefs: parsed, hasExplicitTs: explicit, mtimeMs };
        }
      } catch {}
    }
    const scanned = disableLocalQuotaScan
      ? { found: false, hasExplicitTs: false, mtimeMs: 0, prefs: null }
      : readLocalPrismPrefsFromLevelDb({ localStorageDir, platform: options.platform || process.platform, homeDir });

    let best = saved;
    if (scanned.found && scanned.prefs) {
      if (!best) {
        best = { prefs: scanned.prefs, hasExplicitTs: scanned.hasExplicitTs, mtimeMs: scanned.mtimeMs };
      } else {
        const sameExplicitTs = best.hasExplicitTs && scanned.hasExplicitTs && scanned.prefs._ts === best.prefs._ts;
        const scanWins = !sameExplicitTs && (
          (scanned.hasExplicitTs && !best.hasExplicitTs) ||
          (scanned.hasExplicitTs && best.hasExplicitTs && scanned.prefs._ts > best.prefs._ts) ||
          (!scanned.hasExplicitTs && !best.hasExplicitTs && scanned.mtimeMs > best.mtimeMs)
        );
        if (scanWins) {
          best = { prefs: scanned.prefs, hasExplicitTs: scanned.hasExplicitTs, mtimeMs: scanned.mtimeMs };
        }
      }
    }
    if (!best) {
      return { ok: true, found: false, prefs: null, writtenSeedFiles: [] };
    }

    const diskPayload = { ...best.prefs, _tsOrigin: best.hasExplicitTs ? 'explicit' : 'legacy' };
    if (best.hasExplicitTs) {
      delete diskPayload._legacyMtime;
    } else {
      diskPayload._ts = 0;
      diskPayload._legacyMtime = best.mtimeMs;
    }

    if (!saved || JSON.stringify(saved.prefs) !== JSON.stringify(diskPayload)) {
      try { writeJsonAtomic0600(uiPrefsFile, diskPayload); } catch {}
    }

    const seedPayload = { ...diskPayload };
    delete seedPayload._legacyMtime;

    const writtenSeedFiles = [];
    if (writeExtensionSeed) {
      const jsText = buildPrismPrefsSeedJs(seedPayload);
      const extDirs = resolveAntiClaudeExtensionDirs({
        homeDir,
        platform: options.platform || process.platform,
        extraExtensionDirs
      });
      for (const extDir of new Set(extDirs)) {
        try {
          if (!fs.existsSync(extDir)) continue;
          // Only drop seed next to an installed Prism Suite unless explicitly requested in tests
          if (!allowBareExtensionDir && !fs.statSync(path.join(extDir, 'prism-suite.js'), { throwIfNoEntry: false })?.isFile()) continue;
          const seedPath = path.join(extDir, 'prism-suite-00-prefs.js');
          if (fs.existsSync(seedPath) && fs.readFileSync(seedPath, 'utf8') === jsText) {
            writtenSeedFiles.push(seedPath);
            continue;
          }
          const tmpSeed = path.join(extDir, `.prism-prefs-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
          try {
            fs.writeFileSync(tmpSeed, jsText, { encoding: 'utf8', flag: 'wx' });
            fs.renameSync(tmpSeed, seedPath);
          } catch {
            try { fs.rmSync(tmpSeed, { force: true }); } catch {}
            fs.writeFileSync(seedPath, jsText, 'utf8');
          }
          writtenSeedFiles.push(seedPath);
        } catch {}
      }
    }

    return { ok: true, found: true, prefs: seedPayload, uiPrefsFile, writtenSeedFiles };
  }

  function loadState() {
    const base = defaultAccountState(stateDir);
    if (!fs.existsSync(accountsFile)) {
      lastLoadFailedSig = '';
      return base;
    }
    try {
      const st = fs.statSync(accountsFile);
      const mtimeMs = Math.round(Number(st.mtimeMs) || 0);
      if (lastAccountsMtimeMs !== -1 && mtimeMs !== lastAccountsMtimeMs && typeof vault.invalidateCache === 'function') {
        vault.invalidateCache();
      }
      lastAccountsMtimeMs = mtimeMs;
      const parsed = JSON.parse(fs.readFileSync(accountsFile, 'utf8').replace(/^\uFEFF/, ''));
      if (!parsed || typeof parsed !== 'object') {
        lastLoadFailedSig = `${Math.round(Number(st.mtimeMs) || 0)}:${Number(st.size) || 0}`;
        return base;
      }
      lastLoadFailedSig = '';
      let safeExternalQuotaSource = defaultExternalQuotaSource();
      try {
        safeExternalQuotaSource = normalizeExternalQuotaSource(parsed.externalQuotaSource);
      } catch (extErr) {
        safeExternalQuotaSource = {
          ...defaultExternalQuotaSource(),
          lastError: `外部额度源配置异常已自动停用: ${String(extErr?.message || extErr).slice(0, 160)}`
        };
      }
      const merged = {
        ...base,
        enabled: Boolean(parsed.enabled),
        countdownSeconds: clampInt(parsed.countdownSeconds, 3, 15, 5),
        primaryHysteresisPct: clampInt(parsed.primaryHysteresisPct, 5, 50, 20),
        autoRelaunchAfterSwitch: parsed.autoRelaunchAfterSwitch === undefined ? true : Boolean(parsed.autoRelaunchAfterSwitch),
        autoSwitch: normalizeAutoSwitchPolicy(parsed.autoSwitch),
        externalQuotaSource: safeExternalQuotaSource,
        activeAccountId: typeof parsed.activeAccountId === 'string' ? parsed.activeAccountId : '',
        accounts: Array.isArray(parsed.accounts) ? parsed.accounts.filter((a) => a && typeof a.id === 'string') : [],
        pendingSwitch: parsed.pendingSwitch && typeof parsed.pendingSwitch === 'object' ? parsed.pendingSwitch : null,
        lastSnapshotAt: typeof parsed.lastSnapshotAt === 'string' ? parsed.lastSnapshotAt : ''
      };
      if (merged.pendingSwitch && merged.pendingSwitch.expiresAt && Date.now() > Number(merged.pendingSwitch.expiresAt)) {
        merged.pendingSwitch = null;
      }
      return merged;
    } catch {
      try {
        const stFail = fs.statSync(accountsFile);
        lastLoadFailedSig = `${Math.round(Number(stFail.mtimeMs) || 0)}:${Number(stFail.size) || 0}`;
      } catch {
        lastLoadFailedSig = 'unreadable';
      }
      return base;
    }
  }

  function saveState(nextState) {
    if (lastLoadFailedSig && fs.existsSync(accountsFile)) {
      let curSig = 'unreadable';
      try {
        const stCur = fs.statSync(accountsFile);
        curSig = `${Math.round(Number(stCur.mtimeMs) || 0)}:${Number(stCur.size) || 0}`;
      } catch {}
      if (curSig === lastLoadFailedSig || lastLoadFailedSig === 'unreadable') {
        throw Object.assign(
          new Error('读取现有 accounts.json 失败，已中止写入以防清空已有账号记录；请先修复或备份该文件'),
          { code: 'STATE_READ_FAILED_WRITE_BLOCKED' }
        );
      }
    }
    const clean = {
      version: 1,
      enabled: Boolean(nextState.enabled),
      countdownSeconds: clampInt(nextState.countdownSeconds, 3, 15, 5),
      primaryHysteresisPct: clampInt(nextState.primaryHysteresisPct, 5, 50, 20),
      autoRelaunchAfterSwitch: nextState.autoRelaunchAfterSwitch === undefined ? true : Boolean(nextState.autoRelaunchAfterSwitch),
      autoSwitch: normalizeAutoSwitchPolicy(nextState.autoSwitch),
      externalQuotaSource: normalizeExternalQuotaSource(nextState.externalQuotaSource),
      activeAccountId: String(nextState.activeAccountId || ''),
      accounts: Array.isArray(nextState.accounts) ? nextState.accounts : [],
      pendingSwitch: nextState.pendingSwitch || null,
      lastSnapshotAt: String(nextState.lastSnapshotAt || '')
    };
    writeJsonAtomic0600(accountsFile, clean);
    try {
      lastAccountsMtimeMs = Math.round(Number(fs.statSync(accountsFile).mtimeMs) || 0);
    } catch {}
    return { ...clean, stateDir };
  }

  function acquireSwitchLock(targetId) {
    fs.mkdirSync(stateDir, { recursive: true });
    const lockToken = crypto.randomBytes(16).toString('hex');
    const payload = JSON.stringify({
      pid: process.pid,
      hostname: os.hostname(),
      platform: curPlatform,
      wslDistro: curWslDistro,
      createdAt: Date.now(),
      targetId: String(targetId || ''),
      lockToken
    });
    const releaseLock = () => {
      try {
        if (!fs.existsSync(lockFile)) return;
        const cur = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (cur && cur.lockToken === lockToken) {
          fs.rmSync(lockFile, { force: true });
        }
      } catch {}
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.writeFileSync(lockFile, payload, { flag: 'wx', mode: 0o600 });
        return releaseLock;
      } catch (err) {
        if (!err || err.code !== 'EEXIST') throw err;
        let stale = false;
        let staleToken = '';
        try {
          const rawLock = fs.readFileSync(lockFile, 'utf8');
          const existing = JSON.parse(rawLock);
          staleToken = typeof existing?.lockToken === 'string' ? existing.lockToken : '';
          const age = Date.now() - Number(existing.createdAt || 0);
          const sameHost = !existing.hostname || existing.hostname === os.hostname();
          const samePidNamespace =
            sameHost &&
            existing.platform === curPlatform &&
            String(existing.wslDistro || '') === curWslDistro;
          if (age > STALE_LOCK_MS || (samePidNamespace && !isPidAliveLocal(existing.pid))) {
            stale = true;
          }
        } catch {
          try {
            const st = fs.statSync(lockFile);
            if (Date.now() - Number(st.mtimeMs || 0) > 2500) stale = true;
          } catch {}
        }
        if (stale && attempt < 2) {
          const staleTmp = `${lockFile}.stale-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
          let claimedStale = false;
          try {
            fs.renameSync(lockFile, staleTmp);
            claimedStale = true;
          } catch {
            claimedStale = false;
          }
          if (claimedStale) {
            let displacedFresh = false;
            try {
              const movedObj = JSON.parse(fs.readFileSync(staleTmp, 'utf8'));
              if (staleToken && movedObj?.lockToken && movedObj.lockToken !== staleToken) {
                displacedFresh = true;
                try { fs.linkSync(staleTmp, lockFile); } catch {}
              }
            } catch {}
            try { fs.rmSync(staleTmp, { force: true }); } catch {}
            if (displacedFresh) {
              throw Object.assign(new Error('已有切换事务正在进行中，请稍后再试'), { code: 'SWITCH_IN_PROGRESS' });
            }
          }
          continue;
        }
        throw Object.assign(new Error('已有切换事务正在进行中，请稍后再试'), { code: 'SWITCH_IN_PROGRESS' });
      }
    }
    throw Object.assign(new Error('无法获取切换互斥锁'), { code: 'SWITCH_IN_PROGRESS' });
  }

  function loadLastSnapshot() {
    if (!fs.existsSync(snapshotFile)) return null;
    try {
      return JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
    } catch {
      return null;
    }
  }

  function pickRecommendedTarget({ currentId = '', reason = 'manual', activeModel = '', quotaSnapshot = null, state: providedState = null } = {}) {
    const state = providedState || loadState();
    const accounts = state.accounts || [];
    const curId = currentId || state.activeAccountId || '';
    const primary = accounts.find((a) => a.role === 'primary') || null;
    const hysteresis = clampInt(state.primaryHysteresisPct, 5, 50, 20);

    let crossFamilyHint = '';
    if (reason === '5h_low' || (quotaSnapshot && Number(quotaSnapshot.window5hPct) <= 10)) {
      const fam = String(quotaSnapshot?.modelFamily || '').toLowerCase();
      const alt = fam.includes('claude') ? 'Gemini 4 系列' : fam.includes('gemini') ? 'Claude 系列' : '另一独立模型家族';
      crossFamilyHint = `当前触发 5h 窗口预警（≤ 10%）：若不急于切号，可先直接切到「${alt}」继续；若需保留当前模型，请选择下方备用账号。`;
    }

    let primaryRecovery = null;
    if (primary && curId && primary.id !== curId && !isRemoteAccountBlocked(primary) && primary.vaultHasBackup !== false) {
      const eff = computeEffectiveQuota(primary.lastQuota);
      const health = evaluateQuotaPoolHealth(eff, activeModel);
      const p7 = toFinitePctOrNull(eff?.effective7dPct);
      const p5 = toFinitePctOrNull(eff?.effective5hPct);
      const topOk = (p7 === null || p7 >= hysteresis) && (p5 === null || p5 >= hysteresis);
      const poolOk = !health.hasKnown || health.minPct >= hysteresis;
      if (topOk && poolOk) {
        primaryRecovery = {
          accountId: primary.id,
          email: primary.email,
          alias: primary.alias || '主账号',
          reason: eff?.reset7dPassed || eff?.reset5hPassed
            ? `主账号各模型池额度预计已重置恢复（≥ ${hysteresis}%），可择机切回主号继续使用`
            : `主账号各模型池额度充沛（≥ ${hysteresis}% 滞回阈值），可择机切回主号继续使用`
        };
      }
    }

    const candidates = accounts
      .filter((a) => a.id !== curId && !isRemoteAccountBlocked(a) && a.vaultHasBackup !== false)
      .map((a) => {
        const compatible = accountSupportsModel(a, activeModel);
        const eff = computeEffectiveQuota(a.lastQuota);
        const health = evaluateQuotaPoolHealth(eff, activeModel);
        const minPct = health.minPct;
        const avgPct = health.avgPct;
        const has5h = health.min5hPct !== null;
        const has7d = health.min7dPct !== null;
        // Pro/Ultra accounts rotate primarily on immediate 5h availability (70% weight),
        // while still valuing healthy 7d runway (30% weight) and respecting bottleneck guards.
        const qScore = !health.hasKnown
          ? 92
          : (has5h && has7d)
            ? (((health.min5hPct * 0.78 + health.avg5hPct * 0.22) * 0.70) +
               ((health.min7dPct * 0.70 + health.avg7dPct * 0.30) * 0.30)) * 1.50
            : (minPct * 1.15 + avgPct * 0.35);
        const healthyForRecommend = !health.hasKnown || minPct >= hysteresis;
        const depletedPool = health.hasKnown && minPct < 20;
        const criticallyLow = health.hasKnown && minPct < 10;
        const isStarterTier = isLowTierStarterAccount(eff || a.lastQuota);
        const tierRank = getSubscriptionTierRank(eff?.tierName || a.lastQuota?.tierName || '');
        const paidTierBoost = tierRank >= 2 ? tierRank * 10 : 0;
        // Strict tier band:
        // 2 = healthy non-Starter (Ultra/Pro/Team/Plus/unknown)
        // 1 = healthy Starter/Free (last-resort fallback only when all non-Starter accounts are depleted)
        // 0 = depleted (<20%)
        const tierBand = depletedPool ? 0 : (isStarterTier ? 1 : 2);
        const primary5hHealthy = !has5h || health.min5hPct >= 50;
        const roleBoost = a.role === 'primary' && healthyForRecommend
          ? (primary5hHealthy ? 40 : 12)
          : 0;
        const lowPenalty = criticallyLow ? 600 : (depletedPool ? 380 : 0);
        const compatBoost = compatible ? 1000 : 0;
        const prioPenalty = clampInt(a.priority, 1, 99, 50);
        return {
          account: a,
          compatible,
          hasKnownQuota: health.hasKnown,
          minPct,
          depletedPool,
          isStarterTier,
          tierBand,
          score: compatBoost + roleBoost + paidTierBoost + qScore - lowPenalty - prioPenalty
        };
      })
      .sort((a, b) => {
        if (a.tierBand !== b.tierBand) return b.tierBand - a.tierBand;
        return b.score - a.score;
      });

    const best = candidates[0] || null;
    // Never mark an account as "recommended" if its bottleneck pool is clearly depleted (<20%)
    const eligibleBest = best && !best.depletedPool ? best : null;
    return {
      recommended: eligibleBest
        ? {
            accountId: eligibleBest.account.id,
            email: eligibleBest.account.email,
            alias: eligibleBest.account.alias || eligibleBest.account.email,
            role: eligibleBest.account.role,
            modelCompatible: eligibleBest.compatible,
            fallbackStarterOnly: Boolean(eligibleBest.isStarterTier)
          }
        : null,
      primaryRecovery,
      crossFamilyHint
    };
  }

  function evaluateAutoSwitch({ currentId = '', activeModel = '', quotaHints = null, nowMs = Date.now(), state: providedState = null, recommendation: providedRec = null } = {}) {
    const state = providedState || loadState();
    const policy = normalizeAutoSwitchPolicy(state.autoSwitch);
    const baseOut = {
      enabled: Boolean(state.enabled && policy.enabled),
      policy,
      shouldSwitch: false,
      reasonCode: 'DISABLED',
      reason: '低额度自动切号未开启',
      cooldownRemainSec: 0,
      triggerWindow: '',
      triggerPct: null,
      thresholdPct: null,
      targetId: '',
      targetAlias: '',
      targetEmail: '',
      targetIsStarter: false
    };
    if (!state.enabled) {
      return { ...baseOut, reasonCode: 'RELAY_DISABLED', reason: '账号接力总开关未开启' };
    }
    if (!policy.enabled) {
      return baseOut;
    }
    if (!policy.enable5h && !policy.enable7d) {
      return { ...baseOut, reasonCode: 'NO_TRIGGER_WINDOW', reason: '未启用 5h 或 7d 触发阈值' };
    }

    const lastAutoMs = policy.lastAutoSwitchAt ? Date.parse(policy.lastAutoSwitchAt) : NaN;
    const cooldownMs = policy.cooldownMinutes * 60 * 1000;
    if (Number.isFinite(lastAutoMs) && nowMs - lastAutoMs >= 0 && nowMs - lastAutoMs < cooldownMs) {
      const remainSec = Math.max(1, Math.ceil((cooldownMs - (nowMs - lastAutoMs)) / 1000));
      return {
        ...baseOut,
        reasonCode: 'COOLDOWN_ACTIVE',
        cooldownRemainSec: remainSec,
        reason: `防循环冷却保护中（剩余约 ${Math.ceil(remainSec / 60)} 分钟）`
      };
    }

    if (state.pendingSwitch && state.pendingSwitch.phase === 'active-swapped') {
      return { ...baseOut, reasonCode: 'PENDING_RESTART', reason: '已有待重启生效的切号操作，暂不重复触发自动切号' };
    }

    const effActiveId = currentId || state.activeAccountId || '';
    const activeAcc = effActiveId ? state.accounts.find((a) => a.id === effActiveId) || null : null;
    const activeEff = activeAcc ? computeEffectiveQuota(activeAcc.lastQuota, nowMs) : null;
    const toPct = (v) => {
      if (v === undefined || v === null || typeof v === 'boolean' || (typeof v === 'string' && v.trim() === '')) return null;
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n * 10) / 10)) : null;
    };

    const activeHealth = activeEff ? evaluateQuotaPoolHealth(activeEff, activeModel) : null;
    const hint5h = toPct(quotaHints?.pct5h ?? quotaHints?.window5hPct);
    const hint7d = toPct(quotaHints?.pct7d ?? quotaHints?.window7dPct);
    const pool5h = toPct(activeHealth?.min5hPct ?? activeEff?.effective5hPct);
    const pool7d = toPct(activeHealth?.min7dPct ?? activeEff?.effective7dPct);
    const pct5h = hint5h !== null ? hint5h : pool5h;
    const pct7d = hint7d !== null ? hint7d : pool7d;

    let triggerWindow = '';
    let triggerPct = null;
    let thresholdPct = null;
    if (policy.enable7d && pct7d !== null && pct7d <= policy.threshold7dPct) {
      triggerWindow = '7d';
      triggerPct = pct7d;
      thresholdPct = policy.threshold7dPct;
    } else if (policy.enable5h && pct5h !== null && pct5h <= policy.threshold5hPct) {
      triggerWindow = '5h';
      triggerPct = pct5h;
      thresholdPct = policy.threshold5hPct;
    }

    if (!triggerWindow) {
      return {
        ...baseOut,
        reasonCode: 'ABOVE_THRESHOLD',
        reason: '当前账号额度高于自动切号阈值'
      };
    }

    const rec = providedRec || pickRecommendedTarget({
      currentId: effActiveId,
      reason: triggerWindow === '7d' ? 'quota_7d_low' : 'quota_5h_low',
      activeModel,
      quotaSnapshot: quotaHints,
      state
    });
    const best = rec?.recommended || null;
    if (!best || !best.accountId) {
      return {
        ...baseOut,
        triggerWindow,
        triggerPct,
        thresholdPct,
        reasonCode: 'NO_HEALTHY_TARGET',
        reason: '所有备用账号均已耗尽或不可用，已中止自动切号'
      };
    }

    const targetAcc = state.accounts.find((a) => a.id === best.accountId) || null;
    const targetIsStarter = Boolean(best.fallbackStarterOnly || (targetAcc && isLowTierStarterAccount(targetAcc.lastQuota)));
    // Never auto-demote a paid account with remaining > 0% into a Starter/Free fallback slot
    if (targetIsStarter && triggerPct > 0) {
      return {
        ...baseOut,
        triggerWindow,
        triggerPct,
        thresholdPct,
        targetId: best.accountId,
        targetAlias: best.alias || targetAcc?.alias || '',
        targetEmail: best.email || targetAcc?.email || '',
        targetIsStarter: true,
        reasonCode: 'ONLY_STARTER_LEFT',
        reason: '仅剩 Starter/Free 兜底号且当前尚未彻底耗尽（>0%），暂不自动降级切换'
      };
    }

    return {
      ...baseOut,
      shouldSwitch: true,
      reasonCode: 'READY',
      triggerWindow,
      triggerPct,
      thresholdPct,
      targetId: best.accountId,
      targetAlias: best.alias || targetAcc?.alias || best.email || '',
      targetEmail: best.email || targetAcc?.email || '',
      targetIsStarter,
      countdownSeconds: policy.countdownSeconds,
      waitForIdle: policy.waitForIdle,
      autoResumeAfterRelaunch: policy.autoResumeAfterRelaunch,
      resumePrompt: policy.resumePrompt,
      reason: `${triggerWindow} 额度已降至 ${triggerPct}%（≤ ${thresholdPct}%），推荐自动切至 ${best.alias || best.email}`
    };
  }

  function getStatus({ activeModel = '', quotaHints = null, forceRefresh = false } = {}) {
    const state = loadState();
    const force = Boolean(forceRefresh);
    hydrateAccountsFromLocalQuotaCache(state, { force });
    if (force) {
      try { syncPrismPrefsSeed({ writeExtensionSeed: false }); } catch {}
    }
    const vaultProbe = vault.probe({ force });
    let activeCred = { exists: false, email: '', hashPrefix: '', byteLength: 0, hasUserScope: false };
    let activeError = '';
    if (vaultProbe.supported) {
      try {
        activeCred = vault.inspectActive();
      } catch (err) {
        activeError = String(err?.message || err);
      }
    }

    const matchedActive = activeCred.email
      ? state.accounts.find((a) => a.email === activeCred.email) || null
      : null;

    // Auto-align lagging activeAccountId when the live signed-in email matches a captured slot
    if (matchedActive && state.activeAccountId !== matchedActive.id) {
      state.activeAccountId = matchedActive.id;
      try { saveState(state); } catch {}
    }
    const unregisteredActive = Boolean(activeCred.exists && activeCred.email && !matchedActive);
    const effectiveActiveId = matchedActive
      ? matchedActive.id
      : (unregisteredActive ? '' : state.activeAccountId);

    // Auto-clear pendingSwitch once Antigravity has restarted or pending window expired
    if (state.pendingSwitch && state.pendingSwitch.phase === 'active-swapped') {
      const ps = state.pendingSwitch;
      const switchedMs = Number(ps.switchedAtMs || Date.parse(ps.switchedAt || '') || 0);
      const expMs = Number(ps.expiresAtMs || Date.parse(ps.expiresAt || '') || 0);
      const restartedAfterSwap = switchedMs > 0 && serverBootMs > switchedMs;
      const expiredPending = expMs > 0 && Date.now() >= expMs;
      const differentProcessOnTarget =
        Boolean(ps.originPid && ps.originPid !== serverPid) &&
        Boolean(activeCred.email && ps.targetEmail && activeCred.email === ps.targetEmail);
      if (restartedAfterSwap || expiredPending || differentProcessOnTarget) {
        state.pendingSwitch = null;
        try { saveState(state); } catch {}
      }
    }

    let savedPresenceMap = null;
    if (vaultProbe.supported && state.accounts.length > 0 && typeof vault.inspectSavedMany === 'function') {
      try {
        savedPresenceMap = vault.inspectSavedMany(state.accounts.map((a) => a.id), { force });
      } catch {
        savedPresenceMap = null;
      }
    }

    const accountsWithVault = state.accounts.map((a) => {
      let vaultHasBackup = false;
      if (vaultProbe.supported) {
        if (savedPresenceMap && Object.prototype.hasOwnProperty.call(savedPresenceMap, a.id)) {
          vaultHasBackup = Boolean(savedPresenceMap[a.id]?.exists);
        } else {
          try {
            const saved = vault.inspectSaved(a.id, { force });
            vaultHasBackup = Boolean(saved.exists);
          } catch {
            vaultHasBackup = false;
          }
        }
      }
      return {
        ...a,
        effectiveQuota: computeEffectiveQuota(a.lastQuota),
        vaultHasBackup,
        isCurrentActive: Boolean(effectiveActiveId && a.id === effectiveActiveId)
      };
    });

    const stateWithVault = vaultProbe.supported && accountsWithVault.some((a) => a.vaultHasBackup)
      ? { ...state, accounts: accountsWithVault }
      : state;
    const recommendation = pickRecommendedTarget({
      currentId: effectiveActiveId,
      reason: quotaHints?.reason || 'manual',
      activeModel,
      quotaSnapshot: quotaHints,
      state: stateWithVault
    });

    const autoSwitch = normalizeAutoSwitchPolicy(state.autoSwitch);
    const externalQuotaSource = normalizeExternalQuotaSource(state.externalQuotaSource);
    const hasEnvToken = Boolean(externalQuotaSource.tokenEnv && String(process.env[externalQuotaSource.tokenEnv] || '').trim());
    const autoSwitchDecision = evaluateAutoSwitch({
      currentId: effectiveActiveId,
      activeModel,
      quotaHints,
      state: stateWithVault,
      recommendation
    });

    return {
      ok: true,
      enabled: state.enabled,
      countdownSeconds: state.countdownSeconds,
      primaryHysteresisPct: state.primaryHysteresisPct,
      autoRelaunchAfterSwitch: state.autoRelaunchAfterSwitch !== false,
      autoSwitch,
      autoSwitchDecision,
      externalQuotaSource: {
        ...externalQuotaSource,
        hasToken: Boolean(externalQuotaSource.hasVaultToken || hasEnvToken)
      },
      stateDir,
      vault: vaultProbe,
      activeCredential: {
        exists: activeCred.exists,
        email: activeCred.email,
        hashPrefix: activeCred.hashPrefix,
        hasUserScope: activeCred.hasUserScope,
        matchedAccountId: matchedActive ? matchedActive.id : '',
        unregistered: Boolean(activeCred.exists && activeCred.email && !matchedActive),
        error: activeError
      },
      accounts: accountsWithVault,
      recommendation,
      pendingSwitch: state.pendingSwitch,
      lastSnapshot: loadLastSnapshot()
    };
  }

  async function getStatusAsync({ activeModel = '', quotaHints = null, forceRefresh = false } = {}) {
    const force = Boolean(forceRefresh);
    if (typeof vault.probeAsync === 'function') {
      try { await vault.probeAsync({ force }); } catch {}
    }
    const preState = loadState();
    if (preState.accounts.length > 0 && typeof vault.inspectSavedManyAsync === 'function') {
      try {
        await vault.inspectSavedManyAsync(preState.accounts.map((a) => a.id), { force });
      } catch {}
    }
    const extCfg = preState.externalQuotaSource;
    if (preState.enabled && extCfg && extCfg.enabled && extCfg.baseUrl && preState.accounts.length > 0) {
      try {
        await syncExternalQuotaSource({ force, timeoutMs: 5000 });
      } catch {}
    }
    // Re-read fresh state & pendingSwitch after async warmup so concurrent switches are never overwritten
    return getStatus({ activeModel, quotaHints, forceRefresh: false });
  }

  function resolveExternalQuotaToken(cfg) {
    if (cfg && cfg.hasVaultToken === true && externalQuotaSecretStore && typeof externalQuotaSecretStore.getSecret === 'function') {
      try {
        const stored = String(externalQuotaSecretStore.getSecret(EXTERNAL_QUOTA_VAULT_KEY) || '').trim();
        if (stored) return stored;
      } catch {}
    }
    if (cfg && cfg.tokenEnv) {
      const fromEnv = String(process.env[cfg.tokenEnv] || '').trim();
      if (fromEnv) return fromEnv;
    }
    return '';
  }

  function configureExternalQuotaSource(input = {}) {
    const state = loadState();
    const prev = normalizeExternalQuotaSource(state.externalQuotaSource);
    const nextPatch = {};
    if (input.enabled !== undefined) nextPatch.enabled = Boolean(input.enabled);
    if (input.baseUrl !== undefined) nextPatch.baseUrl = input.baseUrl;
    if (input.tokenEnv !== undefined) nextPatch.tokenEnv = input.tokenEnv;
    if (input.autoSyncMinutes !== undefined) nextPatch.autoSyncMinutes = input.autoSyncMinutes;

    const normalized = normalizeExternalQuotaSource(nextPatch, prev);
    const prevOrigin = (() => {
      try { return prev.baseUrl ? new URL(prev.baseUrl).origin : ''; } catch { return ''; }
    })();
    const nextOrigin = (() => {
      try { return normalized.baseUrl ? new URL(normalized.baseUrl).origin : ''; } catch { return ''; }
    })();

    const rawToken = typeof input.token === 'string' ? input.token.trim() : '';
    const originChanged = Boolean(prevOrigin && nextOrigin && prevOrigin !== nextOrigin) || Boolean(prevOrigin && !nextOrigin);
    let tokenClearedOnOriginChange = false;

    if (input.clearToken === true || (originChanged && !rawToken)) {
      if (externalQuotaSecretStore && typeof externalQuotaSecretStore.deleteSecret === 'function') {
        try { externalQuotaSecretStore.deleteSecret(EXTERNAL_QUOTA_VAULT_KEY); } catch {}
      }
      normalized.hasVaultToken = false;
      if (originChanged && !rawToken && prev.hasVaultToken) {
        tokenClearedOnOriginChange = true;
      }
    }

    if (rawToken) {
      if (!externalQuotaSecretStore || typeof externalQuotaSecretStore.setSecret !== 'function') {
        throw Object.assign(new Error('当前环境不支持系统凭据库，请改用环境变量名配置 Admin Token'), {
          code: 'UNSUPPORTED_VAULT'
        });
      }
      externalQuotaSecretStore.setSecret(EXTERNAL_QUOTA_VAULT_KEY, rawToken);
      normalized.hasVaultToken = true;
      normalized.lastError = '';
    }

    if (normalized.enabled && !normalized.baseUrl) {
      throw Object.assign(new Error('启用外部只读额度源前，请先填写 Antigravity Manager 端点地址'), {
        code: 'MISSING_ENDPOINT_URL'
      });
    }

    externalQuotaConfigGen += 1;
    state.externalQuotaSource = normalized;
    saveState(state);
    const hasEnvToken = Boolean(normalized.tokenEnv && String(process.env[normalized.tokenEnv] || '').trim());
    return {
      ok: true,
      tokenClearedOnOriginChange,
      externalQuotaSource: {
        ...normalized,
        hasToken: Boolean(normalized.hasVaultToken || hasEnvToken)
      }
    };
  }

  async function syncExternalQuotaSource({ force = false, fetchFn = null, timeoutMs = DEFAULT_EXTERNAL_QUOTA_TIMEOUT_MS } = {}) {
    const startedGen = externalQuotaConfigGen;
    const state = loadState();
    const cfg = normalizeExternalQuotaSource(state.externalQuotaSource);
    const startedIdentity = externalQuotaSourceIdentity(cfg);
    if (!cfg.enabled || !cfg.baseUrl) {
      return {
        ok: false,
        skipped: true,
        reason: 'NOT_CONFIGURED',
        externalQuotaSource: cfg
      };
    }

    const nowMs = Date.now();
    if (!force && cfg.lastSyncAt) {
      const lastMs = Date.parse(cfg.lastSyncAt);
      const minGapMs = clampInt(cfg.autoSyncMinutes, 1, 60, 5) * 60 * 1000;
      if (Number.isFinite(lastMs) && nowMs - lastMs < minGapMs) {
        return {
          ok: true,
          skipped: true,
          reason: 'THROTTLED',
          matchedCount: cfg.lastMatchedCount,
          remoteCount: cfg.lastRemoteCount,
          externalQuotaSource: cfg
        };
      }
    }

    const activeFetch = typeof fetchFn === 'function' ? fetchFn : externalQuotaFetch;
    if (typeof activeFetch !== 'function') {
      const errMsg = '当前 Node 运行时缺少 fetch 支持，无法同步外部额度源';
      state.externalQuotaSource = normalizeExternalQuotaSource({ lastError: errMsg }, cfg);
      saveState(state);
      return { ok: false, error: errMsg, externalQuotaSource: state.externalQuotaSource };
    }

    let endpoint = '';
    try {
      endpoint = normalizeAgmAccountsEndpoint(cfg.baseUrl);
    } catch (err) {
      const errMsg = redactMemoryText(String(err?.message || err));
      state.externalQuotaSource = normalizeExternalQuotaSource({ lastError: errMsg }, cfg);
      saveState(state);
      return { ok: false, error: errMsg, externalQuotaSource: state.externalQuotaSource };
    }

    const token = resolveExternalQuotaToken(cfg);
    const headers = { Accept: 'application/json' };
    if (token) {
      headers['x-admin-token'] = token;
      headers.Authorization = `Bearer ${token}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1000, Math.min(30000, Number(timeoutMs) || DEFAULT_EXTERNAL_QUOTA_TIMEOUT_MS)));
    try {
      const resp = await activeFetch(endpoint, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: controller.signal
      });
      if (resp.status >= 300 && resp.status < 400) {
        throw new Error(`安全拦截：外部额度源返回重定向 HTTP ${resp.status}，已拒绝转发凭据`);
      }
      if (resp.status === 401 || resp.status === 403) {
        throw new Error(`AGM 鉴权失败 (HTTP ${resp.status})：请填写 AGM Web 管理密码 / Admin Token（注意：反代 API Key 无法访问 /api/accounts）`);
      }
      if (!resp.ok) {
        throw new Error(`AGM 额度接口返回 HTTP ${resp.status}`);
      }
      const rawText = await readBoundedResponseText(resp, MAX_EXTERNAL_QUOTA_BYTES);
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new Error('AGM 额度接口未返回有效 JSON');
      }
      const remoteList = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.accounts) ? parsed.accounts : null);
      if (!remoteList) {
        throw new Error('AGM 响应缺少 accounts 数组');
      }

      const mappedByEmail = new Map();
      for (const item of remoteList) {
        const mapped = mapAgmAccountToQuota(item, nowMs);
        if (mapped && mapped.email) {
          mappedByEmail.set(mapped.email, mapped);
        }
      }

      // Re-read fresh state right before saving so concurrent account switches or source changes are never overwritten
      const freshState = loadState();
      const freshExt = normalizeExternalQuotaSource(freshState.externalQuotaSource);
      if (startedGen !== externalQuotaConfigGen || externalQuotaSourceIdentity(freshExt) !== startedIdentity) {
        return {
          ok: false,
          skipped: true,
          stale: true,
          reason: 'SOURCE_CHANGED',
          externalQuotaSource: {
            ...freshExt,
            hasToken: Boolean(freshExt.hasVaultToken || (freshExt.tokenEnv && String(process.env[freshExt.tokenEnv] || '').trim()))
          }
        };
      }
      const updatedIds = [];
      let matchedCount = 0;

      for (let i = 0; i < freshState.accounts.length; i++) {
        const acc = freshState.accounts[i];
        const emailKey = String(acc.email || '').trim().toLowerCase();
        if (!emailKey || !mappedByEmail.has(emailKey)) continue;
        matchedCount += 1;
        const remote = mappedByEmail.get(emailKey);
        const nextAcc = { ...acc };
        if (remote.remoteFlags) {
          nextAcc.remoteFlags = remote.remoteFlags;
        } else {
          delete nextAcc.remoteFlags;
        }
        if (remote.quota) {
          const incoming = classifyQuotaWindow(remote.quota, nowMs);
          const prev = acc.lastQuota && typeof acc.lastQuota === 'object' ? acc.lastQuota : {};
          const incomingObsMs = Date.parse(incoming.observedAt || '');
          const prevObsMs = Date.parse(prev.observedAt || prev.updatedAt || '');
          const isStaleRemote = Number.isFinite(incomingObsMs) && Number.isFinite(prevObsMs) && incomingObsMs < prevObsMs;
          if (!isStaleRemote) {
            const prevR5Ms = Date.parse(prev.reset5hAt || '');
            const prevR7Ms = Date.parse(prev.reset7dAt || '');
            const prevR5Valid = Number.isFinite(prevR5Ms) && prevR5Ms > nowMs;
            const prevR7Valid = Number.isFinite(prevR7Ms) && prevR7Ms > nowMs;
            const prevEff = computeEffectiveQuota(prev, nowMs);

            let mergedFamilies = incoming.families || undefined;
            if (incoming.families && prev.families) {
              mergedFamilies = { ...prev.families };
              for (const [fKey, fVal] of Object.entries(incoming.families)) {
                const prevFam = prev.families[fKey] || {};
                const pR5Valid = Number.isFinite(Date.parse(prevFam.reset5hAt || '')) && Date.parse(prevFam.reset5hAt) > nowMs;
                const pR7Valid = Number.isFinite(Date.parse(prevFam.reset7dAt || '')) && Date.parse(prevFam.reset7dAt) > nowMs;
                mergedFamilies[fKey] = {
                  ...(pR5Valid && prevFam.pct5h !== undefined ? { pct5h: prevFam.pct5h, reset5hAt: prevFam.reset5hAt } : {}),
                  ...(pR7Valid && prevFam.pct7d !== undefined ? { pct7d: prevFam.pct7d, reset7dAt: prevFam.reset7dAt } : {}),
                  ...fVal
                };
              }
            } else if (!mergedFamilies && prev.families) {
              mergedFamilies = prev.families;
            }

            const mergedW5 = incoming.window5hPct !== null
              ? incoming.window5hPct
              : (prevEff && !prevEff.reset5hPassed ? (prev.window5hPct ?? null) : null);
            const mergedW7 = incoming.window7dPct !== null
              ? incoming.window7dPct
              : (prevEff && !prevEff.reset7dPassed ? (prev.window7dPct ?? null) : null);

            const stampMs = Number.isFinite(incomingObsMs) ? incomingObsMs : nowMs;
            nextAcc.lastQuota = classifyQuotaWindow({
              window5hPct: mergedW5,
              window7dPct: mergedW7,
              reset5hAt: incoming.reset5hAt || (prevR5Valid ? prev.reset5hAt : ''),
              reset7dAt: incoming.reset7dAt || (prevR7Valid ? prev.reset7dAt : ''),
              tierName: mergeSubscriptionTierName(incoming.tierName, prev.tierName, {
                window5hPct: mergedW5,
                window7dPct: mergedW7,
                families: mergedFamilies
              }),
              families: mergedFamilies,
              source: 'agm-readonly',
              observedAt: incoming.observedAt
            }, stampMs);
          }
        }
        freshState.accounts[i] = nextAcc;
        updatedIds.push(acc.id);
      }

      const nextExt = normalizeExternalQuotaSource({
        lastSyncAt: new Date(nowMs).toISOString(),
        lastError: '',
        lastMatchedCount: matchedCount,
        lastRemoteCount: remoteList.length
      }, freshState.externalQuotaSource);
      freshState.externalQuotaSource = nextExt;
      saveState(freshState);

      return {
        ok: true,
        skipped: false,
        matchedCount,
        remoteCount: remoteList.length,
        updatedIds,
        externalQuotaSource: {
          ...nextExt,
          hasToken: Boolean(nextExt.hasVaultToken || (nextExt.tokenEnv && String(process.env[nextExt.tokenEnv] || '').trim()))
        }
      };
    } catch (err) {
      const rawMsg = err?.name === 'AbortError'
        ? `连接外部额度源超时 (${Math.round((Number(timeoutMs) || DEFAULT_EXTERNAL_QUOTA_TIMEOUT_MS) / 1000)}s)`
        : String(err?.message || err);
      const safeErr = redactMemoryText(rawMsg).slice(0, 240);
      const freshState = loadState();
      const freshExt = normalizeExternalQuotaSource(freshState.externalQuotaSource);
      if (startedGen !== externalQuotaConfigGen || externalQuotaSourceIdentity(freshExt) !== startedIdentity) {
        return {
          ok: false,
          skipped: true,
          stale: true,
          reason: 'SOURCE_CHANGED',
          error: safeErr,
          externalQuotaSource: {
            ...freshExt,
            hasToken: Boolean(freshExt.hasVaultToken || (freshExt.tokenEnv && String(process.env[freshExt.tokenEnv] || '').trim()))
          }
        };
      }
      const nextExt = normalizeExternalQuotaSource({ lastError: safeErr }, freshState.externalQuotaSource);
      freshState.externalQuotaSource = nextExt;
      try { saveState(freshState); } catch {}
      return {
        ok: false,
        error: safeErr,
        externalQuotaSource: {
          ...nextExt,
          hasToken: Boolean(nextExt.hasVaultToken || (nextExt.tokenEnv && String(process.env[nextExt.tokenEnv] || '').trim()))
        }
      };
    } finally {
      clearTimeout(timer);
    }
  }

  function setEnabled(enabled, { countdownSeconds, primaryHysteresisPct, autoRelaunchAfterSwitch, autoSwitch } = {}) {
    const state = loadState();
    if (enabled !== undefined && enabled !== null) {
      state.enabled = Boolean(enabled);
    }
    if (countdownSeconds !== undefined) {
      state.countdownSeconds = clampInt(countdownSeconds, 3, 15, state.countdownSeconds);
    }
    if (primaryHysteresisPct !== undefined) {
      state.primaryHysteresisPct = clampInt(primaryHysteresisPct, 5, 50, state.primaryHysteresisPct);
    }
    if (autoRelaunchAfterSwitch !== undefined) {
      state.autoRelaunchAfterSwitch = Boolean(autoRelaunchAfterSwitch);
    }
    if (autoSwitch && typeof autoSwitch === 'object') {
      state.autoSwitch = normalizeAutoSwitchPolicy(autoSwitch, state.autoSwitch);
    }
    return saveState(state);
  }

  function assertEnabled(state) {
    if (!state.enabled) {
      throw Object.assign(
        new Error('账号接力模块当前处于默认关闭状态，请先在「账号接力」面板确认安全边界后手动开启'),
        { code: 'ACCOUNTS_DISABLED' }
      );
    }
  }

  function captureCurrentAccount({ role, alias = '', modelsSupported = [] } = {}) {
    const releaseLock = acquireSwitchLock('capture');
    try {
      const state = loadState();
      assertEnabled(state);
      const active = vault.inspectActive();
      if (!active.exists) {
        throw Object.assign(new Error('未检测到当前登录的 Antigravity 凭据'), { code: 'NO_ACTIVE_CREDENTIAL' });
      }
      const email = active.email;
      if (!email) {
        throw Object.assign(new Error('当前凭据未携带可验证邮箱，已拒绝绑定以防止串号'), { code: 'EMAIL_UNVERIFIABLE' });
      }

      const existing = state.accounts.find((a) => a.email === email);
      const id = existing ? existing.id : deriveAccountIdFromEmail(email);
      const hasPrimary = state.accounts.some((a) => a.role === 'primary' && a.id !== id);
      const desiredRole = role === 'primary' || (!hasPrimary && !existing) ? 'primary' : (role === 'backup' ? 'backup' : (existing?.role || 'backup'));

      const saved = vault.saveActiveTo(id, { expectedEmail: email });
      const nowIso = new Date().toISOString();

      if (desiredRole === 'primary') {
        for (const acc of state.accounts) {
          if (acc.id !== id && acc.role === 'primary') acc.role = 'backup';
        }
      }

      const nextEntry = {
        id,
        email,
        alias: redactMemoryText(String(alias || existing?.alias || (desiredRole === 'primary' ? '主账号' : '备用账号')).trim().slice(0, 48)),
        role: desiredRole,
        priority: existing?.priority ?? (desiredRole === 'primary' ? 1 : state.accounts.length + 2),
        modelsSupported: modelsSupported.length ? normalizeModelList(modelsSupported) : (existing?.modelsSupported || []),
        credHash: saved.hashPrefix,
        capturedAt: existing?.capturedAt || nowIso,
        lastUsedAt: nowIso,
        lastQuota: existing?.lastQuota || null
      };

      if (existing) {
        const idx = state.accounts.findIndex((a) => a.id === id);
        state.accounts[idx] = nextEntry;
      } else {
        state.accounts.push(nextEntry);
      }
      state.activeAccountId = id;
      saveState(state);

      return { ok: true, account: nextEntry, updated: Boolean(existing) };
    } finally {
      releaseLock();
    }
  }

  function updateAccount(accountId, { alias, role, priority, modelsSupported, quota } = {}) {
    const cleanId = sanitizeAccountId(accountId);
    const state = loadState();
    const idx = state.accounts.findIndex((a) => a.id === cleanId);
    if (idx === -1) {
      throw Object.assign(new Error(`未找到账号槽位: ${cleanId}`), { code: 'ACCOUNT_NOT_FOUND' });
    }
    const target = { ...state.accounts[idx] };
    if (alias !== undefined) {
      const cleanedAlias = redactMemoryText(String(alias).trim().slice(0, 48));
      target.alias = cleanedAlias || ((role || target.role) === 'primary' ? '主账号' : '备用账号');
    }
    if (role === 'primary' || role === 'backup') {
      if (role === 'primary') {
        for (const acc of state.accounts) {
          if (acc.id !== cleanId && acc.role === 'primary') acc.role = 'backup';
        }
      }
      target.role = role;
    }
    if (priority !== undefined) {
      target.priority = clampInt(priority, 1, 99, target.priority || 10);
    }
    if (modelsSupported !== undefined) {
      target.modelsSupported = normalizeModelList(modelsSupported);
    }
    if (quota && typeof quota === 'object') {
      target.lastQuota = classifyQuotaWindow(quota);
    }
    state.accounts[idx] = target;
    saveState(state);
    return { ok: true, account: { ...target, effectiveQuota: computeEffectiveQuota(target.lastQuota) } };
  }

  function syncActiveAccountQuota(quotaInput = {}) {
    const state = loadState();
    const expectedEmail = typeof quotaInput?.expectedEmail === 'string'
      ? quotaInput.expectedEmail.trim().toLowerCase()
      : '';
    let activeEmail = '';
    let target = null;
    try {
      const active = vault.inspectActive();
      if (active.exists && active.email) {
        activeEmail = active.email.trim().toLowerCase();
        target = state.accounts.find((a) => a.email === activeEmail) || null;
      }
    } catch {}
    // Guard against writing stale quota cache from a previous account right after switching before restart
    if (expectedEmail && activeEmail && expectedEmail !== activeEmail) {
      return {
        ok: true,
        skipped: true,
        reason: 'EMAIL_MISMATCH_SKIPPED',
        expectedEmail,
        activeEmail
      };
    }
    if (!target && expectedEmail) {
      target = state.accounts.find((a) => a.email === expectedEmail) || null;
    }
    // Only fall back to state.activeAccountId when live vault email could not be determined (never attribute an uncaptured login to a different account)
    if (!target && !activeEmail && state.activeAccountId) {
      target = state.accounts.find((a) => a.id === state.activeAccountId) || null;
    }
    if (!target) {
      return {
        ok: false,
        code: 'NO_CAPTURED_ACTIVE_ACCOUNT',
        error: '当前活跃账号尚未在「Prism 工作台 → 账号接力」捕获，暂无法同步额度快照'
      };
    }

    const incoming = classifyQuotaWindow(quotaInput);
    const hasAnyIncoming =
      incoming.window5hPct !== null ||
      incoming.window7dPct !== null ||
      Boolean(incoming.reset5hAt) ||
      Boolean(incoming.reset7dAt) ||
      Boolean(incoming.families);
    if (!hasAnyIncoming) {
      return {
        ok: true,
        skipped: true,
        accountId: target.id,
        alias: target.alias,
        role: target.role,
        email: target.email,
        effectiveQuota: computeEffectiveQuota(target.lastQuota)
      };
    }

    // Preserve still-valid (non-expired) fields from previous snapshot when partial live telemetry arrives
    const nowMs = Date.now();
    const prev = target.lastQuota && typeof target.lastQuota === 'object' ? target.lastQuota : {};
    const prevR5Ms = Date.parse(prev.reset5hAt || '');
    const prevR7Ms = Date.parse(prev.reset7dAt || '');
    const prevR5Valid = Number.isFinite(prevR5Ms) && prevR5Ms > nowMs;
    const prevR7Valid = Number.isFinite(prevR7Ms) && prevR7Ms > nowMs;
    const prevEff = computeEffectiveQuota(prev, nowMs);
    const mergedFamilies = incoming.families || prev.families || undefined;
    const mergedW5 = incoming.window5hPct !== null ? incoming.window5hPct : (prevEff && !prevEff.reset5hPassed ? (prev.window5hPct ?? null) : null);
    const mergedW7 = incoming.window7dPct !== null ? incoming.window7dPct : (prevEff && !prevEff.reset7dPassed ? (prev.window7dPct ?? null) : null);
    const mergedInput = {
      window5hPct: mergedW5,
      window7dPct: mergedW7,
      reset5hAt: incoming.reset5hAt || (prevR5Valid ? prev.reset5hAt : ''),
      reset7dAt: incoming.reset7dAt || (prevR7Valid ? prev.reset7dAt : ''),
      resetsAt: incoming.resetsAt || '',
      modelFamily: incoming.modelFamily || prev.modelFamily || '',
      tierName: mergeSubscriptionTierName(incoming.tierName, prev.tierName, {
        window5hPct: mergedW5,
        window7dPct: mergedW7,
        families: mergedFamilies
      }),
      families: mergedFamilies
    };

    const upd = updateAccount(target.id, { quota: mergedInput });
    if (activeEmail && target.email === activeEmail) {
      const freshState = loadState();
      if (freshState.activeAccountId !== target.id) {
        freshState.activeAccountId = target.id;
        try { saveState(freshState); } catch {}
      }
    }
    return {
      ok: true,
      accountId: upd.account.id,
      alias: upd.account.alias,
      role: upd.account.role,
      email: upd.account.email,
      effectiveQuota: upd.account.effectiveQuota
    };
  }

  function saveHandoffSnapshot({
    slot = 'default',
    project = '',
    cwd = '',
    conversationPath = '',
    verifiedSummary = '',
    nextAction = '',
    fromAccount = '',
    toAccount = '',
    alsoRecordMemory = true
  } = {}) {
    const resolvedCwd = cwd ? path.resolve(cwd) : '';
    const git = readGitSummaryReadOnly(resolvedCwd);
    const projectName = String(project || (resolvedCwd ? path.basename(resolvedCwd) : 'workspace') || 'workspace')
      .trim()
      .replace(/[^\w.-]+/g, '-')
      .slice(0, 48) || 'workspace';
    const cleanSlot = String(slot || 'default').trim().replace(/[^\w.-]+/g, '-').slice(0, 32) || 'default';
    const createdAt = new Date().toISOString();

    const safeSnapshot = {
      version: 1,
      createdAt,
      project: projectName,
      slot: cleanSlot,
      slotTag: `handoff:${projectName}:${cleanSlot}`,
      fromAccount: redactMemoryText(String(fromAccount || '')),
      toAccount: redactMemoryText(String(toAccount || '')),
      cwd: resolvedCwd,
      conversationPath: redactMemoryText(String(conversationPath || '')),
      git,
      verifiedSummary: redactMemoryText(String(verifiedSummary || '切号前自动保留现场与工作区状态').slice(0, 1000)),
      nextAction: redactMemoryText(String(nextAction || '重启 Antigravity 后回到原会话继续执行').slice(0, 500))
    };

    const mdLines = [
      `### 多账号槽位交接快照 · ${safeSnapshot.slotTag}`,
      `- 时间：${createdAt}`,
      `- 目录：\`${safeSnapshot.cwd || '(未指定)'}\``,
      `- Git：${git.isRepo ? `\`${git.branch}\` @ \`${git.head || '-'}\`（未提交改动 ${git.dirtyCount} 项）` : '非 Git 目录或未探测'}`,
      `- 原对话：${safeSnapshot.conversationPath || '(保留本地全量会话，不修改 SQLite / brain)'}`,
      `- 账号切换：${safeSnapshot.fromAccount || '当前号'} → ${safeSnapshot.toAccount || '目标号'}`,
      `- 已验证进度：${safeSnapshot.verifiedSummary}`,
      `- 下一步：${safeSnapshot.nextAction}`
    ];
    safeSnapshot.markdown = mdLines.join('\n');

    writeJsonAtomic0600(snapshotFile, safeSnapshot);
    const state = loadState();
    state.lastSnapshotAt = createdAt;
    saveState(state);

    let memoryEntry = null;
    if (alsoRecordMemory && handoffMemory) {
      memoryEntry = handoffMemory.store({
        project: projectName,
        slot: cleanSlot,
        summary: `${safeSnapshot.fromAccount ? safeSnapshot.fromAccount + ' → ' + (safeSnapshot.toAccount || '备用') + '：' : ''}${safeSnapshot.nextAction}`,
        cwd: safeSnapshot.cwd,
        gitBranch: git.branch,
        gitHead: git.head,
        gitDirtyCount: git.dirtyCount,
        conversationPath: safeSnapshot.conversationPath,
        verified: safeSnapshot.verifiedSummary,
        nextAction: safeSnapshot.nextAction,
        source: 'account-relay'
      });
    }

    return { ok: true, snapshot: safeSnapshot, memoryEntry };
  }

  function switchAccount(targetId, { dryRun = false, saveSnapshot = true, allowUncapturedActive = false, autoCaptureUncaptured = false, isAutoSwitch = false, handoff = {} } = {}) {
    const cleanTargetId = sanitizeAccountId(targetId);
    const releaseLock = acquireSwitchLock(cleanTargetId);
    try {
      const state = loadState();
      assertEnabled(state);

      const target = state.accounts.find((a) => a.id === cleanTargetId);
      if (!target) {
        throw Object.assign(new Error(`目标账号槽位不存在: ${cleanTargetId}`), { code: 'ACCOUNT_NOT_FOUND' });
      }

      const targetSaved = vault.inspectSaved(cleanTargetId);
      if (!targetSaved.exists) {
        throw Object.assign(new Error(`目标账号 (${target.email}) 在隔离凭据库中无备份，请先登录该账号并捕获`), {
          code: 'TARGET_CREDENTIAL_MISSING'
        });
      }
      if (targetSaved.email && targetSaved.email !== target.email) {
        throw Object.assign(
          new Error(`目标备份凭据邮箱 (${targetSaved.email}) 与元数据 (${target.email}) 不一致，已阻断切号`),
          { code: 'TARGET_EMAIL_MISMATCH' }
        );
      }

      const active = vault.inspectActive();
      if (active.exists && active.email && active.email === target.email) {
        state.activeAccountId = target.id;
        saveState(state);
        return {
          ok: true,
          alreadyActive: true,
          dryRun: Boolean(dryRun),
          target,
          message: `当前活跃账号已是 ${target.alias} (${target.email})，无需切换。`
        };
      }

      let backupOwner = null;
      let autoCapturePlan = null;
      if (active.exists) {
        if (active.email) {
          backupOwner = state.accounts.find((a) => a.email === active.email) || null;
          if (!backupOwner) {
            if (autoCaptureUncaptured) {
              const autoId = deriveAccountIdFromEmail(active.email);
              const localPart = active.email.split('@')[0] || '新号';
              autoCapturePlan = {
                id: autoId,
                email: active.email,
                alias: redactMemoryText(`自动备份 (${localPart.slice(0, 18)})`),
                role: 'backup',
                priority: state.accounts.length + 2,
                modelsSupported: [],
                credHash: active.hashPrefix || '',
                capturedAt: new Date().toISOString(),
                lastUsedAt: new Date().toISOString(),
                lastQuota: null
              };
            } else if (!allowUncapturedActive) {
              throw Object.assign(
                new Error(`检测到当前活跃账号 (${active.email}) 尚未捕获到隔离库；为防丢失登录态，请先点击「捕获当前账号」或显式允许跳过备份`),
                { code: 'UNCAPTURED_ACTIVE_ACCOUNT', activeEmail: active.email }
              );
            }
          }
        } else if (!allowUncapturedActive) {
          throw Object.assign(
            new Error('当前活跃凭据无法解析邮箱且未登记，为防丢失登录态已阻止直接覆盖'),
            { code: 'UNCAPTURED_ACTIVE_ACCOUNT' }
          );
        }
      }

      if (dryRun) {
        const backupLabel = backupOwner
          ? backupOwner.email
          : (autoCapturePlan ? `${autoCapturePlan.email}（自动建槽防丢）` : '(无/跳过)');
        return {
          ok: true,
          dryRun: true,
          restartRequired: true,
          wouldBackupTo: backupOwner
            ? { id: backupOwner.id, email: backupOwner.email, alias: backupOwner.alias }
            : (autoCapturePlan ? { id: autoCapturePlan.id, email: autoCapturePlan.email, alias: autoCapturePlan.alias, autoCapture: true } : null),
          wouldAutoCapture: autoCapturePlan ? { id: autoCapturePlan.id, email: autoCapturePlan.email, alias: autoCapturePlan.alias } : null,
          fromEmail: active.email || '',
          target,
          wouldSaveSnapshot: Boolean(saveSnapshot),
          message: `预演通过：将备份 ${backupLabel} 并切换活跃凭据至 ${target.email}（不碰 SQLite / brain / 会话）。`
        };
      }

      let snapshotRes = null;
      if (saveSnapshot) {
        snapshotRes = saveHandoffSnapshot({
          ...handoff,
          fromAccount: active.email || state.activeAccountId || '当前账号',
          toAccount: target.email
        });
        if (snapshotRes?.snapshot?.createdAt) {
          state.lastSnapshotAt = snapshotRes.snapshot.createdAt;
        }
      }

      // Phase 1 intent log BEFORE touching OS active credential slot
      const prepMs = Date.now();
      state.pendingSwitch = {
        targetId: target.id,
        targetEmail: target.email,
        phase: 'prepared',
        startedAt: new Date(prepMs).toISOString(),
        expiresAt: prepMs + PENDING_SWITCH_TTL_MS
      };
      saveState(state);

      let swapRes;
      const effectiveBackupId = backupOwner ? backupOwner.id : (autoCapturePlan ? autoCapturePlan.id : '');
      const effectiveBackupEmail = backupOwner ? backupOwner.email : (autoCapturePlan ? autoCapturePlan.email : '');
      try {
        swapRes = vault.swapActiveFromSaved(cleanTargetId, {
          expectedTargetEmail: target.email,
          backupCurrentToId: effectiveBackupId,
          expectedBackupEmail: effectiveBackupEmail
        });
      } catch (err) {
        if (autoCapturePlan) {
          if (err && err.activeSlotMutated && !err.rolledBack) {
            // Active slot was already mutated AND rollback failed: NEVER destroy the sole backup credential!
            if (!state.accounts.some((a) => a.id === autoCapturePlan.id)) {
              const emergencyIso = new Date().toISOString();
              state.accounts.push({
                ...autoCapturePlan,
                capturedAt: emergencyIso,
                lastUsedAt: emergencyIso
              });
            }
          } else {
            try { vault.deleteSaved(autoCapturePlan.id); } catch {}
          }
        }
        state.pendingSwitch = null;
        try { saveState(state); } catch {}
        throw err;
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      let autoCapturedActive = null;
      if (autoCapturePlan && swapRes.backedUpTo === autoCapturePlan.id) {
        if (!state.accounts.some((a) => a.id === autoCapturePlan.id)) {
          autoCapturedActive = { ...autoCapturePlan, capturedAt: nowIso, lastUsedAt: nowIso };
          state.accounts.push(autoCapturedActive);
        }
      }
      state.activeAccountId = target.id;
      const tIdx = state.accounts.findIndex((a) => a.id === target.id);
      if (tIdx !== -1) {
        state.accounts[tIdx] = { ...state.accounts[tIdx], lastUsedAt: nowIso, credHash: swapRes.hashPrefix };
      }
      state.pendingSwitch = {
        targetId: target.id,
        targetEmail: target.email,
        phase: 'active-swapped',
        switchedAt: nowIso,
        switchedAtMs: nowMs,
        originPid: serverPid,
        originBootMs: serverBootMs,
        isAutoSwitch: Boolean(isAutoSwitch),
        expiresAt: nowMs + PENDING_SWITCH_TTL_MS
      };
      if (isAutoSwitch) {
        state.autoSwitch = normalizeAutoSwitchPolicy({
          lastAutoSwitchAt: nowIso,
          lastAutoSwitchFrom: backupOwner?.id || active.email || '',
          lastAutoSwitchTo: target.id
        }, state.autoSwitch);
      }
      saveState(state);
      // Persist latest UI preferences to disk seed before Antigravity restarts on a new random localhost port
      try { syncPrismPrefsSeed({ writeExtensionSeed: true }); } catch {}

      const autoBackupNote = autoCapturedActive
        ? `已先自动备份原未捕获账号 (${autoCapturedActive.email}) 防丢；`
        : '';
      return {
        ok: true,
        dryRun: false,
        restartRequired: true,
        fromEmail: active.email || '',
        backedUpTo: swapRes.backedUpTo,
        autoCapturedActive,
        target,
        snapshot: snapshotRes?.snapshot || null,
        memoryEntry: snapshotRes?.memoryEntry || null,
        externalMemoryPrompt: snapshotRes?.memoryEntry && handoffMemory
          ? handoffMemory.formatExternalMemoryStorePrompt(snapshotRes.memoryEntry)
          : '',
        resumePrompt: snapshotRes?.memoryEntry && handoffMemory
          ? handoffMemory.formatResumePrompt(snapshotRes.memoryEntry)
          : '',
        message: `${autoBackupNote}凭据已安全切换至 ${target.alias} (${target.email})；本地会话 SQLite 与 brain 记录 100% 未修改。请重载或重启 Antigravity 生效，重启后底部回跳条可一键返回原会话。`
      };
    } finally {
      releaseLock();
    }
  }

  function deleteAccount(accountId) {
    const cleanId = sanitizeAccountId(accountId);
    const releaseLock = acquireSwitchLock(`delete:${cleanId}`);
    try {
      const state = loadState();
      const idx = state.accounts.findIndex((a) => a.id === cleanId);
      if (idx === -1) {
        throw Object.assign(new Error(`未找到账号槽位: ${cleanId}`), { code: 'ACCOUNT_NOT_FOUND' });
      }
      const removed = state.accounts[idx];
      vault.deleteSaved(cleanId);
      state.accounts.splice(idx, 1);
      if (state.activeAccountId === cleanId) {
        state.activeAccountId = '';
      }
      if (state.pendingSwitch && state.pendingSwitch.targetId === cleanId) {
        state.pendingSwitch = null;
      }
      saveState(state);
      return {
        ok: true,
        removed,
        note: '仅移除隔离备份与元数据，当前活跃登录态、本地会话与 brain 记录均未改动。'
      };
    } finally {
      releaseLock();
    }
  }

  function verifyDataIntegrity() {
    const state = loadState();
    const vaultProbe = vault.probe();
    let brainSessionCount = 0;
    const brainExists = fs.existsSync(brainDir);
    if (brainExists) {
      try {
        brainSessionCount = fs.readdirSync(brainDir, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
      } catch {
        brainSessionCount = 0;
      }
    }
    let activeOk = false;
    let activeEmail = '';
    if (vaultProbe.supported) {
      try {
        const active = vault.inspectActive();
        activeOk = Boolean(active.exists);
        activeEmail = active.email || '';
      } catch {
        activeOk = false;
      }
    }
    return {
      ok: true,
      isolatedStateDir: stateDir,
      enabled: state.enabled,
      brainDir,
      brainExists,
      brainSessionCount,
      lockActive: fs.existsSync(lockFile),
      vaultBackend: vaultProbe.backend,
      vaultReady: vaultProbe.ok,
      activeCredentialPresent: activeOk,
      activeEmail,
      accountCount: state.accounts.length,
      guarantees: [
        '不读写 Antigravity 本地 SQLite 会话数据库',
        '不修改 ~/.gemini/antigravity/brain/ 对话与产物',
        '所有备份凭据仅存 OS 原生凭据库，零明文落盘'
      ]
    };
  }

  return {
    stateDir,
    getStatus,
    getStatusAsync,
    setEnabled,
    captureCurrentAccount,
    updateAccount,
    syncActiveAccountQuota,
    configureExternalQuotaSource,
    syncExternalQuotaSource,
    syncPrismPrefsSeed,
    pickRecommendedTarget,
    evaluateAutoSwitch,
    saveHandoffSnapshot,
    switchAccount,
    deleteAccount,
    verifyDataIntegrity
  };
}
