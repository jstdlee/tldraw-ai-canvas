import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

// Keep any exec-side data access out of the real data/ folder (must precede the
// server module imports — same pattern tests/execRoutes.test.ts uses). The
// library directory is env-overridden too, so the version-chain tests write into
// a temp dir and never touch the repo's real library/.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'pipeline-codegen-'))
process.env.OMPP_LIBRARY_DIR = mkdtempSync(join(tmpdir(), 'pipeline-library-'))

import {
	CodegenParseError,
	buildContext,
	defaultCodegenDeps,
	fillTemplate,
	handlePipelineCodegen,
	sanitizeGeneratedCode,
	handlePipelineLibraryDerive,
	parseDraftJson,
	type CodegenDeps,
} from '../server/pipelineCodegen'
import { defaultFixtureProbe, judgeFixtureOutput, type FixtureProbe, type FixtureProbeResult } from '../server/fixtureProbe'
import { libraryDir, loadLibraryEntries, saveEntry, type CodeLibraryEntry } from '../server/codeLibrary'
import { loadUsageRecord, taskEventKey, usageCountForEntry, usageDedupFingerprint } from '../server/codeLibraryUsage'
import type { ChatCompletionReply, ChatUsage } from '../server/omppLlm'
import type { PipelineCodegenRequest, PipelineLibraryDeriveRequest } from '../shared/pipelineCodegen'
import { readdirSync } from 'node:fs'

const CSV = 'product,qty,price\nmug,3,8.5\nlamp,1,42.0\n'
const OK_PROBE: FixtureProbeResult = {
	ok: true,
	actualSchema: [
		{ name: 'product', type: 'text' },
		{ name: 'qty', type: 'number' },
		{ name: 'price', type: 'number' },
		{ name: 'total', type: 'number' },
	],
	mismatches: [],
	error: null,
}
const MISSING_TOTAL: FixtureProbeResult = {
	ok: false,
	actualSchema: [
		{ name: 'product', type: 'text' },
		{ name: 'qty', type: 'number' },
	],
	mismatches: [
		{ kind: 'missing', column: 'total' },
		{ kind: 'extra', column: 'product' },
	],
	error: null,
}

const REQUEST: PipelineCodegenRequest = {
	task: '新增一列 total，等于 qty 乘 price',
	lang: 'py',
	inputNames: ['a'],
	outNames: ['output'],
	inputSample: CSV,
}

/** A scripted model: each call pops the next reply; the prompt of every call is recorded. */
function scriptedChat(replies: string[], calls: { user: string }[] = []): CodegenDeps {
	return {
		chat: async (_system, user) => {
			calls.push({ user })
			const next = replies.shift()
			if (next === undefined) throw new Error('chat script exhausted')
			const usage: ChatUsage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
			const reply: ChatCompletionReply = { text: next, reasoning: 'kept for M3b', usage, ms: 1, model: 'scripted' }
			return reply
		},
	}
}

/** A scripted probe: each probe run pops the next verdict (the last one repeats). */
function scriptedProbe(verdicts: FixtureProbeResult[], runs: { draft: unknown; sample: string }[] = []): FixtureProbe {
	return async (ports, draft, sample) => {
		runs.push({ draft: { ...draft }, sample })
		const next = verdicts.shift()
		return next ?? verdicts[verdicts.length - 1] ?? { ...MISSING_TOTAL }
	}
}

const GOOD_JSON = JSON.stringify({
	code: 'def transform(df):\n    return __df.assign(total=__df["qty"] * __df["price"])\n\noutput = transform(__df)',
	outputSchema: 'product:text, qty:number, price:number, total:number',
	// The model's own fixture proposal (the flow prefers the wired upstream's sample).
	fixture: 'qty,price\n2,3\n0,5\n',
})
const FIXED_JSON = JSON.stringify({
	code: 'def transform(df):\n    out = __df.assign(total=__df["qty"] * __df["price"])\n    return out\n\noutput = transform(__df)',
	outputSchema: 'product:text, qty:number, price:number, total:number',
	fixture: CSV,
})

