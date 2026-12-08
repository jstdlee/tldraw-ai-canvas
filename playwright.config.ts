import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig, devices } from '@playwright/test'

// Local-only E2E suite (WP20). Never added to .github/ — run by hand with `npm run test:e2e`.
// Own ports (5185 web, 8795 API by default), never 5173/5174/8790 (the owner's dev session), and
// a fresh temp DATA_DIR so these tests never touch real saved canvases or config. E2E_WEB_PORT /
// E2E_API_PORT let a second agent run this suite on its own ports at the same time (WP24).
const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 5185)
const API_PORT = Number(process.env.E2E_API_PORT ?? 8795)
// M5: DATA_DIR is DERIVED, not mkdtemp'd, for the same reason the library dir is —
// the M5 spec generates its synthetic csv into the dir the API server actually uses.
// rm + recreate keeps the "fresh temp, never the real data/" contract.
const DATA_DIR = join(tmpdir(), `tldraw-e2e-data-${API_PORT}`)
rmSync(DATA_DIR, { recursive: true, force: true })
mkdirSync(DATA_DIR, { recursive: true })
process.env.E2E_DATA_DIR = DATA_DIR
// M4: the pipeline code library gets its own temp dir too — a derive e2e writes v2/v3/…
// entries into whatever library the API server uses, and that must never be the repo's
// library/ (the M3b runs left add-total-column.v2…v4 behind, exactly that leak).
// The path is DERIVED, not mkdtemp'd: playwright evaluates this config module twice
// (runner + worker boot), and two mkdtemp calls would hand the API server and the
// test specs two DIFFERENT temp dirs (the M4 promotion e2e proved it: the server read
// one dir, the spec wrote the other). Keyed on the suite's own ports so parallel
// agents (E2E_*_PORT) never share a library.
const LIBRARY_DIR = join(tmpdir(), `tldraw-e2e-library-${API_PORT}`)
rmSync(LIBRARY_DIR, { recursive: true, force: true })
mkdirSync(LIBRARY_DIR, { recursive: true })
// The specs drive the seeded v1 entry (the derive test picks it), so the seed is COPIED
// in — the temp library starts as the repo's seed content, and every e2e write (the
// derived v2/v3/…) lands in the temp dir, never in the repo's library/.
try {
	copyFileSync(join(process.cwd(), 'library', 'add-total-column.v1.json'), join(LIBRARY_DIR, 'add-total-column.v1.json'))
} catch {
	// No seed in the repo: the picker simply starts empty; only the derive spec cares.
}
// Test specs read this to seed/inspect the e2e library directly (both config
// evaluations now resolve the same path, so the value matches whatever the server got).
process.env.E2E_LIBRARY_DIR = LIBRARY_DIR

export default defineConfig({
	testDir: 'tests/e2e',
	timeout: 30_000,
	fullyParallel: false,
	workers: 1,
	retries: 0,
	reporter: 'list',
	use: {
		baseURL: `http://127.0.0.1:${WEB_PORT}`,
		trace: 'retain-on-failure',
		viewport: { width: 1400, height: 900 },
	},
	projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
	webServer: [
		{
			command: `${join('node_modules', '.bin', 'tsx')} watch --clear-screen=false server/index.ts`,
			port: API_PORT,
			env: { API_PORT: String(API_PORT), DATA_DIR, OMPP_LIBRARY_DIR: LIBRARY_DIR, NODE_ENV: 'test' },
			reuseExistingServer: false,
			timeout: 30_000,
			stdout: 'pipe',
			stderr: 'pipe',
		},
		{
			command: `${join('node_modules', '.bin', 'vite')} --port ${WEB_PORT} --strictPort`,
			port: WEB_PORT,
			env: { API_PORT: String(API_PORT) },
			reuseExistingServer: false,
			timeout: 30_000,
			stdout: 'pipe',
			stderr: 'pipe',
		},
	],
})
