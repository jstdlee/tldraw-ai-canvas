/**
 * M1 seam (S3/S4): a Code card's run goes to the local machine — python to the
 * repo-venv worker, js/ts to the moejs sidecar — through the node server's
 * exec routes. The browser stays the graph scheduler (S1/S2 untouched): one
 * card run = one synchronous server call.
 *
 * The runners have the same shape as the browser ones (`codeRunner.ts` /
 * `pythonRunner.ts`, S5 — kept for everything else on the canvas): they take
 * the card's code + named inputs and answer with `CodeRunResult`.
 */
import { toCsv } from '../../shared/tableText'
import { formatCodeError, pythonErrorInfo } from '../../shared/codeRun'
import { apiExecJs, apiExecPython, type ExecPythonResult } from './api/pipelineApi'
import { CodeRunResult, RunOptions } from './codeRunner'

/** The routes cap a request at 30 s (server/exec.ts); a card's shorter Timeout
 * is honored, a longer one clamps to the cap. */
const EXEC_ROUTE_MAX_MS = 30_000

function clampTimeout(options: RunOptions): number {
	const n = options.timeoutMs ?? EXEC_ROUTE_MAX_MS
	return Math.min(EXEC_ROUTE_MAX_MS, Math.max(100, n))
}

/**
 * Python on the local machine. The wired input's table text goes as `data`
 * (the code reads it as the `__df` DataFrame); every named input also arrives
 * in `inputs` (the card's own convention, `inputs["a"]`). A single expression
 * evaluates (a DataFrame becomes the table); statements run and the card's
 * output names are collected from the namespace.
 */
export async function runPythonLocal(
	source: string,
	inputs: Record<string, string | null>,
	outputIds: string[],
	options: RunOptions = {}
): Promise<CodeRunResult> {
	const reply = await apiExecPython(
		{
			code: source,
			// The table is the first input that actually came in (ports deliver
			// table text; a Code card with no wired data still runs against `inputs`).
			csv: firstText(inputs),
			inputs,
			outNames: outputIds,
			timeoutMs: clampTimeout(options),
		},
		options.signal
	)
	if (!reply.ok) {
		const info = pythonErrorInfo(reply.error || 'Python error')
		const logs = (reply.stdout ?? '').trim()
		throw Object.assign(new Error(formatCodeError(info.message, info.line)), { logs: logs ? logs.split('\n') : [] })
	}
	return { outputs: pythonOutputs(reply, outputIds), logs: (reply.stdout ?? '').trim().split('\n').filter(Boolean) }
}

/** Map a successful worker reply onto the card's output ports (by name). */
function pythonOutputs(reply: ExecPythonResult, outputIds: string[]): Record<string, string | null> {
	const text: Record<string, string | null> = {}
	if (reply.kind === 'table') {
		// A table result travels on as table text (S11: string in, string out),
		// so any downstream card sees the same shape it always did.
		text[outputIds[0]] = toCsv(
			reply.columns ?? [],
			(reply.rows ?? []).map((row) => (reply.columns ?? []).map((c) => row[c] ?? null))
		)
	} else if (reply.kind === 'outputs') {
		for (const id of outputIds) {
			const value = reply.outputs?.[id]
			text[id] = value == null ? null : value
		}
	} else {
		// `value`: a bare scalar (a number, a string, …) — first output.
		const value = reply.value
		text[outputIds[0]] = value == null ? null : typeof value === 'string' ? value : String(value)
	}
	return text
}

function firstText(inputs: Record<string, string | null>): string | undefined {
	for (const value of Object.values(inputs)) {
		if (value != null && value.trim()) return value
	}
	return undefined
}

/**
 * js/ts on the local machine (execd sidecar). Inputs travel as the card's
 * named-inputs object; the result is the returned value, or `{ out1, out2, … }`
 * for several outputs — same convention as the browser runner.
 */
export async function runCodeLocal(
	source: string,
	lang: 'ts' | 'js',
	inputs: Record<string, string | null>,
	outputIds: string[],
	options: RunOptions = {}
): Promise<CodeRunResult> {
	const reply = await apiExecJs(
		{ code: source, lang, input: inputs, timeoutMs: clampTimeout(options) },
		options.signal
	)
	if (!reply.ok) {
		throw Object.assign(new Error(reply.error || 'The run failed'), { logs: reply.logs ?? [] })
	}
	const text: Record<string, string | null> = {}
	const result = reply.result
	// Several outputs: return { out1, out2, … }. One output: return any value —
	// the same rule the browser runner applies (codeRunner.ts).
	if (
		outputIds.length > 1 &&
		result &&
		typeof result === 'object' &&
		!Array.isArray(result) &&
		outputIds.some((id) => id in (result as object))
	) {
		for (const id of outputIds) {
			const value = (result as Record<string, unknown>)[id]
			text[id] = value == null ? null : typeof value === 'string' ? value : JSON.stringify(value)
		}
	} else {
		text[outputIds[0]] = result == null ? null : typeof result === 'string' ? result : JSON.stringify(result)
		for (const id of outputIds.slice(1)) text[id] = null
	}
	return { outputs: text, logs: reply.logs ?? [] }
}
