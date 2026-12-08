import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
	contentHash,
	loadUsageRecord,
	markEntryBuiltinCandidate,
	promotionNominations,
	PROMOTION_THRESHOLD,
	recordUsageEvent,
	recordUsageIntoLibraryDir,
	saveUsageRecord,
	taskEventKey,
	taskFingerprint,
	usageCountForEntry,
	usageDedupFingerprint,
	USAGE_FILE_NAME,
} from '../server/codeLibraryUsage'
import { normalizeEntry, type CodeLibraryEntry } from '../server/codeLibrary'

const ENTRY: CodeLibraryEntry = normalizeEntry({
	name: 'add-total-column',
	lang: 'py',
	code: 'output = __df',
	task: 'Add a total column equal to qty times price',
})

function makeLibraryDir(files: Record<string, unknown>): string {
	const dir = mkdtempSync(join(tmpdir(), 'library-usage-'))
	for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(data))
	return dir
}

describe('task fingerprints (the fresh-codegen event key)', () => {
	it('normalizes case, whitespace and punctuation; different wording differs', () => {
		const a = taskFingerprint('Add a total column (qty × price)!')
		const b = taskFingerprint('add  a   TOTAL column qty price')
		expect(a).toBe(b)
		expect(taskEventKey(a.startsWith('add') ? 'add a total column' : '')).toMatch(/^task:/)
		expect(taskFingerprint('something entirely different')).not.toBe(a)
	})

	it('the event key carries the task: prefix so ids and fingerprints never collide', () => {
		expect(taskEventKey('total column')).toBe(`task:${taskFingerprint('total column')}`)
	})
})

describe('recordUsageEvent (counting + the same-card-same-code dedup)', () => {
	it('counts events and dedups the same card running the same code again', () => {
		const dedup = usageDedupFingerprint('shape:abc', 'def transform(df): …')
		let record = loadUsageRecord(join(tmpdir(), 'nope'))
		for (let i = 0; i < 3; i++) {
			const next = recordUsageEvent(record, { key: 'add-total-column.v1', at: '2026-01-01T00:00:0' + i + 'Z', dedup })
			record = next.record
			expect(next.added).toBe(i === 0)
		}
		expect(record.events).toHaveLength(1)
		// A different code on the same card counts again.
		const other = recordUsageEvent(record, { key: 'add-total-column.v1', at: 'x', dedup: usageDedupFingerprint('shape:abc', 'other code') })
		expect(other.added).toBe(true)
		// The same code through a DIFFERENT card counts again too (same key).
		const otherCard = recordUsageEvent(other.record, {
			key: 'add-total-column.v1',
			at: 'y',
			dedup: usageDedupFingerprint('shape:xyz', 'def transform(df): …'),
		})
		expect(otherCard.added).toBe(true)
		expect(otherCard.record.events).toHaveLength(3)
	})

	it('contentHash separates different code and is stable', () => {
		expect(contentHash('abc')).toBe(contentHash('abc'))
		expect(contentHash('abc')).not.toBe(contentHash('abd'))
	})
})

