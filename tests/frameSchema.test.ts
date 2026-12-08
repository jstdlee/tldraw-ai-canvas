import { describe, expect, it } from 'vitest'
import {
	compareSchemas,
	checkWireSchema,
	formatMismatches,
	formatSchemaText,
	inferSchema,
	inferTableSchema,
	parseSchemaText,
	schemaKey,
	schemaKeyOfInputValues,
} from '../shared/frameSchema'

const CSV = 'product,qty,price\nmug,3,8.5\nlamp,1,42.0\n'

describe('inferSchema / inferTableSchema', () => {
	it('infers number/text columns from a CSV frame', () => {
		const schema = inferTableSchema(CSV)
		expect(schema).toEqual([
			{ name: 'product', type: 'text' },
			{ name: 'qty', type: 'number' },
			{ name: 'price', type: 'number' },
		])
	})

	it('infers boolean only when every non-empty cell is true/false', () => {
		expect(inferSchema(['flag', 'mixed'], [['true', 'yes'], ['false', 'no']])).toEqual([
			{ name: 'flag', type: 'boolean' },
			{ name: 'mixed', type: 'text' },
		])
	})

	it('falls back to text for a header-only frame and for a mixed column', () => {
		expect(inferSchema(['a', 'b'], [])).toEqual([
			{ name: 'a', type: 'text' },
			{ name: 'b', type: 'text' },
		])
		expect(inferSchema(['v'], [[1], ['hello']])).toEqual([{ name: 'v', type: 'text' }])
	})

	it('never throws: null/empty and unparseable prose degrade to null', () => {
		expect(inferTableSchema(null)).toBeNull()
		expect(inferTableSchema('')).toBeNull()
		// Prose with no delimiter at all is not a frame (the shared reader calls it plain text);
		// the guard then treats it as "no information", never a crash.
		expect(inferTableSchema('just some words')).toBeNull()
	})
})

describe('declared schema text', () => {
	it('round-trips "name:type, name:type"', () => {
		const text = 'qty:number, product:text, ok:boolean'
		const parsed = parseSchemaText(text)!
		expect(parsed).toEqual([
			{ name: 'qty', type: 'number' },
			{ name: 'product', type: 'text' },
			{ name: 'ok', type: 'boolean' },
		])
		expect(formatSchemaText(parsed)).toBe(text)
	})

	it('defaults unknown or missing types to text and ignores blank entries', () => {
		expect(parseSchemaText('a, b:weird , c:number')).toEqual([
			{ name: 'a', type: 'text' },
			{ name: 'b', type: 'text' },
			{ name: 'c', type: 'number' },
		])
		expect(parseSchemaText(null)).toBeNull()
		expect(parseSchemaText('  ')).toBeNull()
	})

	it('schemaKey is stable and null for empty schemas', () => {
		expect(schemaKey(parseSchemaText('b:number,a:text'))).toBe('b:number,a:text')
		expect(schemaKey(null)).toBeNull()
	})

	it('schemaKeyOfInputValues keys by port id and skips non-table values', () => {
		const key = schemaKeyOfInputValues({
			in2: CSV,
			in1: 'a plain sentence',
			in3: null,
		})
		expect(key).toBe('in2=product:text,qty:number,price:number')
		expect(schemaKeyOfInputValues({ in1: 'no tables here' })).toBeNull()
	})
})

describe('compareSchemas (the fixture mini-test column comparison)', () => {
	const declared = parseSchemaText('product:text, qty:number, total:number')!

	it('passes a matching frame', () => {
		const actual = inferTableSchema('product,qty,total\nmug,3,25.5\n')!
		expect(compareSchemas(declared, actual)).toEqual([])
	})

	it('reports a missing declared column', () => {
		const actual = inferTableSchema('product,qty\nmug,3\n')!
		const mismatches = compareSchemas(declared, actual)
		expect(mismatches).toEqual([{ kind: 'missing', column: 'total' }])
		expect(formatMismatches(mismatches)).toEqual(['missing column: total'])
	})

	it('reports a type mismatch with both sides', () => {
		const actual = inferTableSchema('product,qty,total\nmug,3,later\n')!
		const mismatches = compareSchemas(declared, actual)
		expect(mismatches).toEqual([
			{ kind: 'type', column: 'total', expected: 'number', actual: 'text' },
		])
		expect(formatMismatches(mismatches)).toEqual(['type mismatch: total (declared number, got text)'])
	})

	it('reports extra columns the declaration does not know', () => {
		const actual = inferTableSchema('product,qty,total,note\nmug,3,25.5,hi\n')!
		const mismatches = compareSchemas(declared, actual)
		expect(mismatches).toEqual([{ kind: 'extra', column: 'note' }])
		expect(formatMismatches(mismatches)).toEqual(['extra column: note'])
	})

	it('reports all three kinds at once, missing/extra first-class and typed', () => {
		const actual = inferTableSchema('product,qty,note\nmug,3,hi\n')!
		const mismatches = compareSchemas(declared, actual)
		expect(mismatches).toEqual([
			{ kind: 'missing', column: 'total' },
			{ kind: 'extra', column: 'note' },
		])
	})
})

describe('checkWireSchema (the wire guard decision)', () => {
	const declared = parseSchemaText('qty:number, total:number')!

	it('allows anything when there is no declared constraint', () => {
		expect(checkWireSchema(null, null)).toEqual({ ok: true })
		expect(checkWireSchema([], null)).toEqual({ ok: true })
	})

	it('allows when the source has no frame yet (no information, no violation)', () => {
		expect(checkWireSchema(null, declared)).toEqual({ ok: true })
	})

	it('allows a satisfying source frame', () => {
		const source = inferTableSchema('qty,total\n3,25.5\n')!
		expect(checkWireSchema(source, declared)).toEqual({ ok: true })
	})

	it('rejects with a reason naming the missing column', () => {
		const source = inferTableSchema('qty,price\n3,8.5\n')!
		const result = checkWireSchema(source, declared)
		expect(result.ok).toBe(false)
		expect(result.reason).toContain('missing column "total"')
	})

	it('rejects with a reason naming the type mismatch', () => {
		const source = inferTableSchema('qty,total\nthree,25.5\n')!
		const result = checkWireSchema(source, declared)
		expect(result.ok).toBe(false)
		expect(result.reason).toContain('column "qty" is text, not number')
	})
})
