/**
 * M3a (atomic-pipeline): the codegen channel the Code card's AI button talks to.
 *
 * Flow (PLAN scene 1 + 2): a one-sentence task (+ the card's upstream schema
 * context) goes into a prompt built from a repo template file
 * (`server/prompts/codegen-generate.md` — reviewable, not hardcoded), the LLM
 * answers with a forced-JSON object { code, outputSchema, fixture }, and the
 * parsed draft is returned to the card, which lands it as a ghost draft and runs
 * the M2 fixture mini-test. Scene 2's self-repair loop (fixture failure → back
 * to the model, ≤3 rounds) lives in this module too once the fixture probe is
 * wired (see `repairDraft` / `handlePipelineCodegen`).
 *
 * Every failure is structured: `{ ok: false, error, phase }` with the phase
 * naming the stage (llm / parse / fixture / request). The LLM layer itself is
 * `server/omppLlm.ts`; both are injectable so tests can drive the whole flow
 * with a fake model.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatSchemaText, type ColumnSchema } from '../shared/frameSchema'
import {
	CODEGEN_MAX_REPAIR_ROUNDS,
	PIPELINE_CODEGEN_LANGS,
	type PipelineCodegenLang,
	type PipelineCodegenReply,
	type PipelineCodegenFailure,
	type PipelineCodegenRequest,
	type PipelineLibraryDerived,
	type PipelineLibraryDeriveReply,
	type PipelineLibraryDeriveRequest,
} from '../shared/pipelineCodegen'
import { findEntry, libraryDir, loadLibraryEntries, nextDerivedVersion, saveEntry, similarLibraryBlock } from './codeLibrary'
import { recordUsageIntoLibraryDir, taskEventKey, usageDedupFingerprint } from './codeLibraryUsage'
import { defaultFixtureProbe, type FixtureProbe, type FixtureProbeResult } from './fixtureProbe'
import {
	addUsage,
	chatCompletion,
	emptyUsage,
	omppLlmConfig,
	type ChatCompletionReply,
	type OmppLlmConfig,
	type UsageTotal,
} from './omppLlm'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PROMPTS_DIR = join(REPO_ROOT, 'server', 'prompts')

/** One draft parsed out of the model's JSON reply. */
export interface CodegenDraft {
	code: string
	lang: PipelineCodegenLang
	/** Declared output schema as "name:type, …" text (null when the model declared nothing usable). */
	outputSchema: string | null
	/** The model's fixture proposal (CSV text), null when unusable. */
	fixture: string | null
}

/** The model's reply was not a usable JSON draft. */
export class CodegenParseError extends Error {
	constructor(message: string, readonly snippet: string) {
		super(message)
		this.name = 'CodegenParseError'
	}
}

/** The parts of this flow a test can fake. */
export interface CodegenDeps {
	/** One chat completion: system + user in, the model's reply out. */
	chat: (system: string | undefined, user: string) => Promise<ChatCompletionReply>
}

/** Default deps: the real gateway through omppLlmConfig (env-read per call). */
export function defaultCodegenDeps(): CodegenDeps {
	return {
		chat: (system, user) => chatCompletion(omppLlmConfig(), { system, user }),
	}
}

// ---------------------------------------------------------------------------
// Prompt templates (repo files, reviewable — never hardcoded here)
// ---------------------------------------------------------------------------

function loadTemplate(name: string): string {
	return readFileSync(join(PROMPTS_DIR, name), 'utf8')
}

/** Replace the template's {{TOKENS}} with the flow's values. */
export function fillTemplate(template: string, tokens: Record<string, string>): string {
	return template.replace(/\{\{(\w+)\}\}/g, (m, key: string) => tokens[key] ?? m)
}

