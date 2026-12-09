import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseTableText } from '../shared/tableText'
import { runTable } from '../shared/tableOps'
import type { TableJob } from '../shared/tableOps'
import { prepareChartAtomic } from '../shared/chartAtomic'
import type { Table } from '../shared/tableOps'
import { ensurePythonVenv, venvPythonPath } from '../server/venvBootstrap'

/**
 * M5 (atomic-pipeline): the worker's full-run atom dispatch (worker/worker.py) is the
 * pandas mirror of the browser-side runTable / prepareChartAtomic. These tests run the
 * REAL worker process (the same one the server spawns) and compare each whitelist kind's
 * FULL csv against the shared implementation over the same input — the two halves must
 * agree row for row, or a Full run and a preview run of the same card would diverge.
 */

const CSV = 'city,product,qty,price\nParis,mug,3,8.5\nOslo,lamp,1,42\nParis,pen,12,2.5\nOslo,mug,2,8.5\nLima,pen,4,2.5\n'
const SPARSE_CSV = 'a,b\n1,\n2,x\n,3\n4,\n'

let worker: ChildProcessWithoutNullStreams | null = null

interface AtomReply {
	ok: boolean
	error?: string
	kind?: string
	columns?: string[]
	rows?: Record<string, unknown>[]
	rowCount?: number
	csv?: string | null
	maxrssKb?: number
	[key: string]: unknown
}

/** One request = one reply line. Replies are read through one readline over the
 * worker's stdout; ask() queues its resolver ahead of any earlier one's. */
interface Pending {
	resolve: (reply: AtomReply) => void
}
const replyQueue: Pending[] = []

function ask(request: Record<string, unknown>): Promise<AtomReply> {
	return new Promise((resolve, reject) => {
		if (!worker) return reject(new Error('the worker process is not running'))
		const timer = setTimeout(() => {
			const index = replyQueue.indexOf(pending)
			if (index >= 0) replyQueue.splice(index, 1)
			reject(new Error('worker atom timed out'))
		}, 30_000)
		const pending: Pending = {
			resolve: (reply) => {
				clearTimeout(timer)
				resolve(reply)
			},
		}
		replyQueue.push(pending)
		worker.stdin.write(JSON.stringify(request) + '\n', (error) => {
			if (error) {
				clearTimeout(timer)
				const index = replyQueue.indexOf(pending)
				if (index >= 0) replyQueue.splice(index, 1)
				reject(error)
			}
		})
	})
}

function tableOf(text: string): Table {
	return parseTableText(text)
}

beforeAll(async () => {
	// The real worker needs the real venv (pandas): bootstrap it on demand —
	// the same path CI's fresh checkout and a first app launch take. Generous
	// hook timeout: on a fresh machine this is the full venv bootstrap.
	const venvDir = await ensurePythonVenv()
	worker = spawn(venvPythonPath(venvDir), [join('worker', 'worker.py')], {
		cwd: process.cwd(),
	}) as ChildProcessWithoutNullStreams
	// A killed worker (one ask() timing out) must not wedge the suite: reject on exit.
	worker.on('exit', () => {
		worker = null
	})
	const lines = createInterface({ input: worker.stdout })
	lines.on('line', (line) => {
		const text = line.trim()
		if (!text) return
		const pending = replyQueue.shift()
		pending?.resolve(JSON.parse(text) as AtomReply)
	})
}, 600_000)

afterAll(async () => {
	if (!worker) return
	const proc = worker
	worker = null
	proc.stdin.write(JSON.stringify({ cmd: 'stop' }) + '\n')
	await new Promise((resolve) => {
		const timer = setTimeout(resolve, 2_000)
		proc.on('exit', () => {
			clearTimeout(timer)
			resolve(null)
		})
	})
	proc.kill('SIGKILL')
})

