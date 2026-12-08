/**
 * M3a (atomic-pipeline): the server-side fixture mini-test the codegen flow runs
 * between generation and repair rounds. Runs the model's code against the fixture
 * sample through the SAME exec routes the card itself uses (M1's seam — the local
 * venv worker for python, the moejs sidecar for js/ts), then compares the output
 * frame against the declared output schema, column by column
 * (shared/frameSchema.ts — the exact check M2's card-side fixture run does).
 *
 * The result is structured either way: `{ ok: true, actualSchema }`, or
 * `{ ok: false, mismatches, error }` where `mismatches` carries the
 * missing/extra/type list and `error` a runtime failure — the repair prompt's
 * whole vocabulary. A real Probe is injectable in tests.
 */
import { execJs, execPython } from './exec'
import { compareSchemas, inferTableSchema, parseSchemaText, type ColumnSchema, type SchemaMismatch } from '../shared/frameSchema'
import { toCsv } from '../shared/tableText'
import type { PipelineCodegenLang } from '../shared/pipelineCodegen'

/** What the probe needs to know about the card's ports (variable names). */
export interface ProbePorts {
	inputNames: string[]
	outNames: string[]
}

/** What the probe runs: the draft's code, declared schema and a fixture sample. */
export interface ProbeDraft {
	code: string
	lang: PipelineCodegenLang
	outputSchema: string | null
}

export interface FixtureProbeResult {
	ok: boolean
	/** The actual frame schema of the output (when it produced a readable table). */
	actualSchema: ColumnSchema[] | null
	/** Column-level differences against the declared schema (empty when none declared). */
	mismatches: SchemaMismatch[]
	/** A runtime failure's text (the run threw, or produced no table). */
	error: string | null
}

export type FixtureProbe = (
	ports: ProbePorts,
	draft: ProbeDraft,
	sample: string
) => Promise<FixtureProbeResult>

/** The probe's per-call run cap (the exec routes clamp again themselves). */
const PROBE_TIMEOUT_MS = 30_000

/**
 * The real probe. Python goes through the worker as `{ csv, outNames }` (the
 * card's own convention: `__df` in, the output variable out); js/ts through the
 * sidecar as one named input. The reply is turned back into table text exactly
 * the way the card's runner does (server-side twin of localRunner.ts), then the
 * declared/actual schema comparison runs.
 */
export const defaultFixtureProbe: FixtureProbe = async (ports, draft, sample) => {
	const outName = ports.outNames[0] || 'output'
	let outText: string | null = null
	if (draft.lang === 'py') {
		const reply = await execPython({ code: draft.code, csv: sample, outNames: [outName], timeoutMs: PROBE_TIMEOUT_MS })
		if (!reply.ok) return fail(reply.error || 'the python run failed')
		if (reply.kind === 'table') {
			outText = toCsv(
				reply.columns ?? [],
				(reply.rows ?? []).map((row) => (reply.columns ?? []).map((c) => row[c] ?? null))
			)
		} else if (reply.kind === 'outputs') {
			outText = reply.outputs?.[outName] ?? null
		} else if (reply.kind === 'value') {
			outText = reply.value == null ? null : String(reply.value)
		}
	} else {
		const input: Record<string, string | null> = {}
		for (let i = 0; i < Math.max(1, ports.inputNames.length); i++) input[ports.inputNames[i] ?? `in${i + 1}`] = i === 0 ? sample : null
		const reply = await execJs({ code: draft.code, lang: draft.lang, input, timeoutMs: PROBE_TIMEOUT_MS })
		if (!reply.ok) return fail(reply.error || 'the run failed')
		const result = reply.result
		outText = result == null ? null : typeof result === 'string' ? result : JSON.stringify(result)
	}
	return judgeFixtureOutput(outText, draft.outputSchema)
}

function fail(error: string): FixtureProbeResult {
	return { ok: false, actualSchema: null, mismatches: [], error }
}

/** The pure half of the probe: table text in, declared-vs-actual verdict out. */
export function judgeFixtureOutput(outText: string | null, declaredText: string | null): FixtureProbeResult {
	const actual = inferTableSchema(outText)
	if (!actual) {
		return fail(outText == null ? 'the fixture run produced no output' : 'the fixture run did not produce a table (no columns to compare)')
	}
	const declared = parseSchemaText(declaredText)
	const mismatches = declared ? compareSchemas(declared, actual) : []
	return { ok: mismatches.length === 0, actualSchema: actual, mismatches, error: null }
}
