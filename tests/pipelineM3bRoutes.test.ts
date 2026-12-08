import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

// Own temp dirs (data + library) and own API port: this file runs in a parallel
// worker next to execRoutes/codegenRoute, which both listen on 8790/8796.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'pipeline-m3b-route-'))
process.env.OMPP_LIBRARY_DIR = mkdtempSync(join(tmpdir(), 'pipeline-m3b-library-'))
process.env.API_PORT = '8797'

const { app } = await import('../server/index')
// Seed one library entry (the version chain the derive route needs to exist).
const { saveEntry, libraryDir, normalizeEntry } = await import('../server/codeLibrary')
saveEntry(libraryDir(), normalizeEntry({ id: 'SEED_ID', name: 'add-total-column', lang: 'py', code: 'output = __df', version: 1, parentId: null }))

async function call(path: string, body?: unknown, method = 'POST'): Promise<{ status: number; data: any }> {
	const response = await app.request(path, {
		method,
		headers: { 'content-type': 'application/json', host: 'localhost:8790', origin: 'http://localhost:8790' },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	})
	return { status: response.status, data: await response.json() }
}

describe('POST /api/pipeline/decompose', () => {
	it('rejects a request without a task (400, structured)', async () => {
		const { status, data } = await call('/api/pipeline/decompose', {})
		expect(status).toBe(400)
		expect(data.error).toContain('task is required')
	})

	it('answers an unreachable gateway with the structured llm failure (HTTP 200)', async () => {
		const previous = process.env.OMPP_GATEWAY_URL
		process.env.OMPP_GATEWAY_URL = 'http://127.0.0.1:1/v1'
		try {
			const { status, data } = await call('/api/pipeline/decompose', { task: 'build a small graph' })
			expect(status).toBe(200)
			expect(data).toMatchObject({ ok: false, phase: 'llm' })
			expect(String(data.error)).toMatch(/gateway|reach/i)
		} finally {
			if (previous === undefined) delete process.env.OMPP_GATEWAY_URL
			else process.env.OMPP_GATEWAY_URL = previous
		}
	})
})

describe('GET /api/pipeline/library', () => {
	it('lists entries with their chain fields (M4: + usage count and the builtin-candidate flag)', async () => {
		const { status, data } = await call('/api/pipeline/library', undefined, 'GET')
		expect(status).toBe(200)
		expect(data.promotionThreshold).toBe(3)
		expect(data.entries).toEqual([
			{
				id: 'SEED_ID',
				name: 'add-total-column',
				lang: 'py',
				version: 1,
				parentId: null,
				description: undefined,
				outputSchema: undefined,
				uses: 0,
				builtinCandidate: false,
			},
		])
	})

	it('a nomination marks the entry file in place and the flag shows in the list', async () => {
		const nominated = await call('/api/pipeline/library/nominate', { id: 'SEED_ID' })
		expect(nominated.status).toBe(200)
		expect(nominated.data).toMatchObject({ ok: true, file: 'SEED_ID.json' })
		const { data } = await call('/api/pipeline/library', undefined, 'GET')
		expect(data.entries[0]).toMatchObject({ builtinCandidate: true })
		// A second marking is idempotent; an unknown id is a clean miss.
		expect(await call('/api/pipeline/library/nominate', { id: 'SEED_ID' })).toMatchObject({ status: 200, data: { ok: true } })
		expect(await call('/api/pipeline/library/nominate', { id: 'nope' })).toMatchObject({ status: 404, data: { ok: false } })
		expect(await call('/api/pipeline/library/nominate', {})).toMatchObject({ status: 400, data: { ok: false } })
	})
})

describe('POST /api/pipeline/library/derive', () => {
	it('rejects a request without a source (400, structured)', async () => {
		const { status, data } = await call('/api/pipeline/library/derive', { lang: 'py' })
		expect(status).toBe(400)
		expect(data.error).toContain('source')
	})

	it('answers an unreachable gateway with the structured llm failure (HTTP 200)', async () => {
		const previous = process.env.OMPP_GATEWAY_URL
		process.env.OMPP_GATEWAY_URL = 'http://127.0.0.1:1/v1'
		try {
			const { status, data } = await call('/api/pipeline/library/derive', {
				source: 'add-total-column',
				lang: 'py',
				inputNames: ['a'],
				outNames: ['output'],
			})
			expect(status).toBe(200)
			expect(data).toMatchObject({ ok: false, phase: 'llm' })
		} finally {
			if (previous === undefined) delete process.env.OMPP_GATEWAY_URL
			else process.env.OMPP_GATEWAY_URL = previous
		}
	})
})

afterAll(async () => {
	const { stopExecProcesses } = await import('../server/execProcesses')
	await stopExecProcesses()
})
