import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// M5 (atomic-pipeline): the server-side whole-graph executor. Keep test state out of the
// real data/ folder — must be set before importing the server modules.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'ai-canvas-fullrun-'))
// This suite's own API port: importing server/index starts a listener, and a
// parallel vitest file doing the same on 8790 would race (the pattern the other
// route suites follow).
process.env.API_PORT = '8798'

const { validateFullRunRequest, topoOrder, summaryText } = await import('../shared/fullRun')
const { fullRun } = await import('../server/fullRun')
const { pythonWorker } = await import('../server/execProcesses')
const { app } = await import('../server/index')

const CSV = 'city,qty\nParis,3\nOslo,1\nParis,4\n'

const tableNode = (id: string, props: Record<string, unknown>) => ({ id, type: 'table', props: { type: 'table', source: 'inline', text: CSV, error: null, lastOutput: null, ...props } })

beforeAll(async () => {
	// One round-trip so the (lazily spawned) worker exists before the graph runs.
	const reply = (await pythonWorker.run({ cmd: 'atom', kind: 'read', csv: 'a\n1\n', params: {} } as never, 60_000)) as { ok: boolean }
	expect(reply.ok).toBe(true)
})

afterAll(async () => {
	const { stopExecProcesses } = await import('../server/execProcesses')
	await stopExecProcesses()
})

describe('shared/fullRun — request validation', () => {
	it('rejects empty nodes, duplicate ids, and edges pointing at unknown nodes', () => {
		expect(validateFullRunRequest({}).ok).toBe(false)
		expect(validateFullRunRequest({ nodes: [], edges: [] }).ok).toBe(false)
		const dup = validateFullRunRequest({
			nodes: [ { id: 'a', type: 'table', props: {} }, { id: 'a', type: 'table', props: {} } ],
			edges: [],
		})
		expect(dup.ok).toBe(false)
		expect(dup.problems.join()).toContain('duplicate node id a')
		const badEdge = validateFullRunRequest({
			nodes: [ { id: 'a', type: 'table', props: {} } ],
			edges: [ { from: 'a', fromPort: 'output', to: 'ghost', toPort: 'data' } ],
		})
		expect(badEdge.ok).toBe(false)
		expect(badEdge.problems.join()).toContain('unknown node ghost')
	})

	it('accepts a well-formed graph and fills edge port defaults', () => {
		const verdict = validateFullRunRequest({
			nodes: [ { id: 'a', type: 'table', props: { type: 'table' } }, { id: 'b', type: 'code', props: {} } ],
			edges: [ { from: 'a', to: 'b' } ],
		})
		expect(verdict.ok).toBe(true)
		expect(verdict.request?.edges[0]).toEqual({ from: 'a', to: 'b', fromPort: 'output', toPort: 'input' })
	})
})

describe('shared/fullRun — Kahn order + cycle detection', () => {
	it('orders upstream before downstream', () => {
		const nodes = [ { id: 'c', type: 'table', props: {} }, { id: 'a', type: 'table', props: {} }, { id: 'b', type: 'code', props: {} } ]
		const edges = [
			{ from: 'a', fromPort: 'output', to: 'b', toPort: 'data' },
			{ from: 'b', fromPort: 'output', to: 'c', toPort: 'data' },
		]
		const { order, cyclic } = topoOrder(nodes, edges)
		expect(order.indexOf('a')).toBeLessThan(order.indexOf('b'))
		expect(order.indexOf('b')).toBeLessThan(order.indexOf('c'))
		expect(cyclic).toEqual([])
	})

	it('reports the unsortable remainder as the cycle', () => {
		const nodes = [ { id: 'a', type: 'table', props: {} }, { id: 'b', type: 'table', props: {} } ]
		const edges = [
			{ from: 'a', fromPort: 'output', to: 'b', toPort: 'data' },
			{ from: 'b', fromPort: 'output', to: 'a', toPort: 'data' },
		]
		const { cyclic } = topoOrder(nodes, edges)
		expect(cyclic.sort()).toEqual(['a', 'b'])
	})
})

