import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

// Keep exec-side data access out of the real data/ folder (must precede the
// server module import — same pattern tests/execRoutes.test.ts uses). The API
// port is its own too: this file and execRoutes.test.ts both import the server
// in parallel workers, and the loser of the 8790 race would exit(1).
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'pipeline-codegen-route-'))
process.env.API_PORT = '8796'

const { app } = await import('../server/index')

/** Call a route through the Hono app exactly as the browser would. */
async function call(path: string, body: unknown): Promise<{ status: number; data: any }> {
	const response = await app.request(path, {
		method: 'POST',
		headers: { 'content-type': 'application/json', host: 'localhost:8790', origin: 'http://localhost:8790' },
		body: JSON.stringify(body),
	})
	return { status: response.status, data: await response.json() }
}

describe('POST /api/pipeline/codegen', () => {
	it('rejects a request without a task (400, structured)', async () => {
		const { status, data } = await call('/api/pipeline/codegen', { lang: 'py' })
		expect(status).toBe(400)
		expect(data.error).toContain('task is required')
	})

	it('rejects an unknown language (400)', async () => {
		const { status, data } = await call('/api/pipeline/codegen', { task: 'x', lang: 'rust' })
		expect(status).toBe(400)
		expect(data.error).toContain('lang')
	})

	it('answers an unreachable gateway with the structured llm failure (HTTP 200)', async () => {
		// omppLlmConfig reads the env per call, so the route can be pointed at a dead
		// port here without touching any other test.
		const previous = process.env.OMPP_GATEWAY_URL
		process.env.OMPP_GATEWAY_URL = 'http://127.0.0.1:1/v1'
		try {
			const { status, data } = await call('/api/pipeline/codegen', {
				task: 'add a total column',
				lang: 'py',
				inputNames: ['a'],
				outNames: ['output'],
			})
			expect(status).toBe(200)
			expect(data).toMatchObject({ ok: false, phase: 'llm' })
			expect(String(data.error)).toMatch(/gateway|reach/i)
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
