/**
 * M5 (atomic-pipeline): the server-side whole-graph executor. The browser posts
 * the graph as { nodes, edges } (the *.pipeline.json shape); this module walks it
 * in topological order and runs every node it honestly can:
 *
 *   - table (DataPipe) nodes: the declared source IS the read step (own text or a
 *     data/ file), then the op — one worker `atom` call (`worker/worker.py`'s
 *     pandas dispatch over the catalog whitelist; anything else answers
 *     "unsupported in full run");
 *   - code cards: the existing venv/moejs paths (`pythonWorker.run` with the
 *     fullrun flag / the execd sidecar) — the FULL table text travels only in
 *     process (worker stdin / sidecar JSON), never back to the browser;
 *   - chart atoms: the worker computes the aggregated draw data over the FULL
 *     table (the same shape the card's own preview builds over ≤10k rows);
 *   - merge / output / save: cheap local logic;
 *   - everything else: status "unsupported" with `unsupported in full run: <type>`.
 *
 * Every node answers a SUMMARY (schema + row count + a ≤10k sample + the chart
 * data) — the big frames stay inside the server. Identical computations inside
 * one run are served once from a content-addressed cache (same kind + settings +
 * same input hashes ⇒ same result), so a graph with shared subgraphs doesn't pay
 * twice. An error skips only its own downstream (status "skipped"); the run
 * continues and reports per node.
 */
import { createHash } from 'node:crypto'
import type {
	FullRunGraphEdge,
	FullRunGraphNode,
	FullRunNodeResult,
	FullRunReply,
	FullRunNodeSummary,
} from '../shared/fullRun'
import { FULLRUN_SAMPLE_ROWS, topoOrder } from '../shared/fullRun'
import { codeInputNames, codeOutputNames, clampCodeCount } from '../shared/codePorts'
import { jsModule, execJs, execPython } from './exec'
import { pythonWorker, execd } from './execProcesses'
import { saveContent } from './http'
import { ConfigError } from './config'
import { resolveDataPath } from './dataFiles'

/** The table-node op dispatch keys the worker knows (its ATOM_OPS via kind 'table'). */
const TABLE_NODE_TYPES = new Set(['table'])

interface RunValue {
	/** The node's primary output as table text (or any string), for downstream wires. */
	text: string | null
	summary: FullRunNodeSummary
}

const STOP: RunValue = { text: null, summary: { kind: 'none' } }

function hashOf(value: unknown): string {
	return createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex').slice(0, 32)
}

function rowObjects(columns: string[], rows: Record<string, unknown>[] | undefined): Record<string, unknown>[] {
	if (!rows) return []
	return rows
}

function clampNodeTimeout(node: Record<string, unknown>): number {
	const sec = typeof node.timeoutSec === 'number' ? node.timeoutSec : 120
	return Math.max(1, Math.min(120, sec)) * 1000
}

export interface FullRunOptions {
	signal?: AbortSignal
}

/** Execute one graph. Never throws for a node failure — the per-node statuses ARE
 * the report. Throws only for a structurally broken graph (which the route turns
 * into a 400). */
