import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// M5 (atomic-pipeline): the declared data/ directory's server side. Keep test files out
// of the real data/ folder — must be set before importing the server modules.
const DATA_DIR = mkdtempSync(join(tmpdir(), 'ai-canvas-datafiles-'))
process.env.DATA_DIR = DATA_DIR

const { ConfigError } = await import('../server/config')
const { listDataFiles, readDataFilePreview, resolveDataPath } = await import('../server/dataFiles')

beforeAll(() => {
	writeFileSync(join(DATA_DIR, 'alpha.csv'), 'city,score\nParis,3\nOslo,5\n')
	writeFileSync(join(DATA_DIR, 'bravo.tsv'), 'city\tscore\n')
	writeFileSync(join(DATA_DIR, 'notes.txt'), 'plain text')
	writeFileSync(join(DATA_DIR, 'secrets.json'), '{"token":"nope"}')
	writeFileSync(join(DATA_DIR, 'image.png'), 'not text')
	mkdirSync(join(DATA_DIR, 'nested'))
	writeFileSync(join(DATA_DIR, 'nested', 'buried.csv'), 'city\nX\n')
})

afterAll(() => {
	rmSync(DATA_DIR, { recursive: true, force: true })
})

describe('resolveDataPath — the fixed-directory guards', () => {
	it('resolves a declared file name inside DATA_DIR', () => {
		expect(resolveDataPath('alpha.csv')).toBe(join(DATA_DIR, 'alpha.csv'))
	})

	it('refuses traversal out of DATA_DIR', () => {
		expect(() => resolveDataPath('../secrets.json')).toThrow(ConfigError)
		expect(() => resolveDataPath('nested/../../secrets.json')).toThrow(ConfigError)
	})

	it('refuses absolute paths and separators (files directly in data/)', () => {
		expect(() => resolveDataPath('/etc/passwd')).toThrow(ConfigError)
		expect(() => resolveDataPath('nested/buried.csv')).toThrow(ConfigError)
		expect(() => resolveDataPath('a\\b.csv')).toThrow(ConfigError)
	})

	it('refuses non-whitelisted extensions, even inside DATA_DIR', () => {
		expect(() => resolveDataPath('secrets.json')).toThrow(ConfigError)
		expect(() => resolveDataPath('image.png')).toThrow(ConfigError)
	})

	it('refuses empty and NUL names', () => {
		expect(() => resolveDataPath('')).toThrow(ConfigError)
		expect(() => resolveDataPath('   ')).toThrow(ConfigError)
		expect(() => resolveDataPath('a\0.csv')).toThrow(ConfigError)
	})
})

describe('listDataFiles — the picker list', () => {
	it('lists only whitelisted files directly in data/, sorted by name', async () => {
		const files = await listDataFiles()
		expect(files.map((f) => f.name)).toEqual(['alpha.csv', 'bravo.tsv', 'notes.txt'])
		for (const file of files) {
			expect(file.size).toBeGreaterThan(0)
			expect(file.mtimeMs).toBeGreaterThan(0)
		}
	})
})

describe('readDataFilePreview — the ≤10k head window', () => {
	it('returns the head up to maxRows and flags truncation', async () => {
		const rows = Array.from({ length: 12 }, (_, i) => `r${i},${i}`)
		writeFileSync(join(DATA_DIR, 'twelve.csv'), `n,v\n${rows.join('\n')}\n`)
		const head = await readDataFilePreview('twelve.csv', 5)
		expect(head.rowCount).toBe(5)
		expect(head.truncated).toBe(true)
		expect(head.csv.split('\n').length).toBe(6) // header + 5 rows (+ trailing empty line)
		expect(head.csv.startsWith('n,v\n')).toBe(true)

		const full = await readDataFilePreview('twelve.csv', 10_000)
		expect(full.rowCount).toBe(12)
		expect(full.truncated).toBe(false)
	})

	it('clamps maxRows into [1, 10000]', async () => {
		const one = await readDataFilePreview('twelve.csv', 0)
		expect(one.rowCount).toBe(1)
		const big = await readDataFilePreview('twelve.csv', 99_999)
		expect(big.rowCount).toBe(12)
	})

	it('refuses what resolveDataPath refuses, structured', async () => {
		await expect(readDataFilePreview('secrets.json')).rejects.toThrow(ConfigError)
		await expect(readDataFilePreview('../secrets.json')).rejects.toThrow(ConfigError)
		await expect(readDataFilePreview('missing.csv')).rejects.toThrow(ConfigError)
	})
})
