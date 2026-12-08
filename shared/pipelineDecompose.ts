/**
 * M3b (atomic-pipeline): the whole decomposition contract between the "build the
 * whole graph from one sentence" entry and the server's decompose channel
 * (`/api/pipeline/decompose`, server/pipelineDecompose.ts). Everything here is
 * pure — no tldraw, no node, no fetch — so the validation rules, the DAG layout
 * and the atom→card mapping are unit-testable without an editor (the client's
 * editor side lives in client/pipeline/decompose.ts).
 *
 * The node kinds are the M2 frozen atomic catalog (docs/refactor/atomic-catalog.md):
 * a decomposed graph may only use these builtin atoms plus `code` cards. The
 * library (promoted code forms) can grow this list later — M4's promotion is the
 * catalog's only growth channel — so the validator takes the whitelist as an
 * argument (default: the frozen ten).
 */

/** The M2 frozen builtin atoms, in catalog order (code is the default form, #10). */
export const PIPELINE_ATOMS = [
	'read_csv',
	'read_file',
	'select',
	'filter',
	'sort',
	'groupby',
	'pivot',
	'merge',
	'write',
	'code',
] as const

export type PipelineAtom = (typeof PIPELINE_ATOMS)[number]

/** Atoms that read from the world and therefore take no input wire. */
export const SOURCE_ATOMS: readonly PipelineAtom[] = ['read_csv', 'read_file']

/** The languages a decomposed code card may run (same set as a hand-made Code card). */
export const DECOMPOSE_CODE_LANGS = ['py', 'js', 'ts'] as const
export type DecomposeCodeLang = (typeof DECOMPOSE_CODE_LANGS)[number]

export interface DecomposeNodeDraft {
	/** The model's own reference id, e.g. "n1" — edges point at these. */
	ref: string
	kind: PipelineAtom
	/** Short human label for the card (a few words). */
	label?: string
	/** The node's own subtask, one sentence — a code card's request text and repair prompt. */
	task?: string
	/** Builtin atom parameters (DataPipe fields, merge mode, save file name, …). */
	params?: Record<string, string | number | boolean>
	// --- code card only ---
	lang?: string
	code?: string
	/** Declared input column constraints, "name:type, …". */
	inputSchema?: string | null
	/** Declared output schema, "name:type, …" — REQUIRED on every code card. */
	outputSchema?: string | null
	/** The model's fixture proposal (CSV text) for cards with nothing wired upstream. */
	fixture?: string | null
}

export interface DecomposeEdgeDraft {
	from: string
	to: string
}

export interface DecomposeGraphDraft {
	nodes: DecomposeNodeDraft[]
	edges: DecomposeEdgeDraft[]
}

// --- The channel's request/reply (the client's API layer reads these) --------

export interface DecomposeRequest {
	task: string
}

export interface DecomposeResult {
	ok: true
	graph: DecomposeGraphDraft
	/** Token usage accumulated across the (1–2) decompose calls. */
	usage: { promptTokens: number; completionTokens: number; totalTokens: number; calls: number }
	ms: number
}

export interface DecomposeFailure {
	ok: false
	error: string
	/** Which stage failed: the gateway call, JSON parsing, or a rule-breaking draft. */
	phase: 'llm' | 'parse' | 'validate' | 'request'
}

export type DecomposeReply = DecomposeResult | DecomposeFailure

/** A graph draft the model produced that broke a decomposition rule. */
export class DecomposeValidationError extends Error {
	constructor(readonly problems: string[]) {
		super(problems.join('; '))
		this.name = 'DecomposeValidationError'
	}
}

const MAX_NODES = 12
const MAX_EDGES = 24

function asScalar(value: unknown): string | number | boolean | null {
	if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
	return null
}

