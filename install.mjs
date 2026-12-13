#!/usr/bin/env node
/**
 * Install bundled Anti-Claude runtime kernel, Prism Suite extensions,
 * and/or Antigravity prism-files MCP App plugin in one standalone step.
 *
 * Usage:
 *   node install.mjs [--extensions-only | --plugin-only] [--no-kernel] [--no-kernel-daemon] [--user-dir <dir>] [--plugin-dir <dir>]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db']);
export const PRISM_MANAGED_MARKER = '.prism-managed';
export const KERNEL_USER_LAYER_FILES = ['config.json', 'custom.css', 'custom.js', 'i18n.override.json'];

const activeInProcessStateLocks = new Set();

export function isPrismManagedRuntimeDir(runtimeDir) {
  const st = fs.lstatSync(runtimeDir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  return (
    fs.existsSync(path.join(runtimeDir, PRISM_MANAGED_MARKER)) ||
    fs.existsSync(path.join(runtimeDir, 'core', 'daemon.mjs'))
  );
}

function isTransientInstallerTempName(name) {
  return (
    name === PRISM_MANAGED_MARKER ||
    name === '.install.lock' ||
    name.startsWith('.prism-inst-') ||
    name.startsWith('.prism-tmp-') ||
    name.startsWith('.prism-write-')
  );
}

export function acquireInstallLock(stateDir, { reentrant = false } = {}) {
  const resolvedState = path.resolve(stateDir);
  const lockKey = process.platform === 'win32' ? resolvedState.toLowerCase() : resolvedState;
  if (reentrant && activeInProcessStateLocks.has(lockKey)) {
    return { release() {} };
  }
  assertSafeDirectory(resolvedState, path.dirname(resolvedState));
  const lockPath = path.join(resolvedState, '.install.lock');
  const ownerToken = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  let owned = false;

  fs.mkdirSync(resolvedState, { recursive: true, mode: 0o700 });
  const tryCreate = () => {
    const fd = fs.openSync(
      lockPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
      0o600
    );
    try {
      fs.writeFileSync(fd, `${JSON.stringify({ pid: process.pid, ts: Date.now(), token: ownerToken })}\n`, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    owned = true;
  };

  try {
    tryCreate();
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      let stale = false;
      try {
        const st = fs.lstatSync(lockPath, { throwIfNoEntry: false });
        if (st && !st.isSymbolicLink() && st.isFile()) {
          let parsed = null;
          try {
            parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          } catch {
            const corruptAge = Date.now() - (st.mtimeMs || 0);
            if (corruptAge > 5000) stale = true;
          }
          if (parsed && typeof parsed === 'object') {
            if (Number.isInteger(parsed?.pid) && parsed.pid > 0) {
              if (parsed.pid !== process.pid) {
                try {
                  process.kill(parsed.pid, 0);
                  // Lock owner PID is still alive -> strictly refuse concurrent install even if > 60s
                } catch (killErr) {
                  if (killErr && killErr.code === 'ESRCH') stale = true;
                }
              }
            } else {
              const age = Date.now() - (Number(parsed?.ts) || st.mtimeMs || 0);
              if (age > 60000) stale = true;
            }
          }
        }
      } catch {}
      if (stale) {
        try {
          fs.rmSync(lockPath, { force: true });
          tryCreate();
        } catch (retryErr) {
          if (!retryErr || retryErr.code !== 'EEXIST') {
            throw retryErr;
          }
        }
      }
    } else {
      throw err;
    }
  }

  if (!owned) {
    throw Object.assign(
      new Error(`安装目录正被另一个安装进程占用，请等待完成后重试: ${resolvedState}`),
      { code: 'INSTALL_BUSY', lockPath }
    );
  }

  activeInProcessStateLocks.add(lockKey);
  return {
    lockPath,
    token: ownerToken,
    release() {
      if (!owned) return;
      owned = false;
      activeInProcessStateLocks.delete(lockKey);
      try {
        const curRaw = fs.readFileSync(lockPath, 'utf8');
        const curParsed = JSON.parse(curRaw);
        if (curParsed && curParsed.token === ownerToken) {
          fs.rmSync(lockPath, { force: true });
        }
      } catch {}
    }
  };
}

export function buildNodeExecEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  if (
    Boolean(process.versions && process.versions.electron) ||
    process.env.ELECTRON_RUN_AS_NODE === '1' ||
    baseEnv?.ELECTRON_RUN_AS_NODE === '1'
  ) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  return env;
}

function readArgValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < argv.length && argv[idx + 1]) {
    return argv[idx + 1];
  }
  const prefix = `${flag}=`;
  const eqArg = argv.find((arg) => arg.startsWith(prefix));
  if (eqArg) {
    const val = eqArg.slice(prefix.length);
    if (val) return val;
  }
  return null;
}

export function resolveUserDir(argv = process.argv.slice(2)) {
  const flagVal = readArgValue(argv, '--user-dir');
  if (flagVal) {
    return path.resolve(flagVal);
  }
  if (process.env.ANTI_CLAUDE_USER_DIR) {
    return path.resolve(process.env.ANTI_CLAUDE_USER_DIR);
  }
  const stateDir = process.env.ANTI_CLAUDE_STATE_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude');
  return path.join(path.resolve(stateDir), 'user');
}

export function resolveStateDirFromUserDir(userDir = resolveUserDir()) {
  const resolved = path.resolve(userDir);
  if (path.basename(resolved).toLowerCase() === 'user') {
    return path.dirname(resolved);
  }
  return path.join(resolved, '.anti-claude');
}

export function resolvePluginsDir(argv = process.argv.slice(2)) {
  const flagVal = readArgValue(argv, '--plugin-dir');
  if (flagVal) {
    return path.resolve(flagVal);
  }
  if (process.env.ANTIGRAVITY_PLUGINS_DIR) {
    return path.resolve(process.env.ANTIGRAVITY_PLUGINS_DIR);
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugins');
}

export const EXTENSION_FILES = [
  'prism-suite.css',
  'prism-suite.js',
  'prism-suite-fx.css',
  'prism-suite-fx.js',
  'prism-suite-workflow.css',
  'prism-suite-workflow.js'
];

function copyFileInPlace(srcPath, destPath, anchorDir = '') {
  const dir = path.dirname(destPath);
  assertSafeDirectory(dir, anchorDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertSafeDirectory(dir, anchorDir);
  const existing = fs.lstatSync(destPath, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || existing.isDirectory())) {
    throw new Error(`Refusing to overwrite symlink or directory with file: ${destPath}`);
  }
  const tmpPath = path.join(dir, `.prism-inst-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);
  let createdTmp = false;
  try {
    fs.copyFileSync(srcPath, tmpPath, fs.constants.COPYFILE_EXCL);
    createdTmp = true;
    try {
      fs.renameSync(tmpPath, destPath);
      createdTmp = false;
    } catch (renameErr) {
      if (renameErr?.code === 'EXDEV') {
        const curDest = fs.lstatSync(destPath, { throwIfNoEntry: false });
        if (curDest && (curDest.isSymbolicLink() || curDest.isDirectory())) {
          throw new Error(`Refusing to overwrite symlink or directory with file: ${destPath}`);
        }
        fs.copyFileSync(tmpPath, destPath);
        try { fs.rmSync(tmpPath, { force: true }); } catch {}
        createdTmp = false;
      } else if (
        process.platform === 'win32' &&
        (renameErr?.code === 'EPERM' || renameErr?.code === 'EBUSY' || renameErr?.code === 'EACCES')
      ) {
        const curDest = fs.lstatSync(destPath, { throwIfNoEntry: false });
        if (curDest && !curDest.isSymbolicLink() && !curDest.isDirectory()) {
          const baseOldPath = `${destPath}.old`;
          try { fs.rmSync(baseOldPath, { force: true }); } catch {}
          const oldPath = fs.existsSync(baseOldPath)
            ? `${destPath}.old.${process.pid}-${Date.now()}`
            : baseOldPath;
          fs.renameSync(destPath, oldPath);
          try {
            fs.renameSync(tmpPath, destPath);
            createdTmp = false;
          } catch (secondErr) {
            try { fs.renameSync(oldPath, destPath); } catch {}
            throw secondErr;
          }
          try { fs.rmSync(oldPath, { force: true }); } catch {}
        } else {
          throw renameErr;
        }
      } else {
        throw renameErr;
      }
    }
  } catch (err) {
    if (createdTmp) {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
    }
    throw err;
  }
}

function assertSafeDirectory(dirPath, anchorDir = '') {
  const resolvedTarget = path.resolve(dirPath);
  if (anchorDir) {
    const resolvedAnchor = path.resolve(anchorDir);
    const anchorSt = fs.lstatSync(resolvedAnchor, { throwIfNoEntry: false });
    if (anchorSt) {
      if (anchorSt.isSymbolicLink()) {
        throw new Error(`Refusing to operate under symlinked anchor directory: ${resolvedAnchor}`);
      }
      if (!anchorSt.isDirectory()) {
        throw new Error(`Expected directory at anchor path: ${resolvedAnchor}`);
      }
    }
    const rel = path.relative(resolvedAnchor, resolvedTarget);
    if (rel && (rel.startsWith('..') || path.isAbsolute(rel))) {
      throw new Error(`Managed path escapes anchor root (${resolvedAnchor}): ${resolvedTarget}`);
    }
    const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
    let walk = resolvedAnchor;
    for (const seg of parts) {
      walk = path.join(walk, seg);
      const st = fs.lstatSync(walk, { throwIfNoEntry: false });
      if (st) {
        if (st.isSymbolicLink()) {
          throw new Error(`Refusing to operate through symlinked ancestor or directory: ${walk}`);
        }
        if (!st.isDirectory()) {
          throw new Error(`Expected directory along managed path: ${walk}`);
        }
      }
    }
    return;
  }
  const cur = fs.lstatSync(resolvedTarget, { throwIfNoEntry: false });
  if (cur) {
    if (cur.isSymbolicLink()) {
      throw new Error(`Refusing to operate through symlinked directory: ${resolvedTarget}`);
    }
    if (!cur.isDirectory()) {
      throw new Error(`Expected directory at path: ${resolvedTarget}`);
    }
  }
}

function writeTextInPlace(destPath, content, anchorDir = '') {
  const dir = path.dirname(destPath);
  assertSafeDirectory(dir, anchorDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertSafeDirectory(dir, anchorDir);
  const existing = fs.lstatSync(destPath, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || existing.isDirectory())) {
    throw new Error(`Refusing to overwrite symlink or directory with file: ${destPath}`);
  }
  const tmpPath = path.join(dir, `.prism-write-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);
  let createdTmp = false;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    createdTmp = true;
    let moved = false;
    let lastRenameErr = null;
    const maxAttempts = process.platform === 'win32' ? 6 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        fs.renameSync(tmpPath, destPath);
        createdTmp = false;
        moved = true;
        break;
      } catch (renameErr) {
        lastRenameErr = renameErr;
        if (renameErr?.code === 'EXDEV') {
          const curDest = fs.lstatSync(destPath, { throwIfNoEntry: false });
          if (curDest && (curDest.isSymbolicLink() || curDest.isDirectory())) {
            throw new Error(`Refusing to overwrite symlink or directory with file: ${destPath}`);
          }
          fs.copyFileSync(tmpPath, destPath);
          try { fs.rmSync(tmpPath, { force: true }); } catch {}
          createdTmp = false;
          moved = true;
          break;
        }
        if (
          process.platform === 'win32' &&
          attempt + 1 < maxAttempts &&
          (renameErr?.code === 'EPERM' || renameErr?.code === 'EACCES' || renameErr?.code === 'EBUSY')
        ) {
          const waitUntil = Date.now() + 20 * (attempt + 1);
          while (Date.now() < waitUntil) { /* brief backoff for AV/reader lock */ }
          continue;
        }
        throw renameErr;
      }
    }
    if (!moved && lastRenameErr) throw lastRenameErr;
  } catch (err) {
    if (createdTmp) {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
    }
    throw err;
  }
}