describe('parseDraftJson (the forced-JSON reply format)', () => {
	it('parses the object out of a fenced, prose-wrapped reply', () => {
		const draft = parseDraftJson(`Sure! Here it is:\n\`\`\`json\n${GOOD_JSON}\n\`\`\`\nHope that helps.`)
		expect(draft.code).toContain('transform(df)')
		expect(draft.lang).toBe('py')
		expect(draft.outputSchema).toBe('product:text, qty:number, price:number, total:number')
		expect(draft.fixture).toBe('qty,price\n2,3\n0,5')
	})

	it('infers the language when the model omits it', () => {
		expect(parseDraftJson('{"code": "def transform(df):\\n    pass\\noutput = transform(__df)"}').lang).toBe('py')
		expect(parseDraftJson('{"code": "export default function run(inputs) { return 1 }"}').lang).toBe('ts')
	})

	it('rejects prose without a JSON object, and code-less JSON', () => {
		expect(() => parseDraftJson('no json here')).toThrow(CodegenParseError)
		expect(() => parseDraftJson('{"outputSchema": "a:number"}')).toThrow(/no "code"/)
		expect(() => parseDraftJson('{"code": "x", "outputSchema": }')).toThrow(/did not parse/)
	})
})

describe('prompt assembly', () => {
	it('fills template tokens and keeps unknown ones visible (a template bug must be reviewable)', () => {
		expect(fillTemplate('A {{TASK}} B {{NOPE}}', { TASK: 't' })).toBe('A t B {{NOPE}}')
	})

	it('the context block carries the declared schemas, the sample and the last error', () => {
		const ctx = buildContext({ ...REQUEST, inputSchema: 'qty:number', lastError: 'KeyError: nope' })
		expect(ctx).toContain('Declared input schema: qty:number')
		expect(ctx).toContain(CSV)
		expect(ctx).toContain('KeyError: nope')
	})
})

describe('the codegen flow (scripted model + scripted probe)', () => {
	it('generates, probes, and lands verified on the first shot', async () => {
		const calls: { user: string }[] = []
		const probeRuns: { draft: unknown; sample: string }[] = []
		const reply = await handlePipelineCodegen(
			REQUEST,
			scriptedChat([GOOD_JSON], calls),
			scriptedProbe([{ ...OK_PROBE }], probeRuns)
		)
		expect(reply).toMatchObject({
			ok: true,
			outcome: 'verified',
			rounds: 0,
			lang: 'py',
			outputSchema: 'product:text, qty:number, price:number, total:number',
			fixture: CSV.trim(),
		})
		expect(reply.ok && reply.usage).toMatchObject({ calls: 1, totalTokens: 15 })
		// The WIRED upstream sample is the fixture — the model's own proposal may drift
		// from the real input's columns, and the test must run on the real ones.
		expect(probeRuns[0].sample).toBe(CSV.trim())
		expect(reply.ok && reply.fixture).toBe(CSV.trim())
	})

	it('retries a malformed JSON reply exactly once, then succeeds', async () => {
		const calls: { user: string }[] = []
		const reply = await handlePipelineCodegen(
			REQUEST,
			scriptedChat(['I wrote the code but forgot the JSON.', GOOD_JSON], calls),
			scriptedProbe([{ ...OK_PROBE }])
		)
		expect(reply).toMatchObject({ ok: true, outcome: 'verified' })
		expect(calls).toHaveLength(2)
		expect(calls[1].user).toContain('REMINDER')
		expect(reply.ok && reply.usage.calls).toBe(2)
	})

	it('a second malformed reply ends the flow as a parse failure (no probe ran)', async () => {
		const probeRuns: unknown[] = []
		const reply = await handlePipelineCodegen(
			REQUEST,
			scriptedChat(['still prose', '```json\n{broken\n```']),
			scriptedProbe([], probeRuns as never[])
		)
		expect(reply).toMatchObject({ ok: false, phase: 'parse' })
		expect(String(reply.ok ? '' : reply.error)).toContain('JSON')
		expect(probeRuns).toHaveLength(0)
	})

	it('a gateway failure is structured (phase llm), never a crash', async () => {
		const deps: CodegenDeps = {
			chat: async () => {
				throw Object.assign(new Error('the gateway did not answer within 120s'), { kind: 'timeout' })
			},
		}
		const reply = await handlePipelineCodegen(REQUEST, deps)
		expect(reply).toMatchObject({ ok: false, phase: 'llm' })
	})

	it('a fixture mismatch goes back to the model once, then verifies (rounds counted)', async () => {
		const calls: { user: string }[] = []
		const reply = await handlePipelineCodegen(
			REQUEST,
			scriptedChat([GOOD_JSON, FIXED_JSON], calls),
			scriptedProbe([{ ...MISSING_TOTAL }, { ...OK_PROBE }])
		)
		expect(reply).toMatchObject({ ok: true, outcome: 'verified', rounds: 1 })
		// The repair prompt carries the structured mismatch + the current code + the task.
		expect(calls[1].user).toContain('"missing"')
		expect(calls[1].user).toContain('total')
		expect(calls[1].user).toContain('transform')
		expect(reply.ok && reply.usage.calls).toBe(2)
	})

	it('stops after exactly 3 repair rounds: exhausted with the LAST mismatch, never verified', async () => {
		const calls: { user: string }[] = []
		const probeRuns: { draft: unknown; sample: string }[] = []
		const lastMismatch: FixtureProbeResult = {
			ok: false,
			actualSchema: [{ name: 'oops', type: 'text' }],
			mismatches: [{ kind: 'type', column: 'total', expected: 'number', actual: 'text' }],
			error: null,
		}
		const probe = scriptedProbe([MISSING_TOTAL, MISSING_TOTAL, MISSING_TOTAL, lastMismatch], probeRuns)
		const reply = await handlePipelineCodegen(REQUEST, scriptedChat([GOOD_JSON, FIXED_JSON, FIXED_JSON, FIXED_JSON], calls), probe)
		expect(reply).toMatchObject({ ok: true, outcome: 'exhausted', rounds: 3 })
		expect(reply.ok && reply.mismatches).toEqual([{ kind: 'type', column: 'total', expected: 'number', actual: 'text' }])
		expect(reply.ok && reply.code).toContain('transform')
		expect(reply.ok && reply.outputSchema).toBe('product:text, qty:number, price:number, total:number')
		// 1 generation + exactly 3 repairs — never a 4th round, never another probe.
		expect(calls).toHaveLength(4)
		expect(probeRuns).toHaveLength(4)
		expect(reply.ok && reply.usage.calls).toBe(4)
	})

	it('with no fixture anywhere, the flow hands the draft over (outcome generated, no probe)', async () => {
		const probeRuns: unknown[] = []
		const reply = await handlePipelineCodegen(
			{ ...REQUEST, inputSample: null },
			scriptedChat([JSON.stringify({ code: 'output = __df', outputSchema: null, fixture: null })]),
			scriptedProbe([], probeRuns as never[])
		)
		expect(reply).toMatchObject({ ok: true, outcome: 'generated', fixture: null })
		expect(probeRuns).toHaveLength(0)
	})

	it('undeclared output schema is bootstrapped from the probe\'s actual frame', async () => {
		const reply = await handlePipelineCodegen(
			REQUEST,
			scriptedChat([JSON.stringify({ code: 'output = transform(__df)', outputSchema: null, fixture: CSV })]),
			scriptedProbe([{ ...OK_PROBE }])
		)
		expect(reply.ok && reply.outputSchema).toBe('product:text, qty:number, price:number, total:number')
	})
})

