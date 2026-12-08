/**
 * M3b (atomic-pipeline): the client half of "build the whole graph from one
 * sentence" (PLAN AI scene 3). The server's decompose channel returns a
 * VALIDATED graph draft (shared/pipelineDecompose.ts owns the rules and the pure
 * layout/mapping); this module places it on the canvas:
 *
 *   1. plan the layout (layered DAG, below the existing content — a placed card
 *      never overlaps something already there), then place cards topologically
 *      so every upstream lands before its wires;
 *   2. wire the edges (the same connection-shape + bindings the app itself uses);
 *   3. per code card, run M3a's fixture flow: run the card's upstream once for a
 *      REAL sample, then seed the server's codegen channel with the drafted code
 *      (`seedCode`) so the fixture probe + ≤3 repair rounds verify it exactly the
 *      way a hand-made card's Generate does.
 *
 * Nothing here blocks the canvas: placement is quick, each code card's verify
 * flow runs on its own async; the card shows its live phase (`aiRun`) while it
 * works. The built-in atoms are the frozen M2 catalog — the mapping lives in
 * shared/pipelineDecompose.ts's `atomPlacement`.
 */
import { createBindingId, createShapeId, Editor, TLShapeId } from 'tldraw'
import type {
	DecomposeGraphDraft,
	DecomposeNodeDraft,
} from '../../shared/pipelineDecompose'
import {
	atomPlacement,
	freeOrigin,
	planDecomposeLayout,
	targetPortFor,
	topoOrder,
	type LayoutBox,
} from '../../shared/pipelineDecompose'
import { apiPipelineCodegen, apiPipelineDecompose } from './api/pipelineApi'
import { CODE_DEFAULT_TIMEOUT_SEC } from '../../shared/codeRun'
import { CODEGEN_MAX_REPAIR_ROUNDS, type PipelineCodegenLang } from '../../shared/pipelineCodegen'
import { panIntoView } from '../view/viewCamera'
import { fixtureSampleForNode, upstreamKeyForNode } from './schemaGuard'
import { getNodeDefinition, type NodeType } from './nodes/nodeTypes'
import type { NodeShape } from './nodes/NodeShapeUtil'
import { parseTableText } from '../../shared/tableText'
import { startExecution } from './execution/executionState'

/** Read a node shape's node object fresh (the shape may have been edited meanwhile). */
function readNodeShape(editor: Editor, id: TLShapeId): NodeShape | null {
	const shape = editor.getShape(id)
	return shape && editor.isShapeOfType<NodeShape>(shape, 'node') ? shape : null
}

/** Update a node's node-object reading it FRESH first (the M3a snapshot lesson). */
function patchNode(editor: Editor, id: TLShapeId, patch: (node: Record<string, unknown>) => Record<string, unknown>, outOfDate = true) {
	const shape = readNodeShape(editor, id)
	if (!shape) return
	editor.updateShape({
		id,
		type: 'node',
		props: { node: patch(shape.props.node as unknown as Record<string, unknown>) as NodeShape['props']['node'], isOutOfDate: outOfDate },
	})
}

/** The bounds of every shape already on the page, in page space. */
function existingBoxes(editor: Editor): LayoutBox[] {
	const boxes: LayoutBox[] = []
	for (const shape of editor.getCurrentPageShapes()) {
		const bounds = editor.getShapePageBounds(shape.id)
		if (bounds) boxes.push({ x: bounds.x, y: bounds.y, w: bounds.width, h: bounds.height })
	}
	return boxes
}

/** One connection wire, exactly the way the app (and the M3 e2e helper) wire. */
function wireNodes(editor: Editor, fromId: TLShapeId, fromPort: string, toId: TLShapeId, toPort: string) {
	const connectionId = createShapeId()
	editor.createShape({ id: connectionId, type: 'connection', props: { start: { x: 0, y: 0 }, end: { x: 80, y: 0 } } })
	editor.createBinding({ id: createBindingId(), type: 'connection', fromId: connectionId, toId: fromId, props: { portId: fromPort, terminal: 'start', order: 0 } })
	editor.createBinding({ id: createBindingId(), type: 'connection', fromId: connectionId, toId: toId, props: { portId: toPort, terminal: 'end', order: 1 } })
}

/** How many wires land on each node (sets a code card's inputCount before wiring). */
function incomingCounts(graph: DecomposeGraphDraft): Map<string, number> {
	const counts = new Map<string, number>(graph.nodes.map((n) => [n.ref, 0]))
	for (const e of graph.edges) counts.set(e.to, (counts.get(e.to) ?? 0) + 1)
	return counts
}

/**
 * Create one node shape from its type's own default plus the atom's overrides —
 * a partial props object never fails the shape validator on a field the draft
 * doesn't care about. Returns the new shape id.
 */