describe('fullRun executor', () => {
	it('runs a DataPipe card over its own text and answers the summary', async () => {
		const reply = await fullRun([tableNode('a', { op: 'groupby', column: 'city', columns: '*:count, qty:sum' })], [])
		expect(reply.ok).toBe(true)
		expect(reply.cacheHits).toBe(0)
		const node = reply.nodes[0]
		expect(node.status).toBe('ok')
		expect(node.summary.kind).toBe('table')
		expect(node.summary.rowCount).toBe(2)
		expect(node.summary.columns).toEqual(['city', 'count', 'sum_qty'])
	})

	it('serves an identical second node from the memo (cacheHits, cached badge)', async () => {
		const props = { op: 'groupby', column: 'city', columns: '*:count' }
		const reply = await fullRun([tableNode('a', props), tableNode('b', props)], [])
		expect(reply.ok).toBe(true)
		expect(reply.cacheHits).toBe(1)
		const b = reply.nodes.find((n) => n.id === 'b')
		expect(b?.cached).toBe(true)
		expect(b?.status).toBe('ok')
		// Different settings are NOT a hit.
		const second = await fullRun([tableNode('c', props), tableNode('d', { ...props, columns: '*:count, qty:sum' })], [])
		expect(second.cacheHits).toBe(0)
	})

	it('an unsupported node reports structured status; only its downstream is skipped', async () => {
		const reply = await fullRun(
			[tableNode('a', { op: 'fill' }), tableNode('b', { op: 'head', with: '1' }), tableNode('c', { op: 'select', columns: 'city' })],
			[
				{ from: 'a', fromPort: 'output', to: 'b', toPort: 'data' },
			]
		)
		expect(reply.ok).toBe(true)
		const a = reply.nodes.find((n) => n.id === 'a')!
		const b = reply.nodes.find((n) => n.id === 'b')!
		const c = reply.nodes.find((n) => n.id === 'c')!
		expect(a.status).toBe('unsupported')
		expect(a.error).toBe('unsupported in full run: table op fill')
		expect(b.status).toBe('skipped')
		expect(b.error).toContain('upstream a')
		// The run continues: an independent card still runs.
		expect(c.status).toBe('ok')
	})

	it('a non-whitelist node type is unsupported with the honest error', async () => {
		const reply = await fullRun([ { id: 'x', type: 'photo_booth', props: {} } ], [])
		const x = reply.nodes[0]
		expect(x.status).toBe('unsupported')
		expect(x.error).toBe('unsupported in full run: photo_booth')
	})

	it('a failing run is an error status, not a thrown reply', async () => {
		const reply = await fullRun([tableNode('a', { op: 'select', columns: 'nope' })], [])
		expect(reply.ok).toBe(true)
		expect(reply.nodes[0].status).toBe('error')
		expect(reply.nodes[0].error).toContain('no column named nope')
	})

	it('runs a code card (python) over the upstream full csv and a chart atom after it', async () => {
		const reply = await fullRun(
			[
				tableNode('a', { op: 'select', columns: 'city,qty' }),
				{
					id: 'b',
					type: 'code',
					props: { type: 'code', lang: 'py', code: '__df.groupby("city", as_index=False, sort=False).agg(total=("qty", "sum"), n=("city", "size"))', inputCount: 2, outputCount: 1 },
				},
				{ id: 'c', type: 'chart_line', props: { type: 'chart_line', x: 'city', y: 'total', agg: 'sum' } },
			],
			[
				{ from: 'a', fromPort: 'output', to: 'b', toPort: 'data' },
				{ from: 'b', fromPort: 'output', to: 'c', toPort: 'data' },
			]
		)
		expect(reply.ok).toBe(true)
		const b = reply.nodes.find((n) => n.id === 'b')!
		expect(b.status).toBe('ok')
		expect(b.summary.kind).toBe('table')
		expect(b.summary.columns).toEqual(['city', 'total', 'n'])
		expect(b.summary.rowCount).toBe(2)
		const c = reply.nodes.find((n) => n.id === 'c')!
		expect(c.status).toBe('ok')
		expect(c.summary.kind).toBe('chart')
		// The chart's draw data is small and complete; its downstream text is the chart JSON.
		const chart = c.summary.chart as { labels: string[]; series: { values: number[] }[] }
		expect(chart.labels.length).toBeGreaterThan(0)
		expect(chart.series[0].values.length).toBe(chart.labels.length)
	})

	it('the sample stays ≤ 10k rows even when the result is bigger', async () => {
		const big = 'n\n' + Array.from({ length: 12_000 }, (_, i) => i).join('\n')
		const reply = await fullRun([ { id: 'a', type: 'table', props: { type: 'table', source: 'inline', text: big, op: 'rename', column: 'n', name: 'n' } } ], [])
		const a = reply.nodes[0]
		expect(a.status).toBe('ok')
		expect(a.summary.rowCount).toBe(12_000)
		expect(a.summary.rows?.length).toBe(10_000)
	})

	it('a cyclic graph throws (the route turns it into a 400)', async () => {
		await expect(
			fullRun(
				[tableNode('a', { op: 'head', with: '1' }), tableNode('b', { op: 'head', with: '1' })],
				[
					{ from: 'a', fromPort: 'output', to: 'b', toPort: 'data' },
					{ from: 'b', fromPort: 'output', to: 'a', toPort: 'data' },
				]
			)
		).rejects.toThrow(/cycle/)
	})

	it('summaryText formats the badge line', () => {
		expect(summaryText({ kind: 'table', rowCount: 1_000_000, columns: ['a', 'b'], rows: new Array(10_000).fill({}) })).toBe(
			'1,000,000 rows × 2 cols (full run, sample 10,000)'
		)
		expect(summaryText({ kind: 'value', value: 42 })).toBe('full run: 42')
		expect(summaryText({ kind: 'none' })).toBe('full run')
	})
})

