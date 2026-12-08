/**
 * M5 (atomic-pipeline): the client half of Full run. Serializes the current page's
 * graph (the same shape the *.pipeline.json export uses), POSTs it to the server's
 * whole-graph executor, and paints the per-node summaries back: every card's run
 * badge goes running → ok/error with the summary line, and chart atoms receive
 * their aggregated draw data (small — the browser never sees a big frame).
 */
import { Editor, TLShapeId } from 'tldraw'
import { exportPipeline } from './pipelineExport'
import { apiPipelineFullRun } from './api/pipelineApi'
import { setNodeRun } from './execution/nodeRunState'
import { summaryText } from '../../shared/fullRun'
import type { FullRunNodeResult } from '../../shared/fullRun'
import { NodeShape } from './nodes/NodeShapeUtil'

export interface FullRunOutcome {
	totalMs: number
	cacheHits: number
	nodes: FullRunNodeResult[]
}

export async function runFullPipeline(editor: Editor): Promise<FullRunOutcome> {
	const graph = exportPipeline(editor)
	const ids = graph.nodes.map((node) => node.id as TLShapeId)
	for (const id of ids) setNodeRun(editor, id, { status: 'running' })
	try {
		const reply = await apiPipelineFullRun({
			nodes: graph.nodes.map((node) => ({ id: node.id, type: node.type, props: node.props })),
			edges: graph.edges.map((edge) => ({ from: edge.from, fromPort: edge.fromPort, to: edge.to, toPort: edge.toPort })),
		})
		const byNode = new Map(reply.nodes.map((result) => [result.id, result]))
		for (const node of graph.nodes) {
			const result = byNode.get(node.id)
			const id = node.id as TLShapeId
			if (!result) {
				setNodeRun(editor, id, { status: 'error', message: 'the run returned no result for this card' })
				continue
			}
			setNodeRun(editor, id, {
				status: result.status === 'ok' ? 'ok' : 'error',
				ms: result.ms,
				message: result.error ?? summaryText(result.summary),
			})
			if (result.status === 'ok' && result.summary.kind === 'chart') applyChartSummary(editor, id, result)
		}
		return { totalMs: reply.totalMs, cacheHits: reply.cacheHits, nodes: reply.nodes }
	} catch (error) {
		const message = (error as Error).message || 'Full run failed'
		for (const id of ids) setNodeRun(editor, id, { status: 'error', message })
		throw error
	}
}

/** A chart atom's full-run summary becomes the card's rendered chartData. */
function applyChartSummary(editor: Editor, id: TLShapeId, result: FullRunNodeResult) {
	const shape = editor.getShape(id)
	if (!shape || !editor.isShapeOfType<NodeShape>(shape, 'node')) return
	const nodeProps = shape.props.node as unknown as Record<string, unknown>
	if (typeof nodeProps.type !== 'string' || !nodeProps.type.startsWith('chart_')) return
	editor.updateShape({
		id,
		type: 'node',
		props: {
			node: {
				...nodeProps,
				chartData: JSON.stringify(result.summary.chart ?? null),
				rowCount: result.summary.rowCount ?? 0,
				error: null,
			} as never,
		},
	})
}
