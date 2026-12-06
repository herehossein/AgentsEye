import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  DEFAULT_MAX_RETAINED_SESSIONS,
  SCHEMA_VERSION,
  TOOL_NAME,
  TOOL_VERSION,
} from '../config/constants.js';
import { UsageError } from '../errors/errors.js';
import { isWithin, validateRunId } from '../security/path-guard.js';
import { safeJsonStringify, writeFileSecure } from '../utils/helpers.js';

export function dataRoot(): string {
  const override = process.env.AGENTSEYE_DATA_DIR;
  if (override !== undefined) {
    if (!override.trim() || !path.isAbsolute(override) || override.includes('\0')) {
      throw new UsageError('AGENTSEYE_DATA_DIR must be an absolute, non-empty directory path');
    }
    return path.resolve(override);
  }
  const base =
    process.platform === 'win32'
      ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
      : process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Application Support')
        : process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  if (!path.isAbsolute(base)) throw new UsageError('User data directories must be absolute paths');
  return path.join(base, TOOL_NAME);
}

async function assertOutsideGit(
  directory: string,
  { stopAt, suggestEnv = true }: { stopAt?: string; suggestEnv?: boolean } = {},
): Promise<void> {
  let current = path.resolve(directory);
  const boundary = stopAt ? path.resolve(stopAt) : null;
  while (true) {
    const gitPath = path.join(current, '.git');
    if (await fsp.lstat(gitPath).catch(() => null)) {
      throw new UsageError(
        `New agentsEye data must be outside Git repositories (found ${gitPath})${suggestEnv ? '; set AGENTSEYE_DATA_DIR' : ''}`,
        'STORAGE_IN_GIT',
      );
    }
    if (boundary && path.relative(boundary, current) === '') return;
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

export async function ensureRootGitignore(rootDir: string): Promise<void> {
  await fsp.mkdir(rootDir, { recursive: true, mode: 0o700 });
  await fsp
    .writeFile(path.join(rootDir, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 })
    .catch((error: any) => {
      if (error?.code !== 'EEXIST') throw error;
    });
}

async function physicalPath(directory: string): Promise<string> {
  const remaining: string[] = [];
  let current = path.resolve(directory);
  while (true) {
    const real = await fsp.realpath(current).catch((error) => {
      if (error.code === 'ENOENT' && current !== path.dirname(current)) return null;
      throw error;
    });
    if (real) return path.join(real, ...remaining);
    remaining.unshift(path.basename(current));
    current = path.dirname(current);
  }
}

export async function assertDataPath(base: string, directory: string): Promise<void> {
  const resolvedBase = path.resolve(base);
  const isTempBase = path.relative(path.join(os.tmpdir(), `.${TOOL_NAME}`), resolvedBase) === '';
  const isOsDefaultBase =
    process.env.AGENTSEYE_DATA_DIR === undefined && path.relative(dataRoot(), resolvedBase) === '';
  const stopAt = isTempBase || isOsDefaultBase ? resolvedBase : undefined;
  const suggestEnv = !isTempBase;
  await assertOutsideGit(directory, { stopAt, suggestEnv });
  const baseStat = await fsp.lstat(base).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (baseStat?.isSymbolicLink()) {
    throw new UsageError(
      'agentsEye data roots must not redirect through symbolic links or junctions',
      'STORAGE_SYMLINK',
    );
  }
  const realBase = await physicalPath(base);
  const realDirectory = await physicalPath(directory);
  const expected = path.join(realBase, path.relative(base, directory));
  if (!isWithin(base, directory) || path.relative(expected, realDirectory) !== '') {
    throw new UsageError(
      'agentsEye data folders must not redirect through symbolic links or junctions',
      'STORAGE_SYMLINK',
    );
  }
  await assertOutsideGit(realDirectory, { stopAt: stopAt ? realBase : undefined, suggestEnv });
}

export async function listRuns(options: any = {}): Promise<any> {
  const directory = dataRoot();
  const runs: any[] = [];
  for (const root of await savedRunRoots(options)) {
    const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      try {
        validateRunId(entry.name);
      } catch {
        continue;
      }
      const runDirectory = path.join(root, entry.name);
      const report = path.join(runDirectory, 'report.json');
      const stat = await fsp.lstat(report).catch(() => null);
      if (!stat?.isFile() || stat.isSymbolicLink()) continue;
      runs.push({
        id: entry.name,
        profileId: path.basename(root) === 'sessions' ? path.basename(path.dirname(root)) : null,
        directory: runDirectory,
        report,
      });
    }
  }
  runs.sort((a, b) => b.id.localeCompare(a.id));
  return {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    directory,
    profilesDirectory: path.join(directory, 'profiles'),
    runs,
    count: runs.length,
  };
}

export function runsRoot(options: any = {}): string {
  if (options.private && (options.testRunsDir || options.runsDir || options.cwd)) {
    throw new UsageError('Private runs cannot use runsDir, testRunsDir or cwd overrides');
  }
  if (options.private) return path.join(os.tmpdir(), `.${TOOL_NAME}`, 'private');
  if (options.testRunsDir) return path.resolve(options.testRunsDir);
  if (options.runsDir) return path.resolve(options.runsDir);
  if (options.cwd) return path.join(path.resolve(options.cwd), `.${TOOL_NAME}`, 'runs');
  const profileId = validateRunId(options.profileId ?? 'default');
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(profileId)) {
    throw new UsageError('Profile IDs must not be reserved device names');
  }
  const base =
    options.temp || process.env.AGENTSEYE_TEMP === '1'
      ? path.join(os.tmpdir(), `.${TOOL_NAME}`)
      : dataRoot();
  return path.join(base, 'profiles', profileId, 'sessions');
}

