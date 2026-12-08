import { mkdtempSync, writeFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
	entryFileName,
	findEntry,
	loadLibraryEntries,
	nextDerivedVersion,
	normalizeEntry,
	similarLibraryBlock,
	similarityScore,
	saveEntry,
} from '../server/codeLibrary'

function makeLibrary(entries: Record<string, unknown>[]): string {
	const dir = mkdtempSync(join(tmpdir(), 'codegen-library-'))
	for (const [i, entry] of entries.entries()) writeFileSync(join(dir, `item-${i}.json`), JSON.stringify(entry))
	return dir
}

describe('codeLibrary (the read-only seam the codegen prompt consults)', () => {
	it('an empty or missing directory is the normal state: no entries, no prompt block', () => {
		expect(loadLibraryEntries(join(tmpdir(), 'definitely-not-there'))).toEqual([])
		expect(similarLibraryBlock('any task', join(tmpdir(), 'definitely-not-there'))).toBe('')
	})

	it('loads entries and skips broken files', () => {
		const dir = makeLibrary([
			{ name: 'add-total', lang: 'py', description: 'adds a total column', code: 'output = __df' },
			{ nope: true },
			{ name: 'no code at all' },
		])
		writeFileSync(join(dir, 'broken.json'), '{not json')
		const entries = loadLibraryEntries(dir)
		expect(entries).toHaveLength(1)
		expect(entries[0]).toMatchObject({ name: 'add-total', lang: 'py' })
	})

	it('ranks the related entry above the unrelated one and renders its code', () => {
		const dir = makeLibrary([
			{ name: 'add-total-column', lang: 'py', description: 'multiplies qty and price into a total column', code: 'output = __df.assign(total=__df["qty"] * __df["price"])' },
			{ name: 'upper-case', lang: 'ts', description: 'uppercases words', code: 'export default (i) => i.a.toUpperCase()' },
		])
		const block = similarLibraryBlock('新增一列 total，等于 qty 乘 price (add a total column from qty and price)', dir)
		expect(block).toContain('add-total-column')
		expect(block).toContain('assign(total=')
		expect(block).not.toContain('upper-case')
	})

	it('stays silent when nothing is similar enough', () => {
		const dir = makeLibrary([{ name: 'unrelated', lang: 'py', code: 'output = __df' }])
		expect(similarLibraryBlock('completely different subject matter', dir)).toBe('')
	})

	it('similarityScore is a token-overlap ratio', () => {
		const entry = { name: 'add total', description: 'qty price', code: 'output = __df' }
		expect(similarityScore('total qty price', entry)).toBe(1)
		expect(similarityScore('zzz', entry)).toBe(0)
		expect(similarityScore('', entry)).toBe(0)
	})

	it('caps the number of injected items', () => {
		const dir = makeLibrary(
			Array.from({ length: 4 }, (_, i) => ({ name: `item${i} total qty price`, lang: 'py', code: `output = __df` }))
		)
		const block = similarLibraryBlock('total qty price', dir, 2)
		expect(block).toContain('item0')
		expect(block).toContain('item1')
		expect(block).not.toContain('item2')
	})
})

describe('codeLibrary version chain (M3b: derive writes new entries, old ones stay)', () => {
	it('old entries without version/parentId ARE v1 (schema upgrade is backward compatible)', () => {
		const dir = makeLibrary([{ name: 'old-entry', lang: 'py', code: 'output = __df' }])
		const [entry] = loadLibraryEntries(dir)
		expect(entry.version).toBe(1)
		expect(entry.id).toBe('old-entry.v1')
		expect(entry.parentId).toBeNull()
		// Retrieval (the M3a keyword ranking) is unchanged for old entries.
		expect(similarLibraryBlock('old-entry task', dir)).toContain('old-entry')
	})

	it('a v2 entry keeps its chain fields through a load', () => {
		const dir = makeLibrary([
			{
				id: 'add-total.v2',
				name: 'add-total',
				lang: 'ts',
				code: 'export default () => 1',
				version: 2,
				parentId: 'add-total.v1',
				outputSchema: 'total:number',
			},
		])
		const [entry] = loadLibraryEntries(dir)
		expect(entry).toMatchObject({ id: 'add-total.v2', version: 2, parentId: 'add-total.v1' })
	})

	it('nextDerivedVersion is one past the family max; an unknown family starts at 1', () => {
		const entries = [
			normalizeEntry({ name: 'add-total', code: 'a', version: 1 }),
			normalizeEntry({ name: 'add-total', code: 'b', version: 2 }),
			normalizeEntry({ name: 'other', code: 'c' }),
		]
		expect(nextDerivedVersion(entries, 'add-total')).toBe(3)
		expect(nextDerivedVersion(entries, 'fresh')).toBe(1)
	})

	it('findEntry prefers the newest version of a family, or an exact id', () => {
		const entries = [
			normalizeEntry({ name: 'add-total', code: 'a', version: 1 }),
			normalizeEntry({ name: 'add-total', code: 'b', version: 2 }),
		]
		expect(findEntry(entries, 'add-total')?.version).toBe(2)
		expect(findEntry(entries, 'add-total.v1')?.version).toBe(1)
		expect(findEntry(entries, 'nope')).toBeNull()
	})

	it('saveEntry writes one file per entry and never touches the others', () => {
		const dir = mkdtempSync(join(tmpdir(), 'library-write-'))
		const first = normalizeEntry({ name: 'add-total', code: 'a', version: 1 })
		saveEntry(dir, first)
		expect(readdirSync(dir)).toEqual(['add-total.v1.json'])
		const derived = { ...normalizeEntry({ name: 'add-total', code: 'b', version: 2, parentId: 'add-total.v1' }), id: 'add-total.v2' }
		saveEntry(dir, derived)
		expect(readdirSync(dir).sort()).toEqual(['add-total.v1.json', 'add-total.v2.json'])
		// The old entry's file content is exactly what it was.
		expect(JSON.parse(readFileSync(join(dir, 'add-total.v1.json'), 'utf8'))).toMatchObject({ code: 'a', version: 1 })
		// And both load back through the normal read seam.
		expect(loadLibraryEntries(dir)).toHaveLength(2)
	})

	it('entryFileName is filesystem-safe for odd ids', () => {
		expect(entryFileName('add total/v2!')).toBe('add-total-v2-.json')
		expect(entryFileName('add-total.v2')).toBe('add-total.v2.json')
	})
})
