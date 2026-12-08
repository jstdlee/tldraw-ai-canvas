/**
 * M2 (atomic-pipeline): the frame-schema contract shared by the Code card's three-state
 * lifecycle, the fixture mini-test and the wire schema guard. A "frame schema" is the
 * column list of a table-valued output — column names and the inferred type of each
 * column (`number` when every non-empty cell parses as one, `boolean` when every
 * non-empty cell is true/false, otherwise `text`) — exactly what the last successful
 * run put on the wire.
 *
 * Pure: no tldraw, no network; the only reader is `parseTableText` (shared/tableText.ts),
 * the same parser every card uses on a wire value. Tested in tests/frameSchema.test.ts.
 */
import { parseTableText, toCsv } from './tableText'

/** The column types a frame schema can name. */
export type ColumnType = 'number' | 'text' | 'boolean'

export interface ColumnSchema {
	name: string
	type: ColumnType
}

/** One column-level difference between a declared schema and an actual frame. */
export interface SchemaMismatch {
	/** `missing`: declared but absent from the actual frame; `extra`: in the frame but not declared; `type`: present on both with different types. */
	kind: 'missing' | 'extra' | 'type'
	column: string
	/** For `type` mismatches: what was declared. */
	expected?: ColumnType
	/** For `type` mismatches: what the frame actually has. */
	actual?: ColumnType
}

// ---------------------------------------------------------------------------
// Inference
// ---------------------------------------------------------------------------

function parseBool(value: string): boolean | null {
	const v = value.trim().toLowerCase()
	if (v === 'true' || v === 'false') return v === 'true'
	return null
}

/**
 * Infer a frame schema from one table's columns + rows. A table with a header but no data
 * rows infers every column as `text` (nothing to disprove it). Cell values may be strings
 * (table text rows) or anything a worker produced (numbers, nulls).
 */
export function inferSchema(columns: string[], rows: unknown[][]): ColumnSchema[] {
	return columns.map((name, i) => {
		const cells = rows.map((row) => (row[i] == null ? null : row[i]))
		const present = cells.filter((cell) => cell != null && String(cell).trim() !== '')
		let type: ColumnType = 'text'
		if (present.length) {
			const allBool = present.every((cell) => parseBool(String(cell)) !== null)
			const allNumber = present.every((cell) => /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(String(cell).trim()))
			if (allBool) type = 'boolean'
			else if (allNumber) type = 'number'
		}
		return { name, type }
	})
}

/**
 * The frame schema of a table-text value on the wire (the last successful run's output).
 * Returns null when the value is not readable as a table (null, plain text, broken JSON) —
 * no information means no constraint violated, never a hard error.
 */
export function inferTableSchema(text: string | null | undefined): ColumnSchema[] | null {
	if (text == null || !text.trim()) return null
	try {
		const table = parseTableText(text)
		return inferSchema(table.headers, table.rows)
	} catch {
		return null
	}
}

// ---------------------------------------------------------------------------
// Declared schema text: "qty:number, total:number" on the card, parsed both ways
// ---------------------------------------------------------------------------

const COLUMN_TYPE_NAMES: readonly ColumnType[] = ['number', 'text', 'boolean']

/** Parse the card's declared schema text ("name:type, name:type"). Returns null when blank. */
export function parseSchemaText(text: string | null | undefined): ColumnSchema[] | null {
	const trimmed = (text ?? '').trim()
	if (!trimmed) return null
	const columns: ColumnSchema[] = []
	for (const part of trimmed.split(',')) {
		const entry = part.trim()
		if (!entry) continue
		const at = entry.lastIndexOf(':')
		const name = (at < 0 ? entry : entry.slice(0, at)).trim()
		const typeName = (at < 0 ? '' : entry.slice(at + 1)).trim().toLowerCase()
		if (!name) continue
		const type = (COLUMN_TYPE_NAMES as readonly string[]).includes(typeName) ? (typeName as ColumnType) : 'text'
		columns.push({ name, type })
	}
	return columns.length ? columns : null
}

/** The declared schema text for a card field, from a parsed schema. */
export function formatSchemaText(schema: ColumnSchema[]): string {
	return schema.map((col) => `${col.name}:${col.type}`).join(', ')
}

/** A stable one-line key of a schema ("a:number,b:text"), used for staleness compares. */
export function schemaKey(schema: ColumnSchema[] | null): string | null {
	if (!schema) return null
	return schema.map((col) => `${col.name}:${col.type}`).join(',')
}

// ---------------------------------------------------------------------------
// Comparisons
// ---------------------------------------------------------------------------

/** Compare a declared (expected) schema against an actual frame, column by column. */
export function compareSchemas(expected: ColumnSchema[], actual: ColumnSchema[]): SchemaMismatch[] {
	const mismatches: SchemaMismatch[] = []
	const actualByName = new Map(actual.map((col) => [col.name, col]))
	for (const col of expected) {
		const found = actualByName.get(col.name)
		if (!found) mismatches.push({ kind: 'missing', column: col.name })
		else if (found.type !== col.type)
			mismatches.push({ kind: 'type', column: col.name, expected: col.type, actual: found.type })
	}
	const expectedNames = new Set(expected.map((col) => col.name))
	for (const col of actual) {
		if (!expectedNames.has(col.name)) mismatches.push({ kind: 'extra', column: col.name })
	}
	return mismatches
}

/** Human lines for a structured mismatch list (shown on the card as-is). */
export function formatMismatches(mismatches: SchemaMismatch[]): string[] {
	return mismatches.map((m) => {
		if (m.kind === 'missing') return `missing column: ${m.column}`
		if (m.kind === 'extra') return `extra column: ${m.column}`
		return `type mismatch: ${m.column} (declared ${m.expected}, got ${m.actual})`
	})
}

/**
 * The wire guard's decision (pure): can a source frame schema flow into a target that
 * declares `declared`? Both sides null (no info) → allowed. A declared constraint the
 * source does not satisfy is rejected with a reason that names the offending columns.
 */
export function checkWireSchema(
	source: ColumnSchema[] | null,
	declared: ColumnSchema[] | null
): { ok: boolean; reason?: string } {
	if (!declared) return { ok: true }
	if (!source) return { ok: true } // no frame on the source yet: nothing to check against
	const reasons: string[] = []
	const sourceByName = new Map(source.map((col) => [col.name, col]))
	for (const col of declared) {
		const found = sourceByName.get(col.name)
		if (!found) reasons.push(`missing column "${col.name}"`)
		else if (found.type !== col.type) reasons.push(`column "${col.name}" is ${found.type}, not ${col.type}`)
	}
	if (reasons.length) return { ok: false, reason: `schema mismatch: ${reasons.join(', ')}` }
	return { ok: true }
}

/**
 * A staleness key over a code card's input values (M2): the schema key of every value
 * that reads as a table, keyed by port id so the same key can be recomputed at run time
 * (ExecutionGraph) and stored at verify time (CodeNode.execute). Null inputs are skipped;
 * a card whose inputs carry no tables at all yields null (nothing to go stale on).
 */
export function schemaKeyOfInputValues(values: Record<string, unknown>): string | null {
	const parts: string[] = []
	for (const key of Object.keys(values).sort()) {
		const schema = inferTableSchema(
			values[key] == null ? null : typeof values[key] === 'string' ? (values[key] as string) : String(values[key])
		)
		const keyPart = schemaKey(schema)
		if (keyPart) parts.push(`${key}=${keyPart}`)
	}
	return parts.length ? parts.join(';') : null
}

/** Re-export for callers that build fixture samples from a frame. */
export { toCsv }