describe('the real fixture probe (venv worker / sidecar through the exec seams)', () => {
	beforeAll(async () => {
		const { execPython, execJs } = await import('../server/exec')
		// One round-trip each so the child processes exist before the probes run.
		// Generous hook timeout: on a fresh machine this pays the on-demand
		// venv bootstrap and (if uncommitted) the execd go build.
		await expect(execPython({ code: '0' })).resolves.toMatchObject({ ok: true })
		await expect(execJs({ code: 'export default function run() { return "ok" }' })).resolves.toMatchObject({ ok: true })
	}, 600_000)

	afterAll(async () => {
		const { stopExecProcesses } = await import('../server/execProcesses')
		await stopExecProcesses()
	})

	it('runs python against the sample and judges it against the declared schema', async () => {
		const ports = { inputNames: ['a'], outNames: ['output'] }
		const draft = {
			code: 'output = __df.assign(total=__df["qty"] * __df["price"])',
			lang: 'py' as const,
			outputSchema: 'product:text, qty:number, price:number, total:number',
		}
		const verdict = await defaultFixtureProbe(ports, draft, CSV)
		expect(verdict.ok).toBe(true)
		expect(verdict.actualSchema?.map((c) => `${c.name}:${c.type}`)).toEqual([
			'product:text',
			'qty:number',
			'price:number',
			'total:number',
		])
	})

	it('a drift from the declaration comes back as the structured mismatch list', async () => {
		const verdict = await defaultFixtureProbe(
			{ inputNames: ['a'], outNames: ['output'] },
			{ code: 'output = __df', lang: 'py', outputSchema: 'result:number' },
			CSV
		)
		expect(verdict.ok).toBe(false)
		expect(verdict.mismatches).toEqual([
			{ kind: 'missing', column: 'result' },
			{ kind: 'extra', column: 'product' },
			{ kind: 'extra', column: 'qty' },
			{ kind: 'extra', column: 'price' },
		])
	})

	it('a runtime error comes back as the probe\'s error text (the repair prompt\'s input)', async () => {
		const verdict = await defaultFixtureProbe(
			{ inputNames: ['a'], outNames: ['output'] },
			{ code: 'output = __df["nope"]', lang: 'py', outputSchema: null },
			CSV
		)
		expect(verdict.ok).toBe(false)
		expect(verdict.error).toContain('KeyError')
		expect(verdict.mismatches).toEqual([])
	})

	it('judges table text without running anything (the pure half)', () => {
		const verdict = judgeFixtureOutput('product,qty\nmug,3\n', 'product:text, qty:number')
		expect(verdict).toMatchObject({ ok: true, error: null })
		const drifted = judgeFixtureOutput('product,qty\nmug,three\n', 'product:text, qty:number')
		expect(drifted.ok).toBe(false)
		expect(drifted.mismatches).toEqual([{ kind: 'type', column: 'qty', expected: 'number', actual: 'text' }])
	})
})

