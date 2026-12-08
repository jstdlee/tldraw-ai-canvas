import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

// Keep exec-side data access out of the real data/ folder (must precede the
// server module imports — same pattern tests/execRoutes.test.ts uses).
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'pipeline-decompose-'))

import {
	DecomposeValidationError,
	atomPlacement,
	decomposeLayers,
	freeOrigin,
	normalizeDecomposeLang,
	planDecomposeLayout,
	targetPortFor,
	validateDecomposeGraph,
	type DecomposeNodeDraft,
} from '../shared/pipelineDecompose'
import { handlePipelineDecompose, parseDecomposeJson } from '../server/pipelineDecompose'
import { parseTableText } from '../shared/tableText'
import type { CodegenDeps } from '../server/pipelineCodegen'
import type { ChatCompletionReply } from '../server/omppLlm'

const CSV = 'product,qty,price\nmug,3,8.5\nlamp,1,42.0\n'

const CODE_PY = 'def transform(df):\n    return df.assign(total=df["qty"] * df["price"])\n\noutput = transform(__df)'

const GOOD_GRAPH = {
	nodes: [
		{ ref: 'n1', kind: 'read_csv', label: 'orders', params: { text: CSV } },
		{
			ref: 'n2',
			kind: 'code',
			label: 'total',
			task: 'add total = qty * price',
			lang: 'py',
			code: CODE_PY,
			outputSchema: 'product:text, qty:number, price:number, total:number',
			fixture: CSV,
		},
		{ ref: 'n3', kind: 'write', label: 'result' },
	],
	edges: [
		{ from: 'n1', to: 'n2' },
		{ from: 'n2', to: 'n3' },
	],
}

/** A scripted model: each call pops the next reply; every prompt is recorded. */
function scriptedChat(replies: (string | { error: string })[], calls: { user: string }[] = []): CodegenDeps {
	return {
		chat: async (_system, user) => {
			calls.push({ user })
			const next = replies.shift()
			if (next === undefined) throw new Error('chat script exhausted')
			if (typeof next !== 'string') throw new Error(next.error)
			const reply: ChatCompletionReply = {
				text: next,
				reasoning: null,
				usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
				ms: 1,
				model: 'scripted',
			}
			return reply
		},
	}
}

describe('validateDecomposeGraph (the server-side graph rules)', () => {
	it('accepts a well-formed whitelist graph and normalizes it', () => {
		const graph = validateDecomposeGraph(GOOD_GRAPH)
		expect(graph.nodes).toHaveLength(3)
		expect(graph.edges).toEqual([
			{ from: 'n1', to: 'n2' },
			{ from: 'n2', to: 'n3' },
		])
		expect(graph.nodes[1].lang).toBe('py')
	})

	it('rejects a kind outside the atomic whitelist', () => {
		expect(() =>
			validateDecomposeGraph({
				nodes: [{ ref: 'n1', kind: 'http' }],
				edges: [],
			})
		).toThrowError(/not in the atomic whitelist/)
	})

	it('the error carries EVERY problem at once (one retry can feed the whole list back)', () => {
		let problems: string[] = []
		try {
			validateDecomposeGraph({
				nodes: [
					{ ref: 'n1', kind: 'web_search' },
					{ ref: 'n2', kind: 'code', code: 'x', outputSchema: '' },
					{ ref: 'n2', kind: 'select' },
				],
				edges: [{ from: 'n1', to: 'ghost' }],
			})
		} catch (e) {
			problems = (e as DecomposeValidationError).problems
		}
		expect(problems.some((p) => p.includes('not in the atomic whitelist'))).toBe(true)
		expect(problems.some((p) => p.includes('"outputSchema" is required'))).toBe(true)
		expect(problems.some((p) => p.includes('duplicate node ref'))).toBe(true)
		expect(problems.some((p) => p.includes('does not exist'))).toBe(true)
	})

	it('rejects an edge into a source atom (read_csv reads its own data)', () => {
		expect(() =>
			validateDecomposeGraph({
				nodes: [
					{ ref: 'a', kind: 'read_csv', params: { text: CSV } },
					{ ref: 'b', kind: 'select' },
				],
				edges: [{ from: 'b', to: 'a' }],
			})
		).toThrowError(/takes no input wire/)
	})

	it('rejects a cycle', () => {
		expect(() =>
			validateDecomposeGraph({
				nodes: [
					{ ref: 'a', kind: 'select' },
					{ ref: 'b', kind: 'filter' },
				],
				edges: [
					{ from: 'a', to: 'b' },
					{ from: 'b', to: 'a' },
				],
			})
		).toThrowError(/cycle/)
	})

	it('rejects a code node without code and non-scalar params', () => {
		let problems: string[] = []
		try {
			validateDecomposeGraph({
				nodes: [
					{ ref: 'n1', kind: 'code', outputSchema: 'a:number' },
					{ ref: 'n2', kind: 'select', params: { columns: ['a'] } },
				],
				edges: [],
			})
		} catch (e) {
			problems = (e as DecomposeValidationError).problems
		}
		expect(problems.some((p) => p.includes('"code" is required'))).toBe(true)
		expect(problems.some((p) => p.includes('must be a string/number/boolean'))).toBe(true)
	})

	it('a graph with no nodes is rejected outright', () => {
		expect(() => validateDecomposeGraph({ nodes: [], edges: [] })).toThrowError(/no "nodes" array/)
	})
})

