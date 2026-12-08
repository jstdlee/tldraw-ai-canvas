import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadLibraryEntries, similarLibraryBlock, similarityScore } from '../server/codeLibrary'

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