/**
 * Sync srcDir into destDir in-place WITHOUT deleting destDir itself,
 * preserving directory inodes so running MCP Server / Daemon processes never lose cwd.
 */
function syncDirInPlace(srcDir, destDir, installed) {
  assertSafeDirectory(destDir);
  fs.mkdirSync(destDir, { recursive: true });
  const srcEntries = fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const wantedNames = new Set();
  for (const entry of srcEntries) {
    if (!IGNORED_NAMES.has(entry.name) && !isTransientInstallerTempName(entry.name)) {
      wantedNames.add(entry.name);
    }
  }

  for (const existing of fs.readdirSync(destDir, { withFileTypes: true })) {
    if (isTransientInstallerTempName(existing.name)) continue;
    if (
      existing.isDirectory() &&
      existing.name.toLowerCase() === 'bin' &&
      fs.existsSync(path.join(destDir, existing.name, 'prism-win-cua.exe'))
    ) {
      continue;
    }
    if (!wantedNames.has(existing.name)) {
      try {
        fs.rmSync(path.join(destDir, existing.name), { recursive: true, force: true });
      } catch (err) {
        if (!/\.old(?:\.[0-9a-z-]+)?$/i.test(existing.name) || (err?.code !== 'EPERM' && err?.code !== 'EBUSY')) {
          throw err;
        }
      }
    }
  }

  for (const entry of srcEntries) {
    if (IGNORED_NAMES.has(entry.name) || isTransientInstallerTempName(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const destLst = fs.lstatSync(destPath, { throwIfNoEntry: false });
    if (destLst && destLst.isSymbolicLink()) {
      fs.rmSync(destPath, { force: true });
    }
    if (entry.isDirectory()) {
      const curLst = fs.lstatSync(destPath, { throwIfNoEntry: false });
      if (curLst && !curLst.isDirectory()) {
        fs.rmSync(destPath, { force: true });
      }
      syncDirInPlace(srcPath, destPath, installed);
    } else if (entry.isFile()) {
      const curLst = fs.lstatSync(destPath, { throwIfNoEntry: false });
      if (curLst && curLst.isDirectory()) {
        fs.rmSync(destPath, { recursive: true, force: true });
      }
      copyFileInPlace(srcPath, destPath);
      installed.push(destPath);
    }
  }
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

function threeWayMergeJsonObj(base, local, remote) {
  if (deepEqual(local, base)) return JSON.parse(JSON.stringify(remote));
  if (deepEqual(remote, base)) return JSON.parse(JSON.stringify(local));
  if (!isPlainObject(base) || !isPlainObject(local) || !isPlainObject(remote)) {
    return JSON.parse(JSON.stringify(local));
  }
  const out = {};
  const keys = [...new Set([...Object.keys(remote), ...Object.keys(local)])];
  for (const k of keys) {
    const inB = Object.prototype.hasOwnProperty.call(base, k);
    const inL = Object.prototype.hasOwnProperty.call(local, k);
    const inR = Object.prototype.hasOwnProperty.call(remote, k);
    if (inB && !inL) continue;
    if (inB && !inR) {
      if (inL && !deepEqual(local[k], base[k])) out[k] = JSON.parse(JSON.stringify(local[k]));
      continue;
    }
    if (!inB) {
      if (inL && inR) out[k] = threeWayMergeJsonObj({}, local[k], remote[k]);
      else out[k] = JSON.parse(JSON.stringify(inL ? local[k] : remote[k]));
      continue;
    }
    out[k] = threeWayMergeJsonObj(base[k], local[k], remote[k]);
  }
  return out;
}

/**
 * Deploy bundled Anti-Claude runtime kernel (`vendor/anti-claude`) into `<stateDir>/runtime`
 * and safely sync user-layer base files without clobbering user customizations.
 */
export function installKernel({
  userDir = resolveUserDir(),
  stateDir,
  srcDir = path.join(__dirname, 'vendor', 'anti-claude'),
  activateDaemon = false
} = {}) {
  const resolvedSrc = path.resolve(srcDir);
  if (!fs.existsSync(path.join(resolvedSrc, 'install.mjs')) || !fs.existsSync(path.join(resolvedSrc, 'core', 'daemon.mjs'))) {
    throw new Error(`Missing bundled Anti-Claude kernel directory: ${resolvedSrc}`);
  }

  const resolvedUserDir = path.resolve(userDir);
  const resolvedStateDir = stateDir ? path.resolve(stateDir) : resolveStateDirFromUserDir(resolvedUserDir);
  const stateAnchor = path.dirname(resolvedStateDir);
  const userAnchor = path.dirname(resolvedUserDir);
  const runtimeDir = path.join(resolvedStateDir, 'runtime');
  const baseDir = path.join(resolvedStateDir, 'base');
  const incomingDir = path.join(resolvedStateDir, 'incoming');

  assertSafeDirectory(resolvedStateDir, stateAnchor);
  assertSafeDirectory(runtimeDir, stateAnchor);
  assertSafeDirectory(baseDir, stateAnchor);
  assertSafeDirectory(incomingDir, stateAnchor);
  const userInsideState = !path.relative(resolvedStateDir, resolvedUserDir).startsWith('..') && !path.isAbsolute(path.relative(resolvedStateDir, resolvedUserDir));
  const effectiveUserAnchor = userInsideState ? stateAnchor : userAnchor;
  assertSafeDirectory(resolvedUserDir, effectiveUserAnchor);

  const runtimeLst = fs.lstatSync(runtimeDir, { throwIfNoEntry: false });
  if (runtimeLst && !isPrismManagedRuntimeDir(runtimeDir)) {
    throw new Error(
      `Refusing to sync kernel into unmanaged existing runtime directory (missing ${PRISM_MANAGED_MARKER} and core/daemon.mjs): ${runtimeDir}`
    );
  }

  const lock = acquireInstallLock(resolvedStateDir, { reentrant: true });
  try {
    const installed = [];
    syncDirInPlace(resolvedSrc, runtimeDir, installed);
    writeTextInPlace(
      path.join(runtimeDir, PRISM_MANAGED_MARKER),
      `${JSON.stringify({ managedBy: 'anti-claude-prism-suite', schema: 1 }, null, 2)}\n`,
      stateAnchor
    );

    fs.mkdirSync(resolvedUserDir, { recursive: true });
    fs.mkdirSync(baseDir, { recursive: true });

    const userLayer = { created: [], updated: [], merged: [], keptLocal: [] };
    for (const fileName of KERNEL_USER_LAYER_FILES) {
      const templatePath = path.join(resolvedSrc, 'user', fileName);
      if (!fs.existsSync(templatePath)) continue;
      const remoteText = fs.readFileSync(templatePath, 'utf8');
      const livePath = path.join(resolvedUserDir, fileName);
      const basePath = path.join(baseDir, fileName);

      const liveLst = fs.lstatSync(livePath, { throwIfNoEntry: false });
      const baseLst = fs.lstatSync(basePath, { throwIfNoEntry: false });
      if ((liveLst && liveLst.isSymbolicLink()) || (baseLst && baseLst.isSymbolicLink())) {
        throw new Error(`Refusing to modify symlinked user configuration file: ${livePath}`);
      }

      if (!liveLst) {
        writeTextInPlace(livePath, remoteText, effectiveUserAnchor);
        writeTextInPlace(basePath, remoteText, stateAnchor);
        userLayer.created.push(fileName);
        continue;
      }

      const localText = fs.readFileSync(livePath, 'utf8');
      const baseText = baseLst && baseLst.isFile() ? fs.readFileSync(basePath, 'utf8') : null;
      if (localText === remoteText) {
        if (baseText !== remoteText) writeTextInPlace(basePath, remoteText, stateAnchor);
        continue;
      }
      if (baseText !== null && sha256Text(localText) === sha256Text(baseText)) {
        writeTextInPlace(livePath, remoteText, effectiveUserAnchor);
        writeTextInPlace(basePath, remoteText, stateAnchor);
        userLayer.updated.push(fileName);
        continue;
      }
      if (fileName.endsWith('.json') && baseText !== null) {
        let parsedTriple = null;
        try {
          parsedTriple = {
            base: JSON.parse(baseText),
            local: JSON.parse(localText),
            remote: JSON.parse(remoteText)
          };
        } catch {
          parsedTriple = null;
        }
        if (parsedTriple) {
          const merged = threeWayMergeJsonObj(parsedTriple.base, parsedTriple.local, parsedTriple.remote);
          const mergedText = `${JSON.stringify(merged, null, 2)}\n`;
          if (mergedText !== localText) writeTextInPlace(livePath, mergedText, effectiveUserAnchor);
          writeTextInPlace(basePath, remoteText, stateAnchor);
          userLayer.merged.push(fileName);
          continue;
        }
      }
      if (baseText !== remoteText) {
        writeTextInPlace(path.join(incomingDir, fileName), remoteText, stateAnchor);
      }
      userLayer.keptLocal.push(fileName);
    }

    let daemonActivated = false;
    let daemonNote = '';
    if (activateDaemon) {
      let keepAgentsRule = false;
      try {
        const stRaw = fs.readFileSync(path.join(resolvedStateDir, 'install-state.json'), 'utf8');
        const st = JSON.parse(stRaw);
        keepAgentsRule = st?.options?.agentsRule === true;
      } catch {}

      const runtimeInstallScript = path.join(runtimeDir, 'install.mjs');
      const args = [runtimeInstallScript, 'install', '--no-auto-update'];
      if (!keepAgentsRule) args.push('--no-agents-rule');
      try {
        // Use stdio: 'ignore' so detached grandchild daemon on Windows never inherits open stdout/stderr pipes
        execFileSync(process.execPath, args, {
          cwd: runtimeDir,
          env: buildNodeExecEnv({ ...process.env, ANTI_CLAUDE_NO_NETWORK: '1' }),
          timeout: 35000,
          windowsHide: true,
          stdio: 'ignore'
        });
        daemonActivated = true;
      } catch (err) {
        daemonNote = String(err?.message || err).split('\n')[0];
      }
    }

    return {
      stateDir: resolvedStateDir,
      runtimeDir,
      userDir: resolvedUserDir,
      installed,
      userLayer,
      daemonActivated,
      daemonNote
    };
  } finally {
    lock.release();
  }
}

export function installExtensions({ userDir = resolveUserDir(), srcDir = path.join(__dirname, 'extensions') } = {}) {
  const targetDir = path.join(path.resolve(userDir), 'extensions');
  fs.mkdirSync(targetDir, { recursive: true });
  const installed = [];
  for (const name of EXTENSION_FILES) {
    const src = path.join(srcDir, name);
    const dest = path.join(targetDir, name);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing source extension file: ${src}`);
    }
    copyFileInPlace(src, dest);
    installed.push(dest);
  }
  return { targetDir, installed };
}

export function resolvePrismFilesTargetDir(pluginsDir) {
  const resolvedPluginsDir = path.resolve(pluginsDir);
  if (path.basename(resolvedPluginsDir).toLowerCase() === 'prism-files') {
    return resolvedPluginsDir;
  }
  return path.join(resolvedPluginsDir, 'prism-files');
}

export function resolvePrismCuaTargetDir(pluginsDir) {
  const resolvedPluginsDir = path.resolve(pluginsDir);
  const base = path.basename(resolvedPluginsDir).toLowerCase();
  if (base === 'prism-cua') {
    return resolvedPluginsDir;
  }
  if (base === 'prism-files') {
    return path.join(path.dirname(resolvedPluginsDir), 'prism-cua');
  }
  return path.join(resolvedPluginsDir, 'prism-cua');
}

export function resolveChromeBridgeTargetDir(userDir = resolveUserDir(), stateDir) {
  const resolvedStateDir = stateDir ? path.resolve(stateDir) : resolveStateDirFromUserDir(userDir);
  const stateBase = path.basename(resolvedStateDir).toLowerCase();
  const stateParent = path.dirname(resolvedStateDir);
  if ((stateBase === 'anti-claude' || stateBase === '.anti-claude') && stateParent !== resolvedStateDir) {
    return path.join(stateParent, 'prism-suite', 'chrome-bridge');
  }
  return path.join(resolvedStateDir, 'prism-suite', 'chrome-bridge');
}

export function installChromeBridge({
  userDir = resolveUserDir(),
  stateDir,
  srcDir = path.join(__dirname, 'extensions', 'chrome-cua-bridge')
} = {}) {
  const resolvedSrc = path.resolve(srcDir);
  const targetDir = resolveChromeBridgeTargetDir(userDir, stateDir);
  if (path.basename(targetDir).toLowerCase() !== 'chrome-bridge') {
    throw new Error(`Unsafe chrome-bridge target directory: ${targetDir}`);
  }
  if (!fs.existsSync(path.join(resolvedSrc, 'manifest.json'))) {
    return { targetDir, installed: [] };
  }
  if (resolvedSrc === path.resolve(targetDir)) {
    throw new Error(`Source and target chrome-bridge directories are identical: ${targetDir}`);
  }
  const anchor = path.dirname(path.dirname(targetDir));
  assertSafeDirectory(path.dirname(targetDir), anchor);
  assertSafeDirectory(targetDir, anchor);
  const installed = [];
  syncDirInPlace(resolvedSrc, targetDir, installed);
  return { targetDir, installed };
}

export function installPlugin({
  pluginsDir = resolvePluginsDir(),
  srcDir = path.join(__dirname, 'plugin'),
  cuaSrcDir,
  skipFileCardRule = false,
  skipSkills = false
} = {}) {
  const defaultPluginSrc = path.resolve(path.join(__dirname, 'plugin'));
  const resolvedSrc = path.resolve(srcDir);
  if (!fs.existsSync(resolvedSrc) || !fs.statSync(resolvedSrc).isDirectory()) {
    throw new Error(`Missing source plugin directory: ${resolvedSrc}`);
  }

  const targetDir = resolvePrismFilesTargetDir(pluginsDir);
  if (path.basename(targetDir).toLowerCase() !== 'prism-files') {
    throw new Error(`Unsafe plugin target directory: ${targetDir}`);
  }
  if (resolvedSrc === path.resolve(targetDir)) {
    throw new Error(`Source and target plugin directories are identical: ${targetDir}`);
  }

  const resolvedPlugins = path.resolve(pluginsDir);
  const pluginLock = acquireInstallLock(resolvedPlugins, { reentrant: true });
  try {
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    const installed = [];
    syncDirInPlace(resolvedSrc, targetDir, installed);

    if (skipFileCardRule) {
      const ruleFile = path.join(targetDir, 'rules', 'AGENTS.md');
      try { fs.rmSync(ruleFile, { force: true }); } catch {}
      for (let i = installed.length - 1; i >= 0; i--) {
        if (installed[i] === ruleFile) installed.splice(i, 1);
      }
    }

    if (skipSkills) {
      const skillsDir = path.join(targetDir, 'skills');
      try { fs.rmSync(skillsDir, { recursive: true, force: true }); } catch {}
      for (let i = installed.length - 1; i >= 0; i--) {
        if (installed[i].startsWith(`${skillsDir}${path.sep}`)) installed.splice(i, 1);
      }
    }

    const effectiveCuaSrc = cuaSrcDir !== undefined
      ? (cuaSrcDir ? path.resolve(cuaSrcDir) : null)
      : (resolvedSrc === defaultPluginSrc ? path.resolve(path.join(__dirname, 'plugin-cua')) : null);

    let cuaTargetDir = '';
    const cuaInstalled = [];
    if (effectiveCuaSrc && fs.existsSync(path.join(effectiveCuaSrc, 'plugin.json'))) {
      cuaTargetDir = resolvePrismCuaTargetDir(pluginsDir);
      if (path.basename(cuaTargetDir).toLowerCase() !== 'prism-cua') {
        throw new Error(`Unsafe CUA plugin target directory: ${cuaTargetDir}`);
      }
      if (effectiveCuaSrc === path.resolve(cuaTargetDir)) {
        throw new Error(`Source and target CUA plugin directories are identical: ${cuaTargetDir}`);
      }
      let preserveUserEnabledCua = false;
      try {
        const existingCuaManifest = path.join(cuaTargetDir, 'plugin.json');
        const st = fs.lstatSync(existingCuaManifest, { throwIfNoEntry: false });
        if (st && st.isFile() && !st.isSymbolicLink()) {
          const prevParsed = JSON.parse(fs.readFileSync(existingCuaManifest, 'utf8'));
          if (prevParsed && prevParsed.disabled === false) {
            preserveUserEnabledCua = true;
          }
        }
      } catch {}
      fs.mkdirSync(path.dirname(cuaTargetDir), { recursive: true });
      syncDirInPlace(effectiveCuaSrc, cuaTargetDir, cuaInstalled);
      if (preserveUserEnabledCua) {
        try {
          const destManifestPath = path.join(cuaTargetDir, 'plugin.json');
          const nextParsed = JSON.parse(fs.readFileSync(destManifestPath, 'utf8'));
          nextParsed.disabled = false;
          writeTextInPlace(destManifestPath, `${JSON.stringify(nextParsed, null, 2)}\n`, path.dirname(cuaTargetDir));
        } catch {}
      }
    }

    return cuaTargetDir
      ? { targetDir, installed, cuaTargetDir, cuaInstalled }
      : { targetDir, installed };
  } finally {
    pluginLock.release();
  }
}

export function installAll({
  argv = process.argv.slice(2),
  userDir,
  pluginsDir,
  extensionsSrcDir = path.join(__dirname, 'extensions'),
  chromeBridgeSrcDir = path.join(__dirname, 'extensions', 'chrome-cua-bridge'),
  pluginSrcDir = path.join(__dirname, 'plugin'),
  pluginCuaSrcDir = path.join(__dirname, 'plugin-cua'),
  kernelSrcDir = path.join(__dirname, 'vendor', 'anti-claude'),
  extensionsOnly,
  pluginOnly,
  skipPlugin,
  skipFileCardRule,
  skipSkills,
  skipKernel,
  activateKernelDaemon
} = {}) {
  const onlyExt = extensionsOnly !== undefined ? Boolean(extensionsOnly) : argv.includes('--extensions-only');
  const onlyPlugin = pluginOnly !== undefined ? Boolean(pluginOnly) : argv.includes('--plugin-only');
  const noPlugin = skipPlugin !== undefined ? Boolean(skipPlugin) : (onlyExt || argv.includes('--no-plugin'));
  const noFileCardRule = skipFileCardRule !== undefined ? Boolean(skipFileCardRule) : argv.includes('--no-file-card-rule');
  const noSkills = skipSkills !== undefined ? Boolean(skipSkills) : argv.includes('--no-skills');

  if (onlyExt && onlyPlugin) {
    throw new Error('Cannot combine --extensions-only and --plugin-only');
  }
  if (onlyPlugin && argv.includes('--no-plugin')) {
    throw new Error('Cannot combine --plugin-only and --no-plugin');
  }

  const resolvedUserDir = userDir !== undefined ? path.resolve(userDir) : resolveUserDir(argv);
  const resolvedPluginsDir = pluginsDir !== undefined ? path.resolve(pluginsDir) : resolvePluginsDir(argv);

  const noKernel = skipKernel !== undefined
    ? Boolean(skipKernel)
    : (onlyExt || onlyPlugin || argv.includes('--no-kernel'));

  const lock = onlyPlugin
    ? acquireInstallLock(resolvedPluginsDir)
    : acquireInstallLock(resolveStateDirFromUserDir(resolvedUserDir));
  try {
    let kernel = null;
    if (!noKernel && fs.existsSync(path.join(kernelSrcDir, 'install.mjs'))) {
      const defaultHostUserDir = path.join(os.homedir(), '.gemini', 'antigravity', 'anti-claude', 'user');
      const isCustomSandbox =
        userDir !== undefined ||
        Boolean(readArgValue(argv, '--user-dir')) ||
        Boolean(process.env.ANTI_CLAUDE_USER_DIR) ||
        Boolean(process.env.ANTI_CLAUDE_STATE_DIR);
      const isCrossMountOnLinux = process.platform === 'linux' && /^\/mnt\/[a-z]\//i.test(resolvedUserDir);
      const shouldActivate = activateKernelDaemon !== undefined
        ? Boolean(activateKernelDaemon)
        : (!isCustomSandbox && !isCrossMountOnLinux && !argv.includes('--no-kernel-daemon') && path.resolve(resolvedUserDir) === path.resolve(defaultHostUserDir));

      kernel = installKernel({
        userDir: resolvedUserDir,
        srcDir: kernelSrcDir,
        activateDaemon: shouldActivate
      });
    }

    const extensions = onlyPlugin ? null : installExtensions({ userDir: resolvedUserDir, srcDir: extensionsSrcDir });
    const chromeBridge = onlyPlugin ? null : installChromeBridge({ userDir: resolvedUserDir, srcDir: chromeBridgeSrcDir });
    const defaultPluginSrc = path.resolve(path.join(__dirname, 'plugin'));
    const effectiveCuaSrc = path.resolve(pluginSrcDir) === defaultPluginSrc ? pluginCuaSrcDir : undefined;
    const plugin = noPlugin ? null : installPlugin({
      pluginsDir: resolvedPluginsDir,
      srcDir: pluginSrcDir,
      skipFileCardRule: noFileCardRule,
      skipSkills: noSkills,
      ...(effectiveCuaSrc !== undefined ? { cuaSrcDir: effectiveCuaSrc } : {})
    });

    if (!onlyPlugin && chromeBridge?.targetDir) {
      try {
        const suiteDir = path.dirname(chromeBridge.targetDir);
        writeTextInPlace(
          path.join(suiteDir, 'install-mode.json'),
          `${JSON.stringify({ schema: 1, noPlugin, noFileCardRule, noSkills, updatedAt: new Date().toISOString() }, null, 2)}\n`,
          path.dirname(suiteDir)
        );
        const isSandboxRun =
          userDir !== undefined ||
          Boolean(readArgValue(argv, '--user-dir')) ||
          Boolean(process.env.ANTI_CLAUDE_USER_DIR) ||
          Boolean(process.env.ANTI_CLAUDE_STATE_DIR);
        if (
          kernel?.runtimeDir &&
          process.platform === 'win32' &&
          !argv.includes('--no-win-cua-build') &&
          (!isSandboxRun || argv.includes('--force-win-cua-build'))
        ) {
          tryCompileWinCuaBinaryOnWindows({ suiteDir, runtimeDir: kernel.runtimeDir });
        }
      } catch {}
    }

    return { kernel, extensions, chromeBridge, plugin };
  } finally {
    lock.release();
  }
}

function tryCompileWinCuaBinaryOnWindows({ suiteDir, runtimeDir } = {}) {
  const csPath = path.join(__dirname, 'native', 'win-cua', 'PrismWinCua.cs');
  const icoPath = path.join(__dirname, 'installer', 'win', 'prism-suite.ico');
  if (!fs.existsSync(csPath)) return false;
  const winRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const cscCandidates = [
    path.join(winRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  ];
  const cscExe = cscCandidates.find((p) => fs.existsSync(p));
  if (!cscExe) return false;
  const wpfDir = path.join(path.dirname(cscExe), 'WPF');
  const tmpOut = path.join(os.tmpdir(), `prism-win-cua-${process.pid}-${Date.now()}.exe`);
  try {
    const args = [
      '/nologo', '/target:winexe', '/optimize+', '/codepage:65001', '/utf8output',
      ...(fs.existsSync(icoPath) ? [`/win32icon:${icoPath}`] : []),
      `/out:${tmpOut}`,
      ...(fs.existsSync(wpfDir) ? [`/lib:${wpfDir}`] : []),
      '/reference:System.dll',
      '/reference:System.Core.dll',
      '/reference:System.Security.dll',
      '/reference:System.Web.Extensions.dll',
      '/reference:System.Windows.Forms.dll',
      '/reference:System.Drawing.dll',
      `/reference:${fs.existsSync(path.join(wpfDir, 'UIAutomationClient.dll')) ? path.join(wpfDir, 'UIAutomationClient.dll') : 'UIAutomationClient.dll'}`,
      `/reference:${fs.existsSync(path.join(wpfDir, 'UIAutomationTypes.dll')) ? path.join(wpfDir, 'UIAutomationTypes.dll') : 'UIAutomationTypes.dll'}`,
      `/reference:${fs.existsSync(path.join(wpfDir, 'WindowsBase.dll')) ? path.join(wpfDir, 'WindowsBase.dll') : 'WindowsBase.dll'}`,
      csPath
    ];
    execFileSync(cscExe, args, { windowsHide: true, stdio: 'ignore', timeout: 25000 });
    if (!fs.existsSync(tmpOut)) return false;
    const hash = crypto.createHash('sha256').update(fs.readFileSync(tmpOut)).digest('hex').toLowerCase();
    const shaContent = `${hash}  prism-win-cua.exe\n`;
    for (const baseDir of [suiteDir, runtimeDir].filter(Boolean)) {
      const binDir = path.join(baseDir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const destExe = path.join(binDir, 'prism-win-cua.exe');
      copyFileInPlace(tmpOut, destExe);
      writeTextInPlace(`${destExe}.sha256`, shaContent);
    }
    return true;
  } catch {
    return false;
  } finally {
    try { fs.rmSync(tmpOut, { force: true }); } catch {}
  }
}

function printHelp() {
  console.log([
    'Usage: node install.mjs [options]',
    '',
    'Options:',
    '  --no-plugin          Install bundled Anti-Claude kernel + Prism UI extensions only (skip prism-files & prism-cua)',
    '  --no-file-card-rule  Install prism-files without rules/AGENTS.md automatic file-card prompt injection',
    '  --no-skills          Install prism-files without bundled skills/',
    '  --extensions-only    Install only Prism Suite user extensions (prism-suite*.{css,js})',
    '  --plugin-only        Install only Antigravity prism-files MCP App plugin',
    '  --no-kernel          Skip deploying the bundled Anti-Claude runtime kernel',
    '  --no-kernel-daemon   Deploy bundled Anti-Claude kernel files without registering/starting host daemon',
    '  --user-dir <dir>     Override Anti-Claude user dir (default: ~/.gemini/antigravity/anti-claude/user)',
    '  --plugin-dir <dir>   Override Antigravity plugins dir (default: ~/.gemini/config/plugins)',
    '  -h, --help           Show this help message'
  ].join('\n'));
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return false;
  }
})();

if (isMain) {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    process.exit(0);
  }

  const res = installAll({ argv });
  if (res.kernel) {
    console.log(`[Bundled Anti-Claude Kernel] Deployed to: ${res.kernel.runtimeDir} (${res.kernel.installed.length} files, daemon=${res.kernel.daemonActivated ? 'active' : 'files-only'})`);
    if (res.kernel.daemonNote) {
      console.log(`  Note: ${res.kernel.daemonNote}`);
    }
  }
  if (res.extensions) {
    console.log(`[Anti-Claude Extensions] Installed to: ${res.extensions.targetDir}`);
    for (const f of res.extensions.installed) console.log(`  - ${f}`);
  }
  if (res.chromeBridge && res.chromeBridge.installed.length > 0) {
    console.log(`[Chrome/Edge MV3 CUA Bridge] Deployed to: ${res.chromeBridge.targetDir} (${res.chromeBridge.installed.length} files)`);
  }
  if (res.plugin) {
    console.log(`[Antigravity Plugin: prism-files] Installed to: ${res.plugin.targetDir} (${res.plugin.installed.length} files)`);
    for (const f of res.plugin.installed) console.log(`  - ${f}`);
    if (res.plugin.cuaTargetDir && res.plugin.cuaInstalled?.length) {
      console.log(`[Antigravity Plugin: prism-cua (default-off)] Installed to: ${res.plugin.cuaTargetDir} (${res.plugin.cuaInstalled.length} files)`);
    }
  }
  if (res.plugin) {
    console.log('Note: Restart or reload Antigravity to activate the prism-files MCP App plugin.');
  }
}