describe('POST /api/pipeline/fullrun — the route', () => {
	async function call(path: string, body: unknown): Promise<{ status: number; data: any }> {
		const response = await app.request(path, {
			method: 'POST',
			headers: { 'content-type': 'application/json', host: 'localhost:8790', origin: 'http://localhost:8790' },
			body: JSON.stringify(body),
		})
		return { status: response.status, data: await response.json() }
	}

	it('answers 400 with the validation problems on a bad graph', async () => {
		const { status, data } = await call('/api/pipeline/fullrun', { nodes: [], edges: [] })
		expect(status).toBe(400)
		expect(data.ok).toBe(false)
		expect(data.error).toContain('bad graph')
	})

	it('answers 400 on a cyclic graph', async () => {
		const { status, data } = await call('/api/pipeline/fullrun', {
			nodes: [ { id: 'a', type: 'table', props: { type: 'table', source: 'inline', text: CSV, op: 'head', with: '1' } }, { id: 'b', type: 'table', props: { type: 'table', source: 'inline', text: CSV, op: 'head', with: '1' } } ],
			edges: [ { from: 'a', fromPort: 'output', to: 'b', toPort: 'data' }, { from: 'b', fromPort: 'output', to: 'a', toPort: 'data' } ],
		})
		expect(status).toBe(400)
		expect(data.error).toContain('cycle')
	})

	it('runs a valid graph and answers per-node results', async () => {
		const { status, data } = await call('/api/pipeline/fullrun', {
			nodes: [ { id: 'a', type: 'table', props: { type: 'table', source: 'inline', text: CSV, op: 'groupby', column: 'city', columns: '*:count' } } ],
			edges: [],
		})
		expect(status).toBe(200)
		expect(data.ok).toBe(true)
		expect(data.nodes[0].status).toBe('ok')
		expect(data.totalMs).toBeGreaterThanOrEqual(0)
	})
})
