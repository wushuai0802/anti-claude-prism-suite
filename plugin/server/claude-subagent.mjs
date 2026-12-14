/**
 * Opt-in local Claude Code subprocess; never reads CLI credentials or configuration.
 * Permission modes/tool allowlists are NOT an OS sandbox. Hooks are disabled and
 * MCP is replaced with an empty strict config; full access needs two explicit gates.
 * Native CLI authentication still uses the user's own Claude Code configuration.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { spawn, spawnSync } from 'node:child_process';
import { redactSensitiveText } from './redact-shared.mjs';
import { validateCodexTaskCwd, wslPathToWindows } from './codex-subagent.mjs';

const CONFIG_SCHEMA = 1;
const VALID_PERMISSIONS = new Set(['read-only', 'workspace-write', 'full-access']);
const MAX_STORED_TASKS = 24;
const PROBE_CACHE_TTL_MS = 60_000;
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function clampInt(val, min, max, fallback) {
  const number = Math.round(Number(val));
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

function defaultClaudeSubagentConfig() {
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
  const base = prev && typeof prev === 'object' ? { ...defaultClaudeSubagentConfig(), ...prev } : defaultClaudeSubagentConfig();
  if (!raw || typeof raw !== 'object') return base;
  const defPerm = raw.defaultPermission === 'read-only' ? 'read-only' : (raw.defaultPermission === 'workspace-write' ? 'workspace-write' : base.defaultPermission);
  const rawModel = raw.defaultModel !== undefined ? String(raw.defaultModel || '').trim().slice(0, 64) : base.defaultModel;
  const safeModel = (!rawModel || (/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(rawModel) && redactSensitiveText(rawModel) === rawModel)) ? rawModel : base.defaultModel;
  return {
    schema: CONFIG_SCHEMA,
    enabled: raw.enabled === undefined ? base.enabled === true : raw.enabled === true,
    defaultPermission: defPerm,
    allowFullAccessCeiling: raw.allowFullAccessCeiling === undefined ? base.allowFullAccessCeiling === true : raw.allowFullAccessCeiling === true,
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
  const tmpPath = path.join(dir, `.prism-claude-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`);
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

// Return Windows init paths to the host namespace before checks and resume.
export function claudeHostPath(value, distro = '') {
  const input = String(value || '').trim();
  if (!distro) return input;
  const drive = input.match(/^([a-z]):[\\/](.*)$/i);
  if (drive) return '/mnt/' + drive[1].toLowerCase() + '/' + drive[2].replaceAll('\\', '/');
  const unc = input.match(/^\\\\wsl(?:\.localhost|\$)\\([^\\]+)\\(.*)$/i);
  if (unc && unc[1].toLowerCase() === distro.toLowerCase()) return '/' + unc[2].replaceAll('\\', '/');
  return input;
}

export function validateClaudeTaskCwd(rawCwd, fallbackCwd = '') {
  const cwd = claudeHostPath(rawCwd || fallbackCwd, process.platform === 'linux' ? process.env.WSL_DISTRO_NAME : '');
  try {
    const resolved = validateCodexTaskCwd(cwd);
    if (resolved === path.parse(resolved).root || /^(?:\/mnt\/[a-z]|(?:[a-z]:|\/mnt\/[a-z])[/\\]Users[/\\][^/\\]+)[/\\]?$/i.test(resolved)) {
      throw Object.assign(new Error('禁止在磁盘根目录或用户主目录中运行 Claude 子代理'), { code: 'SENSITIVE_CWD_BLOCKED' });
    }
    return resolved;
  }
  catch (error) {
    error.message = error.message.replaceAll('Codex', 'Claude');
    throw error;
  }
}

export function resolveClaudePermission(requested, config) {
  const cfg = normalizeConfig(config);
  const permission = String(requested || cfg.defaultPermission).trim().toLowerCase();
  if (!VALID_PERMISSIONS.has(permission)) {
    throw Object.assign(new Error('不支持的 Claude 权限档位'), { code: 'UNSUPPORTED_PERMISSION' });
  }
  if (permission === 'full-access' && (!cfg.allowFullAccessCeiling || requested !== 'full-access')) {
    throw Object.assign(new Error('full-access 必须在工作台开启全局上限，并在本次调用中显式声明'), { code: 'FULL_ACCESS_DENIED' });
  }
  return { permission, permissionMode: { 'read-only': 'plan', 'workspace-write': 'acceptEdits', 'full-access': 'bypassPermissions' }[permission] };
}

export function buildClaudePrintArgs({ permission = 'workspace-write', model = '', worktree = false,
  worktreeName = 'prism-claude', ephemeral = false, resumeSessionId = '', mcpConfigFile, settingsFile } = {}) {
  const modes = { 'read-only': 'plan', 'workspace-write': 'acceptEdits', 'full-access': 'bypassPermissions' };
  if (!VALID_PERMISSIONS.has(permission)) throw Object.assign(new Error('不支持的 Claude 权限档位'), { code: 'UNSUPPORTED_PERMISSION' });
  if (!mcpConfigFile || !settingsFile) throw new Error('Claude 启动必须提供隔离的 MCP 和权限配置');
  const resume = String(resumeSessionId || '').trim();
  if (resume && !SESSION_ID_RE.test(resume)) throw Object.assign(new Error('无效的 Claude 会话 ID'), { code: 'INVALID_RESUME_ID' });
  if (resume && (ephemeral || worktree)) throw Object.assign(new Error('续接不能同时新建 worktree 或禁用会话持久化；请指定原会话工作目录'), { code: 'INCOMPATIBLE_SESSION_OPTIONS' });
  const cleanModel = String(model || '').trim();
  if (cleanModel && (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(cleanModel) || redactSensitiveText(cleanModel) !== cleanModel)) throw Object.assign(new Error('无效的 Claude 模型名称'), { code: 'INVALID_MODEL' });
  const args = ['--print', '--output-format', 'stream-json', '--verbose', '--permission-mode', modes[permission],
    '--strict-mcp-config', '--mcp-config', mcpConfigFile, '--settings', settingsFile, '--disable-slash-commands',
    '--safe-mode', '--setting-sources', 'user'];
  if (permission !== 'full-access') {
    const tools = permission === 'read-only' ? 'Read,Grep,Glob' : 'Read,Grep,Glob,Edit,Write,NotebookEdit';
    args.push('--tools', tools, '--allowedTools', tools, '--disallowedTools',
      'Bash,PowerShell,Agent,Task,Skill,ExitPlanMode,EnterWorktree,WebFetch,WebSearch' +
      (permission === 'read-only' ? ',Edit,Write,NotebookEdit' : ''));
  }
  if (cleanModel) args.push('--model', cleanModel);
  if (resume) args.push('--resume', resume);
  if (ephemeral) args.push('--no-session-persistence');
  if (worktree) args.push('--worktree', worktreeName);
  return args;
}

export function claudeTaskSettings() {
  const directories = ['.claude', '.cc-switch', '.codex', '.ssh', '.gnupg', '.aws', '.kube', '.docker', '.azure', '.gemini', 'prism-suite'];
  const files = ['.env', '.env.*', '.envrc', '.npmrc', '.netrc', '.git-credentials', '.claude.json', '.mcp.json', 'cc-switch.db',
    'auth.json', 'credentials.json', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', '*.pem', '*.key', '*.p12', '*.pfx', '*.kdbx', '*.dpapi'];
  // Relative (including workspaces), home and absolute path rules. Never add extra working directories.
  const patterns = ['**/', '~/', '//**/'].flatMap(prefix => [
    ...directories.flatMap(directory => [prefix + directory, prefix + directory + '/**']), ...files.map(file => prefix + file)
  ]);
  return { disableAllHooks: true, permissions: { deny: ['Read', 'Edit', 'Write', 'NotebookEdit'].flatMap(tool => patterns.map(pattern => tool + '(' + pattern + ')')) } };
}

