/**
 * M4 (atomic-pipeline): the usage record behind the promotion nominations.
 *
 * Every VERIFIED codegen or derive flow registers one usage event; counting the
 * events per library entry is what "this code is reused ≥3 times → nominate it
 * for the builtin catalog" (the PLAN's promotion rule) is driven by. Two event
 * key forms exist, per the PLAN's "library 条目 id 或任务描述指纹":
 *
 *   - derive success      → key = the SOURCE entry's id (the entry is what got reused);
 *   - fresh codegen       → key = `task:<fingerprint of the card's task>` — the event
 *     counts toward every library entry whose own `task` fingerprints the same, so
 *     repeated one-sentence requests that a library entry already solves still count.
 *
 * Storage is one `usage.json` next to the library entries (minimal intrusion: the
 * entries themselves are never rewritten by a use). An event carries the ISO time
 * and a dedup fingerprint — the same card running the same code again does NOT
 * count twice (the PLAN's dedup rule), so re-deriving an unchanged card never
 * inflates a chain's numbers.
 *
 * Pure record functions + the file IO around them; tested in tests/codeLibraryUsage.test.ts.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CodeLibraryEntry } from './codeLibrary'

/** The PLAN's promotion threshold, N=3 per its default decisions. */
export const PROMOTION_THRESHOLD = 3

export interface UsageEvent {
	/** Where the use belongs: an entry id, or `task:<fingerprint>` for a fresh codegen. */
	key: string
	/** ISO time of the verified flow. */
	at: string
	/** Dedup fingerprint: same card + same code does not count twice. */
	dedup: string
}

export interface UsageRecord {
	events: UsageEvent[]
}

export const USAGE_FILE_NAME = 'usage.json'

/** A stable fingerprint of a task sentence: case/space/punctuation-insensitive tokens. */
export function taskFingerprint(task: string): string {
	const tokens = (task.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter((t) => t.length > 1).sort()
	return tokens.join('+')
}

/** The event key for a fresh codegen flow (one that did not derive from an entry). */
export function taskEventKey(task: string): string {
	return `task:${taskFingerprint(task)}`
}

/**
 * A tiny deterministic content hash for the dedup fingerprint (card id + final code).
 * Not cryptographic — it only has to make "the same code again" collide and
 * "different code" (almost always) not.
 */
export function contentHash(text: string): string {
	let h = 5381
	for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0
	return h.toString(36)
}

/** The dedup fingerprint for one verified flow: the card it landed on + the landed code. */
export function usageDedupFingerprint(nodeId: string | null | undefined, code: string): string {
	return `${nodeId ?? 'unknown-card'}#${contentHash(code)}`
}

/** An empty record (no usage.json yet — the normal state before the first verified flow). */
export function emptyUsageRecord(): UsageRecord {
	return { events: [] }
}

export function loadUsageRecord(dir: string): UsageRecord {
	try {
		const raw = JSON.parse(readFileSync(join(dir, USAGE_FILE_NAME), 'utf8')) as Partial<UsageRecord>
		if (!Array.isArray(raw.events)) return emptyUsageRecord()
		return {
			events: raw.events.filter(
				(e): e is UsageEvent => !!e && typeof e.key === 'string' && typeof e.at === 'string' && typeof e.dedup === 'string'
			),
		}
	} catch {
		return emptyUsageRecord()
	}
}

/**
 * Register one event. Dedup: the same (key, dedup) pair already on record is a
 * no-op — re-verifying an unchanged card on the same entry never counts twice.
 * Returns whether the event was actually added.
 */
export function recordUsageEvent(record: UsageRecord, event: UsageEvent): { record: UsageRecord; added: boolean } {
	if (record.events.some((e) => e.key === event.key && e.dedup === event.dedup)) {
		return { record, added: false }
	}
	return { record: { events: [...record.events, event] }, added: true }
}

export function saveUsageRecord(dir: string, record: UsageRecord): void {
	writeFileSync(join(dir, USAGE_FILE_NAME), JSON.stringify(record, null, 1) + '\n')
}

/** One best-effort registration into the library dir; a failed write never breaks the flow. */
export function recordUsageIntoLibraryDir(dir: string, event: UsageEvent): boolean {
	try {
		const { record, added } = recordUsageEvent(loadUsageRecord(dir), event)
		if (added) saveUsageRecord(dir, record)
		return added
	} catch {
		return false
	}
}

/**
 * The verified-use count of one library entry: derive events named it directly,
 * plus fresh-codegen events whose task fingerprints the same as the entry's own
 * `task` (the entry already answers that request).
 */
export function usageCountForEntry(record: UsageRecord, entry: Pick<CodeLibraryEntry, 'id' | 'task'>): number {
	const direct = record.events.filter((e) => e.key === entry.id).length
	const taskKey = entry.task?.trim() ? taskEventKey(entry.task) : null
	const byTask = taskKey ? record.events.filter((e) => e.key === taskKey).length : 0
	return direct + byTask
}

/** The entries at or above the promotion threshold, with their counts. */
export function promotionNominations(
	record: UsageRecord,
	entries: CodeLibraryEntry[],
	threshold = PROMOTION_THRESHOLD
): { entry: CodeLibraryEntry; uses: number }[] {
	return entries
		.map((entry) => ({ entry, uses: usageCountForEntry(record, entry) }))
		.filter(({ uses }) => uses >= threshold)
		.sort((a, b) => b.uses - a.uses || a.entry.name.localeCompare(b.entry.name))
}

/**
 * Mark one entry as a builtin candidate, in ITS OWN file (whatever the file is
 * named — the seed's file name predates the id convention). Never touches the
 * other files; a missing entry is a no-op. Returns the file rewritten, or null.
 */
export function markEntryBuiltinCandidate(dir: string, nameOrId: string): string | null {
	let files: string[]
	try {
		files = readdirSync(dir).filter((f) => f.endsWith('.json') && f !== USAGE_FILE_NAME)
	} catch {
		return null
	}
	for (const file of files) {
		try {
			const path = join(dir, file)
			const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<CodeLibraryEntry>
			if (typeof raw.code !== 'string' || typeof raw.name !== 'string') continue
			const id = raw.id ?? `${raw.name}.v1`
			if (id !== nameOrId && raw.name !== nameOrId) continue
			writeFileSync(path, JSON.stringify({ ...raw, builtinCandidate: true }, null, 1) + '\n')
			return file
		} catch {
			continue // a broken file is never fatal
		}
	}
	return null
}
