/**
 * Clean-Room Opt-In Local Codex CLI External Subagent Engine for Anti-Claude Prism Suite.
 *
 * Security & privacy invariants:
 * - Default OFF (enabled: false). Requires explicit user opt-in in Prism Workbench before execution.
 * - NEVER reads, copies, or logs `~/.codex/auth.json`, `config.toml`, API keys, or OAuth tokens.
 * - Delegates strictly to the user's local `codex exec` CLI binary (consuming the user's independent Codex quota).
 * - Dual-explicit ceiling for `full-access`: requires BOTH persisted `allowFullAccessCeiling: true`
 *   AND per-call `permission: 'full-access'`; omitted permission defaults to `workspace-write`.
 * - Blocks executing inside sensitive credential directories (`.codex`, `.claude`, `.cc-switch`, `.ssh`, `.gnupg`).
 * - Bounded concurrency, hard timeout process-tree cleanup, prompt passed via stdin (never shell-interpolated argv).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { isSensitiveFilePath, redactSensitiveText, safeRealpathSync } from './redact-shared.mjs';

const CONFIG_SCHEMA = 1;
const VALID_PERMISSIONS = new Set(['read-only', 'workspace-write', 'full-access']);
const MAX_STORED_TASKS = 24;
const PROBE_CACHE_TTL_MS = 60_000;
const SENSITIVE_DIR_RE = /(?:^|[\\/])\.(?:codex|claude|cc-switch|ssh|gnupg|aws|kube|docker|azure|gemini)(?:[\\/]|$)|(?:^|[\\/])prism-suite(?:[\\/]|$)/i;
const WIN_BATCH_META_RE = /[&|<>^%!"\r\n\0()]/;
const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,127}$/;

function clampInt(val, min, max, fallback) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function defaultCodexSubagentConfig() {
  return {
    schema: CONFIG_SCHEMA,
    enabled: false,
    defaultPermission: 'workspace-write',
    allowFullAccessCeiling: false,
    defaultWorktree: false,
    defaultEphemeral: false,
    defaultTimeoutSec: 300,
    maxConcurrent: 2,
    defaultModel: ''
  };
}

function normalizeConfig(raw, prev = null) {
  const base = prev && typeof prev === 'object' ? { ...defaultCodexSubagentConfig(), ...prev } : defaultCodexSubagentConfig();
  if (!raw || typeof raw !== 'object') return base;
  const defPerm = raw.defaultPermission === 'read-only' ? 'read-only' : (raw.defaultPermission === 'workspace-write' ? 'workspace-write' : base.defaultPermission);
  const rawModel = raw.defaultModel !== undefined ? String(raw.defaultModel || '').trim().slice(0, 64) : base.defaultModel;
  const safeModel = /^[a-zA-Z0-9._:/-]*$/.test(rawModel) ? rawModel : base.defaultModel;
  return {
    schema: CONFIG_SCHEMA,
    enabled: raw.enabled === undefined ? Boolean(base.enabled) : Boolean(raw.enabled),
    defaultPermission: defPerm,
    allowFullAccessCeiling: raw.allowFullAccessCeiling === undefined ? Boolean(base.allowFullAccessCeiling) : Boolean(raw.allowFullAccessCeiling),
    defaultWorktree: raw.defaultWorktree === undefined ? Boolean(base.defaultWorktree) : Boolean(raw.defaultWorktree),
    defaultEphemeral: raw.defaultEphemeral === undefined ? Boolean(base.defaultEphemeral) : Boolean(raw.defaultEphemeral),
    defaultTimeoutSec: raw.defaultTimeoutSec === undefined ? clampInt(base.defaultTimeoutSec, 30, 900, 300) : clampInt(raw.defaultTimeoutSec, 30, 900, 300),
    maxConcurrent: raw.maxConcurrent === undefined ? clampInt(base.maxConcurrent, 1, 4, 2) : clampInt(raw.maxConcurrent, 1, 4, 2),
    defaultModel: safeModel
  };
}

function writeJsonAtomic0600(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.prism-codex-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  const body = `${JSON.stringify(obj, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, body, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmpPath, 0o600); } catch {}
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

function detectIsWsl(platform = process.platform, env = process.env) {
  if (platform !== 'linux') return false;
  if (env && (env.WSL_DISTRO_NAME || env.WSL_INTEROP)) return true;
  try {
    return /microsoft|wsl/i.test(fs.readFileSync('/proc/version', 'utf8'));
  } catch {
    return false;
  }
}

export function wslPathToWindows(p, distro = '') {
  const s = String(p || '').trim();
  const m = s.match(/^\/mnt\/([a-zA-Z])(?:\/(.*))?$/);
  if (m) {
    const drive = m[1].toUpperCase();
    const rest = (m[2] || '').replace(/\//g, '\\');
    return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
  }
  if (s.startsWith('/')) {
    const d = String(distro || process.env.WSL_DISTRO_NAME || '').trim();
    if (d && /^[a-zA-Z0-9._-]+$/.test(d)) {
      const rest = s.replace(/^\/+/, '').replace(/\//g, '\\');
      return rest ? `\\\\wsl.localhost\\${d}\\${rest}` : `\\\\wsl.localhost\\${d}`;
    }
  }
  return s;
}

function resolveWslWindowsTempDir(env = process.env) {
  const candidates = [];
  const winTemp = String(env?.TEMP || env?.TMP || '').trim();
  const driveMatch = winTemp.match(/^([a-zA-Z]):[\\/](.*)$/);
  if (driveMatch) {
    const drv = driveMatch[1].toLowerCase();
    const rest = driveMatch[2].replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    candidates.push(rest ? `/mnt/${drv}/${rest}` : `/mnt/${drv}`);
  }
  try {
    const usersRoot = '/mnt/c/Users';
    if (fs.existsSync(usersRoot)) {
      const skip = new Set(['public', 'default', 'default user', 'all users']);
      for (const name of fs.readdirSync(usersRoot)) {
        if (skip.has(name.toLowerCase())) continue;
        candidates.push(path.join(usersRoot, name, 'AppData', 'Local', 'Temp'));
      }
    }
  } catch {}
  candidates.push('/mnt/c/Windows/Temp');

  for (const dir of candidates) {
    try {
      const st = fs.statSync(dir);
      if (!st.isDirectory()) continue;
      fs.accessSync(dir, fs.constants.W_OK | fs.constants.R_OK);
      return dir;
    } catch {}
  }
  return '';
}

export function resolveSandboxFlagForPermission(requestedPerm, config) {
  const cfg = normalizeConfig(config);
  const raw = requestedPerm === undefined || requestedPerm === null || String(requestedPerm).trim() === ''
    ? cfg.defaultPermission
    : String(requestedPerm).trim().toLowerCase();
  if (!VALID_PERMISSIONS.has(raw)) {
    throw Object.assign(new Error(`不支持的 Codex 权限档位: ${raw}（仅允许 read-only / workspace-write / full-access）`), {
      code: 'UNSUPPORTED_PERMISSION'
    });
  }
  if (raw === 'full-access') {
    if (!cfg.allowFullAccessCeiling) {
      throw Object.assign(
        new Error('已拒绝 full-access：需先在「Prism 工作台 → 监控统计 → Codex 外部子代理」显式开启全局 full-access 上限，且单次调用显式声明 permission="full-access"'),
        { code: 'FULL_ACCESS_DENIED' }
      );
    }
    return { permission: 'full-access', sandboxFlag: 'danger-full-access' };
  }
  return { permission: raw, sandboxFlag: raw };
}

export function validateCodexTaskCwd(rawCwd, fallbackCwd = '') {
  const cand = String(rawCwd || fallbackCwd || '').trim();
  if (!cand) {
    throw Object.assign(new Error('必须指定有效的目标工作目录 (cwd)'), { code: 'INVALID_CWD' });
  }
  if (/[\x00-\x1f]/.test(cand)) {
    throw Object.assign(new Error('工作目录包含非法控制字符'), { code: 'INVALID_CWD' });
  }
  const resolved = path.resolve(cand);
  const homeResolved = path.resolve(os.homedir());
  const isBlockedDir = (p) => {
    if (!p) return false;
    if (SENSITIVE_DIR_RE.test(p) || isSensitiveFilePath(p, { forWrite: true })) return true;
    const normP = process.platform === 'win32' ? p.toLowerCase() : p;
    const normHome = process.platform === 'win32' ? homeResolved.toLowerCase() : homeResolved;
    return normP === normHome;
  };
  if (isBlockedDir(resolved)) {
    throw Object.assign(new Error('安全红线：禁止在凭据、密钥、Prism 状态目录或用户主目录根路径中运行 Codex 外部子代理'), { code: 'SENSITIVE_CWD_BLOCKED' });
  }
  let st;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw Object.assign(new Error(`工作目录不存在: ${resolved}`), { code: 'CWD_NOT_FOUND' });
  }
  if (!st.isDirectory()) {
    throw Object.assign(new Error(`指定路径不是目录: ${resolved}`), { code: 'INVALID_CWD' });
  }
  let real = resolved;
  try {
    real = safeRealpathSync(resolved);
  } catch {}
  if (real !== resolved && isBlockedDir(real)) {
    throw Object.assign(new Error('安全红线：目标目录经符号链接/联接指向受保护目录，已拒绝执行'), { code: 'SENSITIVE_CWD_BLOCKED' });
  }
  return real;
}

export function buildCodexExecArgs({
  cwd,
  sandboxFlag,
  model = '',
  reasoningEffort = '',
  disableMcp = false,
  images = [],
  worktree = false,
  ephemeral = false,
  resumeSessionId = '',
  outputFile = '',
  useWindowsPaths = false,
  wslDistro = ''
} = {}) {
  const normPath = (p) => (useWindowsPaths ? wslPathToWindows(p, wslDistro) : p);
  const args = ['exec'];
  const cleanResume = String(resumeSessionId || '').trim();
  if (cleanResume) {
    if (!SESSION_ID_RE.test(cleanResume)) {
      throw Object.assign(new Error('无效的 Codex 会话恢复 ID'), { code: 'INVALID_RESUME_ID' });
    }
    args.push('resume', cleanResume);
  }
  args.push('--json', '--skip-git-repo-check', '-s', sandboxFlag);
  const cleanEffort = String(reasoningEffort || '').trim().toLowerCase();
  if (cleanEffort && /^(minimal|low|medium|high|xhigh|max)$/.test(cleanEffort)) {
    args.push('-c', `model_reasoning_effort=${cleanEffort}`);
  }
  if (disableMcp) {
    args.push('-c', 'mcp_servers={}');
  }
  if (cwd && !cleanResume) {
    args.push('-C', normPath(cwd));
  }
  if (worktree && !cleanResume) {
    args.push('--worktree');
  }
  if (ephemeral && !cleanResume) {
    args.push('--ephemeral');
  }
  const cleanModel = String(model || '').trim();
  if (cleanModel && /^[a-zA-Z0-9._:/-]+$/.test(cleanModel)) {
    args.push('-m', cleanModel);
  }
  if (Array.isArray(images)) {
    for (const img of images.slice(0, 4)) {
      const cleanImg = String(img || '').trim();
      if (cleanImg && !/[\x00-\x1f]/.test(cleanImg) && fs.existsSync(cleanImg)) {
        args.push('-i', normPath(cleanImg));
      }
    }
  }
  if (outputFile) {
    args.push('-o', normPath(outputFile));
  }
  // Always read prompt from stdin ('-') to prevent shell/argv injection or length truncation
  args.push('-');
  return args;
}

export function parseCodexJsonlEvents(rawText = '') {
  let sessionId = '';
  let lastAgentMessage = '';
  let errorText = '';
  let eventCount = 0;
  const lines = String(rawText || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line[0] !== '{') continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    eventCount += 1;
    if (!sessionId) {
      const sid = ev.thread_id || ev.session_id || ev.thread?.id || ev.payload?.id || '';
      if (typeof sid === 'string' && SESSION_ID_RE.test(sid)) sessionId = sid;
    }
    if (ev.type === 'error' || ev.type === 'turn.failed') {
      const msg = ev.message || ev.error?.message || '';
      if (typeof msg === 'string' && msg.trim()) errorText = msg.trim();
    }
    if (ev.type === 'item.completed' && ev.item && ev.item.type === 'agent_message' && typeof ev.item.text === 'string') {
      lastAgentMessage = ev.item.text.trim();
    } else if (typeof ev.last_agent_message === 'string' && ev.last_agent_message.trim()) {
      lastAgentMessage = ev.last_agent_message.trim();
    }
  }
  return { sessionId, lastAgentMessage, errorText, eventCount };
}

export function resolveWinCmdBinary(platform = process.platform, isWsl = false, existsFn = fs.existsSync, env = process.env) {
  if (platform === 'win32') {
    const comSpec = String(env?.ComSpec || env?.COMSPEC || '').trim();
    if (comSpec && existsFn(comSpec)) return comSpec;
    const sysRoot = String(env?.SystemRoot || env?.WINDIR || 'C:\\Windows').trim();
    const sysCmd = path.win32.join(sysRoot, 'System32', 'cmd.exe');
    return existsFn(sysCmd) ? sysCmd : 'cmd.exe';
  }
  if (isWsl) {
    const wslCmd = '/mnt/c/Windows/System32/cmd.exe';
    return existsFn(wslCmd) ? wslCmd : 'cmd.exe';
  }
  return '';
}

export function createCodexSubagentManager({
  stateDir = path.join(os.homedir(), '.gemini', 'antigravity', 'prism-suite'),
  defaultRoot = '',
  platform = process.platform,
  env = process.env,
  spawnImpl = spawn,
  probeImpl = null
} = {}) {
  const configFile = path.join(stateDir, 'codex-subagent.json');
  const tasksFile = path.join(stateDir, 'codex-subagent-tasks.json');
  let historyStamp = '';
  let heartbeat;
  const isWsl = detectIsWsl(platform, env);
  const tasks = new Map(); // id -> taskRecord
  const activeChildren = new Map(); // id -> { child, timer, outFile }
  let probeCache = { at: 0, value: null };

  function loadConfig({ throwOnReadError = false } = {}) {
    const base = defaultCodexSubagentConfig();
    if (!fs.existsSync(configFile)) return base;
    try {
      const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, ''));
      return normalizeConfig(parsed);
    } catch (err) {
      if (throwOnReadError) {
        throw Object.assign(
          new Error(`读取现有 codex-subagent.json 失败，已中止覆盖保存以防清空设置: ${String(err?.message || err).slice(0, 120)}`),
          { code: 'CONFIG_READ_FAILED_WRITE_BLOCKED' }
        );
      }
      return base;
    }
  }

  function saveConfig(patch) {
    const next = normalizeConfig(patch, loadConfig({ throwOnReadError: true }));
    writeJsonAtomic0600(configFile, next);
    return next;
  }

  function resolveCliInvocation() {
    if (typeof probeImpl === 'function') {
      const custom = probeImpl();
      if (custom && custom.available) return custom;
    }
    // 1. Native codex on PATH (Windows/macOS/Linux)
    if (platform !== 'win32') {
      const nativeCheck = spawnSync('codex', ['--version'], {
        encoding: 'utf8',
        timeout: 12000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      if (nativeCheck && nativeCheck.status === 0) {
        const ver = String(nativeCheck.stdout || nativeCheck.stderr || '').trim().split(/\r?\n/)[0] || 'codex';
        return { available: true, mode: 'native', command: 'codex', useWindowsPaths: false, version: ver };
      }
    }
    // 2. Windows native or WSL -> Windows npm codex.cmd fallback (also works when WSL appendWindowsPath=false)
    const winCmd = resolveWinCmdBinary(platform, isWsl, fs.existsSync, env);
    if (winCmd) {
      const winCheck = spawnSync(winCmd, ['/d', '/s', '/c', 'codex --version'], {
        encoding: 'utf8',
        timeout: 12000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      if (winCheck && winCheck.status === 0) {
        const ver = String(winCheck.stdout || winCheck.stderr || '').trim().split(/\r?\n/)[0] || 'codex';
        return {
          available: true,
          mode: isWsl ? 'wsl-win-cmd' : 'win-cmd',
          command: winCmd,
          useWindowsPaths: isWsl,
          version: ver
        };
      }
    }
    return { available: false, mode: 'unavailable', command: '', useWindowsPaths: false, version: '' };
  }

  function probe({ force = false } = {}) {
    const now = Date.now();
    if (!force && probeCache.value && now - probeCache.at < PROBE_CACHE_TTL_MS) {
      return { ...probeCache.value };
    }
    const res = resolveCliInvocation();
    probeCache = { at: now, value: res };
    return { ...res };
  }

  function newestFirst(a, b) {
    return Date.parse(b.startedAt) - Date.parse(a.startedAt);
  }

  function trimTaskHistory() {
    const sorted = [...tasks.values()].sort(newestFirst);
    for (const rec of sorted.slice(MAX_STORED_TASKS)) {
      if (!activeChildren.has(rec.id)) tasks.delete(rec.id);
    }
    return sorted.slice(0, MAX_STORED_TASKS);
  }

  function mergeTaskHistory(force = false) {
    const stat = fs.statSync(tasksFile, { throwIfNoEntry: false });
    if (!stat) {
      historyStamp = '';
      return;
    }
    const stamp = stat.mtimeMs + ':' + stat.size;
    if (!force && stamp === historyStamp) return;
    const data = JSON.parse(fs.readFileSync(tasksFile, 'utf8').replace(/^\uFEFF/, ''));
    if (data?.schema !== 1 || !Array.isArray(data.tasks)) throw new Error('Invalid Codex history');
    for (const rec of data.tasks) {
      if (!rec?.id || !Number.isFinite(Date.parse(rec.startedAt))) continue;
      // Keep local child references and full-length results, including a just-finished task.
      if (activeChildren.has(rec.id) || tasks.get(rec.id)?.local) continue;
      tasks.set(rec.id, { ...sanitizeTaskView(rec), lastActiveAt: rec.lastActiveAt || data.updatedAt || rec.startedAt });
    }
    historyStamp = stamp;
  }

  function interruptOrphans(timeoutSec) {
    const now = Date.now();
    let changed = false;
    for (const rec of tasks.values()) {
      if (rec.status !== 'running' || activeChildren.has(rec.id)) continue;
      if (now - Date.parse(rec.startedAt) <= (timeoutSec + 60) * 1000 &&
          now - Date.parse(rec.lastActiveAt) <= 30_000) continue;
      rec.status = 'interrupted';
      rec.finishedAt = new Date(now).toISOString();
      if (!rec.error) rec.error = '所属 MCP 进程已重启或退出，任务未收到完成回调';
      changed = true;
    }
    return changed;
  }

  function refreshTaskHistory(config = loadConfig()) {
    try {
      mergeTaskHistory();
      trimTaskHistory();
      // Time passes even when the cached file hasn't changed.
      if (interruptOrphans(config.defaultTimeoutSec)) persistTaskHistory();
    } catch {} // History is optional; keep the in-memory view on read failure.
  }

  function persistTaskHistory() {
    // Serialize the read/merge/rename transaction, not just the final rename.
    const lock = tasksFile + '.lock';
    let fd;
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      for (let attempt = 0; ; attempt++) {
        try {
          fd = fs.openSync(lock, 'wx', 0o600);
          break;
        } catch (err) {
          if (err.code !== 'EEXIST' || attempt >= 10) return;
          const stat = fs.statSync(lock, { throwIfNoEntry: false });
          if (stat && Date.now() - stat.mtimeMs > 30_000) fs.unlinkSync(lock);
          else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
      }
      mergeTaskHistory(true);
      interruptOrphans(loadConfig().defaultTimeoutSec);
      const updatedAt = new Date().toISOString();
      const records = trimTaskHistory().map(rec => {
        const view = sanitizeTaskView(rec);
        view.promptPreview = redactSensitiveText(view.promptPreview);
        view.output = redactSensitiveText(view.output).slice(0, 4000);
        view.error = redactSensitiveText(view.error).slice(0, 1000);
        // Only the owner may renew a running task's lease.
        if (view.status === 'running') view.lastActiveAt = activeChildren.has(rec.id) ? updatedAt : rec.lastActiveAt;
        return view;
      });
      writeJsonAtomic0600(tasksFile, { schema: 1, updatedAt, tasks: records });
      historyStamp = '';
    } catch {} finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
        try { fs.unlinkSync(lock); } catch {}
      }
    }
  }

  function childStateChanged() {
    if (activeChildren.size && !heartbeat) {
      heartbeat = setInterval(persistTaskHistory, 10_000);
      heartbeat.unref();
    } else if (!activeChildren.size) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    trimTaskHistory();
    persistTaskHistory();
  }

  function sanitizeTaskView(rec) {
    if (!rec) return null;
    return {
      id: rec.id,
      status: rec.status,
      permission: rec.permission,
      cwd: rec.cwd,
      model: rec.model || '',
      worktree: Boolean(rec.worktree),
      ephemeral: Boolean(rec.ephemeral),
      sessionId: rec.sessionId || '',
      promptPreview: rec.promptPreview,
      startedAt: rec.startedAt,
      finishedAt: rec.finishedAt || '',
      durationMs: rec.finishedAt
        ? Math.max(0, Date.parse(rec.finishedAt) - Date.parse(rec.startedAt))
        : Math.max(0, Date.now() - Date.parse(rec.startedAt)),
      exitCode: rec.exitCode,
      output: rec.output || '',
      error: rec.error || ''
    };
  }

  function getStatus({ forceProbe = false } = {}) {
    const config = loadConfig();
    refreshTaskHistory(config);
    const cli = probe({ force: forceProbe });
    const list = Array.from(tasks.values())
      .sort(newestFirst)
      .map(sanitizeTaskView);
    return {
      ok: true,
      config,
      cli,
      runningCount: Math.max(activeChildren.size, list.filter((t) => t.status === 'running').length),
      tasks: list
    };
  }

  function cancelTask(taskId) {
    const id = String(taskId || '').trim();
    refreshTaskHistory();
    const rec = tasks.get(id);
    if (!rec) {
      return { ok: false, code: 'TASK_NOT_FOUND', error: `未找到 Codex 子代理任务: ${id}` };
    }
    const handle = activeChildren.get(id);
    if (!handle) {
      if (rec.status === 'running') {
        return {
          ok: false,
          code: 'TASK_OWNED_BY_OTHER_PROCESS',
          error: '该 Codex 任务由另一个 MCP 进程持有并仍在运行，无法从当前进程直接中止',
          task: sanitizeTaskView(rec)
        };
      }
      return { ok: true, alreadyFinished: true, task: sanitizeTaskView(rec) };
    }
    if (handle.timer) clearTimeout(handle.timer);
    activeChildren.delete(id);
    rec.status = 'cancelled';
    rec.finishedAt = new Date().toISOString();
    rec.error = '已由用户手动中止';
    childStateChanged();
    try { handle.child.kill('SIGTERM'); } catch {}
    setTimeout(() => {
      try { handle.child.kill('SIGKILL'); } catch {}
    }, 1500);
    if (handle.outFile) {
      try { fs.rmSync(handle.outFile, { force: true }); } catch {}
    }
    return { ok: true, cancelled: true, task: sanitizeTaskView(rec) };
  }

  function runTask({
    prompt = '',
    cwd = '',
    permission,
    model = '',
    images = [],
    worktree,
    ephemeral,
    resumeSessionId = '',
    timeoutSec,
    wait = false
  } = {}) {
    const cfg = loadConfig();
    if (!cfg.enabled) {
      throw Object.assign(
        new Error('Codex 外部子代理当前处于默认关闭状态，请先在「Prism 工作台 → 监控统计」中显式开启'),
        { code: 'CODEX_SUBAGENT_DISABLED' }
      );
    }
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt || cleanPrompt.length < 2) {
      throw Object.assign(new Error('任务指令过短，请提供清晰的执行目标'), { code: 'INVALID_PROMPT' });
    }
    if (cleanPrompt.length > 24000) {
      throw Object.assign(new Error('单次任务指令超过 24,000 字符上限，请精简后再派发'), { code: 'PROMPT_TOO_LONG' });
    }
    if (activeChildren.size >= cfg.maxConcurrent) {
      throw Object.assign(
        new Error(`当前已有 ${activeChildren.size} 个 Codex 外部子代理运行中（上限 ${cfg.maxConcurrent}），请等待完成或先取消旧任务`),
        { code: 'MAX_CONCURRENT_REACHED' }
      );
    }

    const { permission: effPerm, sandboxFlag } = resolveSandboxFlagForPermission(permission, cfg);
    const resolvedCwd = validateCodexTaskCwd(cwd, defaultRoot);
    const cli = probe({ force: false });
    if (!cli.available) {
      throw Object.assign(new Error('未在本机检测到可用的 codex CLI，请确认已安装并登录 Codex CLI'), {
        code: 'CODEX_CLI_NOT_FOUND'
      });
    }

    const useWorktree = worktree === undefined ? Boolean(cfg.defaultWorktree) : Boolean(worktree);
    const useEphemeral = ephemeral === undefined ? Boolean(cfg.defaultEphemeral) : Boolean(ephemeral);
    const effModel = String(model || cfg.defaultModel || '').trim();
    const effTimeoutMs = clampInt(timeoutSec ?? cfg.defaultTimeoutSec, 30, 900, cfg.defaultTimeoutSec) * 1000;
    const id = `cdx-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const wslDistro = String(env?.WSL_DISTRO_NAME || '').trim();
    const outBaseDir = cli.useWindowsPaths ? (resolveWslWindowsTempDir(env) || os.tmpdir()) : os.tmpdir();
    const outFile = path.join(outBaseDir, `prism-${id}.last.txt`);
    const codexArgs = buildCodexExecArgs({
      cwd: resolvedCwd,
      sandboxFlag,
      model: effModel,
      reasoningEffort: 'medium',
      disableMcp: true,
      images,
      worktree: useWorktree,
      ephemeral: useEphemeral,
      resumeSessionId,
      outputFile: outFile,
      useWindowsPaths: Boolean(cli.useWindowsPaths),
      wslDistro
    });

    const spawnCmd = cli.mode === 'native' ? cli.command : cli.command;
    if (cli.mode !== 'native') {
      for (const arg of codexArgs) {
        if (WIN_BATCH_META_RE.test(String(arg))) {
          throw Object.assign(
            new Error('安全红线：Windows cmd.exe 启动参数包含批处理元字符 (& | < > ^ % ! " ())，已拒绝执行以防命令注入'),
            { code: 'UNSAFE_CMD_METACHAR' }
          );
        }
      }
    }
    const spawnArgs = cli.mode === 'native'
      ? codexArgs
      : ['/d', '/s', '/c', 'codex', ...codexArgs];
    const spawnCwd = cli.useWindowsPaths && !/^\/mnt\/[a-zA-Z](?:\/|$)/.test(resolvedCwd)
      ? (fs.existsSync('/mnt/c') ? '/mnt/c' : resolvedCwd)
      : resolvedCwd;

    const taskRec = {
      local: true,
      id,
      status: 'running',
      permission: effPerm,
      cwd: resolvedCwd,
      model: effModel,
      worktree: useWorktree,
      ephemeral: useEphemeral,
      sessionId: String(resumeSessionId || '').trim(),
      promptPreview: cleanPrompt.replace(/\s+/g, ' ').slice(0, 140),
      startedAt: new Date().toISOString(),
      finishedAt: '',
      exitCode: null,
      output: '',
      error: ''
    };
    tasks.set(id, taskRec);

    let stdoutBuf = '';
    let stderrBuf = '';
    let child;
    try {
      child = spawnImpl(spawnCmd, spawnArgs, {
        cwd: spawnCwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (err) {
      taskRec.status = 'failed';
      taskRec.finishedAt = new Date().toISOString();
      taskRec.error = String(err?.message || err).slice(0, 800);
      childStateChanged();
      throw err;
    }

    const completionPromise = new Promise((resolve) => {
      let settled = false;
      const finish = (status, exitCode, errMsg = '') => {
        if (settled) return;
        settled = true;
        const h = activeChildren.get(id);
        if (h && h.timer) clearTimeout(h.timer);
        activeChildren.delete(id);

        const parsed = parseCodexJsonlEvents(stdoutBuf);
        if (parsed.sessionId) taskRec.sessionId = parsed.sessionId;
        let finalOut = parsed.lastAgentMessage || '';
        if (!finalOut && fs.existsSync(outFile)) {
          try { finalOut = fs.readFileSync(outFile, 'utf8').trim(); } catch {}
        }
        try { fs.rmSync(outFile, { force: true }); } catch {}

        if (taskRec.status === 'running') {
          taskRec.status = status;
          taskRec.finishedAt = new Date().toISOString();
          taskRec.exitCode = exitCode;
          taskRec.output = finalOut.slice(0, 16000);
          const baseErr = errMsg || parsed.errorText || (status === 'failed' ? stderrBuf.trim().slice(-600) : '');
          const combinedErr = (errMsg && parsed.errorText && !errMsg.includes(parsed.errorText))
            ? `${errMsg}（最近上游事件：${parsed.errorText}）`
            : baseErr;
          taskRec.error = combinedErr.slice(0, 800);
          childStateChanged();
        }
        resolve({ ok: taskRec.status === 'completed', task: sanitizeTaskView(taskRec) });
      };

      const timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch {}
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1500);
        finish('timeout', null, `执行超过 ${Math.round(effTimeoutMs / 1000)} 秒已自动超时回收`);
      }, effTimeoutMs);

      activeChildren.set(id, { child, timer, outFile });
      childStateChanged();

      child.stdout?.on('data', (chunk) => {
        if (stdoutBuf.length < 512_000) stdoutBuf += String(chunk);
      });
      child.stderr?.on('data', (chunk) => {
        if (stderrBuf.length < 128_000) stderrBuf += String(chunk);
      });
      child.on('error', (err) => {
        finish('failed', -1, String(err?.message || err));
      });
      child.on('close', (code) => {
        finish(code === 0 ? 'completed' : 'failed', code);
      });
      try {
        child.stdin?.write(`${cleanPrompt}\n`, 'utf8');
        child.stdin?.end();
      } catch {}
    });

    if (wait) {
      return completionPromise;
    }
    return Promise.resolve({
      ok: true,
      started: true,
      task: sanitizeTaskView(taskRec)
    });
  }

  refreshTaskHistory();

  return {
    configFile,
    tasksFile,
    getConfig: loadConfig,
    setConfig: saveConfig,
    probe,
    getStatus,
    getTask(id) {
      refreshTaskHistory();
      return sanitizeTaskView(tasks.get(String(id || '').trim()));
    },
    runTask,
    cancelTask
  };
}