describe('usageCountForEntry + promotionNominations (the data-driven nomination)', () => {
	it('counts direct derive events plus same-task codegen events', () => {
		const record = {
			events: [
				{ key: 'add-total-column.v1', at: 'a', dedup: 'd1' },
				{ key: 'add-total-column.v1', at: 'b', dedup: 'd2' },
				{ key: taskEventKey(ENTRY.task ?? ''), at: 'c', dedup: 'd3' },
			],
		}
		expect(usageCountForEntry(record, ENTRY)).toBe(3)
		// A task that fingerprints differently does not count.
		const other = normalizeEntry({ name: 'other', lang: 'py', code: 'x', task: 'no relation' })
		expect(other.id).not.toBe(ENTRY.id)
		expect(usageCountForEntry(record, other)).toBe(0)
	})

	it('threshold is 3 (the PLAN default) and only entries at/above it are nominated', () => {
		expect(PROMOTION_THRESHOLD).toBe(3)
		const entries = [
			ENTRY,
			normalizeEntry({ name: 'quiet-entry', lang: 'py', code: 'x', task: 'quiet' }),
		]
		expect(new Set(entries.map((e) => e.id)).size).toBe(2)
		const record = {
			events: [
				{ key: 'add-total-column.v1', at: 'a', dedup: 'd1' },
				{ key: 'add-total-column.v1', at: 'b', dedup: 'd2' },
				{ key: 'add-total-column.v1', at: 'c', dedup: 'd3' },
			],
		}
		const nominations = promotionNominations(record, entries)
		expect(nominations).toHaveLength(1)
		expect(nominations[0].entry.id).toBe(ENTRY.id)
		expect(nominations[0].uses).toBe(3)
	})

	it('an entry with a task collects codegen-fingerprint events even without direct derives', () => {
		const record = {
			events: [1, 2, 3].map((i) => ({ key: taskEventKey(ENTRY.task ?? ''), at: String(i), dedup: `card${i}#code${i}` })),
		}
		const nominations = promotionNominations(record, [ENTRY])
		expect(nominations).toHaveLength(1)
		expect(nominations[0].uses).toBe(3)
	})
})

describe('the usage.json file in the library dir', () => {
	it('a missing file is the empty record; recordUsageIntoLibraryDir writes it, dedup holds across loads', () => {
		const dir = makeLibraryDir({ 'add-total-column.v1.json': ENTRY })
		expect(existsSync(join(dir, USAGE_FILE_NAME))).toBe(false)
		expect(loadUsageRecord(dir).events).toEqual([])

		const dedup = usageDedupFingerprint('shape:abc', 'code')
		expect(recordUsageIntoLibraryDir(dir, { key: 'add-total-column.v1', at: 't1', dedup })).toBe(true)
		expect(recordUsageIntoLibraryDir(dir, { key: 'add-total-column.v1', at: 't2', dedup })).toBe(false)
		const record = loadUsageRecord(dir)
		expect(record.events).toHaveLength(1)
		expect(record.events[0]).toMatchObject({ key: 'add-total-column.v1', at: 't1' })
	})

	it('save + load roundtrips the record', () => {
		const dir = mkdtempSync(join(tmpdir(), 'library-usage-'))
		saveUsageRecord(dir, { events: [{ key: 'add-total-column.v1', at: 't', dedup: 'd' }] })
		expect(loadUsageRecord(dir)).toEqual({ events: [{ key: 'add-total-column.v1', at: 't', dedup: 'd' }] })
	})
})

describe('markEntryBuiltinCandidate (the nomination button writes the entry file in place)', () => {
	it('marks by id without touching other files, and the flag survives a load', () => {
		const other = normalizeEntry({ name: 'other-entry', lang: 'py', code: 'x' })
		const dir = makeLibraryDir({
			'add-total-column.v1.json': ENTRY,
			'other-entry.v1.json': other,
		})
		expect(markEntryBuiltinCandidate(dir, 'add-total-column.v1')).toBe('add-total-column.v1.json')
		const marked = JSON.parse(readFileSync(join(dir, 'add-total-column.v1.json'), 'utf8')) as Record<string, unknown>
		expect(marked.builtinCandidate).toBe(true)
		expect(marked.code).toBe(ENTRY.code)
		const untouched = JSON.parse(readFileSync(join(dir, 'other-entry.v1.json'), 'utf8')) as Record<string, unknown>
		expect(untouched.builtinCandidate).toBeUndefined()
	})

	it('marks by family name, tolerates a differently-named file, no-op on a miss', () => {
		const dir = makeLibraryDir({ 'seed-copy.json': { ...ENTRY, id: undefined } })
		// The file's entry has no id: it IS v1 by the normalize rule → name match works.
		expect(markEntryBuiltinCandidate(dir, 'add-total-column')).toBe('seed-copy.json')
		expect(markEntryBuiltinCandidate(dir, 'no-such-entry')).toBeNull()
	})
})
