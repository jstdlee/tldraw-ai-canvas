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
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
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

/** Written only when the venv is complete: interpreter present AND pandas installed. */
function readyPathFor(venvDir: string): string {
	return join(venvDir, '.ompp-venv-ready')
}

function isReady(venvDir: string): boolean {
	return existsSync(readyPathFor(venvDir))
}

function markReady(venvDir: string): void {
	writeFileSync(readyPathFor(venvDir), new Date().toISOString())
}

function pipBin(venvDir: string): string {
	return process.platform === 'win32' ? join(venvDir, 'Scripts', 'pip.exe') : join(venvDir, 'bin', 'pip3')
}

function installPandas(venvDir: string): void {
	runStep(pipBin(venvDir), ['install', '--disable-pip-version-check', '--no-input', PANDAS_SPEC], {
		timeoutMs: 10 * 60_000,
		label: `pip install ${PANDAS_SPEC}`,
	})
}

function bootstrap(venvDir: string): string {
	const interpreter = process.env.OMPP_BOOTSTRAP_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
	mkdirSync(dirname(venvDir), { recursive: true })
	runStep(interpreter, ['-m', 'venv', venvDir], { timeoutMs: 5 * 60_000, label: `venv create (${interpreter})` })
	installPandas(venvDir)
	if (!existsSync(venvPythonPath(venvDir))) {
		throw new Error(`venv python missing after bootstrap: ${venvPythonPath(venvDir)}`)
	}
	markReady(venvDir)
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
	if (isReady(venvDir)) return Promise.resolve(venvDir)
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

async function waitForVenvOrLockRelease(venvDir: string): Promise<boolean> {
	// Resolve true when the holder finished (ready marker), false when it
	// released without one (failed / died) so the caller can retry. A venv
	// whose interpreter exists but whose pandas install is still running must
	// NOT count as ready — that exact race killed workers with an ImportError.
	const deadline = Date.now() + LOCK_WAIT_MS
	while (Date.now() < deadline) {
		if (isReady(venvDir)) return true
		if (!existsSync(lockPathFor(venvDir))) return false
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
		// Someone else holds the lock: wait for their outcome.
		const finished = await waitForVenvOrLockRelease(venvDir)
		if (finished) return venvDir
		// The holder failed (or died mid-install): retry once ourselves.
		try {
			mkdirSync(lock)
			locked = true
		} catch {
			const again = await waitForVenvOrLockRelease(venvDir)
			if (again) return venvDir
			throw new Error(`could not acquire the python venv bootstrap lock for ${venvDir}`)
		}
	}
	try {
		// Double-check inside the lock: a previous holder may have finished
		// while we were between attempts.
		if (isReady(venvDir)) return venvDir
		if (existsSync(venvPythonPath(venvDir))) {
			// A pre-existing venv that never completed a bootstrap (the repo's
			// own .venv, or a half-finished one): make pandas present — a no-op
			// when already satisfied — and mark it ready. Never recreate it.
			installPandas(venvDir)
			markReady(venvDir)
			return venvDir
		}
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