describe('worker atom: table ops match runTable (full csv, not the sample)', () => {
	const cases: { name: string; job: Partial<TableJob> & { op: string } }[] = [
		{ name: 'select', job: { op: 'select', columns: 'city,price' } },
		{ name: 'drop', job: { op: 'drop', columns: 'price' } },
		{ name: 'rename', job: { op: 'rename', column: 'qty', name: 'amount' } },
		{ name: 'filter =', job: { op: 'filter', column: 'city', as: '=', with: 'Paris' } },
		{ name: 'filter > (numeric)', job: { op: 'filter', column: 'qty', as: '>', with: '1' } },
		{ name: 'filter contains', job: { op: 'filter', column: 'product', as: 'contains', with: 'pe' } },
		{ name: 'filter empty', job: { op: 'filter', column: 'b', as: 'empty' } },
		{ name: 'filter notempty', job: { op: 'filter', column: 'b', as: 'notempty' } },
		{ name: 'regexp', job: { op: 'regexp', column: 'product', pattern: '^p' } },
		{ name: 'sort asc', job: { op: 'sort', columns: 'price,qty' } },
		{ name: 'sort desc', job: { op: 'sort', columns: 'city', as: 'desc' } },
		{ name: 'dedupe', job: { op: 'dedupe', columns: 'city' } },
		{ name: 'dedupe all columns', job: { op: 'dedupe', columns: '' } },
		{ name: 'head', job: { op: 'head', with: '2' } },
		{ name: 'head negative (tail)', job: { op: 'head', with: '-1' } },
		{ name: 'skip_first', job: { op: 'skip_first', with: '2' } },
		{ name: 'groupby', job: { op: 'groupby', column: 'city', columns: '*:count, qty:sum, price:avg' } },
		{ name: 'groupby alias', job: { op: 'groupby', column: 'city', columns: 'qty:sum:amount, price:min:p' } },
		{ name: 'pivot', job: { op: 'pivot', column: 'city', columns: 'product', name: 'qty', as: 'sum', with: '0' } },
		{ name: 'pivot totals', job: { op: 'pivot', column: 'city', columns: 'product', name: 'qty', as: 'sum', with: '0', totals: true } },
		{ name: 'unpivot', job: { op: 'unpivot', columns: 'city', columns2: 'qty,price' } },
	]

	for (const { name, job } of cases) {
		it(`kind table + op ${name} equals runTable`, async () => {
			const sourceCsv = job.column === 'b' ? SPARSE_CSV : CSV
			const reply = await ask({ cmd: 'atom', kind: 'table', csv: sourceCsv, fullrun: true, maxRows: 10_000, params: { ...job } })
			expect(reply.ok, reply.error).toBe(true)
			const expected = runTable(sourceCsv, { ...job, text: sourceCsv } as unknown as TableJob)
			expect(tableOf(reply.csv ?? ''), name).toEqual(tableOf(expected))
			expect(reply.rowCount).toBe(tableOf(expected).rows.length)
		})
	}
})

describe('worker atom: dispatch, unsupported, and the read step', () => {
	it('a bare kind (the op as the dispatch key) runs the same op', async () => {
		const reply = await ask({ cmd: 'atom', kind: 'select', csv: CSV, fullrun: true, params: { columns: 'city,qty' } })
		expect(reply.ok).toBe(true)
		expect(tableOf(reply.csv ?? '')).toEqual(tableOf(runTable(CSV, { op: 'select', columns: 'city,qty', text: CSV } as unknown as TableJob)))
	})

	it('an op outside the whitelist answers the structured unsupported error', async () => {
		const reply = await ask({ cmd: 'atom', kind: 'table', csv: CSV, params: { op: 'fill' } })
		expect(reply.ok).toBe(false)
		expect(reply.error).toBe('unsupported in full run: table op fill')
	})

	it('an unknown kind answers the structured unsupported error', async () => {
		const reply = await ask({ cmd: 'atom', kind: 'time_machine', csv: CSV, params: {} })
		expect(reply.ok).toBe(false)
		expect(reply.error).toBe('unsupported in full run: time_machine')
	})

	it('a card error is structured, not a worker crash (the worker keeps answering)', async () => {
		const bad = await ask({ cmd: 'atom', kind: 'table', csv: CSV, params: { op: 'select', columns: 'nope' } })
		expect(bad.ok).toBe(false)
		expect(bad.error).toContain('no column named nope')
		const good = await ask({ cmd: 'atom', kind: 'table', csv: CSV, params: { op: 'head', with: '1' } })
		expect(good.ok).toBe(true)
	})

	it('kind read answers the table summary over the full csv', async () => {
		const reply = await ask({ cmd: 'atom', kind: 'read', csv: CSV, fullrun: true, maxRows: 10_000 })
		expect(reply.ok).toBe(true)
		expect(reply.rowCount).toBe(5)
		expect(reply.columns).toEqual(['city', 'product', 'qty', 'price'])
		expect(tableOf(reply.csv ?? '')).toEqual(tableOf(CSV))
	})

	it('fullrun replies carry the worker peak RSS; non-fullrun replies do not', async () => {
		const full = await ask({ cmd: 'atom', kind: 'read', csv: CSV, fullrun: true, maxRows: 10_000 })
		expect(typeof full.maxrssKb).toBe('number')
		expect(full.maxrssKb as number).toBeGreaterThan(0)
		const plain = await ask({ cmd: 'atom', kind: 'read', csv: CSV, maxRows: 10_000 })
		expect(plain.maxrssKb).toBeUndefined()
	})
})

