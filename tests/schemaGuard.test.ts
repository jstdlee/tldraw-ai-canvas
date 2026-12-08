import { describe, expect, it } from 'vitest'
import { checkWireSchema, inferTableSchema, parseSchemaText } from '../shared/frameSchema'

/**
 * The wire guard's editor-facing half (`wireSchemaViolation`) only gathers the two sides —
 * the source's last-run frame schema and the target's declared input schema — and hands
 * them to the pure decision tested here. The drag integration itself (a real wire drop
 * being refused) is covered by the e2e spec tests/e2e/atomic-pipeline-m2.spec.ts.
 */
describe('wire schema guard decision (source frame vs declared input schema)', () => {
	const TABLE = 'product,qty,price\nmug,3,8.5\nlamp,1,42.0\n'

	it('refuses a wire whose source frame lacks a declared column, with the reason', () => {
		const source = inferTableSchema(TABLE)! // product, qty, price — no "total"
		const declared = parseSchemaText('total:number')!
		const result = checkWireSchema(source, declared)
		expect(result.ok).toBe(false)
		expect(result.reason).toBe('schema mismatch: missing column "total"')
	})

	it('refuses a wire whose source frame has the column at the wrong type', () => {
		const source = inferTableSchema('qty\nthree\n')!
		const declared = parseSchemaText('qty:number')!
		const result = checkWireSchema(source, declared)
		expect(result.ok).toBe(false)
		expect(result.reason).toBe('schema mismatch: column "qty" is text, not number')
	})

	it('allows a wire whose source frame satisfies the declaration', () => {
		const source = inferTableSchema(TABLE)! // product:text, qty:number, price:number
		const declared = parseSchemaText('product:text, qty:number')!
		expect(checkWireSchema(source, declared)).toEqual({ ok: true })
	})

	it('declares no violation when either side carries no schema information', () => {
		const declared = parseSchemaText('qty:number')!
		// No frame on the source yet (never ran): the guard has nothing to check against.
		expect(checkWireSchema(null, declared).ok).toBe(true)
		// No declaration on the target (the common port): the guard does not apply.
		expect(checkWireSchema(inferTableSchema(TABLE)!, null).ok).toBe(true)
		// A plain-text source is not a table: no frame schema, no violation.
		expect(checkWireSchema(inferTableSchema('not a table'), declared).ok).toBe(true)
	})

	it('collects every offending column into one reason', () => {
		const source = inferTableSchema('qty,price\n3,8.5\n')!
		const declared = parseSchemaText('qty:number, total:number, note:boolean')!
		const result = checkWireSchema(source, declared)
		expect(result.reason).toBe('schema mismatch: missing column "total", missing column "note"')
	})
})
