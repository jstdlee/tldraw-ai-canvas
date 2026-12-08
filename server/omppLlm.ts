/**
 * M3a (atomic-pipeline): the LLM client layer for the pipeline codegen channel.
 *
 * A thin, dependency-free OpenAI-compatible `/chat/completions` wrapper (plain
 * fetch, no AI SDK) pointed at the local magpie gateway. Everything that varies
 * per environment comes from env — the gateway address is never hardcoded into
 * a request the repo would bake in:
 *
 *   OMPP_GATEWAY_URL    base URL, default `http://127.0.0.1:3425/v1` (the host relay)
 *   OMPP_LLM_MODEL      model id,   default `opencode-go/deepseek-v4.1-flash`
 *   OMPP_LLM_EFFORT     reasoning effort, default `high`
 *   OMPP_LLM_TIMEOUT_MS per-call cap, default 120000
 *   OMPP_LLM_MAX_TOKENS completion cap, default 8192
 *
 * Failures are structured (`OmppLlmError` with a `kind`), so the codegen route
 * can answer `{ ok: false, error }` instead of leaking a stack. The model's
 * `reasoning_content`, when the gateway sends one, is carried back as `reasoning`
 * — M3b's scene rework may reuse it, so it is kept as a field, never logged.
 *
 * This module is the ONLY place that knows the gateway; callers above it work
 * with prompts and parsed results. Config is read per call (`omppLlmConfig()`),
 * so tests can point the gateway at a stub.
 */

export interface OmppLlmConfig {
	/** Base URL of the OpenAI-compatible gateway (no trailing slash). */
	gatewayUrl: string
	model: string
	reasoningEffort: string
	timeoutMs: number
	maxTokens: number
}

export function omppLlmConfig(env: NodeJS.ProcessEnv = process.env): OmppLlmConfig {
	return {
		gatewayUrl: (env.OMPP_GATEWAY_URL ?? 'http://127.0.0.1:3425/v1').replace(/\/+$/, ''),
		model: env.OMPP_LLM_MODEL ?? 'opencode-go/deepseek-v4.1-flash',
		reasoningEffort: env.OMPP_LLM_EFFORT ?? 'high',
		timeoutMs: clampTimeoutMs(Number(env.OMPP_LLM_TIMEOUT_MS)),
		maxTokens: Number(env.OMPP_LLM_MAX_TOKENS) > 0 ? Number(env.OMPP_LLM_MAX_TOKENS) : 8192,
	}
}

function clampTimeoutMs(n: number): number {
	if (!Number.isFinite(n) || n <= 0) return 120_000
	return Math.min(600_000, Math.max(1_000, Math.round(n)))
}

/** Why a call failed, in order of what the user can do about it. */
export type OmppLlmErrorKind = 'timeout' | 'network' | 'http' | 'bad-response'

export class OmppLlmError extends Error {
	constructor(
		readonly kind: OmppLlmErrorKind,
		message: string,
		readonly status?: number
	) {
		super(message)
		this.name = 'OmppLlmError'
	}
}

export interface ChatCompletionRequest {
	system?: string
	user: string
	timeoutMs?: number
	maxTokens?: number
}

export interface ChatUsage {
	promptTokens: number
	completionTokens: number
	totalTokens: number
	reasoningTokens?: number
}

export interface ChatCompletionReply {
	text: string
	/** The gateway's `reasoning_content` when present — kept for M3b, never logged. */
	reasoning: string | null
	usage: ChatUsage
	ms: number
	/** The model id that actually answered (the resolved config's). */
	model: string
}

/** Minimal fetch shape, injectable for tests. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

interface OpenAiChoiceMessage {
	content?: string | null
	reasoning_content?: string | null
}

interface OpenAiChatResponse {
	choices?: { message?: OpenAiChoiceMessage }[]
	usage?: {
		prompt_tokens?: number
		completion_tokens?: number
		total_tokens?: number
		completion_tokens_details?: { reasoning_tokens?: number }
	}
}

/**
 * One chat completion against the gateway. Resolves with the message text (plus
 * reasoning/usage/timing) or rejects with a structured `OmppLlmError`; it never
 * throws a bare fetch error out of this function.
 */
export async function chatCompletion(
	config: OmppLlmConfig,
	request: ChatCompletionRequest,
	fetchImpl: FetchLike = fetch
): Promise<ChatCompletionReply> {
	const started = Date.now()
	const timeoutMs = clampTimeoutMs(request.timeoutMs ?? config.timeoutMs)
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)
	let response: Response
	try {
		response = await fetchImpl(`${config.gatewayUrl}/chat/completions`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				model: config.model,
				messages: [
					...(request.system ? [{ role: 'system', content: request.system }] : []),
					{ role: 'user', content: request.user },
				],
				reasoning_effort: config.reasoningEffort,
				max_tokens: request.maxTokens ?? config.maxTokens,
			}),
			signal: controller.signal,
		})
	} catch (e) {
		if (controller.signal.aborted) {
			throw new OmppLlmError('timeout', `the gateway did not answer within ${timeoutMs / 1000}s`)
		}
		throw new OmppLlmError('network', `could not reach the gateway: ${(e as Error).message}`)
	} finally {
		clearTimeout(timer)
	}

	if (!response.ok) {
		const detail = (await response.text().catch(() => '')).slice(0, 400)
		throw new OmppLlmError('http', `the gateway answered HTTP ${response.status}${detail ? `: ${detail}` : ''}`, response.status)
	}

	let data: OpenAiChatResponse
	try {
		data = (await response.json()) as OpenAiChatResponse
	} catch (e) {
		throw new OmppLlmError('bad-response', `the gateway's reply was not JSON: ${(e as Error).message}`)
	}
	const message = data.choices?.[0]?.message
	const text = typeof message?.content === 'string' ? message.content : null
	if (!text) {
		throw new OmppLlmError('bad-response', 'the gateway replied without message content')
	}
	return {
		text,
		reasoning: typeof message?.reasoning_content === 'string' && message.reasoning_content ? message.reasoning_content : null,
		usage: {
			promptTokens: data.usage?.prompt_tokens ?? 0,
			completionTokens: data.usage?.completion_tokens ?? 0,
			totalTokens: data.usage?.total_tokens ?? (data.usage?.prompt_tokens ?? 0) + (data.usage?.completion_tokens ?? 0),
			reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens,
		},
		ms: Date.now() - started,
		model: config.model,
	}
}

/** Running total of usage across a multi-call flow (generate + repairs). */
export interface UsageTotal {
	promptTokens: number
	completionTokens: number
	totalTokens: number
	calls: number
}

export function emptyUsage(): UsageTotal {
	return { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 }
}

export function addUsage(total: UsageTotal, usage: ChatUsage): UsageTotal {
	return {
		promptTokens: total.promptTokens + usage.promptTokens,
		completionTokens: total.completionTokens + usage.completionTokens,
		totalTokens: total.totalTokens + usage.totalTokens,
		calls: total.calls + 1,
	}
}
