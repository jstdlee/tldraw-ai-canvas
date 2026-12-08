/**
 * M5 (atomic-pipeline): the Full run contract — the server-side whole-graph
 * executor (`POST /api/pipeline/fullrun`). The browser sends the graph as
 * plain { nodes, edges } (the *.pipeline.json shape works as-is: the route
 * ignores format/version and reads nodes' full card props), the server walks
 * it in topological order and answers with a PER-NODE SUMMARY: schema + row
 * count + a ≤10k preview window + the chart's aggregated data. The full table
 * text travels only inside the server (worker stdin / in-process strings) —
 * the browser never receives a big frame.
 *
 * Pure here: validation, topological order, and the summary text the cards
 * display. The executor itself lives in server/fullRun.ts.
 */

export const FULLRUN_SAMPLE_ROWS = 10_000

export interface FullRunGraphNode {
	/** Stable shape id. */
	id: string
	type: string
	/** The card's full node object (the executor dispatches on type + its fields). */
	props: Record<string, unknown>
}

export interface FullRunGraphEdge {
	from: string
	fromPort: string
	to: string
	toPort: string
}

export interface FullRunRequest {
	nodes: FullRunGraphNode[]
	edges: FullRunGraphEdge[]
}

/** What a node's summary carries. `rows` is the preview window (≤ 10k), never the
 * full table; `chart` is the aggregated draw data (small by construction). */
export interface FullRunNodeSummary {
	kind: 'table' | 'chart' | 'text' | 'value' | 'none'
	columns?: string[]
	rowCount?: number
	rows?: Record<string, unknown>[]
	chart?: unknown
	value?: string | number | boolean | null
	/** Full-run memory of the worker process, in KB (ru_maxrss; reported by python runs). */
	maxrssKb?: number
}

export interface FullRunNodeResult {
	id: string
	status: 'ok' | 'error' | 'skipped' | 'unsupported'
	error?: string
	/** Per-node wall time. */
	ms: number
	summary: FullRunNodeSummary
	/** True when the executor served this node from the content cache (identical
	 * inputs + settings elsewhere in the same run, or earlier in it). */
	cached?: boolean
}

export interface FullRunReply {
	ok: boolean
	error?: string
	nodes: FullRunNodeResult[]
	totalMs: number
	cacheHits: number
}

/** Validate the request shape: unique node ids, edges point at known nodes. */
export function validateFullRunRequest(data: unknown): { ok: boolean; problems: string[]; request: FullRunRequest | null } {
	const problems: string[] = []
	if (!data || typeof data !== 'object') return { ok: false, problems: ['request must be an object'], request: null }
	const raw = data as { nodes?: unknown; edges?: unknown }
	if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) {
		return { ok: false, problems: ['nodes must be a non-empty array'], request: null }
	}
	if (!Array.isArray(raw.edges)) return { ok: false, problems: ['edges must be an array'], request: null }
	const nodes: FullRunGraphNode[] = []
	const ids = new Set<string>()
	raw.nodes.forEach((node, index) => {
		const n = node as Partial<FullRunGraphNode>
		if (!n || typeof n.id !== 'string' || !n.id) {
			problems.push(`node #${index} has no id`)
			return
		}
		if (ids.has(n.id)) problems.push(`duplicate node id ${n.id}`)
		ids.add(n.id)
		if (typeof n.type !== 'string' || !n.type) problems.push(`node ${n.id} has no type`)
		if (!n.props || typeof n.props !== 'object') problems.push(`node ${n.id} has no props object`)
		nodes.push({ id: n.id, type: String(n.type), props: (n.props ?? {}) as Record<string, unknown> })
	})
	const edges: FullRunGraphEdge[] = []
	raw.edges.forEach((edge, index) => {
		const e = edge as Partial<FullRunGraphEdge>
		if (!e || typeof e.from !== 'string' || typeof e.to !== 'string') {
			problems.push(`edge #${index} has no from/to`)
			return
		}
		if (!ids.has(e.from)) problems.push(`edge from unknown node ${e.from}`)
		if (!ids.has(e.to)) problems.push(`edge to unknown node ${e.to}`)
		edges.push({
			from: e.from,
			to: e.to,
			fromPort: String(e.fromPort ?? 'output'),
			toPort: String(e.toPort ?? 'input'),
		})
	})
	return { ok: problems.length === 0, problems, request: problems.length === 0 ? { nodes, edges } : null }
}

/** Kahn's topological order over the whole graph (the executor runs the nodes in
 * this order; an unsortable remainder means a cycle). */
export function topoOrder(nodes: FullRunGraphNode[], edges: FullRunGraphEdge[]): { order: string[]; cyclic: string[] } {
	const indegree = new Map<string, number>()
	const outMap = new Map<string, string[]>()
	for (const node of nodes) {
		indegree.set(node.id, 0)
		outMap.set(node.id, [])
	}
	for (const edge of edges) {
		if (!indegree.has(edge.to) || !outMap.has(edge.from)) continue
		outMap.get(edge.from)!.push(edge.to)
		indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1)
	}
	const ready = nodes.filter((node) => (indegree.get(node.id) ?? 0) === 0).map((node) => node.id)
	const order: string[] = []
	while (ready.length) {
		const id = ready.shift()!
		order.push(id)
		for (const next of outMap.get(id) ?? []) {
			const left = (indegree.get(next) ?? 1) - 1
			indegree.set(next, left)
			if (left === 0) ready.push(next)
		}
	}
	const cyclic = nodes.map((node) => node.id).filter((id) => !order.includes(id))
	return { order, cyclic }
}

/** The one-line summary a card's run badge shows after a full run. */
export function summaryText(summary: FullRunNodeSummary): string | undefined {
	switch (summary.kind) {
		case 'table': {
			const rows = summary.rowCount ?? summary.rows?.length ?? 0
			const cols = summary.columns?.length ?? 0
			const full = summary.rows && summary.rows.length < rows ? ` (full run, sample ${summary.rows.length.toLocaleString()})` : ' (full run)'
			return `${rows.toLocaleString()} rows × ${cols} col${cols === 1 ? '' : 's'}${full}`
		}
		case 'chart':
			return `${summary.rowCount?.toLocaleString() ?? '?'} rows → ${summary.columns?.length ?? '?'} cols, chart summary (full run)`
		case 'value':
			return `full run: ${String(summary.value ?? '')}`
		case 'text':
			return 'full run'
		default:
			return 'full run'
	}
}
