import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Keep test data out of the real data/ folder. Must be set before importing the server modules.
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'ai-canvas-exec-'))

const CSV = 'product,qty,price\nmug,3,8.5\nlamp,1,42.0\n'
const ITEMS = { items: [{ n: 1 }, { n: 21 }] }

const { execJs, execPython, jsModule } = await import('../server/exec')
const { execd, pythonWorker } = await import('../server/execProcesses')
const { app } = await import('../server/index')

/** Call a route through the Hono app exactly as the browser would (an explicit
 * host: app.request() does not derive one from the URL). */
async function call(path: string, body: unknown): Promise<{ status: number; data: any }> {
	const response = await app.request(path, {
		method: 'POST',
		headers: { 'content-type': 'application/json', host: 'localhost:8790', origin: 'http://localhost:8790' },
		body: JSON.stringify(body),
	})
	return { status: response.status, data: await response.json() }
}

beforeAll(async () => {
	// One round-trip each so the (possibly slow to build) child processes exist
	// before the tests that kill them. Generous hook timeout: on a fresh
	// machine this pays the on-demand venv bootstrap and the execd go build.
	await expect(execPython({ code: '0' })).resolves.toMatchObject({ ok: true })
	await expect(execJs({ code: 'export default function run() { return "ok" }' })).resolves.toMatchObject({ ok: true })
}, 600_000)

afterAll(async () => {
	const { stopExecProcesses } = await import('../server/execProcesses')
	await stopExecProcesses()
})

describe('python route (/api/exec/python)', () => {
	it('runs `total = qty * price` and answers with the right columns', async () => {
		const reply = await execPython({ code: `__df.assign(total=__df["qty"] * __df["price"])`, csv: CSV })
		expect(reply).toMatchObject({
			ok: true,
			kind: 'table',
			columns: ['product', 'qty', 'price', 'total'],
			rowCount: 2,
		})
		expect((reply as { rows?: Record<string, unknown>[] }).rows?.[0]).toMatchObject({ product: 'mug', total: 25.5 })
	})

	it('runs statement code against the named inputs (the card convention)', async () => {
		const reply = await execPython({
			code: `output = (inputs.get("a") or "").upper()`,
			inputs: { a: 'hello' },
			outNames: ['output'],
		})
		expect(reply).toMatchObject({ ok: true, kind: 'outputs', outputs: { output: 'HELLO' } })
	})

	it('returns a structured error when the code throws, and keeps answering', async () => {
		const first = await execPython({ code: `__df["nope"]`, csv: CSV })
		expect(first).toMatchObject({ ok: false })
		expect(first.ok ? '' : first.error).toContain('KeyError')
		const second = await execPython({ code: `1 + 1` })
		expect(second).toMatchObject({ ok: true, kind: 'value', value: 2 })
	})

	it('rejects a request without code (400, structured)', async () => {
		const { status, data } = await call('/api/exec/python', { csv: CSV })
		expect(status).toBe(400)
		expect(data.error).toBeTruthy()
	})
})

describe('js route (/api/exec/js)', () => {
	it('runs a map + filter over the input', async () => {
		const reply = await execJs({
			code: `export default function run(input) { return input.items.map(x => x.n * 2).filter(x => x > 10) }`,
			input: ITEMS,
		})
		expect(reply).toMatchObject({ ok: true, result: [42] })
	})

	it('runs async code and captures console.log', async () => {
		const reply = await execJs({
			code: `export default async function run(input) { console.log('count', input.items.length); await 1; return input.items.length }`,
			input: ITEMS,
		})
		expect(reply).toMatchObject({ ok: true, result: 2, logs: ['count 2'] })
	})

	it('returns a structured error when the code throws', async () => {
		const reply = await execJs({ code: `export default function run() { throw new Error('boom') }` })
		expect(reply).toMatchObject({ ok: false, error: 'boom' })
	})

	it('rejects code without a run export (400, structured)', async () => {
		const { status, data } = await call('/api/exec/js', { code: 'const x = 1' })
		expect(status).toBe(400)
		expect(data.error).toBeTruthy()
	})

	it('wraps the card convention into a moejs module (jsModule)', () => {
		const module = jsModule(`export default async function run({ a, b }: Record<string, string>) {\n  return a + b\n}`)
		expect(module).toContain('const __nodeDefault = async function run')
		expect(module).toContain('export async function run(input) { return __nodeDefault(input) }')
	})
})

describe('self-heal (a killed child process is respawned on the next request)', () => {
	it('respawns the python worker after SIGKILL', async () => {
		const pid = pythonWorker.pid()
		expect(pid).not.toBeNull()
		process.kill(pid!, 'SIGKILL')
		// The dead worker is still the manager's current one: the next request
		// must fail over to a fresh process and answer.
		await expect(execPython({ code: `1 + 1` })).resolves.toMatchObject({ ok: true, value: 2 })
		expect(pythonWorker.pid()).not.toBe(pid)
	}, 60_000)

	it('respawns the execd sidecar after SIGKILL', async () => {
		const pid = execd.pid()
		expect(pid).not.toBeNull()
		process.kill(pid!, 'SIGKILL')
		await expect(execJs({ code: `export default function run() { return 7 }` })).resolves.toMatchObject({
			ok: true,
			result: 7,
		})
		expect(execd.pid()).not.toBe(pid)
	}, 60_000)
})