// The default deps exist and point at the env-configured gateway (a smoke check —
// the gateway itself is tested in omppLlm.test.ts).
describe('defaultCodegenDeps', () => {
	it('is a chat function', () => {
		expect(typeof defaultCodegenDeps().chat).toBe('function')
	})
})

// ---------------------------------------------------------------------------
// M3b: the seeded flow (the decompose scene's per-card drafts) and the derive
// scene (a library item adapted into a new version-chain entry)
// ---------------------------------------------------------------------------

const CODE_PY = 'def transform(df):\n    return df.assign(total=df["qty"] * df["price"])\n\noutput = transform(__df)'
const GOOD_JSON_CODE = CODE_PY

const DERIVED_JSON = JSON.stringify({
	code: CODE_PY,
	outputSchema: 'product:text, qty:number, price:number, total:number',
	fixture: CSV,
})

const DERIVE_REQUEST: PipelineLibraryDeriveRequest = {
	source: 'add-total-column',
	task: 'keep the same columns',
	lang: 'py',
	inputNames: ['a'],
	outNames: ['output'],
	inputSample: CSV,
}

const LIB_ITEM = {
	name: 'add-total-column',
	lang: 'py',
	description: 'add a total column (qty * price) to an order table',
	code: CODE_PY,
	outputSchema: 'product:text, qty:number, price:number, total:number',
	fixture: CSV,
}

/** Seed the (temp) library with one v1 entry — the pre-M3b entry shape. */
function writeLibrary(entries: Partial<CodeLibraryEntry>[]) {
	for (const entry of entries) {
		saveEntry(libraryDir(), { ...(entry as CodeLibraryEntry), version: entry.version ?? 1, parentId: entry.parentId ?? null })
	}
}
const loadEntries = () => loadLibraryEntries(libraryDir())
const rawFiles = () => readdirSync(libraryDir()).sort()

describe('the seeded flow (decompose drafts skip generation, go straight to the probe)', () => {
	it('never calls the model when the seeded draft passes its fixture', async () => {
		const calls: { user: string }[] = []
		const reply = await handlePipelineCodegen(
			{ ...REQUEST, seedCode: GOOD_JSON_CODE, seedFixture: CSV },
			scriptedChat(['should never be called'], calls),
			scriptedProbe([{ ...OK_PROBE }])
		)
		expect(reply).toMatchObject({ ok: true, outcome: 'verified', rounds: 0 })
		expect(calls).toHaveLength(0)
	})

	it('a seeded draft that fails goes through the SAME ≤3 repair rounds', async () => {
		const calls: { user: string }[] = []
		const probeRuns: { sample: string }[] = []
		const reply = await handlePipelineCodegen(
			{ ...REQUEST, seedCode: 'output = __df', seedFixture: CSV },
			scriptedChat([FIXED_JSON], calls),
			scriptedProbe([{ ...MISSING_TOTAL }, { ...OK_PROBE }], probeRuns as never[])
		)
		expect(reply).toMatchObject({ ok: true, outcome: 'verified', rounds: 1 })
		expect(calls).toHaveLength(1)
		expect(calls[0].user).toContain('mismatch')
	})

	it('a seeded draft with no sample anywhere is handed over (outcome generated)', async () => {
		const reply = await handlePipelineCodegen(
			{ ...REQUEST, inputSample: null, seedCode: 'output = __df', seedFixture: null },
			scriptedChat(['never']),
			scriptedProbe([])
		)
		expect(reply).toMatchObject({ ok: true, outcome: 'generated', rounds: 0 })
	})
})

