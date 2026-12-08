/**
 * M3a (atomic-pipeline): the READ-ONLY library seam the codegen prompt consults.
 * The library itself (saving code nodes, version chains, promotion) is M4 — this
 * module only reads `library/*.json` files if they exist and ranks the ones whose
 * text resembles the task, so a generated node can start from a similar item's
 * code. Nothing here ever writes, and a missing/empty directory is the normal
 * state (the prompt just carries no similar-item block).
 *
 * File shape (one code-node entry per file):
 *   { "name": "add-total-column", "lang": "py", "description": "…", "code": "…" }
 *
 * Pure file reads; tested in tests/codeLibrary.test.ts.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface CodeLibraryEntry {
	name: string
	lang: string
	description?: string
	code: string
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
				entries.push({
					name: raw.name,
					lang: typeof raw.lang === 'string' ? raw.lang : 'py',
					description: typeof raw.description === 'string' ? raw.description : undefined,
					code: raw.code,
				})
			}
		} catch {
			// A broken library file is skipped, never fatal.
		}
	}
	return entries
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

/** The repo's library directory (M4 will own its writer). */
export const libraryDir = () => join(REPO_ROOT, 'library')
