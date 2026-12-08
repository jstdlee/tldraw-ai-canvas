/**
 * Frontend API client for the local Node server (server/index.ts).
 * Model fields take a model key from the AI config; empty means the default.
 */

import { LlmUsage, takeUsageTrailer } from '../../../shared/llmUsage'
import type { FullRunReply } from '../../../shared/fullRun'
import { ModelCapability } from '../../../shared/aiConfig'
import { errorText } from '../../../shared/format/agentError'
import type {
	PipelineCodegenReply,
	PipelineCodegenRequest,
	PipelineLibraryDeriveReply,
	PipelineLibraryDeriveRequest,
	PipelineLibraryList,
	PipelineLibraryListItem,
} from '../../../shared/pipelineCodegen'
import type { DecomposeReply, DecomposeRequest } from '../../../shared/pipelineDecompose'


export interface LlmRequestSettings {
	system?: string
	temperature?: number | null
	maxTokens?: number | null
	/** Reasoning effort: 'none' | 'low' | 'medium' | 'high'. */
	thinking?: string
}

export interface GenerateTextParams extends LlmRequestSettings {
	/** Text, an image URL / data URL, or a web URL (the server reads the page). */
	input?: string
	/** Extra images, e.g. frames from a video. */
	images?: string[]
	prompt: string
	model?: string
	/** Overrides the default capability ('vision' when an image is present, else 'chat'). */
	capability?: ModelCapability
}

export interface GenerateTextResult {
	text: string
	usage?: LlmUsage
}

/**
 * Call the /api/generate-text endpoint to generate text from a multimodal AI model.
 * Falls back to a local placeholder if the worker is not available.
 */
export async function apiGenerateText(params: GenerateTextParams, signal?: AbortSignal): Promise<GenerateTextResult> {
	// Coerce input to string so the worker always receives a string
	const coercedParams = {
		...params,
		input: params.input != null ? String(params.input) : undefined,
	}
	try {
		const response = await fetch('/api/generate-text', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(coercedParams),
			signal,
		})

		if (!response.ok) {
			const err = await response.json().catch(() => ({ error: response.statusText }))
			throw new Error(errorText((err as { error?: unknown }).error) || 'Text generation failed')
		}

		return (await response.json()) as GenerateTextResult
	} catch (e) {
		throw e instanceof Error ? e : new Error(String(e))
	}
}


export type ChatContentPart = { type: 'text'; text: string } | { type: 'image'; image: string }

export interface ChatMessage {
	role: 'user' | 'assistant' | 'system'
	content: string | ChatContentPart[]
}

function visibleChat(raw: string) {
	return stripThinking(takeUsageTrailer(raw).text)
}

/**
 * Stream a chat reply from /api/chat. `onText` gets the full text so far.
 * Resolves with the final text and token usage; rejects on an error.
 */
export async function apiChatStream(
	params: { model?: string; messages: ChatMessage[] } & LlmRequestSettings,
	onText: (text: string) => void,
	signal?: AbortSignal
): Promise<{ text: string; usage?: LlmUsage }> {
	const response = await fetch('/api/chat', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(params),
		signal,
	})
	if (!response.ok || !response.body) {
		const err = await response.json().catch(() => ({ error: response.statusText }))
		throw new Error(errorText((err as { error?: unknown }).error) || 'Chat failed')
	}
	const reader = response.body.getReader()
	const decoder = new TextDecoder()
	let text = ''
	while (true) {
		const { value, done } = await reader.read()
		if (done) break
		text += decoder.decode(value, { stream: true })
		onText(visibleChat(text))
	}
	const errorAt = takeUsageTrailer(text).text.lastIndexOf('\n\n[error] ')
	if (errorAt !== -1) throw new Error(takeUsageTrailer(text).text.slice(errorAt + 10))
	const done = takeUsageTrailer(text)
	return { text: stripThinking(done.text), usage: done.usage }
}

/** Hide <think>…</think> blocks that some local models write into the text. */
export function stripThinking(text: string) {
	const withoutClosed = text.replace(/<think>[\s\S]*?<\/think>\s*/g, '')
	const open = withoutClosed.indexOf('<think>')
	return (open === -1 ? withoutClosed : withoutClosed.slice(0, open)).trimStart()
}