export interface RunLocation {
  id: string;
  directory: string;
  report: string;
  dom: string;
  screenshot?: string;
  isTemp: boolean;
  profileId: string;
  sessionId: string;
  createdAt: string;
  retention: 'retained' | 'ephemeral' | 'private';
  temporaryDirectory?: string;
}

function parseRunTimestamp(id: string): number | null {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?Z/.exec(id);
  if (!match) return null;
  const parsed = Date.parse(
    `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5] ?? '000'}Z`,
  );
  return Number.isFinite(parsed) ? parsed : null;
}

function maxRetainedSessions(options: any = {}): number {
  const candidate = options.maxSessions ?? process.env.AGENTSEYE_MAX_SESSIONS;
  if (candidate === undefined || String(candidate).trim() === '') {
    return DEFAULT_MAX_RETAINED_SESSIONS;
  }
  const parsed = Number(candidate);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_MAX_RETAINED_SESSIONS;
  }
  return parsed;
}

async function pruneExcessSessions(
  base: string,
  options: any = {},
  protectedDirectory?: string,
): Promise<number> {
  if (
    options.private ||
    options.ephemeral ||
    options.testRunsDir ||
    options.runsDir ||
    options.cwd
  ) {
    return 0;
  }
  const maxSessions = maxRetainedSessions(options);
  const roots = await profileRunRoots(base);
  if (!roots.length) return 0;

  interface CandidateSession {
    id: string;
    root: string;
    directory: string;
    parsedTime: number | null;
  }

  const sessions: CandidateSession[] = [];
  for (const root of roots) {
    const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      try {
        validateRunId(entry.name);
      } catch {
        continue;
      }
      sessions.push({
        id: entry.name,
        root,
        directory: path.join(root, entry.name),
        parsedTime: parseRunTimestamp(entry.name),
      });
    }
  }

  if (sessions.length <= maxSessions) return 0;

  const realProtected = protectedDirectory
    ? await fsp.realpath(protectedDirectory).catch(() => path.resolve(protectedDirectory))
    : null;

  const rootRealMap = new Map<string, string>();
  for (const root of roots) {
    const realRoot = await fsp.realpath(root).catch(() => null);
    if (realRoot) rootRealMap.set(root, realRoot);
  }

  const deletable: Array<CandidateSession & { birthtimeMs: number; mtimeMs: number }> = [];
  for (const session of sessions) {
    const realRoot = rootRealMap.get(session.root);
    if (!realRoot) continue;
    const stat = await fsp.lstat(session.directory).catch(() => null);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
    const realDirectory = await fsp.realpath(session.directory).catch(() => null);
    if (!realDirectory || !isWithin(realRoot, realDirectory)) continue;
    if (realProtected && path.relative(realProtected, realDirectory) === '') continue;
    deletable.push({
      ...session,
      birthtimeMs: stat.birthtimeMs || stat.mtimeMs,
      mtimeMs: stat.mtimeMs,
    });
  }

  const excessCount = sessions.length - maxSessions;
  if (excessCount <= 0 || !deletable.length) return 0;

  deletable.sort((a, b) => {
    const timeA = a.parsedTime ?? a.mtimeMs;
    const timeB = b.parsedTime ?? b.mtimeMs;
    if (timeA !== timeB) return timeA - timeB;
    if (a.birthtimeMs !== b.birthtimeMs) return a.birthtimeMs - b.birthtimeMs;
    if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
    return a.id.localeCompare(b.id);
  });

  const toDelete = deletable.slice(0, Math.min(excessCount, deletable.length));
  const modifiedRoots = new Set<string>();
  let deleted = 0;

  for (const target of toDelete) {
    try {
      await fsp.rm(target.directory, { recursive: true, force: true });
      deleted++;
      modifiedRoots.add(target.root);
    } catch {
      /* Ignore locked or concurrent deletion errors during best-effort pruning. */
    }
  }

  for (const root of modifiedRoots) {
    await fsp.rmdir(root).catch(() => {});
    if (path.basename(root) === 'sessions') {
      await fsp.rmdir(path.dirname(root)).catch(() => {});
    }
  }

  return deleted;
}