/** The per-language entry-point rules injected into every codegen prompt. */
export function langRules(lang: PipelineCodegenLang, request: PipelineCodegenRequest): string {
	const outName = request.outNames[0] || 'output'
	if (lang === 'py') {
		return [
			'- The node is Python; pandas is available as `pd` (json/io are imported too).',
			'- ONE entry point: `def transform(df):` — `df` is the input table as a pandas DataFrame',
			'  (also bound to `__df`). The body is your real logic and must `return` a DataFrame; no placeholders.',
			`- The LAST line of the program must be: output = transform(__df)`,
			`  (the card collects the variable named \`${outName}\`; if the card names its output`,
			'  differently below, use that name on this line instead).',
			'- `transform` returns a pandas DataFrame whose columns are exactly the declared output schema.',
			'- print() goes to the node\'s log.',
		].join('\n')
	}
	const firstInput = request.inputNames[0] || 'a'
	return [
		`- The node is ${lang === 'ts' ? 'TypeScript' : 'JavaScript'}: one entry point`,
		`  \`export default async function run(inputs: Record<string, string | null>) { /* your real logic */ }\``,
		'  — the body is real code, never a placeholder or an ellipsis.',
		'- `inputs` is the card\'s named inputs: each value is a string (or null). The FIRST input',
		`  (\`${firstInput}\`) carries the upstream table as CSV text — parse it yourself (a small`,
		'  helper function in the program is fine) or JSON.parse it when it is JSON.',
		'- Return the output table as an array of row objects (keys = column names, in order), or',
		'  a CSV string — not a bare object.',
	].join('\n')
}

/** The card's context block: what the node is, what flows in, what was there before. */
export function buildContext(request: PipelineCodegenRequest): string {
	const lines: string[] = []
	lines.push(`Node language: ${request.lang}.`)
	const inputs = request.inputNames.length ? request.inputNames.join(', ') : '(none)'
	lines.push(`Input variables: ${inputs} — the first one carries the upstream table when one is wired.`)
	lines.push(`Output variables: ${request.outNames.join(', ') || 'output'}.`)
	if (request.inputSchema?.trim()) lines.push(`Declared input schema: ${request.inputSchema.trim()}`)
	if (request.outputSchema?.trim()) lines.push(`Declared output schema (before this task): ${request.outputSchema.trim()}`)
	if (request.inputSample?.trim()) {
		lines.push('Upstream sample (the first input\'s first rows, CSV):')
		lines.push('```')
		lines.push(request.inputSample.trim().slice(0, 1500))
		lines.push('```')
	}
	if (request.currentCode?.trim()) {
		lines.push('Code currently on the card (replace or improve it):')
		lines.push('```')
		lines.push(request.currentCode.trim().slice(0, 4000))
		lines.push('```')
	}
	if (request.lastError?.trim()) lines.push(`Last run error on the card: ${request.lastError.trim().slice(0, 500)}`)
	return lines.join('\n')
}

// ---------------------------------------------------------------------------
// The model's JSON reply → a draft
// ---------------------------------------------------------------------------

/**
 * M4 (the U+2026 investigation, m3b-notes' open mystery): clean the code text the
 * model answers with BEFORE it is executed anywhere. The prompt templates spell
 * their entry-point skeletons with a literal "…" placeholder, and a model that
 * transcribes the skeleton ships an ellipsis inside real code — the runner then
 * parse-fails in milliseconds with CPython's
 * `SyntaxError: invalid character '…' (U+2026)` (the recorded 14 ms run was
 * exactly such a draft). An ellipsis in generated code is a placeholder, never
 * meaningful syntax: widen it to the three ASCII dots it stands for. The same
 * pass drops the other placeholder strays (NBSP → space, zero-width and control
 * characters out); real string content is left alone (smart quotes and dashes
 * stay — they are not placeholders).
 */
export function sanitizeGeneratedCode(code: string): string {
	return code
		.replace(/\u2026/g, '...')
		.replace(/[\u00a0\u2007\u202f]/g, ' ')
		.replace(/[\u200b\u200c\u200d\u2060\ufeff]/g, '')
		// Control characters except tab/newline/carriage-return.
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
}

/**
 * Pull one JSON object out of the reply: tolerates a ```json fence and stray
 * prose around the object (the reply format is enforced, models still decorate).
 */