describe('parseDecomposeJson (the forced-JSON reply format)', () => {
	it('parses the object out of a fenced, prose-wrapped reply', () => {
		const text = `Here is the graph:\n\n\`\`\`json\n${JSON.stringify(GOOD_GRAPH)}\n\`\`\`\n`
		expect(parseDecomposeJson(text)).toEqual(GOOD_GRAPH)
	})

	it('a reply without a JSON object throws (the retry feeds this back)', () => {
		expect(() => parseDecomposeJson('no object here')).toThrowError(/no JSON object/)
	})
})

describe('the decompose flow (scripted model)', () => {
	it('parses, validates and answers the graph with usage and timing', async () => {
		const calls: { user: string }[] = []
		const reply = await handlePipelineDecompose({ task: '读这份 CSV 加一列 total' }, scriptedChat([JSON.stringify(GOOD_GRAPH)], calls))
		expect(reply.ok).toBe(true)
		if (!reply.ok) return
		expect(reply.graph.nodes).toHaveLength(3)
		expect(reply.usage.calls).toBe(1)
		expect(reply.usage.totalTokens).toBe(15)
		expect(reply.ms).toBeGreaterThanOrEqual(0)
		expect(calls[0].user).toContain('atomic whitelist')
		expect(calls[0].user).toContain('读这份 CSV 加一列 total')
	})

	it('retries a malformed reply exactly once, feeding the complaint back', async () => {
		const calls: { user: string }[] = []
		const deps = scriptedChat(['I would build a pipeline with several cards…', JSON.stringify(GOOD_GRAPH)], calls)
		const reply = await handlePipelineDecompose({ task: 'x' }, deps)
		expect(reply.ok).toBe(true)
		expect(calls).toHaveLength(2)
		expect(calls[1].user).toContain('not a single valid JSON object')
	})

	it('a rule-breaking draft is retried with the WHOLE problem list, then succeeds', async () => {
		const bad = {
			nodes: [
				{ ref: 'n1', kind: 'web_search' },
				{ ref: 'n2', kind: 'select' },
			],
			edges: [{ from: 'n1', to: 'n2' }],
		}
		const calls: { user: string }[] = []
		const deps = scriptedChat([JSON.stringify(bad), JSON.stringify(GOOD_GRAPH)], calls)
		const reply = await handlePipelineDecompose({ task: 'x' }, deps)
		expect(reply.ok).toBe(true)
		expect(calls).toHaveLength(2)
		expect(calls[1].user).toContain('not in the atomic whitelist')
	})

	it('a second broken reply ends the flow as a structured validate failure', async () => {
		const bad = { nodes: [{ ref: 'n1', kind: 'http' }], edges: [] }
		const reply = await handlePipelineDecompose({ task: 'x' }, scriptedChat([JSON.stringify(bad), JSON.stringify(bad)]))
		expect(reply).toMatchObject({ ok: false, phase: 'validate' })
		expect(String((reply as { error: string }).error)).toContain('not in the atomic whitelist')
	})

	it('a gateway failure is structured (phase llm) and NOT retried', async () => {
		const calls: { user: string }[] = []
		const deps = scriptedChat([{ error: 'gateway down' }], calls)
		const reply = await handlePipelineDecompose({ task: 'x' }, deps)
		expect(reply).toMatchObject({ ok: false, phase: 'llm' })
		expect(calls).toHaveLength(1)
	})
})

describe('normalizeDecomposeLang (the code card language)', () => {
	it('maps python → py, keeps js/ts, infers from the code when unstated', () => {
		expect(normalizeDecomposeLang('python', '')).toBe('py')
		expect(normalizeDecomposeLang('ts', '')).toBe('ts')
		expect(normalizeDecomposeLang(undefined, 'def transform(df):\n    pass')).toBe('py')
		expect(normalizeDecomposeLang(undefined, 'export default async function run() {}')).toBe('ts')
	})
})