export async function fullRun(
	nodes: FullRunGraphNode[],
	edges: FullRunGraphEdge[],
	options: FullRunOptions = {}
): Promise<FullRunReply> {
	const started = Date.now()
	const { order, cyclic } = topoOrder(nodes, edges)
	if (cyclic.length) {
		throw new ConfigError(`the graph has a cycle: ${cyclic.slice(0, 3).join(' → ')}${cyclic.length > 3 ? ' …' : ''}`)
	}
	const byId = new Map(nodes.map((node) => [node.id, node]))
	// Inputs per node: one RunValue per incoming wire, in edge order per port.
	const wireList = new Map<string, { portId: string; from: string; fromPort: string }[]>()
	for (const edge of edges) {
		const list = wireList.get(edge.to) ?? []
		list.push({ portId: edge.toPort, from: edge.from, fromPort: edge.fromPort })
		wireList.set(edge.to, list)
	}

	const results = new Map<string, FullRunNodeResult>()
	const values = new Map<string, RunValue>()
	const memo = new Map<string, RunValue>()
	let cacheHits = 0

	const memoKeyFor = (node: FullRunGraphNode, inputs: (RunValue | null)[]) => {
		const settings = Object.entries(node.props)
			.filter(([key]) => !['error', 'lastOutputs', 'logs', 'lastInfo', 'lastOutput', 'lastText', 'lastPath', 'lastPreview', 'chartData', 'imageUrl', 'aiRun', 'fixtureResult', 'carryOn', 'lastUsage'].includes(key))
			.map(([key, value]) => `${key}=${typeof value === 'string' ? hashOf(value) : JSON.stringify(value) ?? ''}`)
			.sort()
			.join('|')
		const inputHashes = inputs.map((v) => (v ? hashOf(v.text ?? '') : 'null')).join(',')
		return `${node.type}|${settings}|${inputHashes}`
	}

	for (const id of order) {
		const node = byId.get(id)!
		const wires = wireList.get(id) ?? []
		const inputs: (RunValue | null)[] = wires.map((wire) => values.get(wire.from) ?? null)
		// An upstream that failed / was unsupported / skipped does not deliver: skip this
		// node too (honest, visible — never a silent zero).
		const badUpstream = wires.map((wire) => results.get(wire.from)).find((result) => result && result.status !== 'ok')
		if (badUpstream) {
			results.set(id, {
				id,
				status: 'skipped',
				error: `upstream ${badUpstream.id} did not deliver${badUpstream.error ? `: ${badUpstream.error}` : ''}`,
				ms: 0,
				summary: { kind: 'none' },
			})
			values.set(id, STOP)
			continue
		}

		const key = memoKeyFor(node, inputs)
		const hit = memo.get(key)
		if (hit) {
			cacheHits++
			values.set(id, hit)
			results.set(id, { id, status: 'ok', ms: 0, summary: hit.summary, cached: true })
			continue
		}

		const nodeStart = Date.now()
		try {
			const value = await executeNode(node, inputs, options)
			const ms = Date.now() - nodeStart
			results.set(id, { id, status: 'ok', ms, summary: value.summary })
			values.set(id, value)
			memo.set(key, value)
		} catch (error) {
			const ms = Date.now() - nodeStart
			const message = error instanceof Error ? error.message : String(error)
			const unsupported = message.startsWith('unsupported in full run')
			results.set(id, {
				id,
				status: unsupported ? 'unsupported' : 'error',
				error: message,
				ms,
				summary: { kind: 'none' },
			})
			values.set(id, STOP)
		}
	}

	return {
		ok: true,
		nodes: order.map((id) => results.get(id)!).filter(Boolean),
		totalMs: Date.now() - started,
		cacheHits,
	}
}

/** One node's execution. Throws for failure (the executor catches and reports). */
async function executeNode(node: FullRunGraphNode, inputs: (RunValue | null)[], options: FullRunOptions): Promise<RunValue> {
	const props = node.props as Record<string, unknown>
	switch (node.type) {
		case 'table':
			return runTableNode(node, props, options)
		case 'code':
			return runCodeNode(node, props, inputs, options)
		case 'chart_line':
		case 'chart_bar':
		case 'chart_pie':
			return runChartAtomicNode(node, props, inputs, options)
		case 'merge':
			return runMergeNode(props, inputs)
		case 'output':
			return passthrough(inputs)
		case 'save':
			return runSaveNode(props, inputs)
		default:
			throw new Error(`unsupported in full run: ${node.type}`)
	}
}

function requireInputText(inputs: (RunValue | null)[], who: string): string {
	const first = inputs.find((value) => value && value.text != null && value.text.trim() !== '')
	if (!first?.text) throw new Error(`${who}: no wired table`)
	return first.text
}

// --- table (DataPipe): declared source + one op, in one worker call ----------

function tableParams(props: Record<string, unknown>): Record<string, unknown> {
	return {
		op: props.op,
		columns: props.columns ?? '',
		column: props.column ?? '',
		as: props.as ?? '',
		with: props.with ?? '',
		name: props.name ?? '',
		sep: props.sep ?? '',
		pattern: props.pattern ?? '',
		totals: props.totals,
		columns2: props.columns2 ?? '',
	}
}

