/**
 * M4 (atomic-pipeline): the whole-graph export contract, `*.pipeline.json`.
 *
 * One JSON file describes the canvas's data pipeline: every node with its FULL
 * props (a code card keeps code / declared schemas / fixture / schema version —
 * the auditable contract; volatile run results are stripped so two exports of
 * the same graph diff cleanly), every wire, and the flow variables (set-variable
 * cards). Pure serialization rules only — the editor reads live records into
 * this shape in client/pipeline/pipelineExport.ts. The file is meant to be
 * re-readable: `validatePipelineExport` is the roundtrip check (and the unit
 * tests' contract).
 */

export const PIPELINE_EXPORT_FORMAT = 'ompp-pipeline'
export const PIPELINE_EXPORT_VERSION = 1

export interface PipelineExportNode {
	/** The shape id (stable across exports of an unchanged graph — diff-friendly). */
	id: string
	type: string
	x: number
	y: number
	/** The card's own node object (code cards carry code/schema/fixture/version here). */
	props: Record<string, unknown>
}

export interface PipelineExportEdge {
	id: string
	from: string
	fromPort: string
	to: string
	toPort: string
}

export interface PipelineExportVariable {
	/** The variable name (the set-variable card's field). */
	name: string
	value: string | null
}

export interface PipelineExportFile {
	format: typeof PIPELINE_EXPORT_FORMAT
	version: number
	/** ISO time of the export. */
	exportedAt: string
	nodes: PipelineExportNode[]
	edges: PipelineExportEdge[]
	variables: PipelineExportVariable[]
}

/**
 * Run-result fields that must NOT ride along in an export: they change on every
 * run, so keeping them would make two exports of an unchanged graph diff noisily.
 * Everything else (contracts, params, names, live settings) is kept verbatim.
 */
export const PIPELINE_EXPORT_VOLATILE_PROPS = ['lastOutputs', 'logs', 'error', 'aiRun', 'fixtureResult', 'carryOn'] as const

/** One node's exportable props: volatile fields dropped, the rest kept as-is. */
export function exportableNodeProps(nodeProps: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(nodeProps)) {
		if ((PIPELINE_EXPORT_VOLATILE_PROPS as readonly string[]).includes(key)) continue
		out[key] = value
	}
	return out
}

/** A re-readable export answers every contract question: format, ids, edge endpoints. */
export function validatePipelineExport(data: unknown): { ok: boolean; problems: string[] } {
	const problems: string[] = []
	if (!data || typeof data !== 'object') return { ok: false, problems: ['not an object'] }
	const file = data as Partial<PipelineExportFile>
	if (file.format !== PIPELINE_EXPORT_FORMAT) problems.push(`format must be "${PIPELINE_EXPORT_FORMAT}"`)
	if (file.version !== PIPELINE_EXPORT_VERSION) problems.push(`version must be ${PIPELINE_EXPORT_VERSION}`)
	if (!Array.isArray(file.nodes) || !Array.isArray(file.edges) || !Array.isArray(file.variables)) {
		problems.push('nodes, edges and variables must be arrays')
		return { ok: false, problems }
	}
	const ids = new Set<string>()
	for (const node of file.nodes) {
		if (!node || typeof node.id !== 'string' || !node.id) problems.push('a node has no id')
		else if (ids.has(node.id)) problems.push(`duplicate node id ${node.id}`)
		else ids.add(node.id)
		if (!node || typeof node.type !== 'string') problems.push('a node has no type')
		if (!node || !node.props || typeof node.props !== 'object') problems.push('a node has no props object')
	}
	for (const edge of file.edges) {
		if (!edge || typeof edge.from !== 'string' || typeof edge.to !== 'string') {
			problems.push('an edge has no from/to')
			continue
		}
		if (!ids.has(edge.from)) problems.push(`edge from unknown node ${edge.from}`)
		if (!ids.has(edge.to)) problems.push(`edge to unknown node ${edge.to}`)
		if (typeof edge.fromPort !== 'string' || typeof edge.toPort !== 'string') problems.push('an edge has no ports')
	}
	return { ok: problems.length === 0, problems }
}

/** Parse + validate one exported file (the roundtrip half-read). */
export function readPipelineExport(json: string): { file: PipelineExportFile | null; problems: string[] } {
	let data: unknown
	try {
		data = JSON.parse(json)
	} catch (e) {
		return { file: null, problems: [`not JSON: ${(e as Error).message}`] }
	}
	const verdict = validatePipelineExport(data)
	return { file: verdict.ok ? (data as PipelineExportFile) : null, problems: verdict.problems }
}