async function postJson<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
	const response = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
		signal,
	})
	const data = await response.json().catch(() => ({ error: response.statusText }))
	if (!response.ok) throw new Error(errorText((data as { error?: unknown }).error) || response.statusText)
	return data as T
}

export interface HttpResult {
	status: number
	ok: boolean
	contentType: string
	text: string
	imageUrl?: string
	bytes: number
	/** Response headers, one "name: value" line each. */
	headers?: string
	ms?: number
}

/** Bring an image URL, data URL, or stored image path into the image store. */
export async function apiImportImage(source: string): Promise<string> {
	const value = source.trim()
	if (value.startsWith('data:image/') || value.startsWith('/api/images/')) return value
	if (/^https?:\/\//i.test(value)) {
		const data = await postJson<{ imageUrl: string }>('/api/images/from-url', { url: value })
		return data.imageUrl
	}
	throw new Error('Paste an image, upload one, or use an image URL.')
}

/** Is this URL an image? Checked before pasting a link onto the canvas. */
export function apiProbeImage(url: string) {
	return postJson<{ isImage: boolean; mime?: string; width?: number; height?: number }>('/api/images/probe', { url })
}

export interface GenerateImageParams {
	/** Model key from the AI config; empty means the default image model. */
	model?: string
	prompt: string
	n: number
	size?: string
	/** Reference images: data URLs, /api/images/… URLs, or http(s) URLs. */
	images?: string[]
	negative?: string
	seed?: number
}

/** Generate N images from a prompt. Returns /api/images/… URLs; keys stay on the server. */
export function apiGenerateImage(params: GenerateImageParams, signal?: AbortSignal) {
	return postJson<{ images: string[] }>('/api/generate-image', params, signal)
}

/** HTTP node: the local server makes the request (no CORS limits). */
export function apiHttp(
	params: {
		method: string
		url: string
		headers?: Record<string, string>
		body?: string
		extractText?: boolean
		/** WP49: with extractText, what to read: full text, main article, or CSS selector matches. */
		extract?: 'full' | 'article' | 'selector'
		selector?: string
		attribute?: string
		/** Bearer / basic auth: `auth` picks the scheme, `authRef` (`secret:<id>`) or `authValue` gives the value. The server resolves it; the value never comes back. */
		auth?: string
		authRef?: string
		authValue?: string
	},
	signal?: AbortSignal
) {
	return postJson<HttpResult>('/api/http', params, signal)
}

export interface DownloadResult {
	path: string
	fileName: string
	contentType: string
	bytes: number
	imageUrl?: string
	text?: string
}

/** Download node: save a URL into data/downloads on this machine. */
export function apiDownload(params: { url: string; fileName?: string }) {
	return postJson<DownloadResult>('/api/download', params)
}

/** Save node: write text or an image into data/exports on this machine. `mode`: new file (the
 * default, "-2"/"-3" suffixed on a collision) / overwrite (always the same path) / append (one
 * line/row per run). `name` fills a `{{name}}` in `fileName`. */
export function apiSave(params: { content: string; fileName?: string; mode?: 'new' | 'overwrite' | 'append'; name?: string }) {
	return postJson<{ path: string; bytes: number }>('/api/save', params)
}

export interface JevResult {
	type: 'noul' | 'choice' | 'score'
	answer: string
	probabilities: Record<string, number>
	confidence: number | null
	source: string
}

/** JEV decision: System One API, or a chat model asked for probabilities. */
export function apiJev(
	params: {
		model?: string
		type: 'noul' | 'choice' | 'score'
		question: string
		context?: string
		options?: string[]
		levels?: string[]
	},
	signal?: AbortSignal
) {
	return postJson<JevResult>('/api/jev', params, signal)
}

/** Network tools on the local server: ping, traceroute, dig, whois, ports, subnet… */
export function apiNetTool(params: { tool: string; target: string; option?: string }) {
	return postJson<{ output: string; ms: number }>('/api/nettool', params)
}

/** Save a key to the server's secret store; the node only ever keeps the returned ref. */
export async function apiSaveSecret(value: string): Promise<string> {
	return (await postJson<{ ref: string }>('/api/secrets', { value })).ref
}