function numericUsage(value) {
  if (!value || typeof value !== 'object') return null;
  const result = {};
  for (const key of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
    if (Number.isFinite(value[key]) && value[key] >= 0) result[key] = value[key];
  }
  return Object.keys(result).length ? result : null;
}

function createClaudeEventParser() {
  const state = { sessionId: '', executionCwd: '', lastAgentMessage: '', errorText: '', eventCount: 0, resultSeen: false, isError: false, usage: null, totalCostUsd: null };
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let dropping = false;
  function line(text) {
    let event;
    try { event = JSON.parse(text); } catch { return; }
    if (!event || typeof event !== 'object') return;
    state.eventCount++;
    if (SESSION_ID_RE.test(event.session_id || '')) state.sessionId = event.session_id;
    if (event.type === 'system' && event.subtype === 'init' && typeof event.cwd === 'string') state.executionCwd = redactSensitiveText(event.cwd).slice(0, 2048);
    if (event.type === 'system' && event.subtype === 'api_retry' && Number.isInteger(event.error_status) &&
        event.error_status >= 400 && event.error_status < 600) state.lastHttpStatus = event.error_status;
    if (event.type === 'assistant' && !state.resultSeen && Array.isArray(event.message?.content)) {
      state.lastAgentMessage = redactSensitiveText(event.message.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')).slice(0, 16000);
    }
    if (event.type === 'result') {
      state.resultSeen = true;
      state.isError = event.is_error === true || Boolean(event.subtype && event.subtype !== 'success');
      if (typeof event.result === 'string') state.lastAgentMessage = redactSensitiveText(event.result).slice(0, 16000);
      state.errorText = redactSensitiveText(Array.isArray(event.errors) ? event.errors.filter(value => typeof value === 'string').join('\n') : '').slice(0, 800);
      state.usage = numericUsage(event.usage);
      state.totalCostUsd = Number.isFinite(event.total_cost_usd) && event.total_cost_usd >= 0 ? event.total_cost_usd : null;
    }
  }
  function consume(text) {
    for (const piece of text.split(/(\n)/)) {
      if (piece === '\n') {
        if (!dropping && pending.trim()) line(pending);
        pending = ''; dropping = false;
      } else if (!dropping) {
        if (pending.length + piece.length > 512000) { pending = ''; dropping = true; }
        else pending += piece;
      }
    }
  }
  return {
    push(chunk) { consume(typeof chunk === 'string' ? chunk : decoder.write(chunk)); },
    finish() { consume(decoder.end()); if (!dropping && pending.trim()) line(pending); pending = ''; return state; }
  };
}

export function parseClaudeStreamJsonEvents(rawText = '') {
  const parser = createClaudeEventParser();
  parser.push(String(rawText));
  return parser.finish();
}

export function resolveClaudeCliInvocation({ platform = process.platform, env = process.env, probeSync = spawnSync,
  existsImpl = fs.existsSync, realpathImpl = fs.realpathSync } = {}) {
  const isWsl = detectIsWsl(platform, env);
  const candidates = [];
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const paths = String(env.PATH || env.Path || '').split(platform === 'win32' ? ';' : ':').filter(directory => pathApi.isAbsolute(directory));
  if (platform !== 'win32') {
    for (const directory of paths) {
      const native = pathApi.join(directory, 'claude');
      if (!existsImpl(native)) continue;
      try { if (isWsl && /^\/mnt\/[a-z]\//i.test(realpathImpl(native))) continue; } catch { continue; }
      candidates.push({ command: native, argsPrefix: [], mode: 'native', useWindowsPaths: false });
    }
  }
  const windowsDirs = platform === 'win32'
    ? [...paths, ...(env.APPDATA ? [pathApi.join(env.APPDATA, 'npm')] : []), pathApi.join(os.homedir(), '.local', 'bin')]
    : isWsl ? paths.filter(directory => /^\/mnt\/[a-z]\//i.test(directory)) : [];
  // The npm shim in newer Windows installs points to bin/claude.exe. Do not
  // invoke cmd.exe, pick up a relative PATH entry or search other user profiles.
  for (const directory of new Set(windowsDirs)) {
    const packageDir = pathApi.join(directory, 'node_modules', '@anthropic-ai', 'claude-code');
    for (const executable of [pathApi.join(directory, 'claude.exe'), pathApi.join(packageDir, 'bin', 'claude.exe')]) {
      if (existsImpl(executable)) candidates.push({ command: executable, argsPrefix: [], mode: isWsl ? 'wsl-win-native' : 'native', useWindowsPaths: isWsl });
    }
    const entry = pathApi.join(packageDir, 'cli.js');
    if (!existsImpl(entry)) continue;
    const nodeBinary = platform === 'win32' ? process.execPath : '/mnt/c/Program Files/nodejs/node.exe';
    if (existsImpl(nodeBinary)) candidates.push({ command: nodeBinary, argsPrefix: [isWsl ? wslPathToWindows(entry) : entry], mode: isWsl ? 'wsl-win-node' : 'native-node', useWindowsPaths: isWsl });
  }
  for (const candidate of candidates) {
    const options = { encoding: 'utf8', timeout: 12000, maxBuffer: 256000, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] };
    let version, help;
    try {
      version = probeSync(candidate.command, [...candidate.argsPrefix, '--version'], options);
      if (version.status !== 0) continue;
      help = probeSync(candidate.command, [...candidate.argsPrefix, '--help'], options);
    } catch { continue; }
    const text = String(help.stdout || '');
    const required = ['--print', '--output-format', 'stream-json', '--verbose', '--permission-mode', '--tools', '--allowedTools', '--disallowedTools', '--strict-mcp-config', '--mcp-config', '--settings', '--disable-slash-commands', '--safe-mode', '--setting-sources', '--model', 'acceptEdits', 'plan', 'bypassPermissions'];
    if (help.status !== 0 || required.some(flag => !text.includes(flag))) continue;
    return { ...candidate, windowsNode: isWsl && candidate.useWindowsPaths ? '/mnt/c/Program Files/nodejs/node.exe' : '', available: true, version: redactSensitiveText(String(version.stdout || '').trim().split(/\r?\n/)[0]).slice(0, 160),
      capabilities: { worktree: text.includes('--worktree'), ephemeral: text.includes('--no-session-persistence'), resume: text.includes('--resume') } };
  }
  return { available: false, mode: 'unavailable', command: '', version: '', error: '未找到满足安全参数要求的 Claude Code CLI（需通过本机 --help 检测）' };
}

const WINDOWS_LAUNCHER = [
  "const fs=require('node:fs'),cp=require('node:child_process');",
  "const [cwd,pidFile,token,timeout,command,...args]=process.argv.slice(1);",
  "process.chdir(cwd);fs.writeFileSync(pidFile,JSON.stringify({pid:process.pid,token}),{mode:0o600,flag:'wx'});",
  "const kill=()=>cp.spawn('taskkill.exe',['/PID',String(process.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});",
  "const timer=setTimeout(kill,Number(timeout)+5000);",
  "const child=cp.spawn(command,args,{stdio:'inherit',windowsHide:true});",
  "child.on('error',()=>{clearTimeout(timer);process.exitCode=1;});",
  "child.on('close',code=>{clearTimeout(timer);process.exitCode=code===null?1:code;});"
].join('');

export async function terminateClaudeProcessTree(child, { platform = process.platform, useWindowsPaths = false,
  pidFile = '', token = '', spawnImpl = spawn, killImpl = process.kill } = {}) {
  let pid = child?.pid;
  if (useWindowsPaths) {
    pid = null;
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        const record = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
        if (record.token === token && Number.isInteger(record.pid) && record.pid > 0) { pid = record.pid; break; }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!pid) throw new Error('未取得 Windows 子进程 PID；回收未确认，启动器仍有独立超时');
  }
  if (!Number.isInteger(pid) || pid <= 0) { child?.kill?.('SIGKILL'); return; }
  if (platform === 'win32' || useWindowsPaths) {
    await new Promise((resolve, reject) => {
      const command = useWindowsPaths ? '/mnt/c/Windows/System32/taskkill.exe' : 'taskkill.exe';
      const killer = spawnImpl(command, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      const timer = setTimeout(() => { killer.kill(); reject(new Error('taskkill 超时，进程树回收未确认')); }, 5000);
      killer.on('error', error => { clearTimeout(timer); reject(error); });
      killer.on('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('taskkill 未确认进程树回收')); });
    });
  } else {
    try { killImpl(-pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}

export function createClaudeSubagentManager({
  stateDir = path.join(os.homedir(), '.gemini', 'antigravity', 'prism-suite'),
  defaultRoot = '',
  platform = process.platform,
  env = process.env,
  spawnImpl = spawn,
  probeImpl = null,
  terminateImpl = terminateClaudeProcessTree
} = {}) {
  const configFile = path.join(stateDir, 'claude-subagent.json');
  const tasksFile = path.join(stateDir, 'claude-subagent-tasks.json');
  let historyStamp = '';
  let heartbeat;
  const tasks = new Map();
  const activeChildren = new Map();
  let probeCache = { at: 0, value: null };

  function loadConfig({ throwOnReadError = false } = {}) {
    const base = defaultClaudeSubagentConfig();
    if (!fs.existsSync(configFile)) return base;
    try {
      const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, ''));
      return normalizeConfig(parsed);
    } catch (err) {
      if (throwOnReadError) {
        throw Object.assign(
          new Error(`读取现有 claude-subagent.json 失败，已中止覆盖保存以防清空设置: ${redactSensitiveText(String(err?.message || err)).slice(0, 120)}`),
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
    if (typeof probeImpl === 'function') return probeImpl();
    return resolveClaudeCliInvocation({ platform, env });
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

  function newestFirst(left, right) {
    return Date.parse(right.startedAt) - Date.parse(left.startedAt);
  }

  function trimTaskHistory() {
    const sorted = [...tasks.values()].sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || newestFirst(a, b));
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
    const stamp = stat.ino + ':' + stat.mtimeMs + ':' + stat.size;
    if (!force && stamp === historyStamp) return;
    const data = JSON.parse(fs.readFileSync(tasksFile, 'utf8').replace(/^\uFEFF/, ''));
    if (data?.schema !== 1 || !Array.isArray(data.tasks)) throw new Error('Invalid Claude history');
    for (const rec of data.tasks) {
      if (!rec?.id || !Number.isFinite(Date.parse(rec.startedAt))) continue;
      // Keep local child references and full-length results, including a just-finished task.
      if (activeChildren.has(rec.id) || tasks.get(rec.id)?.local) continue;
      tasks.set(rec.id, { ...sanitizeTaskView(rec), lastActiveAt: rec.lastActiveAt || data.updatedAt || rec.startedAt });
    }
    historyStamp = stamp;
  }

  function interruptOrphans() {
    const now = Date.now();
    let changed = false;
    for (const rec of tasks.values()) {
      if (rec.status !== 'running' || activeChildren.has(rec.id)) continue;
      if (now - Date.parse(rec.lastActiveAt) <= 30_000) continue;
      rec.status = 'interrupted';
      rec.finishedAt = new Date(now).toISOString();
      if (!rec.error) rec.error = '所属 MCP 进程已重启或退出，任务未收到完成回调';
      changed = true;
    }
    return changed;
  }

  function refreshTaskHistory() {
    try {
      mergeTaskHistory();
      trimTaskHistory();
      // Time passes even when the cached file hasn't changed.
      if (interruptOrphans()) persistTaskHistory();
    } catch {} // History is optional; keep the in-memory view on read failure.
  }

  function persistTaskHistory(reservation = null) {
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
          if (err.code !== 'EEXIST' || attempt >= 20) throw err;
          const stat = fs.statSync(lock, { throwIfNoEntry: false });
          if (stat && Date.now() - stat.mtimeMs > 30_000) fs.unlinkSync(lock);
          else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
      }
      mergeTaskHistory(true);
      interruptOrphans();
      if (reservation) {
        // Another MCP process may have dispatched while the CLI was being probed.
        const current = loadConfig();
        if (!current.enabled) throw Object.assign(new Error('Claude 子代理已关闭'), { code: 'CLAUDE_SUBAGENT_DISABLED' });
        resolveClaudePermission(reservation.permission, current);
        const running = [...tasks.values()].filter(t => t.status === 'running');
        if (running.length >= current.maxConcurrent) throw Object.assign(new Error('Claude 外部子代理已达到并发上限'), { code: 'MAX_CONCURRENT_REACHED' });
        if (reservation.sessionId && running.some(t => t.sessionId === reservation.sessionId)) {
          throw Object.assign(new Error('此 Claude 会话正在运行'), { code: 'SESSION_BUSY' });
        }
        tasks.set(reservation.id, reservation);
      }
      const updatedAt = new Date().toISOString();
      const records = trimTaskHistory().map(rec => {
        const view = sanitizeTaskView(rec);
        view.promptPreview = redactSensitiveText(view.promptPreview);
        view.output = redactSensitiveText(view.output).slice(0, 4000);
        view.error = redactSensitiveText(view.error).slice(0, 1000);
        // Only the owner may renew a running task's lease.
        if (view.status === 'running') view.lastActiveAt = activeChildren.has(rec.id) || rec === reservation ? updatedAt : rec.lastActiveAt;
        return view;
      });
      writeJsonAtomic0600(tasksFile, { schema: 1, updatedAt, tasks: records });
      historyStamp = '';
    } catch (err) {
      if (reservation) {
        tasks.delete(reservation.id);
        if (['MAX_CONCURRENT_REACHED', 'CLAUDE_SUBAGENT_DISABLED', 'FULL_ACCESS_DENIED', 'SESSION_BUSY'].includes(err.code)) throw err;
        throw Object.assign(new Error('无法安全更新 Claude 调用记录，未启动任务'), { code: 'CLAUDE_HISTORY_UNAVAILABLE' });
      }
    } finally {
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
      cwd: redactSensitiveText(String(rec.cwd || '')),
      executionCwd: redactSensitiveText(String(rec.executionCwd || '')).slice(0, 2048),
      model: redactSensitiveText(String(rec.model || '')).slice(0, 128),
      worktree: Boolean(rec.worktree),
      ephemeral: Boolean(rec.ephemeral),
      sessionId: rec.ephemeral ? '' : (SESSION_ID_RE.test(rec.sessionId || '') ? rec.sessionId : ''),
      usage: numericUsage(rec.usage),
      totalCostUsd: Number.isFinite(rec.totalCostUsd) ? rec.totalCostUsd : null,
      promptPreview: redactSensitiveText(String(rec.promptPreview || '')).slice(0, 140),
      startedAt: rec.startedAt,
      finishedAt: rec.finishedAt || '',
      durationMs: rec.finishedAt
        ? Math.max(0, Date.parse(rec.finishedAt) - Date.parse(rec.startedAt))
        : Math.max(0, Date.now() - Date.parse(rec.startedAt)),
      exitCode: rec.exitCode,
      output: redactSensitiveText(String(rec.output || '')).slice(0, 16000),
      error: redactSensitiveText(String(rec.error || '')).slice(0, 800)
    };
  }

  function getStatus({ forceProbe = false } = {}) {
    const config = loadConfig();
    refreshTaskHistory();
    const cli = probe({ force: forceProbe });
    const list = Array.from(tasks.values())
      .sort(newestFirst)
      .map(sanitizeTaskView);
    return {
      ok: true,
      config,
      cli,
      runningCount: Math.max(activeChildren.size, list.filter((task) => task.status === 'running').length),
      tasks: list
    };
  }

  function cancelTask(taskId) {
    const id = String(taskId || '').trim();
    refreshTaskHistory();
    const rec = tasks.get(id);
    if (!rec) {
      return { ok: false, code: 'TASK_NOT_FOUND', error: `未找到 Claude 子代理任务: ${id}` };
    }
    const handle = activeChildren.get(id);
    if (!handle) {
      if (rec.status === 'running') {
        return {
          ok: false,
          code: 'TASK_OWNED_BY_OTHER_PROCESS',
          error: '该 Claude 任务由另一个 MCP 进程持有并仍在运行，无法从当前进程直接中止',
          task: sanitizeTaskView(rec)
        };
      }
      return { ok: true, alreadyFinished: true, task: sanitizeTaskView(rec) };
    }
    return handle.stop('cancelled', '已由用户手动中止').then(() => ({ ok: true, cancelled: true, task: sanitizeTaskView(rec) }));
  }

  function runTask({ prompt = '', cwd = '', permission, model = '', worktree, ephemeral,
    resumeSessionId = '', timeoutSec, wait = false } = {}) {
    const cfg = loadConfig();
    if (!cfg.enabled) throw Object.assign(new Error('Claude 外部子代理默认关闭，请先在 Prism 工作台 → 监控统计中开启'), { code: 'CLAUDE_SUBAGENT_DISABLED' });
    const cleanPrompt = String(prompt || '').trim();
    if (cleanPrompt.length < 2) throw Object.assign(new Error('请提供清晰的任务指令'), { code: 'INVALID_PROMPT' });
    if (cleanPrompt.length > 24000) throw Object.assign(new Error('任务指令超过 24,000 字符上限'), { code: 'PROMPT_TOO_LONG' });
    refreshTaskHistory();
    const runningCount = Math.max(activeChildren.size, [...tasks.values()].filter(record => record.status === 'running').length);
    if (runningCount >= cfg.maxConcurrent) throw Object.assign(new Error('Claude 外部子代理已达到并发上限'), { code: 'MAX_CONCURRENT_REACHED' });
    const { permission: effectivePermission } = resolveClaudePermission(permission, cfg);
    const resolvedCwd = validateClaudeTaskCwd(cwd, defaultRoot);
    const useWorktree = worktree === undefined ? cfg.defaultWorktree : Boolean(worktree);
    const useEphemeral = ephemeral === undefined ? cfg.defaultEphemeral : Boolean(ephemeral);
    const effectiveModel = String(model || cfg.defaultModel || '').trim();
    const effectiveTimeoutMs = clampInt(timeoutSec ?? cfg.defaultTimeoutSec, 30, 900, cfg.defaultTimeoutSec) * 1000;
    const id = 'cld-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
    const cli = probe();
    if (!cli?.available) throw Object.assign(new Error('未检测到支持安全参数的 Claude Code CLI'), { code: 'CLAUDE_CLI_NOT_FOUND' });
    if (cli.useWindowsPaths && (!cli.windowsNode || !fs.existsSync(cli.windowsNode))) {
      throw Object.assign(new Error('WSL → Windows Claude 需要 Windows Node 启动器以跟踪并回收进程树'), { code: 'WINDOWS_NODE_NOT_FOUND' });
    }
    for (const [option, requested] of [['worktree', useWorktree], ['ephemeral', useEphemeral], ['resume', Boolean(resumeSessionId)]]) {
      if (requested && !cli.capabilities?.[option]) throw Object.assign(new Error('本机 Claude --help 未确认支持 ' + option), { code: 'CLAUDE_OPTION_UNSUPPORTED' });
    }
    const scratch = path.join(stateDir, 'claude-subagent-runtime', id);
    const mcpConfigFile = path.join(scratch, 'mcp.json');
    const settingsFile = path.join(scratch, 'settings.json');
    const pidFile = path.join(scratch, 'windows-pid.json');
    const token = crypto.randomBytes(16).toString('hex');
    const windowsPath = file => wslPathToWindows(file, env.WSL_DISTRO_NAME);
    const cliPath = file => cli.useWindowsPaths ? windowsPath(file) : file;
    const cliArgs = buildClaudePrintArgs({ permission: effectivePermission, model: effectiveModel,
      worktree: useWorktree, worktreeName: 'prism-' + id, ephemeral: useEphemeral,
      resumeSessionId, mcpConfigFile: cliPath(mcpConfigFile), settingsFile: cliPath(settingsFile) });
    const taskRec = { local: true, id, status: 'running', permission: effectivePermission, cwd: resolvedCwd,
      model: effectiveModel, worktree: useWorktree, ephemeral: useEphemeral,
      sessionId: useEphemeral ? '' : String(resumeSessionId || '').trim(),
      promptPreview: redactSensitiveText(cleanPrompt).replace(/\s+/g, ' ').slice(0, 140),
      startedAt: new Date().toISOString(), finishedAt: '', exitCode: null, output: '', error: '', usage: null, totalCostUsd: null };
    const parser = createClaudeEventParser();
    const stderrDecoder = new StringDecoder('utf8');
    let stderrText = '';
    let child;
    const cleanup = () => {
      for (const file of [mcpConfigFile, settingsFile, pidFile]) { try { fs.unlinkSync(file); } catch {} }
      try { fs.rmdirSync(scratch); } catch {}
      try { fs.rmdirSync(path.dirname(scratch)); } catch {}
    };
    persistTaskHistory(taskRec);
    try {
      fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
      writeJsonAtomic0600(mcpConfigFile, { mcpServers: {} });
      writeJsonAtomic0600(settingsFile, claudeTaskSettings());
      const command = cli.useWindowsPaths ? cli.windowsNode : cli.command;
      const args = cli.useWindowsPaths
        ? ['-e', WINDOWS_LAUNCHER, windowsPath(resolvedCwd), windowsPath(pidFile), token, String(effectiveTimeoutMs), windowsPath(cli.command), ...(cli.argsPrefix || []), ...cliArgs]
        : [...(cli.argsPrefix || []), ...cliArgs];
      child = spawnImpl(command, args, {
        cwd: resolvedCwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        detached: platform !== 'win32', env
      });
    } catch (error) {
      cleanup();
      taskRec.status = 'failed'; taskRec.finishedAt = new Date().toISOString();
      taskRec.error = redactSensitiveText(String(error?.message || error)).slice(0, 800);
      childStateChanged();
      throw Object.assign(new Error(taskRec.error), { code: 'CLAUDE_SPAWN_FAILED' });
    }
    const completion = new Promise(resolve => {
      let settled = false;
      let stopping = false;
      let timer;
      const finish = (status, exitCode, message = '') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeChildren.delete(id);
        const parsed = parser.finish();
        if (!useEphemeral && parsed.sessionId) taskRec.sessionId = parsed.sessionId;
        if (status === 'completed' && (!parsed.resultSeen || parsed.isError)) status = 'failed';
        taskRec.status = status;
        taskRec.finishedAt = new Date().toISOString();
        taskRec.exitCode = exitCode;
        taskRec.output = parsed.lastAgentMessage;
        taskRec.executionCwd = claudeHostPath(parsed.executionCwd, cli.useWindowsPaths ? env.WSL_DISTRO_NAME : '');
        taskRec.usage = parsed.usage;
        taskRec.totalCostUsd = parsed.totalCostUsd;
        const httpHint = parsed.lastHttpStatus && status !== 'completed' ? 'Claude 最近一次上游重试 HTTP ' + parsed.lastHttpStatus + '。' : '';
        taskRec.error = redactSensitiveText(httpHint + (message || parsed.errorText || (status === 'failed'
          ? stderrText + stderrDecoder.end() || 'Claude 未返回成功的 result 事件' : ''))).slice(0, 800);
        cleanup();
        childStateChanged();
        resolve({ ok: status === 'completed', task: sanitizeTaskView(taskRec) });
      };
      const stop = async (status, message) => {
        if (settled || stopping) return;
        stopping = true;
        try {
          await terminateImpl(child, { platform, useWindowsPaths: Boolean(cli.useWindowsPaths), pidFile, token });
          if (status === 'timeout') message += '，已回收进程树';
        } catch (error) { message += '，进程树回收未确认。' + String(error?.message || error); }
        finish(status, null, message);
      };
      timer = setTimeout(() => stop('timeout', '执行超过 ' + effectiveTimeoutMs / 1000 + ' 秒'), effectiveTimeoutMs);
      activeChildren.set(id, { child, timer, stop });
      childStateChanged();
      child.stdout?.on('data', chunk => { if (!settled) parser.push(chunk); });
      child.stderr?.on('data', chunk => { if (!settled) stderrText = (stderrText + stderrDecoder.write(chunk)).slice(-128000); });
      child.on('error', error => stop('failed', String(error?.message || error)));
      child.on('close', code => { if (!stopping) finish(code === 0 ? 'completed' : 'failed', code); });
      child.stdin?.on('error', error => stop('failed', String(error?.message || error)));
      try { child.stdin?.end(cleanPrompt + '\n', 'utf8'); }
      catch (error) { stop('failed', String(error?.message || error)); }
    });
    return wait ? completion : Promise.resolve({ ok: true, started: true, task: sanitizeTaskView(taskRec) });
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
