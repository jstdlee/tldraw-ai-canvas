import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Keep any exec-side data access out of the real data/ folder (must precede the
// server module imports — same pattern tests/execRoutes.test.ts uses).
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'pipeline-codegen-'))

import {
	CodegenParseError,
	buildContext,
	defaultCodegenDeps,
	fillTemplate,
	handlePipelineCodegen,
	parseDraftJson,
	type CodegenDeps,
} from '../server/pipelineCodegen'
import { defaultFixtureProbe, judgeFixtureOutput, type FixtureProbe, type FixtureProbeResult } from '../server/fixtureProbe'
import type { ChatCompletionReply, ChatUsage } from '../server/omppLlm'
import type { PipelineCodegenRequest } from '../shared/pipelineCodegen'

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
		await expect(execPython({ code: '0' })).resolves.toMatchObject({ ok: true })
		await expect(execJs({ code: 'export default function run() { return "ok" }' })).resolves.toMatchObject({ ok: true })
	})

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