export async function createRun(options: any = {}): Promise<RunLocation> {
  const root = runsRoot(options);
  let storageBase: string | null = null;
  if (!options.testRunsDir && !options.runsDir && !options.cwd) {
    storageBase =
      options.private || options.temp || process.env.AGENTSEYE_TEMP === '1'
        ? path.join(os.tmpdir(), `.${TOOL_NAME}`)
        : dataRoot();
    await assertDataPath(storageBase, root);
    await ensureRootGitignore(storageBase);
  }
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  const realRoot = await fsp.realpath(root);
  const isCustom = Boolean(options.testRunsDir || options.runsDir);
  const isTemp = Boolean(
    options.private || options.temp || process.env.AGENTSEYE_TEMP === '1' || isCustom,
  );
  if (options.cwd && !isTemp) {
    const cwdReal = await fsp.realpath(process.cwd()).catch(() => process.cwd());
    if (!isWithin(cwdReal, realRoot)) {
      throw new UsageError('Run storage must not resolve outside the working directory');
    }
  }
  const createdAt = new Date().toISOString();
  let label = 'inspection';
  if (options.url) {
    try {
      label = new URL(options.url).host.replace(/[^a-z0-9]/gi, '-').slice(0, 40);
    } catch {
      /* API callers may save offline reports without a target URL. */
    }
  }
  const id = `${createdAt.replace(/[:.]/g, '-')}-${label}-${randomBytes(6).toString('hex')}`;
  const sessionDirectory = path.join(realRoot, id);
  await fsp.mkdir(sessionDirectory, { mode: 0o700 });
  if (storageBase && !options.private && !options.ephemeral) {
    await pruneExcessSessions(storageBase, options, sessionDirectory).catch(() => {});
  }
  const directory = options.private ? path.join(sessionDirectory, 'artifacts') : sessionDirectory;
  if (options.private) {
    try {
      await fsp.mkdir(directory, { mode: 0o700 });
    } catch (error) {
      await fsp.rm(sessionDirectory, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }
  return {
    id,
    directory,
    report: path.join(directory, 'report.json'),
    dom: path.join(directory, 'dom.json'),
    isTemp,
    profileId: options.private ? `private-${id.slice(-12)}` : (options.profileId ?? 'default'),
    sessionId: id,
    createdAt,
    retention: options.private ? 'private' : options.ephemeral ? 'ephemeral' : 'retained',
    ...(options.private ? { temporaryDirectory: sessionDirectory } : {}),
  };
}

function storageError(filePath: string, failures?: string[]): (error: any) => null {
  return (error) => {
    if (error?.code !== 'ENOENT' && failures) {
      const prefix = `${filePath}: `;
      if (!failures.some((entry) => entry === filePath || entry.startsWith(prefix))) {
        const code = typeof error?.code === 'string' && error.code ? error.code : null;
        const message =
          typeof error?.message === 'string' && error.message ? error.message : 'Unknown error';
        const reason =
          code && !message.startsWith(`${code}:`) && !message.startsWith(`${code} `)
            ? `${code}: ${message}`
            : message;
        failures.push(`${filePath}: ${reason}`);
      }
    }
    return null;
  };
}

async function profileRunRoots(base: string, failures?: string[]): Promise<string[]> {
  const baseStat = await fsp.lstat(base).catch(storageError(base, failures));
  if (!baseStat?.isDirectory() || baseStat.isSymbolicLink()) return [];
  const profiles = path.join(base, 'profiles');
  const profilesStat = await fsp.lstat(profiles).catch(storageError(profiles, failures));
  if (!profilesStat?.isDirectory() || profilesStat.isSymbolicLink()) return [];
  const realProfiles = await fsp.realpath(profiles).catch(storageError(profiles, failures));
  if (!realProfiles) return [];
  const entries =
    (await fsp
      .readdir(profiles, { withFileTypes: true })
      .catch(storageError(profiles, failures))) ?? [];
  const roots: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const root = path.join(profiles, entry.name, 'sessions');
    const stat = await fsp.lstat(root).catch(storageError(root, failures));
    if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
    const realRoot = await fsp.realpath(root).catch(storageError(root, failures));
    if (realRoot && isWithin(realProfiles, realRoot)) roots.push(root);
  }
  return roots;
}

async function savedRunRoots(
  options: any = {},
  customOnly = false,
  failures?: string[],
): Promise<string[]> {
  const primary = runsRoot(options);
  const candidates =
    options.testRunsDir || options.runsDir || options.cwd || options.private ? [primary] : [];
  if (!customOnly || (!options.testRunsDir && !options.runsDir && !options.cwd)) {
    const profiles = [
      ...(await profileRunRoots(dataRoot(), failures)),
      ...(await profileRunRoots(path.join(os.tmpdir(), `.${TOOL_NAME}`), failures)),
    ];
    if (profiles.some((root) => path.relative(root, primary) === '')) candidates.push(primary);
    candidates.push(...profiles);
    const local = path.join(process.cwd(), `.${TOOL_NAME}`, 'runs');
    const temp = path.join(os.tmpdir(), `.${TOOL_NAME}`, 'runs');
    candidates.push(
      ...(options.temp || process.env.AGENTSEYE_TEMP === '1' ? [temp, local] : [local, temp]),
      path.join(process.cwd(), '.runtime-inspector', 'runs'),
    );
  }
  const roots: string[] = [];
  for (const candidate of candidates) {
    const stat = await fsp.lstat(candidate).catch(storageError(candidate, failures));
    if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
    const root = await fsp.realpath(candidate).catch(storageError(candidate, failures));
    if (root && !roots.includes(root)) roots.push(root);
  }
  return roots;
}

export async function cleanRuns(options: any = {}): Promise<any> {
  if (options.private) throw new UsageError('clean does not accept private mode');
  if (options.cleanRunIds != null && !Array.isArray(options.cleanRunIds)) {
    throw new UsageError('cleanRunIds must be an array of run IDs');
  }
  const cleanRunIds = (options.cleanRunIds ?? []).map(validateRunId);
  if (
    options.cleanOlderThan != null &&
    (typeof options.cleanOlderThan !== 'number' ||
      !Number.isFinite(options.cleanOlderThan) ||
      options.cleanOlderThan < 0)
  ) {
    throw new UsageError('cleanOlderThan must be a finite, nonnegative number of milliseconds');
  }
  const modes =
    (cleanRunIds.length ? 1 : 0) +
    (options.cleanAll ? 1 : 0) +
    (options.cleanOlderThan != null ? 1 : 0);
  if (modes > 1) throw new UsageError('clean accepts either run IDs, cleanOlderThan, or cleanAll');
  const failures: string[] = [];
  const candidateRoots = modes ? await savedRunRoots(options, true, failures) : [];
  let count = 0;
  for (const root of candidateRoots) {
    const before = count;
    const ids = cleanRunIds.length
      ? [...new Set<string>(cleanRunIds)]
      : options.cleanAll || options.cleanOlderThan != null
        ? ((await fsp.readdir(root).catch(storageError(root, failures))) ?? [])
        : [];
    for (const id of ids) {
      try {
        validateRunId(id);
      } catch {
        continue;
      }
      const runDirectory = path.join(root, id);
      const stat = await fsp.lstat(runDirectory).catch(storageError(runDirectory, failures));
      if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
      const realDirectory = await fsp
        .realpath(runDirectory)
        .catch(storageError(runDirectory, failures));
      if (!realDirectory || !isWithin(root, realDirectory)) continue;
      if (!cleanRunIds.length && options.cleanOlderThan != null) {
        const timestamp = parseRunTimestamp(id) ?? stat.mtimeMs;
        if (timestamp >= Date.now() - options.cleanOlderThan) continue;
      }
      try {
        await fsp.rm(runDirectory, { recursive: true, force: true });
        count++;
      } catch (error) {
        storageError(runDirectory, failures)(error);
      }
    }
    // Non-recursive pruning cannot delete a run created concurrently.
    if (count > before) {
      await fsp.rmdir(root).catch(() => {});
      if (path.basename(root) === 'runs') await fsp.rmdir(path.dirname(root)).catch(() => {});
    }
  }

  return {
    ok: failures.length === 0,
    schemaVersion: SCHEMA_VERSION,
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    message: `Cleaned ${count} run(s). Browser profiles were not removed.`,
    count,
    ...(failures.length ? { failures } : {}),
  };
}

export async function readRun(id: unknown, options: any = {}): Promise<any> {
  const validId = validateRunId(id);
  const candidateRoots = await savedRunRoots(options);

  if (!candidateRoots.length) {
    throw new UsageError('No saved runs found');
  }

  let realFile: string | null = null;
  let matchingRoot: string | null = null;
  for (const root of candidateRoots) {
    const file = path.join(root, validId, 'report.json');
    realFile = await fsp.realpath(file).catch(() => null);
    if (realFile && isWithin(root, realFile)) {
      matchingRoot = root;
      break;
    }
  }
  if (!realFile || !matchingRoot) {
    throw new UsageError(`Saved run not found: ${validId}`);
  }
  const stat = await fsp.stat(realFile);
  if (!stat.isFile() || stat.size > 128 * 1024 * 1024)
    throw new UsageError('Saved report is not a supported JSON file');
  let report: any;
  try {
    report = JSON.parse(await fsp.readFile(realFile, 'utf8'));
  } catch {
    throw new UsageError(`Invalid saved JSON report: ${validId}`);
  }
  if (!report || typeof report !== 'object' || Array.isArray(report) || !report.schemaVersion) {
    throw new UsageError(`Unsupported saved report: ${validId}`);
  }
  return report;
}

export async function persistRun(report: any, run: RunLocation): Promise<void> {
  report.run = run;
  if (run.retention === 'private') return;
  await writeFileSecure(run.dom, safeJsonStringify(report.dom ?? null));
  await writeFileSecure(run.report, safeJsonStringify(report));
}