function createDraftNode(editor: Editor, node: DecomposeNodeDraft, incoming: number, x: number, y: number): TLShapeId {
	const placement = atomPlacement(node, {
		csvHeaders: node.kind === 'read_csv' && typeof node.params?.text === 'string' ? csvHeadersOf(node.params.text) : undefined,
	})
	const base = getNodeDefinition(editor, placement.nodeType as NodeType['type']).getDefault()
	const overrides: Record<string, unknown> = { ...placement.props }
	if (placement.nodeType === 'code') {
		// The ports must exist before the wires land: one input per incoming edge.
		overrides.inputCount = Math.max(1, incoming)
		overrides.outputCount = 1
		overrides.timeoutSec = CODE_DEFAULT_TIMEOUT_SEC
	}
	const id = createShapeId()
	editor.createShape({
		id,
		type: 'node',
		x,
		y,
		props: { node: { ...base, ...overrides, type: placement.nodeType } as NodeShape['props']['node'], fontSize: 16 },
	})
	return id
}

/** The header row of an inline CSV draft (for a read_csv card's column list). */
function csvHeadersOf(text: string): string[] {
	try {
		return parseTableText(text).headers
	} catch {
		return []
	}
}

export interface DecomposePlaced {
	/** Every placed card id, in topological order. */
	placed: TLShapeId[]
	/** The placed code cards (each one self-verifies after landing). */
	codeIds: TLShapeId[]
}

/**
 * Decompose + place. Throws only for a pre-flight failure (empty task / the
 * server's structured error); everything after the draft is validated lands on
 * the canvas one way or another.
 */
export async function decomposeAndPlace(
	editor: Editor,
	task: string,
	opts: { signal?: AbortSignal; onPhase?: (phase: string) => void } = {}
): Promise<{ placed: DecomposePlaced; task: string }> {
	if (!task.trim()) throw new Error('Describe what the whole graph should do')
	opts.onPhase?.('Decomposing…')
	const reply = await apiPipelineDecompose({ task: task.trim() }, opts.signal)
	if (!reply.ok) {
		throw new Error(`AI decomposition failed (${reply.phase}): ${reply.error}`)
	}
	const placed = placeDecomposeGraph(editor, reply.graph)
	opts.onPhase?.('')
	return { placed, task: task.trim() }
}

/**
 * Place a validated graph draft: layout → cards (topological order) → wires →
 * per-code-card verify flows (async, independent, canvas never blocked).
 */
export function placeDecomposeGraph(editor: Editor, graph: DecomposeGraphDraft): DecomposePlaced {
	const order = topoOrder(graph.nodes, graph.edges) ?? graph.nodes
	const incoming = incomingCounts(graph)
	const boxes = existingBoxes(editor)
	const positions = planDecomposeLayout(graph.nodes, graph.edges, boxes, freeOrigin(boxes))

	editor.markHistoryStoppingPoint('ai decompose')
	const ids = new Map<string, TLShapeId>()
	editor.run(() => {
		for (const node of order) {
			const pos = positions.get(node.ref) ?? { x: 0, y: 0 }
			ids.set(node.ref, createDraftNode(editor, node, incoming.get(node.ref) ?? 0, pos.x, pos.y))
		}
		// Wire after every card exists: a merge/code card grows its ports by its wires.
		graph.edges.forEach((edge, i) => {
			const fromId = ids.get(edge.from)
			const toId = ids.get(edge.to)
			if (!fromId || !toId) return
			const target = graph.nodes.find((n) => n.ref === edge.to)
			if (!target) return
			const index = graph.edges.filter((e, j) => e.to === edge.to && j < i).length
			wireNodes(editor, fromId, 'output', toId, targetPortFor(target.kind, index))
		})
	})
	const placed = order.map((n) => ids.get(n.ref)!).filter(Boolean)
	const codeIds = order.filter((n) => n.kind === 'code').map((n) => ids.get(n.ref)!)
	if (placed.length) {
		editor.select(...placed)
		panIntoView(editor, placed)
	}
	// Each code card verifies itself on its own — the canvas is never blocked.
	for (let i = 0; i < order.length; i++) {
		if (order[i].kind !== 'code') continue
		void verifyCodeCard(editor, ids.get(order[i].ref)!, order[i], graph, ids)
	}
	return { placed, codeIds }
}

/**
 * One decomposed code card's fixture flow (M3a's, seeded): make sure its wired
 * upstream has run (a real sample beats the model's fixture — the M3a lesson),
 * then hand the drafted code to the server's codegen channel as a seeded draft
 * and land the verdict the same way the card's Generate button does.
 */
