import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { generateText, ModelMessage, smoothStream, streamText, UserContent } from 'ai'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { PublicAIConfig } from '../shared/aiConfig'
import { normalizeLlmUsage } from '../shared/llmUsage'
import { AgentPrompt } from '../shared/types/AgentPrompt'
import { streamAgentActions } from './agent/AgentService'
import {
	ClientAIConfig,
	ConfigError,
	loadConfig,
	mergeClientConfig,
	resolveModel,
	resolveModelRef,
	saveConfig,
	toPublicConfig,
} from './config'
import { createSecret, deleteSecret, getSecretValue } from './secretsStore'
import { DbError, getSchema, normalizeConn, runQuery, testConnection } from './db'
import { DbConn } from '../shared/dbConn'
import { resolveSecret } from '../shared/secrets'
import { execJs, execPython, type ExecJsInput, type ExecPythonInput } from './exec'
import { stopExecProcesses, warmUpExecProcesses } from './execProcesses'
import { handlePipelineCodegen, handlePipelineLibraryDerive, RequestError, validateCodegenRequest, validateLibraryDeriveRequest } from './pipelineCodegen'
import { handlePipelineDecompose, validateDecomposeRequest } from './pipelineDecompose'
import { listDataFiles, readDataFilePreview } from './dataFiles'
import { fullRun } from './fullRun'
import { validateFullRunRequest } from '../shared/fullRun'
import { libraryDir, loadLibraryEntries } from './codeLibrary'
import { loadUsageRecord, markEntryBuiltinCandidate, PROMOTION_THRESHOLD, usageCountForEntry } from './codeLibraryUsage'
import { SearchOptions, SearchProviderId } from '../shared/search'
import { runSearch } from './search'
import { loadSearchConfig, saveSearchConfig, SearchConfig } from './searchConfig'
import { importRemoteImage, probeImageUrl, readImage, resolveImage, saveImage, toDataUrl } from './images'
import { generateImage, ImageGenParams } from './imageGen'
import { isValidFileId, MAX_FILE_BYTES, readFile, saveFile } from './files'
import { downloadUrl, httpRequest, HttpRequestInput, saveContent, unfurl } from './http'
import { deleteCustomNode, listCustomNodes, readCustomNode, saveCustomNode } from './customNodes'
import { decide, JevRequest } from './jev'
import { NET_TOOLS, NetTool, runNetTool } from './nettools'
import { apiKeyOrLocalPlaceholder, getLanguageModel, getProviderOptions, listProviderModels, ProviderModelInfo } from './llm'
import { guessCapabilities, ModelCapability, ModelConfig } from '../shared/aiConfig'
import { registerBatchRoutes } from './batchRoutes'
import { embedTexts, listVoices, resolveAudio, saveSpeech, synthesizeSpeech, transcribeAudio } from './aiServices'
import { checkModelsHealth } from './modelHealth'
import { McpConfig, McpServerConfig, toPublicMcpConfig } from '../shared/mcpConfig'
import { loadMcpConfig, saveMcpConfig } from './mcpStore'
import { listMcpTools } from './mcp'
import { scanSkills } from './skills'
import { toPiModel } from './agent/model'
import { buildMcpTools, buildSearchTools, buildSkillTools, skillsSystemPromptBlock } from './agent/tools'
import { runAgent } from './agent/runner'
import { AgentRunRequest, MAX_RUN_MS } from './agent/types'
import { errorText } from '../shared/format/agentError'

const PORT = Number(process.env.API_PORT ?? 8790)
const HOST = process.env.HOST ?? '127.0.0.1'
const PROD = process.env.NODE_ENV === 'production'

// Exported for tests (vitest drives routes through `app.fetch`).
export const app = new Hono()