async function runTableNode(node: FullRunGraphNode, props: Record<string, unknown>, options: FullRunOptions): Promise<RunValue> {
	const source = (props.source as string) ?? 'inline'
	const request: Record<string, unknown> = {
		cmd: 'atom',
		kind: 'table',
		params: tableParams(props),
		fullrun: true,
		maxRows: FULLRUN_SAMPLE_ROWS,
	}
	if (source === 'data') {
		const dataFile = (props.dataFile as string) ?? ''
		if (!dataFile.trim()) throw new Error('read_csv: choose a file in data/')
		// The same fixed-directory guard the preview uses — a declared file inside
		// data/ and nothing else (the worker would otherwise read any relative path).
		request.data = resolveDataPath(dataFile)
	} else {
		const text = (props.text as string) ?? ''
		if (!text.trim()) throw new Error('No table: paste one, wire one in, or point the card at a data/ file')
		request.csv = text
	}
	const reply = (await pythonWorker.run(request as never, clampNodeTimeout(props))) as AtomReply
	if (!reply.ok) throw new Error(reply.error || 'the run failed')
	const summary = tableSummary(reply)
	return { text: reply.csv ?? null, summary }
}

/** The atom reply's shape (worker/worker.py's handle_atom); looser than
 * PythonWorkerReply because the atom cmd answers its own fields. */
interface AtomReply {
	ok: boolean
	error?: string
	kind?: string
	value?: unknown
	columns?: string[]
	rows?: Record<string, unknown>[]
	rowCount?: number
	csv?: string | null
	/** A chart atom's own draw data, top-level on the reply. */
	xCol?: string
	yCols?: string[]
	labels?: string[]
	series?: { name: string; values: (number | null)[] }[]
	capped?: boolean
	droppedCount?: number
	maxrssKb?: number
}

function tableSummary(reply: AtomReply): FullRunNodeSummary {
	return {
		kind: 'table',
		columns: reply.columns ?? [],
		rowCount: reply.rowCount ?? 0,
		rows: rowObjects(reply.columns ?? [], reply.rows),
		...(reply.maxrssKb ? { maxrssKb: reply.maxrssKb } : {}),
	}
}

// --- code cards: the existing venv / moejs paths, full text in-process -------

async function runCodeNode(node: FullRunGraphNode, props: Record<string, unknown>, inputs: (RunValue | null)[], options: FullRunOptions): Promise<RunValue> {
	const lang = (props.lang as string) ?? 'ts'
	const code = (props.code as string) ?? ''
	if (!code.trim()) throw new Error('The card has no code')
	const inCount = clampCodeCount(typeof props.inputCount === 'number' ? props.inputCount : 2)
	const outCount = clampCodeCount(typeof props.outputCount === 'number' ? props.outputCount : 1)
	const inNames = codeInputNames(inCount, props.inputNames as never)
	const outNames = codeOutputNames(outCount, props.outputNames as never)
	const args: Record<string, string | null> = {}
	for (let i = 0; i < inCount; i++) {
		const value = inputs[i]?.text ?? null
		args[inNames[i]] = value
	}
	const timeoutMs = clampNodeTimeout(props)
	if (lang === 'py') {
		const csv = Object.values(args).find((value) => value != null && value.trim() !== '')
		const reply = (await execPython({ code, csv, inputs: args, outNames, fullrun: true, maxRows: FULLRUN_SAMPLE_ROWS, timeoutMs } as never)) as AtomReply
		if (!reply.ok) throw new Error(reply.error || 'Python error')
		if (reply.kind === 'table') {
			return { text: reply.csv ?? null, summary: { ...tableSummary(reply), value: undefined } }
		}
		if (reply.kind === 'outputs') {
			const outputs = (reply as { outputs?: Record<string, string | null> }).outputs ?? {}
			const first = outNames.map((name) => outputs[name]).find((value) => value != null && String(value).trim() !== '')
			return { text: first ?? null, summary: { kind: 'value', value: first ?? null, maxrssKb: reply.maxrssKb } }
		}
		return { text: reply.value == null ? null : String(reply.value), summary: { kind: 'value', value: typeof reply.value === 'object' ? null : (reply.value as string | number | boolean | null) ?? null, maxrssKb: reply.maxrssKb } }
	}
	// js/ts: the sidecar takes the named inputs; a string result IS the output text.
	const reply = await execJs({ code, lang: lang === 'ts' ? 'ts' : 'js', input: args, timeoutMs })
	if (!reply.ok) throw new Error(reply.error || 'The run failed')
	const result = reply.result
	const text = result == null ? null : typeof result === 'string' ? result : JSON.stringify(result)
	return { text, summary: { kind: 'value', value: text } }
}

