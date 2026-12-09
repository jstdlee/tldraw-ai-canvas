/**
 * The two local child processes the exec routes dispatch to (M1 seam S6/S7/S8):
 *
 *  - the python worker (`worker/worker.py`, repo venv + pandas): one long-lived
 *    process driven over line-JSON stdin/stdout, requests strictly serialized
 *    (the pipeline's own run model is serial). A crashed or timed-out worker is
 *    killed; the next request spawns a fresh one.
 *  - the execd sidecar (`execd/`, the moejs JS/TS runtime): a tiny localhost
 *    HTTP service; the server spawns it once and talks plain fetch to it. A
 *    sidecar that stopped answering is respawned before the next request.
 *
 * Both managers are process-wide singletons: every route call re-ensures its
 * process ("lazy spawn, auto-restart"), and `stopExecProcesses()` tears them
 * down when the server closes (also wired to SIGINT/SIGTERM in index.ts).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DATA_DIR } from './config'
import { ensurePythonVenv, venvPythonPath } from './venvBootstrap'

/** Repo root (server/ sits one level under it). */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** How long a worker/sidecar run may take; the routes cap requests at this. */
export const EXEC_TIMEOUT_MS = 30_000

/** A card's own (shorter) Timeout field is honored; never beyond the cap. */
export function clampExecTimeoutMs(timeoutMs: unknown): number {
	const n = Number(timeoutMs)
	if (timeoutMs == null || !Number.isFinite(n) || n <= 0) return EXEC_TIMEOUT_MS
	return Math.min(EXEC_TIMEOUT_MS, Math.max(100, n))
}

// ---------------------------------------------------------------------------
// Python worker
// ---------------------------------------------------------------------------

export interface PythonWorkerRequest {
	code: string
	/** The input table as CSV text (the normal M1 form). */
	csv?: string
	/** A file path under the data directory (relative to the worker's cwd). */
	data?: string
	inputs?: Record<string, string | null>
	outNames?: string[]
	maxRows?: number
	/** M5 full run: the table result also answers its FULL csv text (in-process
	 * only) and the worker's peak RSS. */
	fullrun?: boolean
}

export type PythonWorkerReply =
	| {
			ok: true
			kind: 'table'
			columns: string[]
			rows: Record<string, unknown>[]
			rowCount?: number
			stdout: string
			/** Full-run only: the FULL result table text (never sent to the browser). */
			csv?: string
			maxrssKb?: number
			/** Full-run only: a chart atom's aggregated draw data. */
			chart?: unknown
	  }
	| { ok: true; kind: 'outputs'; outputs: Record<string, string | null>; stdout: string; maxrssKb?: number }
	| { ok: true; kind: 'value'; value: unknown; stdout: string; maxrssKb?: number }
	| { ok: false; error: string; stdout: string }

export class PythonWorkerManager {
	private proc: ChildProcess | null = null
	/** Requests run one at a time: this chain serializes them. */
	private queue: Promise<unknown> = Promise.resolve()

	constructor(private readonly venvDirOverride?: string) {}

	run(request: PythonWorkerRequest, timeoutMs = EXEC_TIMEOUT_MS): Promise<PythonWorkerReply> {
		const next = this.queue.then(
			() => this.attempt({ cmd: 'run', ...request }, timeoutMs),
			() => this.attempt({ cmd: 'run', ...request }, timeoutMs) // a previous failure never blocks the next request
		)
		this.queue = next.catch(() => {})
		return next
	}

	private async attempt(request: PythonWorkerRequest & { cmd: string }, timeoutMs: number): Promise<PythonWorkerReply> {
		const proc = this.proc && this.proc.exitCode == null && !this.proc.killed ? this.proc : await this.spawn()
		try {
			return await this.talk(proc, request, timeoutMs)
		} catch (error) {
			// A just-killed worker may still be "current" when the request starts
			// (its exit event has not been delivered yet): that request must still
			// succeed — retry once on a guaranteed-fresh process. Timeouts and bad
			// replies are not retried (the run is genuinely too slow / broken).
			if (this.isVanished(error)) return this.talk(await this.spawn(), request, timeoutMs)
			throw error
		}
	}

	/** "The worker died before/during this request" (not a timeout, not a bad reply). */
	private isVanished(error: unknown): boolean {
		const message = (error as Error).message ?? ''
		return message.includes('exited before replying') || message.includes('not accepting requests')
	}

	private talk(proc: ChildProcess, request: PythonWorkerRequest & { cmd: string }, timeoutMs: number): Promise<PythonWorkerReply> {
		return new Promise<PythonWorkerReply>((resolve, reject) => {
			const wait = this.beginWait(proc, resolve, reject, timeoutMs)
			proc.stdin!.write(JSON.stringify(request) + '\n', (error) => {
				// EPIPE (a dead worker) must not silently drop the request.
				if (error) wait.fail(new Error(`python worker is not accepting requests: ${error.message}`))
			})
		})
	}

