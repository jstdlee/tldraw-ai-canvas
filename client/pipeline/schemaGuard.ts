/**
 * M2 (atomic-pipeline): the wire schema guard. A node's output frame schema (column
 * names + types, taken from the value its last successful run left on the port) flows
 * to the wire; a Code card may declare an input schema (column constraints, "name:type"
 * text). When a wire is dropped onto the card's first input port, the two are checked —
 * a mismatch refuses the connection with a reason, instead of letting the run fail later
 * with something opaque.
 *
 * Applies to Code cards only (the only node type that declares an input schema in M2);
 * every other port behaves exactly as before. The editor-facing wrapper gathers the two
 * schemas from the store; the decision itself is pure (`checkWireSchema`,
 * shared/frameSchema.ts) and unit-tested without an editor in tests/schemaGuard.test.ts.
 */
import type { Editor, TLShapeId } from 'tldraw'
import {
	checkWireSchema,
	inferTableSchema,
	parseSchemaText,
	schemaKey,
	type ColumnSchema,
} from '../../shared/frameSchema'
import { parseTableText, toCsv } from '../../shared/tableText'
import { codeInputId } from '../../shared/codePorts'
import {
	getNodeOutputPortInfo,
	getNodePortConnections,
	getNodePorts,
} from './nodes/nodePorts'
import type { NodeShape } from './nodes/NodeShapeUtil'

/**
 * The declared input schema a target port is guarded by: a Code card's first input port
 * (in1), whose declared text parses to columns — otherwise null (no constraint).
 */
export function declaredInputSchemaForPort(
	editor: Editor,
	shapeId: TLShapeId,
	portId: string
): string | null {
	const shape = editor.getShape(shapeId)
	if (!shape || !editor.isShapeOfType<NodeShape>(shape, 'node')) return null
	const node = shape.props.node as { type: string; inputSchema?: unknown }
	if (node.type !== 'code') return null
	if (portId !== codeInputId(0)) return null // only the first input slot carries the table contract
	const declared = typeof node.inputSchema === 'string' ? node.inputSchema : null
	if (!declared?.trim()) return null
	return declared
}

/** Whether two guard ends describe the same pair (used to stop tracking a stale rejection). */
export function sameGuardEnd(
	a: { shapeId: TLShapeId; portId: string } | null,
	b: { shapeId: TLShapeId; portId: string } | null
): boolean {
	return !!a && !!b && a.shapeId === b.shapeId && a.portId === b.portId
}

/**
 * The current upstream schema key of a node (M2 staleness): over every wired, non-feedback
 * input port, the schema that port currently promises. For a code source that is its
 * DECLARED output schema — it changes the moment the card's contract is edited or an AI
 * regenerates it (M3), so downstream verified cards turn stale immediately, before
 * anything re-runs. For every other source it is the frame schema of the value its last
 * successful run left on the port.
 *
 * This is the live counterpart of the key CodeNode records at verify time
 * (`runFields` stores `upstreamKeyForNode`), so a mismatch between the two is exactly
 * "the upstream schema changed since the last verified run".
 */
export function upstreamKeyForNode(editor: Editor, shapeId: TLShapeId): string | null {
	const parts: string[] = []
	const connections = getNodePortConnections(editor, shapeId)
		.filter((c) => c && c.terminal === 'end' && !getNodePorts(editor, shapeId)[c.ownPortId]?.feedback)
		.sort((a, b) => a.ownPortId.localeCompare(b.ownPortId, undefined, { numeric: true }))
	for (const connection of connections) {
		const keyPart = schemaKey(sourcePortSchema(editor, connection))
		if (keyPart) parts.push(`${connection.ownPortId}=${keyPart}`)
	}
	return parts.length ? parts.join(';') : null
}

/** The schema one wired input port currently receives from its source. */
function sourcePortSchema(editor: Editor, connection: { connectedShapeId: TLShapeId; connectedPortId: string }): ColumnSchema[] | null {
	const source = editor.getShape(connection.connectedShapeId)
	if (!source || !editor.isShapeOfType<NodeShape>(source, 'node')) return null
	const node = source.props.node as { type: string; outputSchema?: unknown }
	if (node.type === 'code') {
		// A code source's contract is its declared output schema (an edit on the card is
		// immediately visible downstream); fall back to its last-run frame when undeclared.
		const declared = typeof node.outputSchema === 'string' ? parseSchemaText(node.outputSchema) : null
		if (declared) return declared
	}
	const output = getNodeOutputPortInfo(editor, connection.connectedShapeId)[connection.connectedPortId]
	const value = output && !output.multi && typeof output.value === 'string' ? output.value : null
	return inferTableSchema(value)
}

/**
 * A default fixture sample for a code card: the first few rows of the table its wired
 * first input currently carries (its last successful run's frame). Null when nothing
 * readable is wired — the card then asks the user for rows instead of guessing.
 */
export function fixtureSampleForNode(editor: Editor, shapeId: TLShapeId, maxRows = 3): string | null {
	const connection = getNodePortConnections(editor, shapeId).find(
		(c) => c && c.terminal === 'end' && c.ownPortId === codeInputId(0)
	)
	if (!connection) return null
	const output = getNodeOutputPortInfo(editor, connection.connectedShapeId)[connection.connectedPortId]
	const value = output && !output.multi && typeof output.value === 'string' ? output.value : null
	if (!value) return null
	try {
		const table = parseTableText(value)
		return toCsv(table.headers, table.rows.slice(0, maxRows))
	} catch {
		return null
	}
}

/**
 * The reason a wire between `sourceShapeId/sourcePortId` (an output) and
 * `targetShapeId/targetPortId` (an input) violates a declared input schema, or null when
 * the connection is fine (either side carries no schema information, or none applies).
 */
export function wireSchemaViolation(
	editor: Editor,
	sourceShapeId: TLShapeId,
	sourcePortId: string,
	targetShapeId: TLShapeId,
	targetPortId: string
): string | null {
	const declaredText = declaredInputSchemaForPort(editor, targetShapeId, targetPortId)
	if (!declaredText) return null
	const output = getNodeOutputPortInfo(editor, sourceShapeId)[sourcePortId]
	const value = output && !output.multi && typeof output.value === 'string' ? output.value : null
	const source = inferTableSchema(value)
	return checkWireSchema(source, parseSchemaText(declaredText)).reason ?? null
}
