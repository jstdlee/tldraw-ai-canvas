/**
 * M4 (atomic-pipeline): the client half of the whole-graph export. Collects the
 * canvas's live records into the `*.pipeline.json` contract
 * (shared/pipelineExport.ts owns the shape) and hands the file to the browser's
 * download. Pure frontend serialization — no new server route, the shape data is
 * already on the client.
 */
import { Editor } from 'tldraw'
import {
	exportableNodeProps,
	PIPELINE_EXPORT_FORMAT,
	PIPELINE_EXPORT_VERSION,
	type PipelineExportEdge,
	type PipelineExportFile,
	type PipelineExportVariable,
} from '../../shared/pipelineExport'
import { getConnectionBindings } from './connection/ConnectionBindingUtil'
import { NodeShape } from './nodes/NodeShapeUtil'

/** The flow variables on the canvas: the set-variable cards' name/value pairs. The
 * card stores only the name (the value arrives on its wire), so the exported value
 * is the card's last-run output — a point-in-time snapshot, absent when never run. */
function variablesOf(editor: Editor, node: NodeShape): PipelineExportVariable | null {
	const props = node.props.node as unknown as Record<string, unknown>
	if (props.type !== 'set_variable') return null
	const name = typeof props.name === 'string' ? props.name : null
	if (!name) return null
	let value: string | null = null
	if (typeof props.lastOutputs === 'string') {
		try {
			const outs = JSON.parse(props.lastOutputs) as Record<string, string | null>
			value = Object.values(outs)[0] ?? null
		} catch {
			value = null
		}
	}
	return { name, value: value ?? null }
}

/** Serialize the current page's pipeline: nodes, wires, variables. */
export function exportPipeline(editor: Editor, name?: string): PipelineExportFile {
	const nodes: PipelineExportFile['nodes'] = []
	const variables: PipelineExportVariable[] = []
	const nodeIds = new Set<string>()
	for (const shape of editor.getCurrentPageShapes()) {
		if (shape.type !== 'node') continue
		if (!editor.isShapeOfType<NodeShape>(shape, 'node')) continue
		nodeIds.add(shape.id)
		const nodeProps = shape.props.node as unknown as Record<string, unknown>
		nodes.push({
			id: shape.id,
			type: String(nodeProps.type ?? ''),
			x: Math.round(shape.x * 100) / 100,
			y: Math.round(shape.y * 100) / 100,
			props: exportableNodeProps(nodeProps),
		})
		const variable = variablesOf(editor, shape)
		if (variable) variables.push(variable)
	}

	const edges: PipelineExportEdge[] = []
	for (const shape of editor.getCurrentPageShapes()) {
		if (shape.type !== 'connection') continue
		const { start, end } = getConnectionBindings(editor, shape.id)
		if (!start || !end) continue
		if (!nodeIds.has(start.toId) || !nodeIds.has(end.toId)) continue
		edges.push({ id: shape.id, from: start.toId, fromPort: start.props.portId, to: end.toId, toPort: end.props.portId })
	}

	return {
		format: PIPELINE_EXPORT_FORMAT,
		version: PIPELINE_EXPORT_VERSION,
		exportedAt: new Date().toISOString(),
		nodes,
		edges,
		variables,
		...(name ? { name } : {}),
	}
}

/** Trigger a browser download of the export. */
export function downloadPipelineJson(editor: Editor, baseName = 'pipeline'): void {
	const safeName = baseName.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'pipeline'
	const file = exportPipeline(editor, safeName)
	const blob = new Blob([JSON.stringify(file, null, 1) + '\n'], { type: 'application/json' })
	const url = URL.createObjectURL(blob)
	const anchor = document.createElement('a')
	anchor.href = url
	anchor.download = `${safeName}.pipeline.json`
	document.body.appendChild(anchor)
	anchor.click()
	anchor.remove()
	URL.revokeObjectURL(url)
}