	/**
	 * One request = one reply line. The first non-empty stdout line is the reply;
	 * a timeout or an early exit rejects and kills the process (the next request
	 * spawns a fresh worker).
	 */
	private beginWait(proc: ChildProcess, resolve: (r: PythonWorkerReply) => void, reject: (e: Error) => void, timeoutMs: number) {
		const lines = createInterface({ input: proc.stdout! })
		let done = false
		const fail = (error: Error) => {
			if (done) return
			done = true
			cleanup()
			// A timeout or exit leaves the process untrustworthy: kill it, and the
			// next request spawns a fresh worker.
			this.killProc(proc)
			reject(error)
		}
		const onLine = (line: string) => {
			if (done || !line.trim()) return
			done = true
			cleanup()
			try {
				resolve(JSON.parse(line) as PythonWorkerReply)
			} catch (e) {
				reject(new Error(`python worker sent a bad reply: ${(e as Error).message}`))
			}
		}
		const onExit = () => fail(new Error('python worker exited before replying'))
		const timer = setTimeout(() => fail(new Error(`python run exceeded ${timeoutMs / 1000} s and was killed`)), timeoutMs)
		const cleanup = () => {
			clearTimeout(timer)
			proc.off('exit', onExit)
			lines.close()
		}
		lines.on('line', onLine)
		proc.once('exit', onExit)
		return { fail }
	}

	private async spawn(): Promise<ChildProcess> {
		// The venv is bootstrapped on demand (a fresh checkout or a shipped app
		// has none): python -m venv + the pinned pandas, once, before spawn.
		const venvDir = await ensurePythonVenv(this.venvDirOverride)
		// The worker's cwd is the declared data directory — create it, or the
		// spawn fails with ENOENT on a fresh checkout where data/ is gitignored.
		mkdirSync(DATA_DIR, { recursive: true })
		const proc = spawn(venvPythonPath(venvDir), [join(REPO_ROOT, 'worker', 'worker.py')], {
			// The declared data directory is the worker's cwd: `data:` paths are
			// relative to it and nothing outside it is reachable by name.
			cwd: DATA_DIR,
			stdio: ['pipe', 'pipe', 'pipe'],
		})
		// The worker is quiet on stderr; surface crashes loudly in dev.
		proc.stderr?.on('data', (chunk) => {
			const text = String(chunk).trim()
			if (text) console.error('[python worker]', text)
		})
		proc.on('exit', () => {
			if (this.proc === proc) this.proc = null
		})
		this.proc = proc
		return proc
	}

	private killProc(proc: ChildProcess) {
		if (this.proc === proc) this.proc = null
		if (proc.exitCode == null && !proc.killed) {
			proc.kill('SIGKILL')
		}
	}

	/** The live worker's pid, for tests that prove a kill self-heals. */
	pid(): number | null {
		return this.proc && this.proc.exitCode == null && !this.proc.killed ? this.proc.pid! : null
	}

	async stop(): Promise<void> {
		const proc = this.proc
		this.proc = null
		if (!proc || proc.exitCode != null) return
		try {
			proc.stdin!.write(JSON.stringify({ cmd: 'stop' }) + '\n')
		} catch {
			// Already gone — nothing to do.
		}
		const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()))
		proc.kill()
		await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 500))])
		proc.kill('SIGKILL')
	}
}

// ---------------------------------------------------------------------------
// execd sidecar (moejs JS/TS runtime)
// ---------------------------------------------------------------------------

export interface ExecdRequest {
	/** A moejs module source exporting `run(input)` (the server route composes it). */
	code: string
	/** 'js' (default) or 'ts' — execd compiles TS with its own CompileTS. */
	lang?: 'js' | 'ts'
	input?: unknown
}

export type ExecdReply =
	| { ok: true; result: unknown; logs?: string[] }
	| { ok: false; error: string; logs?: string[] }

const EXECD_PORT = Number(process.env.EXECD_PORT ?? 8927)
const EXECD_URL = `http://127.0.0.1:${EXECD_PORT}/run`

class ExecdManager {
	private proc: ChildProcess | null = null
	/** Set once the sidecar has answered a health check. */
	private ready = false
	/** Serializes start-up so concurrent first requests spawn one sidecar. */
	private starting: Promise<void> | null = null

	private async start(): Promise<void> {
		this.starting ??= this.startOnce().finally(() => (this.starting = null))
		return this.starting
	}