describe('the pure layout (layered DAG, never overlapping existing cards)', () => {
	const nodes: DecomposeNodeDraft[] = [
		{ ref: 'a', kind: 'read_csv' },
		{ ref: 'b', kind: 'code', code: 'x', outputSchema: 'a:number' },
		{ ref: 'c', kind: 'write' },
	]
	const edges = [
		{ from: 'a', to: 'b' },
		{ from: 'b', to: 'c' },
	]

	it('layers follow the longest path: sources at 0, then one per hop', () => {
		const layers = decomposeLayers(nodes, edges)
		expect(layers.get('a')).toBe(0)
		expect(layers.get('b')).toBe(1)
		expect(layers.get('c')).toBe(2)
	})

	it('plans positions left to right, stacked inside a layer', () => {
		const positions = planDecomposeLayout(nodes, edges, [], { x: 0, y: 0 })
		expect(positions.get('a')).toEqual({ x: 0, y: 0 })
		expect(positions.get('b')!.x).toBeGreaterThan(positions.get('a')!.x)
		expect(positions.get('b')!.y).toBe(positions.get('a')!.y)
	})

	it('two same-layer siblings stack vertically, not on top of each other', () => {
		const graph = {
			nodes: [
				{ ref: 'a', kind: 'read_csv' },
				{ ref: 'b', kind: 'filter' },
				{ ref: 'c', kind: 'write' },
			] as DecomposeNodeDraft[],
			edges: [
				{ from: 'a', to: 'b' },
				{ from: 'a', to: 'c' },
			],
		}
		const positions = planDecomposeLayout(graph.nodes, graph.edges, [], { x: 0, y: 0 })
		expect(positions.get('b')!.x).toBe(positions.get('c')!.x)
		expect(positions.get('b')!.y).not.toBe(positions.get('c')!.y)
		expect(Math.abs(positions.get('b')!.y - positions.get('c')!.y)).toBeGreaterThan(300)
	})

	it('freeOrigin puts the graph strictly below existing content', () => {
		const origin = freeOrigin([{ x: 100, y: 200, w: 400, h: 300 }])
		expect(origin.y).toBe(200 + 300 + 200)
		expect(origin.x).toBe(100)
		expect(freeOrigin([])).toEqual({ x: 0, y: 0 })
	})

	it('a clash still resolves: the block shifts down past whatever it touches', () => {
		// An existing card exactly where the origin would put the first layer.
		const existing = [{ x: 0, y: 0, w: 440, h: 360 }]
		const positions = planDecomposeLayout(nodes, edges, existing, { x: 0, y: 0 })
		for (const p of positions.values()) {
			const overlaps = existing.some(
				(box) => p.x < box.x + box.w && box.x < p.x + 440 && p.y < box.y + box.h && box.y < p.y + 360
			)
			expect(overlaps).toBe(false)
		}
	})
})

describe('atomPlacement + ports (the atom → canvas card mapping)', () => {
	it('read_csv lands as a DataPipe with the inline text and every column kept', () => {
		const placement = atomPlacement({ ref: 'a', kind: 'read_csv', params: { text: CSV } }, { csvHeaders: parseTableText(CSV).headers })
		expect(placement.nodeType).toBe('table')
		expect(placement.props).toMatchObject({ op: 'select', text: CSV, columns: 'product,qty,price' })
	})

	it('filter/sort/groupby carry their params onto the DataPipe fields', () => {
		const filter = atomPlacement({ ref: 'f', kind: 'filter', params: { column: 'qty', as: '>', with: '2' } })
		expect(filter).toMatchObject({ nodeType: 'table', props: { op: 'filter', column: 'qty', as: '>', with: '2' } })
		const group = atomPlacement({ ref: 'g', kind: 'groupby', params: { column: 'product', columns: 'total:sum' } })
		expect(group.props).toMatchObject({ op: 'groupby', column: 'product', columns: 'total:sum' })
	})

	it('write with a fileName saves; without one it shows an Output card', () => {
		expect(atomPlacement({ ref: 'w', kind: 'write', params: { fileName: 'out.csv' } })).toEqual({
			nodeType: 'save',
			props: { fileName: 'out.csv' },
		})
		expect(atomPlacement({ ref: 'w', kind: 'write' })).toEqual({ nodeType: 'output', props: { kind: 'auto' } })
	})

	it('a code card lands its contract; edges pick the right ports', () => {
		const code = atomPlacement({
			ref: 'c',
			kind: 'code',
			lang: 'py',
			code: CODE_PY,
			outputSchema: 'total:number',
			fixture: CSV,
			task: 'add total',
		})
		expect(code.nodeType).toBe('code')
		expect(code.props).toMatchObject({ lang: 'py', request: 'add total', outputSchema: 'total:number' })
		expect(targetPortFor('code', 0)).toBe('in1')
		expect(targetPortFor('code', 1)).toBe('in2')
		expect(targetPortFor('select', 0)).toBe('data')
		expect(targetPortFor('merge', 2)).toBe('in3')
		expect(targetPortFor('write', 0)).toBe('input')
	})
})

afterAll(async () => {
	const { stopExecProcesses } = await import('../server/execProcesses')
	await stopExecProcesses()
})