async function verifyCodeCard(
	editor: Editor,
	id: TLShapeId,
	node: DecomposeNodeDraft,
	graph: DecomposeGraphDraft,
	ids: Map<string, TLShapeId>
) {
	patchNode(editor, id, (n) => ({ ...n, aiRun: JSON.stringify({ phase: 'verifying' }), error: null }))
	const task = node.task?.trim() || 'the decomposed subtask on this card'
	try {
		// The upstream sample: run the wired source once if it never has (its port
		// frame is what the fixture tests against — the model's fixture only fills in).
		const upstreamIds = graph.edges.filter((e) => e.to === node.ref).map((e) => ids.get(e.from)!).filter(Boolean)
		const sourceId = upstreamIds[0]
		let sample: string | null = null
		if (sourceId) {
			await ensureRan(editor, sourceId)
			sample = fixtureSampleForNode(editor, id, 8)
		}
		if (!sample && node.fixture?.trim()) sample = node.fixture.trim()

		const inCount = Math.max(1, graph.edges.filter((e) => e.to === node.ref).length)
		const reply = await apiPipelineCodegen({
			task,
			lang: (node.lang as PipelineCodegenLang) ?? 'py',
			inputNames: Array.from({ length: inCount }, (_, i) => `in${i + 1}`),
			outNames: ['output'],
			inputSchema: node.inputSchema ?? null,
			outputSchema: node.outputSchema ?? null,
			inputSample: sample,
			currentCode: node.code ?? null,
			seedCode: node.code ?? null,
			seedFixture: node.fixture ?? null,
			nodeId: id,
		})
		if (!reply.ok) {
			patchNode(editor, id, (n) => ({
				...n,
				aiRun: null,
				error: `AI verification failed (${reply.phase}): ${reply.error}`,
			}))
			return
		}
		// Land the verdict as a fresh contract (exactly a hand edit's effect), then the
		// fixture outcome the server's probe already established — the card's badge
		// machinery (verified / ghost + mismatch box) reads the same fields M2 wrote.
		patchNode(editor, id, (n) => ({
			...n,
			code: reply.code,
			lang: reply.lang,
			outputSchema: reply.outputSchema,
			fixture: reply.fixture ?? n.fixture,
			status: reply.outcome === 'verified' ? 'verified' : 'ghost',
			schemaVersion: Number(n.schemaVersion ?? 1) + 1,
			upstreamKey: reply.outcome === 'verified' ? upstreamKeyForNode(editor, id) : n.upstreamKey,
			fixtureResult:
				reply.outcome === 'verified'
					? JSON.stringify({ ok: true })
					: reply.outcome === 'exhausted'
						? JSON.stringify({ ok: false, mismatches: reply.mismatches ?? [], error: reply.error })
						: n.fixtureResult,
			aiRun: null,
			error:
				reply.outcome === 'exhausted'
					? `AI could not pass the fixture within ${CODEGEN_MAX_REPAIR_ROUNDS} repair rounds — the last mismatch is on the card; fix it by hand`
					: null,
		}))
	} catch (e) {
		patchNode(editor, id, (n) => ({ ...n, aiRun: null, error: (e as Error).message }))
	}
}

/**
 * Make sure a card's port carries a frame: run it (with its own stale upstreams)
 * when it has never run. Best effort — a source that fails just leaves the code
 * card on its model fixture. Concurrent calls for the same card share one run
 * (a second startExecution would STOP the first).
 */
const pendingRuns = new Map<string, Promise<void>>()

function ensureRan(editor: Editor, sourceId: TLShapeId, timeoutMs = 60_000): Promise<void> {
	const key = sourceId
	const pending = pendingRuns.get(key)
	if (pending) return pending
	const run = (async () => {
		if (outputFrameOf(editor, sourceId)) return
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			await Promise.race([
				startExecution(editor, new Set([sourceId])),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error('the upstream run timed out')), timeoutMs)
				}),
			])
		} catch {
			// A failed upstream run is not fatal here: the card falls back to its fixture.
		} finally {
			clearTimeout(timer)
		}
	})()
	pendingRuns.set(key, run)
	run.finally(() => pendingRuns.delete(key))
	return run
}

/** The text value currently on a card's first output port (null when it never ran). */
function outputFrameOf(editor: Editor, id: TLShapeId): string | null {
	const shape = readNodeShape(editor, id)
	if (!shape) return null
	try {
		const node = shape.props.node as unknown as Record<string, unknown>
		const lastOutput = typeof node.lastOutput === 'string' ? node.lastOutput : null
		const lastOutputs = typeof node.lastOutputs === 'string' ? (JSON.parse(node.lastOutputs) as Record<string, string | null>) : null
		const value = lastOutputs ? Object.values(lastOutputs)[0] ?? null : lastOutput
		return value && value.trim() ? value : null
	} catch {
		return null
	}
}