describe('handlePipelineLibraryDerive (scene 4: adapt a library item, grow the chain)', () => {
	// Each test seeds its OWN temp library dir: the version chain must start from
	// exactly the entries the test wrote, never a sibling test's.
	beforeEach(() => {
		process.env.OMPP_LIBRARY_DIR = mkdtempSync(join(tmpdir(), 'pipeline-library-case-'))
	})

	it('rejects an unknown library entry as a structured request failure', async () => {
		const reply = await handlePipelineLibraryDerive({ ...DERIVE_REQUEST, source: 'no-such-item' }, scriptedChat(['never']))
		expect(reply).toMatchObject({ ok: false, phase: 'request' })
		expect(String((reply as { error: string }).error)).toContain('no library entry')
	})

	it('injects the item\'s code/schema/fixture into the prompt and lands a verified adaptation', async () => {
		writeLibrary([LIB_ITEM])
		const calls: { user: string }[] = []
		const reply = await handlePipelineLibraryDerive(DERIVE_REQUEST, scriptedChat([DERIVED_JSON], calls))
		expect(reply.ok).toBe(true)
		if (!reply.ok) return
		expect(reply.outcome).toBe('verified')
		expect(reply.derivedFrom).toBe('add-total-column v2')
		expect(reply.library).toEqual({
			id: 'add-total-column.v2',
			name: 'add-total-column',
			version: 2,
			parentId: 'add-total-column.v1',
		})
		// The prompt carries the item's whole shape: code, declared schema, fixture.
		expect(calls[0].user).toContain(CODE_PY)
		expect(calls[0].user).toContain('product:text, qty:number, price:number, total:number')
		expect(calls[0].user).toContain('add-total-column')
		// The new entry is on disk as its own file; the original file is untouched.
		const entries = loadEntries()
		expect(entries).toHaveLength(2)
		const derived = entries.find((e) => e.version === 2)
		expect(derived).toMatchObject({ name: 'add-total-column', parentId: 'add-total-column.v1', lang: 'py' })
		expect(entries.find((e) => e.version === undefined || e.version === 1)?.code).toBe(CODE_PY)
	})

	it('an exhausted adaptation is landed on the card but NEVER saved into the chain', async () => {
		writeLibrary([LIB_ITEM])
		const before = rawFiles()
		const reply = await handlePipelineLibraryDerive(
			DERIVE_REQUEST,
			// One derive attempt + three repair rounds, every reply a valid adaptation.
			scriptedChat([DERIVED_JSON, DERIVED_JSON, DERIVED_JSON, DERIVED_JSON, DERIVED_JSON]),
			scriptedProbe([{ ...MISSING_TOTAL }, { ...MISSING_TOTAL }, { ...MISSING_TOTAL }, { ...MISSING_TOTAL }])
		)
		expect(reply.ok && reply.outcome).toBe('exhausted')
		expect((reply as { library?: unknown }).library).toBeUndefined()
		expect((reply as { derivedFrom: string }).derivedFrom).toBe('add-total-column v1')
		expect(rawFiles().sort()).toEqual(before.sort())
	})

	it('deriving twice from the same family versions 2 then 3 (no collisions, old kept)', async () => {
		writeLibrary([LIB_ITEM])
		const first = await handlePipelineLibraryDerive(DERIVE_REQUEST, scriptedChat([DERIVED_JSON]))
		const second = await handlePipelineLibraryDerive(
			{ ...DERIVE_REQUEST, source: 'add-total-column' },
			scriptedChat([DERIVED_JSON])
		)
		expect(first.ok && first.library?.version).toBe(2)
		expect(second.ok && second.library?.version).toBe(3)
		expect(second.ok && second.library?.parentId).toBe('add-total-column.v2')
		expect(loadEntries()).toHaveLength(3)
	})
})

