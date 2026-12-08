/**
 * M5 (atomic-pipeline): the declared data directory's server side. The read_csv
 * form of the DataPipe card can point at a file in `data/` (the declaration lives
 * on the card as a relative path); the daily preview stays ≤10k rows — this module
 * reads only the head of the file for that, never the whole thing into the browser.
 *
 * Guards (the PLAN's fixed-directory rule): the path must resolve inside DATA_DIR,
 * and only data-looking text files (.csv/.tsv/.txt) are listable/readable. No
 * subdirectories, no secrets — secrets.json & co. simply don't match the filter.
 */
import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { join, resolve, sep } from 'node:path'
import { DATA_DIR } from './config'
import { ConfigError } from './config'

const DATA_EXTENSIONS = ['.csv', '.tsv', '.txt']

export interface DataFileEntry {
	/** Path relative to data/, usable as the card's `dataFile` value. */
	name: string
	size: number
	mtimeMs: number
}

/** The data-looking files directly in data/ (no recursion). */
export async function listDataFiles(): Promise<DataFileEntry[]> {
	const entries = await readdir(DATA_DIR, { withFileTypes: true })
	const out: DataFileEntry[] = []
	for (const entry of entries) {
		if (!entry.isFile()) continue
		if (!DATA_EXTENSIONS.some((ext) => entry.name.toLowerCase().endsWith(ext))) continue
		const info = await stat(join(DATA_DIR, entry.name))
		out.push({ name: entry.name, size: info.size, mtimeMs: Math.round(info.mtimeMs) })
	}
	return out.sort((a, b) => a.name.localeCompare(b.name))
}

/** Resolve a card-declared relative path inside DATA_DIR, refusing everything else:
 * no absolute paths, no traversal, no separators at all (files directly in data/,
 * the same set listDataFiles declares). */
export function resolveDataPath(relative: string): string {
	const name = (relative ?? '').trim()
	if (!name || name.includes('\0')) throw new ConfigError('data file: give a file name relative to data/')
	if (name.startsWith('/') || name.includes('..') || name.includes('/') || name.includes('\\')) {
		throw new ConfigError(`data file: ${name} is not a path inside data/`)
	}
	const full = resolve(DATA_DIR, name)
	if (full !== DATA_DIR && !full.startsWith(DATA_DIR + sep)) {
		throw new ConfigError(`data file: ${name} is not a path inside data/`)
	}
	if (!DATA_EXTENSIONS.some((ext) => name.toLowerCase().endsWith(ext))) {
		throw new ConfigError(`data file: only .csv/.tsv/.txt files can be read (got ${name})`)
	}
	return full
}

export interface DataFilePreview {
	csv: string
	/** Rows actually returned (≤ maxRows). */
	rowCount: number
	/** True when the file has more rows than were returned. */
	truncated: boolean
}

/** The file's head as table text: exactly the preview window the card always got,
 * read line-by-line so a 1M-row file costs a few thousand bytes, not the file. */
export async function readDataFilePreview(relative: string, maxRows = 10_000): Promise<DataFilePreview> {
	const full = resolveDataPath(relative)
	try {
		await stat(full)
	} catch {
		throw new ConfigError(`data file: ${relative} does not exist in data/`)
	}
	const limit = Math.max(1, Math.min(10_000, maxRows))
	const stream = createReadStream(full, { encoding: 'utf-8' })
	const lines = createInterface({ input: stream, crlfDelay: Infinity })
	const head: string[] = []
	let sawHeader = false
	let dataRows = 0
	let truncated = false
	try {
		for await (const line of lines) {
			if (!sawHeader) {
				head.push(line)
				sawHeader = true
				continue
			}
			if (line === '' && head.length > 0 && dataRows === 0 && head.length === 1) continue
			if (dataRows >= limit) {
				truncated = true
				break
			}
			head.push(line)
			dataRows++
		}
	} finally {
		stream.destroy()
		lines.close()
	}
	return { csv: head.join('\n'), rowCount: dataRows, truncated }
}