describe('worker atom: chart kinds match prepareChartAtomic over the FULL table', () => {
	function chartOf(reply: AtomReply) {
		const chart = reply as { labels?: string[]; series?: { name: string; values: (number | null)[] }[]; capped?: boolean; droppedCount?: number; rowCount?: number }
		return { labels: chart.labels, series: chart.series, capped: chart.capped, droppedCount: chart.droppedCount, rowCount: chart.rowCount }
	}

	it('chart_bar sums per category', async () => {
		const reply = await ask({ cmd: 'atom', kind: 'chart_bar', csv: CSV, fullrun: true, maxRows: 10_000, params: { x: 'city', y: 'qty', agg: 'sum' } })
		expect(reply.ok, reply.error).toBe(true)
		const data = prepareChartAtomic(tableOf(CSV), { kind: 'bar', x: 'city', y: ['qty'], agg: 'sum' })
		expect(chartOf(reply)).toEqual({ labels: data.labels, series: data.series, capped: data.capped, droppedCount: undefined, rowCount: data.rowCount })
	})

	it('chart_pie folds the tail into "(other)"', async () => {
		// 15 categories: the pie keeps 12 and folds 3 into "(other)".
		const rows = Array.from({ length: 15 }, (_, i) => `cat${i},${i + 1}`)
		const pieCsv = `cat,v\n${rows.join('\n')}`
		const reply = await ask({ cmd: 'atom', kind: 'chart_pie', csv: pieCsv, fullrun: true, maxRows: 10_000, params: { x: 'cat', y: 'v', agg: 'sum' } })
		expect(reply.ok, reply.error).toBe(true)
		const data = prepareChartAtomic(tableOf(pieCsv), { kind: 'pie', x: 'cat', y: ['v'], agg: 'sum' })
		expect(chartOf(reply).labels).toEqual(data.labels)
		expect(chartOf(reply).labels?.length).toBe(12)
		expect(chartOf(reply).labels?.at(-1)).toBe('(other)')
		expect(chartOf(reply).series).toEqual(data.series)
		expect(chartOf(reply).capped).toBe(true)
	})

	it('chart_line raw passthrough keeps row order; an empty cell is a gap (null), never 0', async () => {
		const lineCsv = 'd,v\n3,1\n1,\n2,3\n'
		const reply = await ask({ cmd: 'atom', kind: 'chart_line', csv: lineCsv, fullrun: true, maxRows: 10_000, params: { x: 'd', y: 'v', agg: 'none' } })
		expect(reply.ok, reply.error).toBe(true)
		const data = prepareChartAtomic(tableOf(lineCsv), { kind: 'line', x: 'd', y: ['v'], agg: 'none' })
		expect(chartOf(reply).labels).toEqual(['3', '1', '2'])
		expect(chartOf(reply).series?.[0].values).toEqual(data.series[0].values)
		expect(chartOf(reply).series?.[0].values[1]).toBeNull()
	})

	it('chart_line bins beyond the 1000-point cap (per-bucket mean)', async () => {
		const rows = Array.from({ length: 1200 }, (_, i) => `${i},${i % 7}`)
		const bigCsv = `i,v\n${rows.join('\n')}`
		const reply = await ask({ cmd: 'atom', kind: 'chart_line', csv: bigCsv, fullrun: true, maxRows: 10_000, params: { x: 'i', y: 'v', agg: 'none' } })
		expect(reply.ok, reply.error).toBe(true)
		const data = prepareChartAtomic(tableOf(bigCsv), { kind: 'line', x: 'i', y: ['v'], agg: 'none' })
		// ceil(1200 / 1000) = 2 rows per bucket → 600 equal-width buckets.
		expect(chartOf(reply).labels?.length).toBe(600)
		expect(chartOf(reply).capped).toBe(true)
		expect(chartOf(reply).series?.[0].values).toEqual(data.series[0].values)
	})
})