export function parseDraftJson(text: string): CodegenDraft {
	let candidate = text.trim()
	const fence = candidate.match(/```(?:json)?\s*([\s\S]*?)```/)
	if (fence) candidate = fence[1].trim()
	const start = candidate.indexOf('{')
	const end = candidate.lastIndexOf('}')
	if (start < 0 || end <= start) {
		throw new CodegenParseError('the reply contains no JSON object', text.slice(0, 300))
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(candidate.slice(start, end + 1))
	} catch (e) {
		throw new CodegenParseError(`the reply's JSON did not parse: ${(e as Error).message}`, candidate.slice(start, start + 300))
	}
	const obj = parsed as Record<string, unknown>
	// The code text is sanitized at this single choke point: everything downstream
	// (the fixture probe, the card, the runners) only ever sees clean code.
	const code = typeof obj.code === 'string' ? sanitizeGeneratedCode(obj.code) : ''
	if (!code.trim()) {
		throw new CodegenParseError('the reply JSON has no "code" string', candidate.slice(start, start + 300))
	}
	const lang = normalizeLang(obj.lang, code)
	return {
		code,
		lang,
		outputSchema: normalizeSchemaText(obj.outputSchema),
		fixture: typeof obj.fixture === 'string' && obj.fixture.trim() ? obj.fixture.trim() : null,
	}
}

function normalizeLang(value: unknown, code: string): PipelineCodegenLang {
	if (typeof value === 'string') {
		const v = value.trim().toLowerCase()
		if (v === 'python') return 'py'
		if ((PIPELINE_CODEGEN_LANGS as readonly string[]).includes(v)) return v as PipelineCodegenLang
	}
	// Unstated: python code has def, ts code has types/type annotations.
	if (/\bdef\s+\w+\s*\(/.test(code) && !/:\s*(string|number|boolean)\b/.test(code)) return 'py'
	return 'ts'
}

/** The declared schema in its card-text form; unusable input → null (the probe bootstraps). */
function normalizeSchemaText(value: unknown): string | null {
	if (typeof value === 'string' && value.trim()) return value.trim()
	if (Array.isArray(value)) {
		const cols: ColumnSchema[] = value
			.map((c) => (c && typeof c === 'object' ? (c as { name?: unknown; type?: unknown }) : null))
			.filter((c): c is { name: unknown; type?: unknown } => !!c && typeof c.name === 'string' && !!c.name.trim())
			.map((c) => ({
				name: String(c.name).trim(),
				type: c.type === 'number' || c.type === 'boolean' ? c.type : ('text' as const),
			}))
		if (cols.length) return formatSchemaText(cols)
	}
	return null
}

// ---------------------------------------------------------------------------
// Scene 1: generate a draft
// ---------------------------------------------------------------------------

export interface GeneratedDraft {
	draft: CodegenDraft
	usage: UsageTotal
	ms: number
}

/**
 * One generation pass: template → gateway → JSON (a malformed reply is retried
 * ONCE with a stricter reminder, per the PLAN; a second failure is a parse
 * failure the caller reports as `{ ok: false, phase: 'parse' }`).
 */
export async function generateDraft(
	deps: CodegenDeps,
	request: PipelineCodegenRequest,
	config: OmppLlmConfig
): Promise<GeneratedDraft> {
	const started = Date.now()
	const template = loadTemplate('codegen-generate.md')
	const user = fillTemplate(template, {
		TASK: request.task.trim(),
		CONTEXT: buildContext(request),
		LIBRARY: similarLibraryBlock(request.task, libraryDir()),
		LANG_RULES: langRules(request.lang, request),
	})

	let usage = emptyUsage()
	const attempt = async (reminder: boolean): Promise<CodegenDraft> => {
		const reply = await deps.chat(undefined, reminder ? `${user}\n\nREMINDER: your previous reply was not a single JSON object. Reply with ONLY the JSON object {"code", "outputSchema", "fixture"} — no fence, no prose.` : user)
		usage = addUsage(usage, reply.usage)
		return parseDraftJson(reply.text)
	}

	let draft: CodegenDraft
	try {
		draft = await attempt(false)
	} catch (e) {
		if (!(e instanceof CodegenParseError)) throw e
		draft = await attempt(true) // the one allowed retry
	}
	return { draft, usage, ms: Date.now() - started }
}

// ---------------------------------------------------------------------------
// The whole flow, as the route answers it
// ---------------------------------------------------------------------------

/** Validate a codegen request up front: a bad one is a 400, never an LLM call. */
export function validateCodegenRequest(body: unknown): PipelineCodegenRequest {
	const request = body as Partial<PipelineCodegenRequest> | null
	if (!request || typeof request.task !== 'string' || !request.task.trim()) {
		throw new RequestError('task is required')
	}
	const lang = (request.lang ?? 'ts') as PipelineCodegenLang
	if (!(PIPELINE_CODEGEN_LANGS as readonly string[]).includes(lang)) {
		throw new RequestError(`lang must be one of ${PIPELINE_CODEGEN_LANGS.join(' / ')}`)
	}
	return {
		task: request.task,
		lang,
		inputNames: Array.isArray(request.inputNames) ? request.inputNames.map(String) : [],
		outNames: Array.isArray(request.outNames) ? request.outNames.map(String) : [],
		inputSchema: typeof request.inputSchema === 'string' ? request.inputSchema : null,
		outputSchema: typeof request.outputSchema === 'string' ? request.outputSchema : null,
		inputSample: typeof request.inputSample === 'string' ? request.inputSample : null,
		currentCode: typeof request.currentCode === 'string' ? request.currentCode : null,
		lastError: typeof request.lastError === 'string' ? request.lastError : null,
		seedCode: typeof request.seedCode === 'string' ? request.seedCode : null,
		seedFixture: typeof request.seedFixture === 'string' ? request.seedFixture : null,
		nodeId: typeof request.nodeId === 'string' ? request.nodeId : null,
	}
}

/** A bad request (client's fault) — the route maps it to a 400. */
export class RequestError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'RequestError'
	}
}