describe('M4 usage record (promotion): a verified flow counts one use', () => {
	beforeEach(() => {
		process.env.OMPP_LIBRARY_DIR = mkdtempSync(join(tmpdir(), 'pipeline-usage-case-'))
	})

	it('a verified codegen registers one task-fingerprint event; the same card + code again does not count twice', async () => {
		const reply = await handlePipelineCodegen({ ...REQUEST, nodeId: 'shape:card-1' }, scriptedChat([GOOD_JSON]))
		expect(reply.ok && reply.outcome).toBe('verified')
		let record = loadUsageRecord(libraryDir())
		expect(record.events).toHaveLength(1)
		expect(record.events[0].key).toBe(taskEventKey(REQUEST.task))
		expect(record.events[0].dedup).toBe(usageDedupFingerprint('shape:card-1', (reply as { code: string }).code))
		// The same card re-verifying the same code: deduped, still one event.
		await handlePipelineCodegen({ ...REQUEST, nodeId: 'shape:card-1' }, scriptedChat([GOOD_JSON]))
		record = loadUsageRecord(libraryDir())
		expect(record.events).toHaveLength(1)
		// A different card running the same code counts.
		await handlePipelineCodegen({ ...REQUEST, nodeId: 'shape:card-2' }, scriptedChat([GOOD_JSON]))
		expect(loadUsageRecord(libraryDir()).events).toHaveLength(2)
	})

	it('an exhausted flow (never verified) records nothing', async () => {
		const reply = await handlePipelineCodegen(
			REQUEST,
			scriptedChat([GOOD_JSON, GOOD_JSON, GOOD_JSON, GOOD_JSON, GOOD_JSON]),
			scriptedProbe([{ ...MISSING_TOTAL }, { ...MISSING_TOTAL }, { ...MISSING_TOTAL }, { ...MISSING_TOTAL }])
		)
		expect(reply.ok && reply.outcome).toBe('exhausted')
		expect(loadUsageRecord(libraryDir()).events).toEqual([])
	})

	it('a derived adaptation counts one use on the SOURCE entry (by id)', async () => {
		writeLibrary([LIB_ITEM])
		const reply = await handlePipelineLibraryDerive({ ...DERIVE_REQUEST, nodeId: 'shape:card-9' }, scriptedChat([DERIVED_JSON]))
		expect(reply.ok && reply.outcome).toBe('verified')
		const record = loadUsageRecord(libraryDir())
		expect(record.events).toHaveLength(1)
		expect(record.events[0].key).toBe('add-total-column.v1')
		expect(record.events[0].dedup).toBe(usageDedupFingerprint('shape:card-9', (reply as { code: string }).code))
		// The count is what the promotion nomination reads: the source entry is at 1 use.
		const entries = loadLibraryEntries(libraryDir())
		expect(usageCountForEntry(record, entries[0])).toBe(1)
	})
})


describe('sanitizeGeneratedCode (the U+2026 fix: placeholder strays never reach a runner)', () => {
	it('widens an ellipsis to ASCII dots and normalizes the other placeholder strays', () => {
		const dirty = 'def\u00a0transform(df):\u2026\u200b\n    return df'
		expect(sanitizeGeneratedCode(dirty)).toBe('def transform(df):...\n    return df')
		// Real string content is untouched: smart punctuation stays.
		expect(sanitizeGeneratedCode('x = "caf\u00e9 \u2014 ok"')).toBe('x = "caf\u00e9 \u2014 ok"')
	})

	it('a draft whose code copies the prompt skeleton runs clean through parseDraftJson', () => {
		// The m3b mystery run: a transcribed `def transform(df):\u2026` skeleton parse-failed
		// in the venv worker ("Line 2: SyntaxError: invalid character '\u2026' (U+2026)").
		const reply = JSON.stringify({ code: 'def transform(df):\n\u2026\noutput = transform(__df)', outputSchema: 'total:number' })
		const draft = parseDraftJson(reply)
		expect(draft.code).not.toContain('\u2026')
		expect(draft.code).toContain('def transform(df):\n...\noutput = transform(__df)')
	})

	it('the seeded draft path sanitizes too (the probe never sees an ellipsis)', async () => {
		const probeRuns: { draft: unknown }[] = []
		await handlePipelineCodegen(
			{ ...REQUEST, seedCode: 'def transform(df):\n\u2026', seedFixture: CSV },
			scriptedChat([GOOD_JSON]),
			scriptedProbe([{ ...OK_PROBE }], probeRuns as never[])
		)
		expect(JSON.stringify(probeRuns[0].draft)).not.toContain('\u2026')
	})
})