/** List the models a provider (saved or ad-hoc) serves, e.g. for the Model provider card. */
export function apiProviderModels(provider: { kind: string; baseURL?: string; keyRef?: string; accountId?: string }) {
	return postJson<{ models: { id: string; label?: string; vision?: boolean; image?: boolean }[] }>(
		'/api/providers/models',
		{ provider: { id: 'adhoc', name: 'adhoc', enabled: true, ...provider } }
	)
}

// --- Web search (WP24): Exa, Tavily, Brave ----------------------------------

export interface SearchResultItem {
	title: string
	url: string
	snippet: string
	published?: string
	score?: number
	content?: string
}

export interface SearchOptions {
	tavilyDepth?: 'basic' | 'advanced'
	tavilyIncludeAnswer?: boolean
	exaIncludeText?: boolean
}

export interface SearchParams {
	provider: 'exa' | 'tavily' | 'brave'
	query: string
	/** The card's own saved key; falls back to the provider default from the AI providers dialog. */
	keyRef?: string
	count?: number
	options?: SearchOptions
}

export interface SearchResult {
	results: SearchResultItem[]
	provider: string
	ms: number
	answer?: string
}

/** Web search node: the local server calls Exa/Tavily/Brave (keys never reach the browser). */
export function apiSearch(params: SearchParams, signal?: AbortSignal) {
	return postJson<SearchResult>('/api/search', params, signal)
}

// --- WP31: Agent card -------------------------------------------------------

export interface AgentRunParams {
	task: string
	context?: string
	model?: string
	search?: string[]
	mcpServers?: string[]
	skills?: string[]
	systemPrompt?: string
	maxSteps?: number
}

/** One event from `POST /api/agent/run` (shape mirrors `server/agent/types.ts`'s `AgentRunEvent`). */
export type AgentRunEvent =
	| { type: 'step_start'; step: number }
	| { type: 'tool_call'; step: number; toolCallId: string; name: string; argsPreview: string }
	| { type: 'tool_result'; step: number; toolCallId: string; name: string; resultPreview: string; isError: boolean }
	| { type: 'text_delta'; step: number; delta: string }
	| { type: 'final'; output: string; steps: unknown[] }
	| { type: 'error'; message: string; steps: unknown[] }

/** Agent card: streams SSE progress events from the pi-agent-core run on the server. */
export async function* apiAgentRun(params: AgentRunParams, signal?: AbortSignal): AsyncGenerator<AgentRunEvent> {
	const res = await fetch('/api/agent/run', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(params),
		signal,
	})
	if (!res.body) {
		const err = await res.json().catch(() => ({ error: res.statusText }))
		throw new Error(errorText((err as { error?: unknown }).error) || 'Agent run failed')
	}
	const reader = res.body.getReader()
	const decoder = new TextDecoder()
	let buffer = ''
	try {
		while (true) {
			const { value, done } = await reader.read()
			if (done) break
			buffer += decoder.decode(value, { stream: true })
			const chunks = buffer.split('\n\n')
			buffer = chunks.pop() || ''
			for (const chunk of chunks) {
				const match = chunk.match(/^data: (.+)$/m)
				if (!match) continue
				yield JSON.parse(match[1]) as AgentRunEvent
			}
		}
	} finally {
		reader.releaseLock()
	}
}

// --- Exec: local code execution for Code cards (M1 seam S4) ------------------

/** A python run's structured reply (the worker's protocol; see server/exec.ts). */
export interface ExecPythonResult {
	ok: boolean
	kind?: 'table' | 'outputs' | 'value'
	columns?: string[]
	rows?: Record<string, unknown>[]
	rowCount?: number
	outputs?: Record<string, string | null>
	value?: unknown
	stdout?: string
	error?: string
}

/** Run python on the local machine (repo venv + pandas): the input table travels
 * as CSV text (`csv`) and the code runs against it as `__df` (named inputs in `inputs`). */
export function apiExecPython(
	params: {
		code: string
		/** The wired input's table text (CSV content, not a path). */
		csv?: string
		inputs?: Record<string, string | null>
		outNames?: string[]
		timeoutMs?: number
	},
	signal?: AbortSignal
): Promise<ExecPythonResult> {
	return postJson<ExecPythonResult>('/api/exec/python', params, signal)
}