// ---------------------------------------------------------------------------
// Local-only guard. The server holds API keys and calls URLs from the config,
// so only pages served from this machine may use it: reject other Host names
// (DNS rebinding) and requests from other web origins (CSRF).
// ---------------------------------------------------------------------------
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/
app.use('*', async (c, next) => {
	const host = c.req.header('host') ?? ''
	if (!LOCAL_HOST.test(host) && !process.env.ALLOW_HOST?.split(',').includes(host)) {
		return c.text('Forbidden host', 403)
	}
	const origin = c.req.header('origin')
	if (origin) {
		// 'null' comes from sandboxed frames and file:// pages: never trusted with a mutating call.
		if (origin === 'null') {
			if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return c.text('Forbidden origin', 403)
		} else {
			const originHost = origin.replace(/^https?:\/\//, '')
			if (!LOCAL_HOST.test(originHost) && !process.env.ALLOW_HOST?.split(',').includes(originHost)) {
				return c.text('Forbidden origin', 403)
			}
		}
	}
	// A cross-site form can POST text/plain without a preflight; require real JSON for JSON routes.
	if ((c.req.method === 'POST' || c.req.method === 'PUT') && c.req.path.startsWith('/api/')) {
		const type = c.req.header('content-type') ?? ''
		const raw = c.req.path.startsWith('/api/images/') || c.req.path.startsWith('/api/files/') // image/file uploads send raw bytes
		if (!raw && !type.includes('application/json')) return c.text('Expected application/json', 415)
	}
	await next()
})

app.onError((err, c) => {
	const status = err instanceof ConfigError || err instanceof DbError || err instanceof RequestError ? 400 : 500
	if (status === 500) console.error(err)
	return c.json({ error: err.message ?? String(err) }, status)
})

app.get('/api/health', (c) => c.json({ ok: true }))

// --- AI config -------------------------------------------------------------

app.get('/api/config', (c) => c.json(toPublicConfig(loadConfig())))

app.put('/api/config', async (c) => {
	const incoming = (await c.req.json()) as ClientAIConfig
	const config = mergeClientConfig(incoming)
	saveConfig(config)
	return c.json(toPublicConfig(config))
})

/** Live model lists per provider (cached 60 s); cleared by a manual fetch or ?refresh=1. */
const liveCache = new Map<string, { at: number; models: ProviderModelInfo[] }>()

/** List the models a (possibly unsaved) provider serves. */
app.post('/api/providers/models', async (c) => {
	const body = (await c.req.json()) as {
		provider: PublicAIConfig['providers'][number] & { apiKey?: string; keyRef?: string }
	}
	const stored = loadConfig().providers.find((p) => p.id === body.provider.id)
	const { hasApiKey: _h, keyRef, ...provider } = body.provider
	const apiKey = provider.apiKey || (keyRef ? resolveSecret(keyRef, process.env, getSecretValue) : undefined) || stored?.apiKey
	const models = await listProviderModels({ ...provider, apiKey })
	// A manual fetch means the user wants fresh lists everywhere: drop the menus' cache too.
	liveCache.clear()
	return c.json({ models })
})

// --- Secrets: keys saved from a node never stay on the canvas ---------------

app.post('/api/secrets', async (c) => {
	const body = (await c.req.json()) as { value?: string }
	const value = (body.value ?? '').trim()
	if (!value) throw new ConfigError('value is required')
	return c.json({ ref: `secret:${createSecret(value)}` })
})

app.delete('/api/secrets/:id', (c) => {
	deleteSecret(c.req.param('id'))
	return c.json({ ok: true })
})

/** Live model lists from every enabled provider, for the model dropdowns (see liveCache). */
app.get('/api/models', async (c) => {
	const config = loadConfig()
	if (c.req.query('refresh')) liveCache.clear()
	const results = await Promise.all(
		config.providers
			.filter((p) => p.enabled)
			.map(async (provider) => {
				const cacheKey = `${provider.id}|${provider.baseURL}|${provider.kind}`
				const hit = liveCache.get(cacheKey)
				let models = hit && Date.now() - hit.at < 60_000 ? hit.models : null
				let error: string | undefined
				if (!models) {
					try {
						models = await listProviderModels(provider)
						liveCache.set(cacheKey, { at: Date.now(), models })
					} catch (e) {
						error = errorMessage(e)
						models = []
					}
				}
				return {
					providerId: provider.id,
					providerName: provider.name,
					error,
					models: models.map((m) => {
						let caps: ModelCapability[] = guessCapabilities(provider.kind, m.id)
						if (m.vision !== undefined && caps.includes('chat')) {
							caps = caps.filter((x) => x !== 'vision')
							if (m.vision) caps.push('vision')
						}
						if (m.image !== undefined) {
							caps = caps.filter((x) => x !== 'image')
							if (m.image) caps.push('image')
						}
						// Any chat model may drive the agent or answer JEV questions; the user decides.
						if (caps.includes('chat') && !caps.includes('agent')) caps.push('agent')
						if (caps.includes('chat') && !caps.includes('jev')) caps.push('jev')
						return { key: `${provider.id}/${m.id}`, model: m.id, label: m.label ?? m.id, capabilities: caps }
					}),
				}
			})
	)
	return c.json({ providers: results })
})

/** Default-model health (WP14 Part C): one tiny request per capability, cached 10 min. */
app.get('/api/models/health', async (c) => {
	const force = c.req.query('force') === '1'
	return c.json(await checkModelsHealth(force))
})

// --- Exec: local code execution for Code cards (M1 seam S6) ------------------

app.post('/api/exec/python', async (c) => {
	const input = (await c.req.json()) as ExecPythonInput
	return c.json(await execPython(input))
})

app.post('/api/exec/js', async (c) => {
	const input = (await c.req.json()) as ExecJsInput
	return c.json(await execJs(input))
})

// --- Pipeline codegen (M3a): the Code card's AI generate/repair channel -------

app.post('/api/pipeline/codegen', async (c) => {
	const request = validateCodegenRequest(await c.req.json())
	return c.json(await handlePipelineCodegen(request))
})

// --- M5: the declared data directory (read_csv file mode) --------------------

app.get('/api/pipeline/data-files', async (c) => {
	return c.json({ files: await listDataFiles() })
})

// The card's daily preview: the file's head, ≤ maxRows rows (10k by default) —
// exactly the table text the browser always got, never the whole file.
app.get('/api/pipeline/data-file', async (c) => {
	const path = c.req.query('path') ?? ''
	const maxRows = Number(c.req.query('maxRows') ?? '10000')
	return c.json(await readDataFilePreview(path, Number.isFinite(maxRows) ? maxRows : 10000))
})

// --- M5: Full run — the whole graph executed on the server -------------------

app.post('/api/pipeline/fullrun', async (c) => {
	const verdict = validateFullRunRequest(await c.req.json())
	if (!verdict.ok || !verdict.request) {
		return c.json({ ok: false, error: `bad graph: ${verdict.problems.join('; ')}`, nodes: [], totalMs: 0, cacheHits: 0 }, 400)
	}
	try {
		return c.json(await fullRun(verdict.request.nodes, verdict.request.edges))
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		return c.json({ ok: false, error: message, nodes: [], totalMs: 0, cacheHits: 0 }, 400)
	}
})

// --- Pipeline decompose (M3b, scene 3): one sentence → a validated node graph --

app.post('/api/pipeline/decompose', async (c) => {
	const request = validateDecomposeRequest(await c.req.json())
	return c.json(await handlePipelineDecompose(request))
})

// --- Pipeline library (M3b, scene 4): the picker list + the derive flow --------

app.get('/api/pipeline/library', (c) => {
	const entries = loadLibraryEntries(libraryDir()).sort((a, b) => {
		// Newest version first within a family, families alphabetical by name.
		return a.name.localeCompare(b.name) || (b.version ?? 1) - (a.version ?? 1)
	})
	// M4 (promotion): the usage record rides along — the picker's nomination area is
	// data-driven by these two fields (verified-use counts + the human's builtin mark).
	const usage = loadUsageRecord(libraryDir())
	return c.json({
		promotionThreshold: PROMOTION_THRESHOLD,
		entries: entries.map((e) => ({
			id: e.id,
			name: e.name,
			lang: e.lang,
			version: e.version,
			parentId: e.parentId,
			description: e.description,
			outputSchema: e.outputSchema,
			uses: usageCountForEntry(usage, e),
			builtinCandidate: e.builtinCandidate === true,
		})),
	})
})

// M4 (promotion): the human nod. Marking a builtin candidate writes the flag into
// the entry's own file — the real builtin promotion stays the manual follow-up the
// PLAN assigns to a person.
app.post('/api/pipeline/library/nominate', async (c) => {
	const body = (await c.req.json().catch(() => null)) as { id?: unknown } | null
	const id = typeof body?.id === 'string' ? body.id.trim() : ''
	if (!id) return c.json({ ok: false, error: 'id (the library entry to mark) is required' }, 400)
	const file = markEntryBuiltinCandidate(libraryDir(), id)
	if (!file) return c.json({ ok: false, error: `no library entry "${id}"` }, 404)
	return c.json({ ok: true, file })
})

app.post('/api/pipeline/library/derive', async (c) => {
	const request = validateLibraryDeriveRequest(await c.req.json())
	return c.json(await handlePipelineLibraryDerive(request))
})

// --- Web: HTTP request, download, save, link preview -------------------------

app.post('/api/http', async (c) =>
	c.json(await httpRequest({ ...((await c.req.json()) as HttpRequestInput), signal: c.req.raw.signal }))
)

app.post('/api/download', async (c) => {
	const body = (await c.req.json()) as { url: string; fileName?: string }
	return c.json(await downloadUrl(body.url, body.fileName))
})

app.post('/api/save', async (c) => {
	const body = (await c.req.json()) as { content: string; fileName?: string; mode?: 'new' | 'overwrite' | 'append'; name?: string }
	if (typeof body.content !== 'string' || !body.content) throw new ConfigError('Nothing to save')
	return c.json(await saveContent(body.content, body.fileName, { mode: body.mode, name: body.name }))
})

app.get('/api/unfurl', async (c) => {
	const url = c.req.query('url')
	if (!url) throw new ConfigError('url is required')
	return c.json(await unfurl(url))
})

// --- Web search (WP24): Exa, Tavily, Brave ----------------------------------

app.get('/api/search-config', (c) => c.json(loadSearchConfig()))

app.put('/api/search-config', async (c) => {
	const body = (await c.req.json()) as SearchConfig
	const next: SearchConfig = {}
	for (const id of ['exa', 'tavily', 'brave'] as const) {
		if (body[id]?.keyRef) next[id] = { keyRef: body[id]!.keyRef }
	}
	saveSearchConfig(next)
	return c.json(next)
})

app.post('/api/search', async (c) => {
	const body = (await c.req.json()) as {
		provider: SearchProviderId
		query: string
		keyRef?: string
		count?: number
		options?: SearchOptions
	}
	return c.json(await runSearch({ ...body, signal: c.req.raw.signal }))
})

// --- MCP servers (WP31 Part B) ----------------------------------------------

app.get('/api/mcp-config', (c) => c.json(toPublicMcpConfig(loadMcpConfig())))

app.put('/api/mcp-config', async (c) => {
	const body = (await c.req.json()) as McpConfig
	saveMcpConfig(body)
	return c.json(toPublicMcpConfig(loadMcpConfig()))
})

app.post('/api/mcp-config/test', async (c) => {
	const body = (await c.req.json()) as { server: McpServerConfig }
	const tools = await listMcpTools(body.server, c.req.raw.signal)
	return c.json({ tools })
})

// --- Skills (WP31 Part A/C) -------------------------------------------------

app.get('/api/skills', (c) => c.json({ skills: scanSkills() }))
app.post('/api/skills/rescan', (c) => c.json({ skills: scanSkills() }))

// --- Agent card (WP31 Part C): pi-agent-core + pi-ai, search + MCP + skills --

app.post('/api/agent/run', async (c) => {
	const body = (await c.req.json()) as AgentRunRequest
	if (!body.task?.trim()) throw new ConfigError('task is required')
	const { model: modelConfig, provider } = resolveModelRef(body.model, 'agent')
	// AI-01/FLOW-01/GAPS-03: `pi-ai`'s model layer (unlike the `ai` SDK path every other LLM
	// card uses) hard-requires a truthy key and throws "No API key for provider" when it's
	// missing — even for a local/self-hosted router that needs no auth. Same placeholder rule
	// as `server/llm.ts`'s `getLanguageModel`.
	const apiKey = apiKeyOrLocalPlaceholder(provider)
	const piModel = toPiModel(provider, modelConfig)

	const searchChoices = (body.search ?? []).map((p) => ({ provider: p, keyRef: loadSearchConfig()[p]?.keyRef }))
	const mcpServers = loadMcpConfig().filter((s) => s.enabled && (body.mcpServers ?? []).includes(s.id))
	const allSkills = scanSkills()
	const chosenSkills = allSkills.filter((s) => (body.skills ?? []).includes(s.id))

	return streamSSE(c, async (stream) => {
		const abort = new AbortController()
		stream.onAbort(() => abort.abort())
		try {
			const mcpTools = await buildMcpTools(mcpServers, abort.signal)
			const tools = [...buildSearchTools(searchChoices), ...mcpTools, ...buildSkillTools(chosenSkills)]
			const systemPrompt =
				(body.systemPrompt?.trim() || 'You are a helpful agent embedded in a node-based canvas workflow.') +
				skillsSystemPromptBlock(chosenSkills)
			for await (const event of runAgent({
				model: piModel,
				apiKey,
				systemPrompt,
				task: body.task,
				context: body.context,
				tools,
				maxSteps: body.maxSteps,
				maxRunMs: MAX_RUN_MS,
				signal: abort.signal,
			})) {
				await stream.writeSSE({ data: JSON.stringify(event) })
			}
		} catch (e: any) {
			if (abort.signal.aborted) return
			console.error('Agent run error:', e)
			await stream.writeSSE({ data: JSON.stringify({ type: 'error', message: errorMessage(e), steps: [] }) })
		}
	})
})

// --- Agent (canvas-editing chat) -------------------------------------------

app.post('/stream', async (c) => {
	const prompt = (await c.req.json()) as AgentPrompt
	const abort = new AbortController()
	return streamSSE(c, async (stream) => {
		stream.onAbort(() => abort.abort())
		try {
			for await (const change of streamAgentActions(prompt, abort.signal)) {
				await stream.writeSSE({ data: JSON.stringify(change) })
			}
		} catch (e: any) {
			if (abort.signal.aborted) return
			console.error('Agent stream error:', e)
			await stream.writeSSE({ data: JSON.stringify({ error: errorMessage(e) }) })
		}
	})
})

// --- Chat (branching chat nodes, chat with sketches) -------------------------

/** Local image URLs mean nothing to a model; inline them as bytes. */
async function inlineImages(messages: ModelMessage[]): Promise<ModelMessage[]> {
	return Promise.all(
		messages.map(async (m) => {
			if (m.role !== 'user' || typeof m.content === 'string') return m
			const content: UserContent = await Promise.all(
				m.content.map(async (part) => {
					if (part.type !== 'image' || typeof part.image !== 'string') return part
					if (part.image.startsWith('http://') || part.image.startsWith('https://')) {
						if (!part.image.includes('/api/images/')) return part
					}
					const img = await resolveImage(part.image)
					return { type: 'image' as const, image: img.bytes, mediaType: img.mime }
				})
			)
			return { ...m, content }
		})
	)
}

function hasImages(messages: ModelMessage[]) {
	return messages.some(
		(m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image')
	)
}

app.post('/api/chat', async (c) => {
	const body = (await c.req.json()) as {
		model?: string
		messages: ModelMessage[]
		system?: string
		temperature?: number | null
		maxTokens?: number | null
		thinking?: string
	}
	const messages = await inlineImages(body.messages)
	const { model, provider } = resolveModelRef(body.model, hasImages(messages) ? 'vision' : 'chat')
	const started = Date.now()
	const result = streamText({
		model: getLanguageModel(provider, model),
		system: body.system || undefined,
		messages,
		...(body.temperature != null ? { temperature: body.temperature } : {}),
		maxOutputTokens: body.maxTokens || model.maxOutputTokens,
		providerOptions: getProviderOptions(provider, withThinking(model, body.thinking)),
		experimental_transform: smoothStream(),
		abortSignal: c.req.raw.signal,
	})
	// Send reasoning-free text only; errors arrive as a final line.
	const encoder = new TextEncoder()
	const stream = new ReadableStream({
		async start(controller) {
			try {
				for await (const text of result.textStream) controller.enqueue(encoder.encode(text))
			} catch (e) {
				controller.enqueue(encoder.encode(`\n\n[error] ${errorMessage(e)}`))
			}
			try {
				const usage = normalizeLlmUsage(await result.usage, Date.now() - started)
				controller.enqueue(encoder.encode(`\n\n[usage] ${JSON.stringify(usage)}`))
			} catch {
				// A failed call may have no usage. The error line is enough.
			}
			controller.close()
		},
	})
	return new Response(stream, {
		headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Model': model.key },
	})
})

/**
 * Turn a node input into model content: images stay images; a URL is fetched
 * (image → image, web page → its readable text); anything else is text.
 */
async function inputToContent(input: string): Promise<{ images: { bytes: Uint8Array; mime: string }[]; text: string }> {
	const value = input.trim()
	if (/^(data:image\/|\/api\/images\/)/.test(value)) return { images: [await resolveImage(value)], text: '' }
	if (/^https?:\/\/\S+$/.test(value)) {
		const page = await httpRequest({ url: value, extractText: true })
		if (page.imageUrl) return { images: [await resolveImage(page.imageUrl)], text: '' }
		if (!page.ok) throw new ConfigError(`Fetching ${value} failed: HTTP ${page.status}`)
		return { images: [], text: `Content of ${value}:\n${page.text.slice(0, 60_000)}` }
	}
	return { images: [], text: input }
}

/** Generate Text / AI text / Summarize nodes: optional input (text, URL, image, frames) + prompt -> text. */
app.post('/api/generate-text', async (c) => {
	const body = (await c.req.json()) as {
		input?: string
		/** Extra images, e.g. frames taken from a video. */
		images?: string[]
		prompt: string
		model?: string
		system?: string
		temperature?: number | null
		maxTokens?: number | null
		thinking?: string
		/** Overrides the default capability ('vision' when images are present, else 'chat'). */
		capability?: ModelCapability
	}
	if (!body.prompt) throw new ConfigError('prompt is required')
	const { images, text } = body.input ? await inputToContent(String(body.input)) : { images: [], text: '' }
	for (const extra of (body.images ?? []).slice(0, 12)) images.push(await resolveImage(extra))
	const content: UserContent = images.map((img) => ({ type: 'image' as const, image: img.bytes, mediaType: img.mime }))
	content.push({ type: 'text', text: text ? `Input:\n${text}\n\n${body.prompt}` : body.prompt })
	const { model, provider } = resolveModelRef(body.model, body.capability ?? (images.length ? 'vision' : 'chat'))
	const started = Date.now()
	const generated = await generateText({
		model: getLanguageModel(provider, model),
		system: body.system || undefined,
		messages: [{ role: 'user', content }],
		...(body.temperature != null ? { temperature: body.temperature } : {}),
		maxOutputTokens: body.maxTokens || model.maxOutputTokens || 4096,
		providerOptions: getProviderOptions(provider, withThinking(model, body.thinking)),
		abortSignal: c.req.raw.signal,
	})
	return c.json({
		text: stripThink(generated.text),
		usage: normalizeLlmUsage(generated.usage, Date.now() - started),
	})
})

// --- WP50: embeddings, speech to text, text to speech -------------------------

/** Document Q&A: embed chunk texts (or a question) with the embed model. */
app.post('/api/embed', async (c) => {
	const body = (await c.req.json()) as { model?: string; texts?: unknown }
	const texts = Array.isArray(body.texts) ? body.texts.map((t) => String(t ?? '')) : []
	if (!texts.length) throw new ConfigError('texts is required')
	if (texts.length > 4096) throw new ConfigError('Too many texts in one request (limit 4096).')
	const { model, provider } = resolveModelRef(body.model, 'embed')
	const vectors = await embedTexts(provider, model, texts, c.req.raw.signal)
	return c.json({ model: model.key, vectors })
})

/** Speech to text: audio from a data URL, a stored file or a URL. */
app.post('/api/transcribe', async (c) => {
	const body = (await c.req.json()) as { model?: string; audio?: string; language?: string }
	const { model, provider } = resolveModelRef(body.model, 'stt')
	const audio = await resolveAudio(String(body.audio ?? ''), c.req.raw.signal)
	const transcript = await transcribeAudio(provider, model, audio, { language: body.language }, c.req.raw.signal)
	return c.json({ ...transcript, model: model.key })
})

/** Text to speech: the audio is saved in the file store and served from /api/files/<id>. */
app.post('/api/speech', async (c) => {
	const body = (await c.req.json()) as { model?: string; text?: string; voice?: string; format?: string }
	const { model, provider } = resolveModelRef(body.model, 'tts')
	const format = body.format === 'wav' ? 'wav' : 'mp3'
	const audio = await synthesizeSpeech(provider, model, { text: String(body.text ?? ''), voice: body.voice, format }, c.req.raw.signal)
	return c.json({ ...saveSpeech(audio.bytes, audio.mime, format), model: model.key })
})

/** Voice names for the Text to speech card's suggestions. */
app.post('/api/speech/voices', async (c) => {
	const body = (await c.req.json()) as { model?: string }
	const { model, provider } = resolveModelRef(body.model, 'tts')
	return c.json({ voices: await listVoices(provider, model, c.req.raw.signal) })
})

// --- Custom nodes (saved packed groups) -------------------------------------

app.get('/api/custom-nodes', (c) => c.json({ nodes: listCustomNodes() }))
app.get('/api/custom-nodes/:id', (c) => c.json(readCustomNode(c.req.param('id'))))
app.post('/api/custom-nodes', async (c) => c.json(saveCustomNode(await c.req.json())))
app.delete('/api/custom-nodes/:id', (c) => {
	deleteCustomNode(c.req.param('id'))
	return c.json({ ok: true })
})

// --- JEV decisions ---------------------------------------------------------------

app.post('/api/jev', async (c) => c.json(await decide((await c.req.json()) as JevRequest, c.req.raw.signal)))

// --- Network tools ---------------------------------------------------------------

app.post('/api/nettool', async (c) => {
	const body = (await c.req.json()) as { tool: NetTool; target?: string; option?: string }
	if (!NET_TOOLS.includes(body.tool)) throw new ConfigError(`Unknown tool ${body.tool}`)
	const started = Date.now()
	const output = await runNetTool(body.tool, body.target ?? '', body.option ?? '')
	return c.json({ output, ms: Date.now() - started })
})

// --- Local image store -----------------------------------------------------

app.post('/api/images/from-url', async (c) => {
	const body = (await c.req.json()) as { url?: string }
	if (!body.url?.trim()) throw new ConfigError('url is required')
	return c.json({ imageUrl: await importRemoteImage(body.url) })
})

/** Is this URL an image? Used before pasting a link, and by "Read from". */
app.post('/api/images/probe', async (c) => {
	const body = (await c.req.json()) as { url?: string }
	if (!body.url?.trim()) throw new ConfigError('url is required')
	return c.json(await probeImageUrl(body.url.trim()))
})

app.post('/api/generate-image', async (c) => {
	const body = (await c.req.json()) as {
		model?: string
		prompt?: string
		n?: number
		size?: string
		images?: string[]
		negative?: string
		seed?: number
	}
	const { model, provider } = resolveModelRef(body.model, 'image')
	const images = await generateImage(
		provider,
		model,
		{
			prompt: body.prompt ?? '',
			n: body.n ?? 1,
			size: body.size,
			images: body.images,
			negative: body.negative,
			seed: body.seed,
		} satisfies ImageGenParams,
		c.req.raw.signal
	)
	return c.json(images)
})

app.post('/api/images/:imageId', async (c) => {
	const mime = c.req.header('content-type') ?? 'image/png'
	if (!mime.startsWith('image/')) return c.json({ error: 'Invalid content type' }, 400)
	const imageId = c.req.param('imageId')
	if (!readImage(imageId)) {
		saveImage(new Uint8Array(await c.req.arrayBuffer()), mime.split(';')[0], imageId)
	}
	return c.json({ ok: true })
})

app.get('/api/images/:imageId', (c) => {
	const image = readImage(c.req.param('imageId'))
	if (!image) return c.text('Not found', 404)
	return new Response(new Uint8Array(image.bytes), {
		headers: { 'Content-Type': image.mime, 'Cache-Control': 'public, max-age=31536000, immutable' },
	})
})

/** Data URL of a stored image (used when the canvas embeds a result as an asset). */
app.get('/api/images/:imageId/data-url', (c) => {
	const image = readImage(c.req.param('imageId'))
	if (!image) return c.text('Not found', 404)
	return c.text(toDataUrl(image))
})

// --- External databases: Postgres and DuckDB (WP13) -------------------------

/** The conn to send back to the client when a pasted URL was split into fields + a secret. */
function normalizedConnPayload(conn: DbConn) {
	const normalized = normalizeConn(conn)
	return normalized === conn ? undefined : normalized
}

app.post('/api/db/test', async (c) => {
	const body = (await c.req.json()) as { conn: DbConn }
	if (!body?.conn) throw new ConfigError('conn is required')
	const result = await testConnection(body.conn)
	const normalizedConn = normalizedConnPayload(body.conn)
	return c.json(normalizedConn ? { ...result, normalizedConn } : result)
})

app.post('/api/db/schema', async (c) => {
	const body = (await c.req.json()) as { conn: DbConn }
	if (!body?.conn) throw new ConfigError('conn is required')
	const result = await getSchema(body.conn)
	const normalizedConn = normalizedConnPayload(body.conn)
	return c.json(normalizedConn ? { ...result, normalizedConn } : result)
})

app.post('/api/db/query', async (c) => {
	const body = (await c.req.json()) as {
		conn: DbConn
		sql: string
		limit?: number
		params?: unknown[]
		transaction?: boolean
	}
	if (!body?.conn) throw new ConfigError('conn is required')
	if (!body?.sql) throw new ConfigError('sql is required')
	const result = await runQuery(body.conn, body.sql, {
		limit: body.limit,
		params: body.params,
		transaction: body.transaction,
	})
	const normalizedConn = normalizedConnPayload(body.conn)
	return c.json(normalizedConn ? { ...result, normalizedConn } : result)
})

// --- Generic file store (DataPipe uploads, Database files) -----------------

app.post('/api/files/:fileId', async (c) => {
	const fileId = c.req.param('fileId')
	if (!isValidFileId(fileId)) return c.json({ error: 'Invalid file id' }, 400)
	const mime = c.req.header('content-type') ?? 'application/octet-stream'
	const nameHeader = c.req.header('x-file-name') ?? ''
	let name = fileId
	try {
		name = nameHeader ? decodeURIComponent(nameHeader) : fileId
	} catch {
		name = nameHeader || fileId
	}
	const bytes = new Uint8Array(await c.req.arrayBuffer())
	if (bytes.byteLength > MAX_FILE_BYTES) return c.json({ error: 'File is larger than 50 MB' }, 413)
	saveFile(fileId, bytes, mime, name)
	return c.json({ ok: true, url: `/api/files/${fileId}`, name, size: bytes.byteLength })
})

app.get('/api/files/:fileId', (c) => {
	const file = readFile(c.req.param('fileId'))
	if (!file) return c.text('Not found', 404)
	return new Response(new Uint8Array(file.bytes), {
		headers: {
			'Content-Type': file.mime,
			'Content-Disposition': `inline; filename="${file.name.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
			'Cache-Control': 'public, max-age=31536000, immutable',
		},
	})
})

registerBatchRoutes(app)

// --- Static app (production) -----------------------------------------------

if (PROD) {
	// STATIC_DIR is set by the desktop app (Electron); `npm start` serves ./dist.
	const staticDir = process.env.STATIC_DIR ?? './dist'
	app.use('/*', serveStatic({ root: staticDir }))
	const indexPath = join(staticDir, 'index.html')
	const index = existsSync(indexPath) ? readFileSync(indexPath, 'utf8') : null
	app.get('*', (c) => (index ? c.html(index) : c.text('Run "npm run build" first.', 500)))
}

function errorMessage(e: unknown) {
	const err = e as { message?: unknown; responseBody?: string }
	const body = typeof err?.responseBody === 'string' && err.responseBody ? ` — ${err.responseBody.slice(0, 300)}` : ''
	// WP48 bug 2: a provider may throw a plain object; never send "[object Object]".
	const text = (typeof err?.message === 'string' && err.message) || errorText(e) || 'Unknown error'
	return `${text}${body}`
}

/** Apply a per-request thinking level over the model's own setting. */
function withThinking(model: ModelConfig, thinking?: string): ModelConfig {
	const allowed = ['none', 'minimal', 'low', 'medium', 'high']
	return thinking && allowed.includes(thinking)
		? { ...model, reasoningEffort: thinking as ModelConfig['reasoningEffort'] }
		: model
}

function stripThink(text: string) {
	return text.replace(/^\s*<think>[\s\S]*?<\/think>\s*/, '')
}


/**
 * Start the HTTP server. Port 0 picks a free port (the desktop app does this).
 * Resolves with the port in use.
 */
export function startServer(port = PORT, hostname = HOST): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
			console.log(`Oh My tldraw server on http://${hostname}:${info.port}${PROD ? '' : ' (API only; open the Vite URL)'}`)
			// Warn early when nothing is configured yet.
			try {
				resolveModel(null, 'chat')
			} catch {
				console.log('No chat model configured yet: open "AI providers" in the app.')
			}
			// M1 (S6): the exec child processes (python worker + execd sidecar) live
			// and die with the server — warmed up now, torn down on close/signals.
			void warmUpExecProcesses()
			wireExecProcessCleanup(server)
			resolve(info.port)
		})
		server.on('error', reject)
	})
}

let execCleanupWired = false

/** Tear the exec child processes down when the server closes or the process ends. */
function wireExecProcessCleanup(server: ReturnType<typeof serve>) {
	if (execCleanupWired) return
	execCleanupWired = true
	server.on('close', () => {
		void stopExecProcesses()
	})
	for (const signal of ['SIGINT', 'SIGTERM'] as const) {
		process.on(signal, () => {
			void stopExecProcesses().finally(() => process.exit(0))
		})
	}
}

// `npm run dev` / `npm start` run this file directly; the desktop app starts it itself.
if (process.env.AI_CANVAS_EMBEDDED !== '1') {
	startServer().catch((e) => {
		console.error(e)
		process.exit(1)
	})
}