/** Validate a library-derive request up front: a bad one is a 400, never an LLM call. */
export function validateLibraryDeriveRequest(body: unknown): PipelineLibraryDeriveRequest {
	const request = body as Partial<PipelineLibraryDeriveRequest> | null
	if (!request || typeof request.source !== 'string' || !request.source.trim()) {
		throw new RequestError('source (the library entry to derive from) is required')
	}
	const lang = (request.lang ?? 'ts') as PipelineCodegenLang
	if (!(PIPELINE_CODEGEN_LANGS as readonly string[]).includes(lang)) {
		throw new RequestError(`lang must be one of ${PIPELINE_CODEGEN_LANGS.join(' / ')}`)
	}
	return {
		source: request.source,
		task: typeof request.task === 'string' ? request.task : null,
		lang,
		inputNames: Array.isArray(request.inputNames) ? request.inputNames.map(String) : [],
		outNames: Array.isArray(request.outNames) ? request.outNames.map(String) : [],
		inputSchema: typeof request.inputSchema === 'string' ? request.inputSchema : null,
		outputSchema: typeof request.outputSchema === 'string' ? request.outputSchema : null,
		inputSample: typeof request.inputSample === 'string' ? request.inputSample : null,
		currentCode: typeof request.currentCode === 'string' ? request.currentCode : null,
		lastError: typeof request.lastError === 'string' ? request.lastError : null,
		nodeId: typeof request.nodeId === 'string' ? request.nodeId : null,
	}
}

// ---------------------------------------------------------------------------
// Scene 2: the self-repair loop
// ---------------------------------------------------------------------------

