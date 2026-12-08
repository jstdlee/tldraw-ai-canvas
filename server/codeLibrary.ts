/**
 * M3a (atomic-pipeline): the READ-ONLY library seam the codegen prompt consults.
 * M3b extends it with the version chain the "derive from library" scene writes:
 * a derived card lands as a NEW entry (version+1, parentId → the old entry, which
 * is never modified or deleted), so the chain reads add-total-column v1 → v2 → ….
 *
 * Storage is one JSON file per entry under `library/` (the M3a shape). Fields
 * beyond the M3a ones (`name`, `lang`, `description`, `code`) are all optional so
 * old entries keep loading as-is: an entry without `version`/`parentId` IS v1.
 * Nothing here removes or rewrites an existing entry's content; retrieval stays
 * the M3a token-overlap ranking (no vector search).
 *
 * Pure file reads/writes; tested in tests/codeLibrary.test.ts.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface CodeLibraryEntry {
	name: string
	lang: string
	description?: string
	code: string
	// --- M3b: the version chain (absent on pre-M3b entries = v1, parentless) ---
	/** Stable entry id: `name.vN` (M3b writes); pre-M3b entries derive it from name+v1. */
	id?: string
	version?: number
	/** The entry this one was derived from (its id); null/absent = an original. */
	parentId?: string | null
	/** The declared output schema, "name:type, …" (what the code promises). */
	outputSchema?: string | null
	/** The fixture sample the entry was verified against (CSV text). */
	fixture?: string | null
	/** The one-sentence task the entry was created for. */
	task?: string | null
	// --- M4 (promotion): the human's builtin-candidate mark (the nomination button writes it). ---
	builtinCandidate?: boolean
}

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

function tokenize(text: string): Set<string> {
	return new Set(
		(text.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter((t) => t.length > 1)
	)
}

/** Rough relatedness: how many task words the entry's name/description/code share. */
export function similarityScore(task: string, entry: { name: string; description?: string; code: string }): number {
	const taskTokens = tokenize(task)
	if (!taskTokens.size) return 0
	const entryTokens = tokenize(`${entry.name} ${entry.description ?? ''} ${entry.code}`)
	let shared = 0
	for (const token of taskTokens) if (entryTokens.has(token)) shared++
	return shared / taskTokens.size
}

/**
 * Normalize one raw library file's entry: version defaults to 1 (old entries carry
 * no version — that IS v1 by definition), the id defaults to `name.vN`.
 */
export function normalizeEntry(raw: Partial<CodeLibraryEntry> & { name: string; code: string }): CodeLibraryEntry {
	const version = Number.isFinite(raw.version) && Number(raw.version) >= 1 ? Math.trunc(Number(raw.version)) : 1
	return {
		...raw,
		lang: typeof raw.lang === 'string' && raw.lang ? raw.lang : 'py',
		version,
		id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `${raw.name}.v${version}`,
		parentId: typeof raw.parentId === 'string' && raw.parentId.trim() ? raw.parentId.trim() : null,
	}
}

export function loadLibraryEntries(dir: string): CodeLibraryEntry[] {
	let files: string[]
	try {
		files = readdirSync(dir).filter((f) => f.endsWith('.json'))
	} catch {
		return [] // no library yet — the normal M3a state
	}
	const entries: CodeLibraryEntry[] = []
	for (const file of files) {
		try {
			const raw = JSON.parse(readFileSync(join(dir, file), 'utf8')) as Partial<CodeLibraryEntry>
			if (typeof raw.code === 'string' && raw.code.trim() && typeof raw.name === 'string') {
				entries.push(normalizeEntry(raw as Partial<CodeLibraryEntry> & { name: string; code: string }))
			}
		} catch {
			// A broken library file is skipped, never fatal.
		}
	}
	return entries
}

/** A safe file name for an entry id (the id already looks like `add-total.v2`). */
export function entryFileName(id: string): string {
	return `${id.replace(/[^a-zA-Z0-9._-]+/g, '-')}.json`
}

/** Write one entry as its own file; never touches any other file. */
export function saveEntry(dir: string, entry: CodeLibraryEntry): string {
	writeFileSync(join(dir, entryFileName(entry.id ?? `${entry.name}.v${entry.version ?? 1}`)), JSON.stringify(entry, null, 1) + '\n')
	return entryFileName(entry.id ?? `${entry.name}.v${entry.version ?? 1}`)
}

/**
 * The version the NEXT derived entry of a family gets: the family is every entry
 * sharing the name; the next version is one past the highest seen (old entries
 * without a version count as v1). Deriving twice from the same parent therefore
 * never collides.
 */
export function nextDerivedVersion(entries: CodeLibraryEntry[], name: string): number {
	const versions = entries.filter((e) => e.name === name).map((e) => e.version ?? 1)
	return versions.length ? Math.max(...versions) + 1 : 1
}

/**
 * The entry a derive scene starts from, by exact id or name; when several versions
 * share a name the newest (highest version) wins — deriving adapts the latest form.
 */
export function findEntry(entries: CodeLibraryEntry[], nameOrId: string): CodeLibraryEntry | null {
	const exact = entries.filter((e) => e.id === nameOrId || e.name === nameOrId)
	if (!exact.length) return null
	return exact.sort((a, b) => (b.version ?? 1) - (a.version ?? 1))[0]
}

/**
 * The prompt block for the task's most similar library items, or '' when nothing
 * in the library is related (score below the floor) or the library is empty.
 */
export function similarLibraryBlock(
	task: string,
	dir: string,
	limit = 2,
	scoreFloor = 0.15
): string {
	const scored = loadLibraryEntries(dir)
		.map((entry) => ({ entry, score: similarityScore(task, entry) }))
		.filter((s) => s.score >= scoreFloor)
		.sort((a, b) => b.score - a.score)
		.slice(0, limit)
	if (!scored.length) return ''
	const items = scored
		.map(({ entry }) => `### ${entry.name} (${entry.lang})${entry.description ? ` — ${entry.description}` : ''}\n\n\`\`\`${entry.lang === 'py' ? 'python' : entry.lang}\n${entry.code}\n\`\`\``)
		.join('\n\n')
	return `## Similar library items (adapt their approach, do not copy blindly)\n\n${items}\n`
}

/**
 * The repo's library directory (M4 will own its promotion writer). Env-overridable
 * (`OMPP_LIBRARY_DIR`) so tests point the whole version chain at a temp dir — the
 * same per-call env reads the LLM layer uses.
 */
export const libraryDir = () => process.env.OMPP_LIBRARY_DIR || join(REPO_ROOT, 'library')