// --- chart atoms: aggregated draw data over the FULL table -------------------

async function runChartAtomicNode(node: FullRunGraphNode, props: Record<string, unknown>, inputs: (RunValue | null)[], options: FullRunOptions): Promise<RunValue> {
	const csv = requireInputText(inputs, 'chart')
	const reply = (await pythonWorker.run(
		{
			cmd: 'atom',
			kind: node.type,
			csv,
			params: { x: props.x ?? '', y: props.y ?? '', agg: props.agg ?? 'sum' },
			fullrun: true,
			maxRows: FULLRUN_SAMPLE_ROWS,
		} as never,
		clampNodeTimeout(props)
	)) as AtomReply
	if (!reply.ok) throw new Error(reply.error || 'the chart failed')
	// The worker answers the draw data top-level (the same shape
	// shared/chartAtomic.ts's prepare builds in the browser).
	const chart = {
		kind: reply.kind ?? node.type.slice(6),
		xCol: reply.xCol ?? '',
		yCols: reply.yCols ?? [],
		rowCount: reply.rowCount ?? 0,
		labels: reply.labels ?? [],
		series: reply.series ?? [],
		capped: reply.capped ?? false,
		...(reply.droppedCount != null ? { droppedCount: reply.droppedCount } : {}),
	}
	const summary: FullRunNodeSummary = {
		kind: 'chart',
		columns: reply.columns ?? [],
		rowCount: reply.rowCount ?? 0,
		rows: rowObjects(reply.columns ?? [], reply.rows),
		chart,
		...(reply.maxrssKb ? { maxrssKb: reply.maxrssKb } : {}),
	}
	// The chart's downstream output is its (small) draw-data JSON — never a big frame.
	return { text: JSON.stringify(chart), summary }
}

// --- merge / output / save: cheap local logic --------------------------------

function runMergeNode(props: Record<string, unknown>, inputs: (RunValue | null)[]): RunValue {
	const values = inputs.map((value) => value?.text ?? null).filter((text): text is string => text != null && text.trim() !== '')
	if (!values.length) throw new Error('Merge: every wired branch was empty')
	const mode = (props.mode as string) ?? 'first'
	if (mode === 'first') return { text: values[0], summary: { kind: 'text', value: values[0].slice(0, 200) } }
	if (mode === 'json') {
		const text = JSON.stringify(values)
		return { text, summary: { kind: 'value', value: text.slice(0, 200) } }
	}
	const text = values.join(String(props.separator ?? '\n'))
	return { text, summary: { kind: 'text', value: `${values.length} branches joined` } }
}

function passthrough(inputs: (RunValue | null)[]): RunValue {
	const first = inputs.find((value) => value && value.text != null)
	if (!first?.text) throw new Error('Output: nothing wired in')
	return first
}

async function runSaveNode(props: Record<string, unknown>, inputs: (RunValue | null)[]): Promise<RunValue> {
	const content = inputs.find((value) => value && value.text != null)?.text
	if (!content) throw new Error('Save: nothing wired in')
	const result = await saveContent(content, (props.fileName as string) || undefined, { mode: (props.mode as 'new' | 'overwrite' | 'append') ?? 'new' })
	return { text: result.path, summary: { kind: 'value', value: result.path } }
}