/** One repair pass: the structured fixture failure goes back to the model. */
export async function repairDraft(
	deps: CodegenDeps,
	request: PipelineCodegenRequest,
	config: OmppLlmConfig,
	draft: CodegenDraft,
	probe: FixtureProbeResult,
	sample: string
): Promise<{ draft: CodegenDraft; usage: UsageTotal }> {
	const template = loadTemplate('codegen-repair.md')
	const user = fillTemplate(template, {
		TASK: request.task.trim(),
		LANG: draft.lang === 'py' ? 'python' : draft.lang,
		CODE: draft.code,
		SCHEMA: draft.outputSchema ?? '(nothing declared — declare one that matches the code)',
		FIXTURE: sample,
		MISMATCH: JSON.stringify({ ok: false, mismatches: probe.mismatches, error: probe.error }, null, 1),
		CONTEXT: buildContext(request),
		LANG_RULES: langRules(draft.lang, request),
	})

	let usage = emptyUsage()
	const attempt = async (reminder: boolean): Promise<CodegenDraft> => {
		const reply = await deps.chat(undefined, reminder ? `${user}\n\nREMINDER: your previous reply was not a single JSON object. Reply with ONLY the JSON object {"code", "outputSchema", "fixture"} — no fence, no prose.` : user)
		usage = addUsage(usage, reply.usage)
		return parseDraftJson(reply.text)
	}

	let fixed: CodegenDraft
	try {
		fixed = await attempt(false)
	} catch (e) {
		if (!(e instanceof CodegenParseError)) throw e
		fixed = await attempt(true) // the one allowed retry per round
	}
	return { draft: fixed, usage }
}

/**
 * The fixture the flow tests against: the WIRED UPSTREAM sample wins when one exists —
 * the model's own proposal may drift from the real input's columns, and a fixture that
 * never saw the real columns would verify a contract the actual run then breaks. The
 * model's proposal is the fallback for a card with nothing wired upstream.
 */
function fixtureSampleFor(draft: CodegenDraft, request: PipelineCodegenRequest): string | null {
	return request.inputSample?.trim() || draft.fixture?.trim() || null
}

/**
 * The codegen flow end to end: generate → fixture mini-test → repair the model
 * with the structured failure, ≤3 rounds → verified, or exhausted with the LAST
 * mismatch left on the card for a human (never retried past the cap). Never
 * throws for a flow failure — the structured `{ ok: false, error, phase }` reply
 * IS the failure.
 *
 * M3b: a request carrying `seedCode` (the decompose scene's per-card drafts) skips
 * generation and goes straight into the same probe + repair loop.
 */
export async function handlePipelineCodegen(
	request: PipelineCodegenRequest,
	deps: CodegenDeps = defaultCodegenDeps(),
	probe: FixtureProbe = defaultFixtureProbe
): Promise<PipelineCodegenReply> {
	const config = omppLlmConfig()
	const started = Date.now()
	try {
		let draft: CodegenDraft
		let usage: UsageTotal
		if (request.seedCode?.trim()) {
			draft = {
				// The seeded draft (the decompose scene's card code) is sanitized too — it
				// goes straight into the probe, past parseDraftJson's choke point.
				code: sanitizeGeneratedCode(request.seedCode),
				lang: request.lang,
				outputSchema: request.outputSchema?.trim() || null,
				fixture: request.seedFixture?.trim() || null,
			}
			usage = emptyUsage()
		} else {
			const gen = await generateDraft(deps, request, config)
			draft = gen.draft
			usage = gen.usage
		}
		return await recordIfVerified(request, await verifyAndRepair({ request, draft, usage, started, deps, config, probe }))
	} catch (e) {
		return structuredCodegenFailure(e)
	}
}

/**
 * M4 (promotion): a VERIFIED flow registers one usage event into the library's
 * usage record — the PLAN's "every verified codegen counts one use". A fresh
 * codegen is keyed by the task's fingerprint (it counts toward entries whose own
 * task fingerprints the same); the dedup fingerprint (card + landed code) makes
 * re-verifying the same card on the same code a no-op. Best effort: a failed
 * write never fails the flow.
 */