	private async startOnce(): Promise<void> {
		// A sidecar from an earlier run of this server (or another process) that
		// already answers on the port is reused; port ownership stays with it.
		if (await this.healthy()) {
			this.ready = true
			return
		}
		const bin = await this.ensureBinary()
		const proc = spawn(bin, [], {
			cwd: REPO_ROOT,
			env: {
				...process.env,
				EXECD_LISTEN: `127.0.0.1:${EXECD_PORT}`,
				// readFile stays inside the declared data directory.
				MOEJS_DATA_DIR: DATA_DIR,
			},
			stdio: ['ignore', 'pipe', 'pipe'],
		})
		proc.stdout?.on('data', () => {})
		proc.stderr?.on('data', (chunk) => console.error('[execd]', String(chunk).trim()))
		proc.on('exit', () => {
			if (this.proc === proc) {
				this.proc = null
				this.ready = false
			}
		})
		this.proc = proc
		// Wait for the first healthy answer (build + boot is sub-second, but give
		// a fresh start some slack).
		for (let waited = 0; waited < 10_000; waited += 200) {
			if (await this.healthy()) {
				this.ready = true
				return
			}
			if (proc.exitCode != null) break
			await sleep(200)
		}
		this.killProc(proc)
		throw new Error('execd sidecar did not become healthy')
	}

	/** The prebuilt `execd/execd` binary, built on demand when missing. */
	private async ensureBinary(): Promise<string> {
		const bin = join(REPO_ROOT, 'execd', 'execd')
		try {
			accessSync(bin, constants.X_OK)
			return bin
		} catch {
			// First run on a fresh checkout: the committed go.mod/go.sum are enough.
			await exec('go', ['build', '-o', bin, '.'], { cwd: join(REPO_ROOT, 'execd'), timeoutMs: 120_000 })
			return bin
		}
	}

	/** POST /run with a trivial module — the only health check execd offers. */
	private async healthy(): Promise<boolean> {
		try {
			const reply = (await this.post({ code: 'export function run() { return "ok" }' }, 2_000)) as { ok?: boolean }
			return reply?.ok === true
		} catch {
			return false
		}
	}

	private async post(request: ExecdRequest, timeoutMs: number): Promise<ExecdReply> {
		const response = await fetch(EXECD_URL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(request),
			signal: AbortSignal.timeout(timeoutMs),
		})
		if (!response.ok) throw new Error(`execd replied HTTP ${response.status}`)
		return (await response.json()) as ExecdReply
	}

	async run(request: ExecdRequest, timeoutMs = EXEC_TIMEOUT_MS): Promise<ExecdReply> {
		await this.start()
		try {
			return await this.post(request, timeoutMs)
		} catch {
			// The sidecar may have died mid-request: respawn once and try again
			// (execd itself caps each run at 30 s, so a hung run is not the case here).
			this.killProc(this.proc)
			this.ready = false
			await this.start()
			return await this.post(request, timeoutMs)
		}
	}

	private killProc(proc: ChildProcess | null) {
		if (this.proc === proc) {
			this.proc = null
			this.ready = false
		}
		if (proc && proc.exitCode == null && !proc.killed) proc.kill()
	}

	pid(): number | null {
		return this.proc && this.proc.exitCode == null && !this.proc.killed ? this.proc.pid! : null
	}

	async stop(): Promise<void> {
		const proc = this.proc
		this.proc = null
		this.ready = false
		this.starting = null
		if (proc && proc.exitCode == null && !proc.killed) proc.kill()
	}
}

// ---------------------------------------------------------------------------

function sleep(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

async function exec(command: string, args: string[], options: { cwd: string; timeoutMs: number }): Promise<void> {
	const { execFile } = await import('node:child_process')
	await new Promise<void>((resolve, reject) => {
		execFile(command, args, { cwd: options.cwd, timeout: options.timeoutMs }, (error) => {
			if (error) reject(new Error(`go build failed: ${error.message}`))
			else resolve()
		})
	})
}

/** Process-wide singletons (the routes call these on every request). */
export const pythonWorker = new PythonWorkerManager()
export const execd = new ExecdManager()

/**
 * Start both child processes up front (called once the server is listening):
 * the first code-card run then pays no spawn/build cost. Failures are logged,
 * never thrown — the routes spawn lazily and retry, so a machine without a
 * venv or Go toolchain still works for the other process.
 */
export async function warmUpExecProcesses(): Promise<void> {
	await Promise.allSettled([
		pythonWorker
			.run({ code: '0' })
			.then(() => console.log('[exec] python worker ready (repo venv)'))
			.catch((e) => console.error('[exec] python worker not available:', (e as Error).message)),
		execd
			.run({ code: 'export function run() { return "ok" }' })
			.then(() => console.log(`[exec] execd sidecar ready on 127.0.0.1:${EXECD_PORT}`))
			.catch((e) => console.error('[exec] execd sidecar not available:', (e as Error).message)),
	])
}

/**
 * Tear both child processes down: called when the server closes and on
 * SIGINT/SIGTERM (see index.ts). The worker gets its graceful `{cmd:"stop"}`,
 * the sidecar a plain kill; a stuck process is SIGKILLed after a short grace.
 */
export async function stopExecProcesses(): Promise<void> {
	await Promise.allSettled([pythonWorker.stop(), execd.stop()])
}
