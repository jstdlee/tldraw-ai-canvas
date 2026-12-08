/**
 * The exec routes (M1 seam S6): the node server dispatches a Code card's run to
 * the local machine — python to the venv worker (`worker/worker.py`), JS/TS to
 * the execd sidecar (`execd/`). The browser stays the graph scheduler: one
 * wired code card run = one synchronous call to one of these routes.
 *
 * Contracts (structured errors everywhere; every request capped at 30 s):
 *
 *   POST /api/exec/python  { code, csv?, data?, inputs?, outNames? }
 *            → { ok: true, kind: 'table', columns, rows, rowCount, stdout }
 *              { ok: true, kind: 'outputs'|'value', ... } | { ok: false, error }
 *   POST /api/exec/js      { code, lang?, input? }
 *            → { ok: true, result, logs? } | { ok: false, error, logs? }
 */
import { ConfigError } from './config'
import {
	clampExecTimeoutMs,
	execd,
	type ExecdReply,
	type ExecdRequest,
	pythonWorker,
	type PythonWorkerReply,
	type PythonWorkerRequest,
} from './execProcesses'

export interface ExecPythonInput extends PythonWorkerRequest {
	timeoutMs?: number
}

export interface ExecJsInput {
	/** The Code card's source: `export default (async) function run(inputs) { … }`. */
	code: string
	lang?: 'js' | 'ts'
	/** The card's named inputs; the card's code receives them as its one argument. */
	input?: Record<string, unknown>
	/** The card's Timeout field, clamped to EXEC_TIMEOUT_MS. */
	timeoutMs?: number
}

/** A python run: dispatch to the worker; never throws for a failed *run* (the
 * structured `{ ok: false, error }` reply is the failure). */
export async function execPython(input: ExecPythonInput): Promise<PythonWorkerReply> {
	const code = typeof input?.code === 'string' ? input.code : ''
	if (!code.trim()) throw new ConfigError('code is required')
	return pythonWorker.run({ ...input, code }, clampExecTimeoutMs(input.timeoutMs))
}

/**
 * A JS/TS run: wrap the card's code into a moejs module (`export default` kept
 * as a declaration, re-exported under the `run(input)` hook execd calls) and
 * forward to the sidecar.
 */
export async function execJs(input: ExecJsInput): Promise<ExecdReply> {
	const code = typeof input?.code === 'string' ? input.code : ''
	if (!code.trim()) throw new ConfigError('code is required')
	const lang = input.lang === 'ts' ? 'ts' : 'js'
	const request: ExecdRequest = { code: jsModule(code), lang, input: input.input ?? {} }
	return execd.run(request, clampExecTimeoutMs(input.timeoutMs))
}

/**
 * The moejs module for a Code card's source. The card convention (also what the
 * AI writer emits) is `export default (async) function run(inputs) { … }`;
 * moejs wants `run` as a *named* export, and needs a `console` (it ships none —
 * the shim goes over execd's `log` host function, whose output the reply
 * carries back as `logs`). Rewriting `export default` to a local declaration
 * keeps the user's line numbers intact for error reporting.
 */
export function jsModule(code: string): string {
	const hasDefault = /(^|\n)\s*export\s+default\b/.test(code)
	const hasRun = /(^|\n)\s*export\s+(async\s+)?(function|const)\s+run\b/.test(code)
	if (!hasDefault && !hasRun) {
		throw new ConfigError('The code must export a function: export default function run(inputs) { … }')
	}
	const head = 'const console = { log, info: log, warn: log, error: log }\n'
	const body = hasDefault ? code.replace(/(^|\n)(\s*)export\s+default\s+/, '$1$2const __nodeDefault = ') : code
	const entry = hasDefault ? '__nodeDefault' : 'run'
	const tail = hasDefault
		? '\nexport async function run(input) { return __nodeDefault(input) }\n'
		: '\nexport { run }\n'
	return head + body + tail
}