/** A js/ts run's structured reply from the moejs sidecar. */
export interface ExecJsResult {
	ok: boolean
	result?: unknown
	logs?: string[]
	error?: string
}

/** Run js/ts on the local machine (execd sidecar); the code's convention is
 * `export default (async) function run(inputs) { … }` — the server wraps it. */
export function apiExecJs(
	params: {
		code: string
		lang: 'js' | 'ts'
		input?: Record<string, unknown>
		timeoutMs?: number
	},
	signal?: AbortSignal
): Promise<ExecJsResult> {
	return postJson<ExecJsResult>('/api/exec/js', params, signal)
}

// --- Pipeline codegen (M3a): the Code card's AI generate/repair channel -------

/**
 * Ask the server's codegen channel to turn a task into code + a declared output
 * schema + a fixture sample (and — once the flow's repair loop is in — to repair
 * it through fixture failures, ≤3 rounds). Structured reply either way.
 */
export function apiPipelineCodegen(
	params: PipelineCodegenRequest,
	signal?: AbortSignal
): Promise<PipelineCodegenReply> {
	return postJson<PipelineCodegenReply>('/api/pipeline/codegen', params, signal)
}

// --- Pipeline decompose (M3b, scene 3): one sentence → the whole graph --------

/** Ask the server's decompose channel to turn one task into a validated graph draft. */
export function apiPipelineDecompose(params: DecomposeRequest, signal?: AbortSignal): Promise<DecomposeReply> {
	return postJson<DecomposeReply>('/api/pipeline/decompose', params, signal)
}

// --- Pipeline library (M3b, scene 4): the picker list + the derive flow --------

/** The library entries the Code card's "derive from library" picker lists (M4: + promotion fields). */
export async function apiPipelineLibraryList(): Promise<PipelineLibraryList> {
	const response = await fetch('/api/pipeline/library')
	if (!response.ok) throw new Error(response.statusText)
	return (await response.json()) as PipelineLibraryList
}

/** Derive a library item into a new code draft + a new version-chain entry. */
export function apiPipelineLibraryDerive(
	params: PipelineLibraryDeriveRequest,
	signal?: AbortSignal
): Promise<PipelineLibraryDeriveReply> {
	return postJson<PipelineLibraryDeriveReply>('/api/pipeline/library/derive', params, signal)
}

// --- M5: Full run (the whole graph on the server) + the declared data dir ----

export function apiPipelineFullRun(
	graph: { nodes: { id: string; type: string; props: Record<string, unknown> }[]; edges: { from: string; fromPort: string; to: string; toPort: string }[] },
	signal?: AbortSignal
): Promise<FullRunReply> {
	return postJson<FullRunReply>('/api/pipeline/fullrun', graph, signal)
}

/** A data/ file entry (read_csv file mode's picker list). */
export interface DataFileEntry {
	name: string
	size: number
	mtimeMs: number
}

export async function apiPipelineDataFiles(): Promise<{ files: DataFileEntry[] }> {
	const response = await fetch('/api/pipeline/data-files')
	if (!response.ok) throw new Error(response.statusText)
	return (await response.json()) as { files: DataFileEntry[] }
}

/** The file's head as table text — the ≤10k preview window, never the whole file. */
export function apiPipelineDataFile(path: string, maxRows = 10000, signal?: AbortSignal): Promise<{ csv: string; rowCount: number; truncated: boolean }> {
	const query = new URLSearchParams({ path, maxRows: String(maxRows) })
	return fetchJson(`/api/pipeline/data-file?${query}`, signal) as Promise<{ csv: string; rowCount: number; truncated: boolean }>
}

async function fetchJson(url: string, signal?: AbortSignal): Promise<unknown> {
	const response = await fetch(url, { signal })
	const data = (await response.json()) as { error?: string }
	if (!response.ok) throw new Error(data.error || response.statusText)
	return data
}

// --- Pipeline library promotion (M4): the nomination's human nod ---------------

/** Mark a library entry a builtin candidate (the real promotion stays a human follow-up). */
export async function apiPipelineLibraryNominate(id: string): Promise<{ ok: boolean; file?: string; error?: string }> {
	const response = await fetch('/api/pipeline/library/nominate', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ id }),
	})
	return (await response.json()) as { ok: boolean; file?: string; error?: string }
}