function recordIfVerified(
	request: PipelineCodegenRequest,
	reply: PipelineCodegenReply
): PipelineCodegenReply {
	if (reply.ok && reply.outcome === 'verified') {
		recordUsageIntoLibraryDir(libraryDir(), {
			key: taskEventKey(request.task),
			at: new Date().toISOString(),
			dedup: usageDedupFingerprint(request.nodeId, reply.code),
		})
	}
	return reply
}

/** The flow's failure shape: a parse failure names its phase, everything else is llm. */
function structuredCodegenFailure(e: unknown): PipelineCodegenFailure {
	if (e instanceof CodegenParseError) {
		return { ok: false, error: `${e.message} (reply started with: ${e.snippet.replace(/\s+/g, ' ').slice(0, 160)}…)`, phase: 'parse' }
	}
	return { ok: false, error: (e as Error).message, phase: 'llm' }
}

/** Everything after the draft exists: fixture mini-test → repair rounds → verdict. */
async function verifyAndRepair(args: {
	request: PipelineCodegenRequest
	draft: CodegenDraft
	usage: UsageTotal
	started: number
	deps: CodegenDeps
	config: OmppLlmConfig
	probe: FixtureProbe
}): Promise<PipelineCodegenReply> {
	const { request, deps, config, probe } = args
	let draft = args.draft
	let usage = args.usage

	const firstSample = fixtureSampleFor(draft, request)
	if (!firstSample) {
		// Nothing to test the code against (no model fixture, nothing wired): the
		// card lands the draft and runs its own fixture path (M2 behavior).
		return {
			ok: true,
			outcome: 'generated',
			code: draft.code,
			lang: draft.lang,
			outputSchema: draft.outputSchema,
			fixture: null,
			rounds: 0,
			usage: { ...usage },
			ms: Date.now() - args.started,
		}
	}

	let verdict = await probe({ inputNames: request.inputNames, outNames: request.outNames }, draft, firstSample)
	let sample = firstSample
	let rounds = 0
	while (!verdict.ok && rounds < CODEGEN_MAX_REPAIR_ROUNDS) {
		rounds++
		const repair = await repairDraft(deps, request, config, draft, verdict, sample)
		usage = addUsage(usage, {
			promptTokens: repair.usage.promptTokens,
			completionTokens: repair.usage.completionTokens,
			totalTokens: repair.usage.totalTokens,
		})
		draft = repair.draft
		sample = fixtureSampleFor(draft, request) ?? sample
		verdict = await probe({ inputNames: request.inputNames, outNames: request.outNames }, draft, sample)
	}

	if (verdict.ok) {
		return {
			ok: true,
			outcome: 'verified',
			code: draft.code,
			lang: draft.lang,
			// Bootstrap the declaration when the model declared nothing (the probe's
			// actual frame is then the contract — same rule M2's fixture run applies).
			outputSchema: draft.outputSchema ?? (verdict.actualSchema ? formatSchemaText(verdict.actualSchema) : null),
			fixture: sample,
			rounds,
			usage: { ...usage },
			ms: Date.now() - args.started,
		}
	}
	// Exhausted: land the last draft (a draft, never verified) with the final mismatch.
	return {
		ok: true,
		outcome: 'exhausted',
		code: draft.code,
		lang: draft.lang,
		outputSchema: draft.outputSchema,
		fixture: sample,
		rounds,
		mismatches: verdict.mismatches.length ? verdict.mismatches : undefined,
		error: verdict.error ?? 'the fixture mini-test still fails',
		usage: { ...usage },
		ms: Date.now() - args.started,
	}
}

// ---------------------------------------------------------------------------
// Scene 4 (M3b): derive from a library item into a new version-chain entry
// ---------------------------------------------------------------------------

/**
 * The derive flow: the chosen library item's code/schema/fixture goes into a
 * derive prompt (`server/prompts/codegen-derive.md`) with the card's context, the
 * model answers an adapted program (the same forced-JSON shape as generation),
 * and the adaptation then runs the SAME fixture probe + ≤3 repair rounds as a
 * fresh generation. On a passing end (verified/generated) the result is saved as
 * a NEW library entry — version+1 in the family, parentId → the source entry,
 * the source entry untouched — and the reply names the provenance; an exhausted
 * adaptation is landed on the card but never saved into the chain.
 */