/** Normalize a language the way the codegen parser does; unstated → inferred from the code. */
export function normalizeDecomposeLang(value: unknown, code: string): DecomposeCodeLang {
	if (typeof value === 'string') {
		const v = value.trim().toLowerCase()
		if (v === 'python') return 'py'
		if ((DECOMPOSE_CODE_LANGS as readonly string[]).includes(v)) return v as DecomposeCodeLang
	}
	if (/\bdef\s+\w+\s*\(/.test(code) && !/:\s*(string|number|boolean)\b/.test(code)) return 'py'
	return 'ts'
}

/**
 * Validate the model's graph draft against the decomposition rules. Throws a
 * `DecomposeValidationError` carrying EVERY problem found (one retry can then
 * feed the whole list back to the model), or returns the normalized draft.
 */
export function validateDecomposeGraph(
	value: unknown,
	whitelist: readonly string[] = PIPELINE_ATOMS
): DecomposeGraphDraft {
	const problems: string[] = []
	const obj = (value ?? {}) as Record<string, unknown>
	const rawNodes = Array.isArray(obj.nodes) ? obj.nodes : null
	const rawEdges = Array.isArray(obj.edges) ? obj.edges : []
	if (!rawNodes || !rawNodes.length) {
		throw new DecomposeValidationError(['the reply JSON has no "nodes" array (or it is empty)'])
	}
	if (rawNodes.length > MAX_NODES) problems.push(`too many nodes (${rawNodes.length}, max ${MAX_NODES})`)

	const nodes: DecomposeNodeDraft[] = []
	const refs = new Set<string>()
	rawNodes.forEach((raw, index) => {
		const n = (raw ?? {}) as Record<string, unknown>
		const ref = typeof n.ref === 'string' ? n.ref.trim() : ''
		if (!ref) {
			problems.push(`node #${index + 1} has no "ref"`)
			return
		}
		if (refs.has(ref)) {
			problems.push(`duplicate node ref "${ref}"`)
			return
		}
		refs.add(ref)
		const kind = typeof n.kind === 'string' ? n.kind.trim() : ''
		if (!whitelist.includes(kind)) {
			problems.push(`node "${ref}": kind "${kind}" is not in the atomic whitelist (${whitelist.join(', ')})`)
			return
		}
		const node: DecomposeNodeDraft = {
			ref,
			kind: kind as PipelineAtom,
			label: typeof n.label === 'string' && n.label.trim() ? n.label.trim() : undefined,
			task: typeof n.task === 'string' && n.task.trim() ? n.task.trim() : undefined,
		}
		if (n.params != null) {
			if (typeof n.params !== 'object' || Array.isArray(n.params)) {
				problems.push(`node "${ref}": "params" must be an object`)
			} else {
				const params: Record<string, string | number | boolean> = {}
				for (const [key, val] of Object.entries(n.params as Record<string, unknown>)) {
					const scalar = asScalar(val)
					if (scalar === null) problems.push(`node "${ref}": param "${key}" must be a string/number/boolean`)
					else params[key] = scalar
				}
				node.params = params
			}
		}
		if (kind === 'code') {
			const code = typeof n.code === 'string' ? n.code : ''
			if (!code.trim()) problems.push(`code node "${ref}": "code" is required`)
			else node.code = code
			const schema = typeof n.outputSchema === 'string' ? n.outputSchema.trim() : ''
			if (!schema) problems.push(`code node "${ref}": "outputSchema" is required (every code card declares what it produces)`)
			else node.outputSchema = schema
			node.lang = normalizeDecomposeLang(n.lang, code)
			node.inputSchema = typeof n.inputSchema === 'string' && n.inputSchema.trim() ? n.inputSchema.trim() : null
			node.fixture = typeof n.fixture === 'string' && n.fixture.trim() ? n.fixture.trim() : null
		}
		nodes.push(node)
	})

	const edges: DecomposeEdgeDraft[] = []
	const seenEdges = new Set<string>()
	for (const raw of rawEdges.slice(0, MAX_EDGES + 1)) {
		const e = (raw ?? {}) as Record<string, unknown>
		const from = typeof e.from === 'string' ? e.from.trim() : ''
		const to = typeof e.to === 'string' ? e.to.trim() : ''
		if (!from || !to) {
			problems.push(`edge ${JSON.stringify(e)} needs "from" and "to" refs`)
			continue
		}
		if (!refs.has(from) || !refs.has(to)) {
			problems.push(`edge ${from} → ${to} points at a node that does not exist`)
			continue
		}
		if (from === to) {
			problems.push(`edge ${from} → ${to} is a self-loop`)
			continue
		}
		const key = `${from}→${to}`
		if (seenEdges.has(key)) continue
		seenEdges.add(key)
		const target = nodes.find((n) => n.ref === to)
		if (target && SOURCE_ATOMS.includes(target.kind)) {
			problems.push(`edge ${from} → ${to}: a "${target.kind}" card reads its own data and takes no input wire`)
			continue
		}
		edges.push({ from, to })
	}
	if (rawEdges.length > MAX_EDGES) problems.push(`too many edges (${rawEdges.length}, max ${MAX_EDGES})`)

	if (problems.length) throw new DecomposeValidationError(problems)

	// The graph must be a DAG (execution runs in topological order).
	if (!topoOrder(nodes, edges)) {
		const cycle = findCycle(nodes, edges)
		throw new DecomposeValidationError([`the graph has a cycle: ${cycle ?? 'yes'} — edges must flow one way`])
	}
	return { nodes, edges }
}

/** Kahn topological order, or null when the graph has a cycle. */
export function topoOrder(
	nodes: DecomposeNodeDraft[],
	edges: DecomposeEdgeDraft[]
): DecomposeNodeDraft[] | null {
	const indegree = new Map<string, number>()
	const out = new Map<string, string[]>()
	for (const n of nodes) {
		indegree.set(n.ref, 0)
		out.set(n.ref, [])
	}
	for (const e of edges) {
		out.get(e.from)?.push(e.to)
		indegree.set(e.to, (indegree.get(e.to) ?? 0) + 1)
	}
	const queue = nodes.filter((n) => (indegree.get(n.ref) ?? 0) === 0).map((n) => n.ref)
	const order: DecomposeNodeDraft[] = []
	while (queue.length) {
		const ref = queue.shift()!
		const node = nodes.find((n) => n.ref === ref)
		if (node) order.push(node)
		for (const next of out.get(ref) ?? []) {
			const left = (indegree.get(next) ?? 0) - 1
			indegree.set(next, left)
			if (left === 0) queue.push(next)
		}
	}
	return order.length === nodes.length ? order : null
}

function findCycle(nodes: DecomposeNodeDraft[], edges: DecomposeEdgeDraft[]): string | null {
	// With the count checks done, a DFS from any unvisited node finds a back edge.
	const adjacency = new Map<string, string[]>(nodes.map((n) => [n.ref, []]))
	for (const e of edges) adjacency.get(e.from)?.push(e.to)
	const state = new Map<string, 'visiting' | 'done'>()
	const stack: string[] = []
	const visit = (ref: string): string | null => {
		if (state.get(ref) === 'done') return null
		if (state.get(ref) === 'visiting') {
			const at = stack.indexOf(ref)
			return [...stack.slice(at), ref].join(' → ')
		}
		state.set(ref, 'visiting')
		stack.push(ref)
		for (const next of adjacency.get(ref) ?? []) {
			const found = visit(next)
			if (found) return found
		}
		stack.pop()
		state.set(ref, 'done')
		return null
	}
	for (const n of nodes) {
		const found = visit(n.ref)
		if (found) return found
	}
	return null
}

// ---------------------------------------------------------------------------
// Layout: topological layers, left to right, below the canvas's existing content
// ---------------------------------------------------------------------------

export interface LayoutBox {
	x: number
	y: number
	w: number
	h: number
}

/** Approximate card footprint used for layout (cards resize themselves on render). */
export const DECOMPOSE_NODE_W = 440
export const DECOMPOSE_NODE_H = 360
const GAP_X = 120
const GAP_Y = 80

/**
 * Longest-path layer per node (sources at layer 0), for a left-to-right DAG layout.
 */
export function decomposeLayers(nodes: DecomposeNodeDraft[], edges: DecomposeEdgeDraft[]): Map<string, number> {
	const layer = new Map<string, number>(nodes.map((n) => [n.ref, 0]))
	const incoming = new Map<string, string[]>(nodes.map((n) => [n.ref, []]))
	for (const e of edges) incoming.get(e.to)?.push(e.from)
	// Relax in topological order (the graph is validated acyclic before this runs).
	const order = topoOrder(nodes, edges) ?? nodes
	for (const n of order) {
		for (const prev of incoming.get(n.ref) ?? []) {
			layer.set(n.ref, Math.max(layer.get(n.ref) ?? 0, (layer.get(prev) ?? 0) + 1))
		}
	}
	return layer
}

/** Union of the given boxes (null when there are none). */
export function unionBox(boxes: LayoutBox[]): LayoutBox | null {
	if (!boxes.length) return null
	let minX = Infinity
	let minY = Infinity
	let maxX = -Infinity
	let maxY = -Infinity
	for (const b of boxes) {
		minX = Math.min(minX, b.x)
		minY = Math.min(minY, b.y)
		maxX = Math.max(maxX, b.x + b.w)
		maxY = Math.max(maxY, b.y + b.h)
	}
	return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

function intersects(a: LayoutBox, b: LayoutBox): boolean {
	return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/**
 * Where the new graph goes: strictly below (and starting at the left of) the
 * existing content, so a placed card can never overlap something already on the
 * canvas. With an empty canvas it starts at the origin.
 */
export function freeOrigin(existing: LayoutBox[]): { x: number; y: number } {
	const union = unionBox(existing)
	if (!union) return { x: 0, y: 0 }
	return { x: union.x, y: union.y + union.h + 200 }
}

/**
 * The planned page positions of every node: layered left→right, stacked within a
 * layer, with the whole block placed at `origin` and — belt and braces — shifted
 * further down while any planned box still overlaps existing content.
 */
export function planDecomposeLayout(
	nodes: DecomposeNodeDraft[],
	edges: DecomposeEdgeDraft[],
	existing: LayoutBox[],
	origin: { x: number; y: number }
): Map<string, { x: number; y: number }> {
	const layers = decomposeLayers(nodes, edges)
	const byLayer = new Map<number, string[]>()
	for (const n of nodes) {
		const l = layers.get(n.ref) ?? 0
		const list = byLayer.get(l) ?? []
		list.push(n.ref)
		byLayer.set(l, list)
	}
	const place = (o: { x: number; y: number }): Map<string, { x: number; y: number }> => {
		const positions = new Map<string, { x: number; y: number }>()
		for (const [layer, refs] of [...byLayer.entries()].sort((a, b) => a[0] - b[0])) {
			refs.forEach((ref, i) => {
				positions.set(ref, {
					x: o.x + layer * (DECOMPOSE_NODE_W + GAP_X),
					y: o.y + i * (DECOMPOSE_NODE_H + GAP_Y),
				})
			})
		}
		return positions
	}
	let originY = origin.y
	let positions = place({ x: origin.x, y: originY })
	// Overlap guard: shift the whole block down past whatever it still touches.
	for (;;) {
		const clash = [...positions.values()].some((p) =>
			existing.some((box) => intersects({ x: p.x, y: p.y, w: DECOMPOSE_NODE_W, h: DECOMPOSE_NODE_H }, box))
		)
		if (!clash) break
		originY += DECOMPOSE_NODE_H + GAP_Y
		positions = place({ x: origin.x, y: originY })
	}
	return positions
}

// ---------------------------------------------------------------------------
// Atom → canvas card mapping (pure; the client creates the shapes from this)
// ---------------------------------------------------------------------------

export interface AtomPlacement {
	/** The canvas node type to create. */
	nodeType: string
	/** Field overrides merged onto the type's default card. */
	props: Record<string, unknown>
}

/** The input port id an incoming edge lands on (per target kind, by edge index). */
export function targetPortFor(kind: PipelineAtom, index: number): string {
	switch (kind) {
		case 'code':
		case 'merge':
			return `in${index + 1}`
		case 'select':
		case 'filter':
		case 'sort':
		case 'groupby':
		case 'pivot': // these land as DataPipe cards
			return index === 0 ? 'data' : 'extra'
		case 'write':
			return 'input'
		default:
			return 'input'
	}
}

/** The output port every atom emits from (all of them have a single "output"). */
export function sourcePortFor(_kind: PipelineAtom): string {
	return 'output'
}

function tableParams(props: Record<string, unknown>, params: Record<string, string | number | boolean>, text?: string) {
	props.op = String(params.op ?? props.op)
	for (const key of ['columns', 'column', 'as', 'expr', 'sep', 'pattern', 'with', 'name', 'columns2'] as const) {
		if (params[key] !== undefined) props[key] = String(params[key])
	}
	if (params.totals !== undefined) props.totals = Boolean(params.totals)
	// A source card's inline text IS its data (DataPipe reads its own Table text when
	// the data port is unwired).
	if (text !== undefined) props.text = text
	return props
}

/**
 * Map one validated decompose node onto the canvas card it becomes. `csvHeaders`
 * (for a read_csv with inline text) fills the source card's column list so the
 * no-op read step keeps every column.
 */
export function atomPlacement(
	node: DecomposeNodeDraft,
	opts: { csvHeaders?: string[] } = {}
): AtomPlacement {
	const params = node.params ?? {}
	switch (node.kind) {
		case 'read_csv': {
			const props: Record<string, unknown> = { source: 'inline', op: 'select', columns: '' }
			const text = typeof params.text === 'string' ? params.text : ''
			// A no-op read keeps every column of its own table text.
			props.columns = String(params.columns ?? (opts.csvHeaders?.length ? opts.csvHeaders.join(',') : ''))
			tableParams(props, params, text || undefined)
			return { nodeType: 'table', props }
		}
		case 'read_file':
			// "Read from" reads its declared path as text (the declared-directory read).
			return { nodeType: 'file_in', props: { path: String(params.path ?? ''), action: 'text' } }
		case 'select':
		case 'filter':
		case 'sort':
		case 'groupby':
		case 'pivot': {
			const props: Record<string, unknown> = { op: node.kind, columns: '', column: '', as: '', expr: '', sep: ' ', pattern: '', with: '', name: '', columns2: '', totals: false }
			tableParams(props, params)
			return { nodeType: 'table', props }
		}
		case 'merge':
			return { nodeType: 'merge', props: { mode: String(params.mode ?? 'first') } }
		case 'write':
			return typeof params.fileName === 'string' && params.fileName.trim()
				? { nodeType: 'save', props: { fileName: String(params.fileName) } }
				: { nodeType: 'output', props: { kind: 'auto' } }
		case 'code':
			// The card's own defaults + the generated contract; inputCount is set by the
			// client from the edge count (the ports must exist before the wires land).
			return {
				nodeType: 'code',
				props: {
					lang: node.lang ?? 'py',
					code: node.code ?? '',
					outputSchema: node.outputSchema ?? null,
					inputSchema: node.inputSchema ?? null,
					fixture: node.fixture ?? null,
					request: node.task ?? '',
				},
			}
	}
}
