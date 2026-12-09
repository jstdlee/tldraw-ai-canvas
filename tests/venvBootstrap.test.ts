import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { PANDAS_SPEC, ensurePythonVenv, pythonBinFor, venvPythonPath } from '../server/venvBootstrap'
import { PythonWorkerManager } from '../server/execProcesses'
import type { PythonWorkerReply } from '../server/execProcesses'

/**
 * The worker's venv is created on demand: a fresh checkout (CI, a shipped
 * app) has none, and the first request must pay the bootstrap once and then
 * run. These tests exercise the real bootstrap (real `python -m venv` + a
 * pinned pandas install) in throwaway directories.
 */

const dirs: string[] = []

afterAll(() => {
	for (const dir of dirs) {
		rmSync(dir, { recursive: true, force: true })
		rmSync(`${dir}.bootstrap-lock`, { recursive: true, force: true })
	}
})

function scratchDir(): string {
	const dir = mkdtempSync(join(tmpdir(), 'ompp-venv-'))
	dirs.push(dir)
	return dir
}

describe('pythonBinFor', () => {
	it('maps the platform to the venv layout (POSIX bin/python3, Windows Scripts\\python.exe)', () => {
		expect(pythonBinFor('linux')).toBe(join('bin', 'python3'))
		expect(pythonBinFor('darwin')).toBe(join('bin', 'python3'))
		expect(pythonBinFor('win32')).toBe(join('Scripts', 'python.exe'))
	})
})

describe('ensurePythonVenv', () => {
	it('answers for the default venv (existing — or bootstrapped exactly once on a fresh checkout)', async () => {
		const dir = await ensurePythonVenv()
		expect(dir).toBeTruthy()
		expect(existsSync(venvPythonPath(dir))).toBe(true)
	}, 900_000)

	it('bootstraps a venv from scratch — concurrent callers share one — and the real worker runs against it', async () => {
		const dir = scratchDir()
		// Two concurrent first callers (the CI pattern: parallel vitest files
		// racing for the same missing venv) must land on one bootstrap, under
		// the cross-process lock, and both answer with the same directory.
		const [a, b] = await Promise.all([ensurePythonVenv(dir), ensurePythonVenv(dir)])
		expect(a).toBe(dir)
		expect(b).toBe(dir)
		expect(existsSync(venvPythonPath(dir))).toBe(true)

		// The freshly bootstrapped venv is the real thing: the worker (which
		// imports pandas at module load) evaluates code through it.
		const manager = new PythonWorkerManager(dir)
		try {
			const reply: PythonWorkerReply = await manager.run({ code: '1 + 1' }, 30_000)
			expect(reply.ok).toBe(true)
		} finally {
			await manager.stop()
		}
	}, 900_000)

	it('reports a structured error when the bootstrap interpreter is missing', async () => {
		const dir = scratchDir()
		const prev = process.env.OMPP_BOOTSTRAP_PYTHON
		process.env.OMPP_BOOTSTRAP_PYTHON = '/nonexistent/ompp-python'
		try {
			const outcome = ensurePythonVenv(dir)
			await expect(outcome).rejects.toThrow('python venv bootstrap failed')
		} finally {
			if (prev === undefined) delete process.env.OMPP_BOOTSTRAP_PYTHON
			else process.env.OMPP_BOOTSTRAP_PYTHON = prev
		}
	}, 120_000)
})

describe('PANDAS_SPEC', () => {
	it('stays pinned to the pandas window the repo requires', () => {
		expect(PANDAS_SPEC).toBe('pandas>=3.1,<4')
	})
})