export async function handlePipelineLibraryDerive(
	request: PipelineLibraryDeriveRequest,
	deps: CodegenDeps = defaultCodegenDeps(),
	probe: FixtureProbe = defaultFixtureProbe
): Promise<PipelineLibraryDeriveReply> {
	const config = omppLlmConfig()
	const started = Date.now()
	try {
		const entries = loadLibraryEntries(libraryDir())
		const source = findEntry(entries, request.source.trim())
		if (!source) {
			return { ok: false, error: `no library entry named "${request.source.trim()}"`, phase: 'request' }
		}
		const task = request.task?.trim() || 'adapt this item to the current card: keep its intent, fit the wired upstream schema and the declared output schema'
		const template = loadTemplate('codegen-derive.md')
		const user = fillTemplate(template, {
			TASK: task,
			ITEM: [
				`### ${source.name} v${source.version ?? 1} (${source.lang})`,
				source.description ? `_${source.description}_` : '',
				source.outputSchema ? `Declared output schema: ${source.outputSchema}` : '',
				source.fixture ? `Fixture sample:\n\`\`\`\n${source.fixture}\n\`\`\`` : '',
				`Code:\n\`\`\`${source.lang === 'py' ? 'python' : source.lang}\n${source.code}\n\`\`\``,
			]
				.filter(Boolean)
				.join('\n\n'),
			CONTEXT: buildContext({ ...request, task, currentCode: request.currentCode ?? null }),
			LANG_RULES: langRules(request.lang, { ...request, task }),
		})

		let usage = emptyUsage()
		const attempt = async (reminder: boolean): Promise<CodegenDraft> => {
			const reply = await deps.chat(undefined, reminder ? `${user}\n\nREMINDER: your previous reply was not a single JSON object. Reply with ONLY the JSON object {"code", "outputSchema", "fixture"} — no fence, no prose.` : user)
			usage = addUsage(usage, reply.usage)
			return parseDraftJson(reply.text)
		}
		let draft: CodegenDraft
		try {
			draft = await attempt(false)
		} catch (e) {
			if (!(e instanceof CodegenParseError)) throw e
			draft = await attempt(true) // the one allowed retry
		}

		const flowRequest: PipelineCodegenRequest = { ...request, task }
		const verdict = await verifyAndRepair({
			request: flowRequest,
			draft,
			usage,
			started,
			deps,
			config,
			probe,
		})

		if (!verdict.ok) return verdict
		if (verdict.outcome === 'exhausted') {
			// The adaptation never passed its fixture: land it on the card, but a failing
			// program is never written into the version chain.
			return { ...verdict, derivedFrom: `${source.name} v${source.version ?? 1}` }
		}
		// M4 (promotion): the derive USED the source entry — count one verified use on
		// it (the same card + same adapted code does not count twice).
		recordUsageIntoLibraryDir(libraryDir(), {
			key: source.id ?? `${source.name}.v${source.version ?? 1}`,
			at: new Date().toISOString(),
			dedup: usageDedupFingerprint(request.nodeId, verdict.code),
		})
		const version = nextDerivedVersion(entries, source.name)
		const entry = {
			name: source.name,
			lang: verdict.lang,
			description: task,
			code: verdict.code,
			outputSchema: verdict.outputSchema,
			fixture: verdict.fixture,
			task,
			version,
			parentId: source.id ?? `${source.name}.v${source.version ?? 1}`,
		}
		const id = `${source.name}.v${version}`
		saveEntry(libraryDir(), { ...entry, id })
		return {
			...verdict,
			library: { id, name: source.name, version, parentId: entry.parentId },
			derivedFrom: `${source.name} v${version}`,
		}
	} catch (e) {
		return structuredCodegenFailure(e)
	}
}
