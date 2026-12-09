/**
 * The repo-local python venv the worker runs in, created on demand.
 *
 * A fresh checkout (CI, a new machine, a shipped app) has no `.venv`; the
 * python worker manager bootstraps it before the first spawn: `python -m venv`
 * plus a pinned pandas install. Everything is overridable for tests:
 * `OMPP_VENV_DIR` moves the venv, `OMPP_BOOTSTRAP_PYTHON` names the
 * interpreter that creates it. Windows venvs put their interpreter under
 * `Scripts\python.exe`, POSIX ones under `bin/python3` — both supported.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Repo root (server/ sits one level under it). */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** The worker's hard dependency, pinned like the repo requirements. */
export const PANDAS_SPEC = 'pandas>=3.1,<4'

/** The venv directory (env-overridable for tests and parallel servers). */
export function pythonVenvDir(): string {
	return process.env.OMPP_VENV_DIR || join(REPO_ROOT, '.venv')
}

/** The venv interpreter's relative path, per platform layout. */
export function pythonBinFor(platform: NodeJS.Platform = process.platform): string {
	return platform === 'win32' ? join('Scripts', 'python.exe') : join('bin', 'python3')
}

/** Absolute path of the venv's interpreter. */
export function venvPythonPath(venvDir = pythonVenvDir(), platform: NodeJS.Platform = process.platform): string {
	return join(venvDir, pythonBinFor(platform))
}

interface StepOptions {
	cwd?: string
	timeoutMs: number
	label: string
}

function runStep(cmd: string, args: string[], opts: StepOptions): void {
	const result = spawnSync(cmd, args, {
		cwd: opts.cwd,
		timeout: opts.timeoutMs,
		stdio: ['ignore', 'pipe', 'pipe'],
		encoding: 'utf8',
	})
	if (result.error) throw new Error(`${opts.label} failed to start: ${result.error.message}`)
	if (result.status !== 0) {
		const tail = (result.stderr || result.stdout || '')
			.trim()
			.split('\n')
			.slice(-5)
			.join(' | ')
		throw new Error(`${opts.label} exited ${result.status ?? 'signal'}: ${tail}`)
	}
}

function bootstrap(venvDir: string): string {
	const interpreter = process.env.OMPP_BOOTSTRAP_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
	mkdirSync(dirname(venvDir), { recursive: true })
	runStep(interpreter, ['-m', 'venv', venvDir], { timeoutMs: 5 * 60_000, label: `venv create (${interpreter})` })
	const pip =
		process.platform === 'win32' ? join(venvDir, 'Scripts', 'pip.exe') : join(venvDir, 'bin', 'pip3')
	runStep(pip, ['install', '--disable-pip-version-check', '--no-input', PANDAS_SPEC], {
		timeoutMs: 10 * 60_000,
		label: `pip install ${PANDAS_SPEC}`,
	})
	if (!existsSync(venvPythonPath(venvDir))) {
		throw new Error(`venv python missing after bootstrap: ${venvPythonPath(venvDir)}`)
	}
	return venvDir
}

/** One bootstrap per directory; a failure clears its slot so a retry can run. */
const bootstraps = new Map<string, Promise<string>>()

/**
 * Ensure the venv exists (and bootstrap it, serially, when missing). Returns
 * the venv directory. An existing venv answers immediately — the real cost is
 * paid once, on the first-ever request (CI check, first app launch).
 */
export function ensurePythonVenv(venvDirOverride?: string): Promise<string> {
	const venvDir = venvDirOverride ?? pythonVenvDir()
	if (existsSync(venvPythonPath(venvDir))) return Promise.resolve(venvDir)
	let promise = bootstraps.get(venvDir)
	if (!promise) {
		promise = Promise.resolve()
			.then(() => {
				console.log(
					`[exec] no python venv at ${venvDir} — bootstrapping (${interpreterName()} -m venv + ${PANDAS_SPEC})...`
				)
				return ensureWithLock(venvDir)
			})
			.then((dir) => {
				console.log('[exec] python venv ready')
				return dir
			})
			.catch((error) => {
				bootstraps.delete(venvDir)
				throw new Error(`python venv bootstrap failed: ${(error as Error).message}`)
			})
		bootstraps.set(venvDir, promise)
	}
	return promise
}

function interpreterName(): string {
	return process.env.OMPP_BOOTSTRAP_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
}

/**
 * Cross-process serialization: parallel test files (vitest pools per file) and
 * parallel servers can all want the same venv at once. A directory lock makes
 * exactly one of them bootstrap; the others poll until the interpreter
 * appears. mkdirSync is atomic, so this is safe across processes.
 */
const LOCK_POLL_MS = 500
const LOCK_WAIT_MS = 12 * 60_000

function lockPathFor(venvDir: string): string {
	return `${venvDir}.bootstrap-lock`
}

async function waitForVenvOrLockRelease(venvDir: string): Promise<void> {
	const deadline = Date.now() + LOCK_WAIT_MS
	while (Date.now() < deadline) {
		if (existsSync(venvPythonPath(venvDir))) return
		if (!existsSync(lockPathFor(venvDir))) return // holder failed and cleared the slot
		await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS))
	}
	throw new Error(`timed out waiting for the python venv at ${venvDir}`)
}

async function ensureWithLock(venvDir: string): Promise<string> {
	const lock = lockPathFor(venvDir)
	let locked = false
	try {
		mkdirSync(lock)
		locked = true
	} catch {
		// Someone else holds the lock: wait for their venv, then use it.
		await waitForVenvOrLockRelease(venvDir)
		if (existsSync(venvPythonPath(venvDir))) return venvDir
		// The holder failed without releasing (e.g. SIGKILL): retry once.
		try {
			mkdirSync(lock)
			locked = true
		} catch {
			await waitForVenvOrLockRelease(venvDir)
			if (existsSync(venvPythonPath(venvDir))) return venvDir
			throw new Error(`could not acquire the python venv bootstrap lock for ${venvDir}`)
		}
	}
	try {
		// Double-check inside the lock: a holder may have finished while we
		// were between attempts.
		if (existsSync(venvPythonPath(venvDir))) return venvDir
		return bootstrap(venvDir)
	} finally {
		if (locked) releaseLock(venvDir)
	}
}

function releaseLock(venvDir: string): void {
	try {
		rmSync(lockPathFor(venvDir), { recursive: true, force: true })
	} catch {
		// Nothing to clean — the lock was never ours.
	}
}
