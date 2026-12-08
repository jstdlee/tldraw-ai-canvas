import { describe, expect, it } from 'vitest'
import { addUsage, chatCompletion, emptyUsage, OmppLlmError, omppLlmConfig, type FetchLike } from '../server/omppLlm'

const CONFIG = {
	gatewayUrl: 'http://gw.test/v1',
	model: 'test-model',
	reasoningEffort: 'high',
	timeoutMs: 5_000,
	maxTokens: 8192,
}

function openAiReply(text: string, reasoning?: string) {
	return {
		ok: true,
		status: 200,
		json: async () => ({
			choices: [{ message: { content: text, ...(reasoning ? { reasoning_content: reasoning } : {}) } }],
			usage: {
				prompt_tokens: 32,
				completion_tokens: 15,
				total_tokens: 47,
				completion_tokens_details: { reasoning_tokens: 12 },
			},
		}),
		text: async () => '',
	}
}

describe('omppLlm config', () => {
	it('defaults to the host gateway, the magpie model and high effort', () => {
		const config = omppLlmConfig({})
		expect(config.gatewayUrl).toBe('http://127.0.0.1:3425/v1')
		expect(config.model).toContain('opencode-go/')
		expect(config.reasoningEffort).toBe('high')
		expect(config.timeoutMs).toBe(120_000)
	})

	it('reads every knob from env and strips the trailing slash', () => {
		const config = omppLlmConfig({
			OMPP_GATEWAY_URL: 'http://relay:3426/v1/',
			OMPP_LLM_MODEL: 'opencode-go/other',
			OMPP_LLM_EFFORT: 'medium',
			OMPP_LLM_TIMEOUT_MS: '700000',
		})
		expect(config.gatewayUrl).toBe('http://relay:3426/v1')
		expect(config.model).toBe('opencode-go/other')
		expect(config.reasoningEffort).toBe('medium')
		expect(config.timeoutMs).toBe(600_000) // clamped to the ceiling
	})
})

describe('chatCompletion', () => {
	it('maps the OpenAI-compatible reply onto text + reasoning + usage', async () => {
		const bodies: unknown[] = []
		const fetchImpl: FetchLike = async (url, init) => {
			expect(url).toBe('http://gw.test/v1/chat/completions')
			bodies.push(JSON.parse(String(init.body)))
			return openAiReply('OK', 'thinking…') as unknown as Response
		}
		const reply = await chatCompletion(CONFIG, { user: 'hi' }, fetchImpl)
		expect(reply.text).toBe('OK')
		expect(reply.reasoning).toBe('thinking…')
		expect(reply.usage).toMatchObject({ promptTokens: 32, completionTokens: 15, totalTokens: 47, reasoningTokens: 12 })
		expect(reply.model).toBe('test-model')
		const body = bodies[0] as Record<string, unknown>
		expect(body).toMatchObject({ model: 'test-model', reasoning_effort: 'high', messages: [{ role: 'user', content: 'hi' }] })
	})

	it('sends the system message when one is given', async () => {
		let body: Record<string, unknown> | null = null
		const fetchImpl: FetchLike = async (_url, init) => {
			body = JSON.parse(String(init.body))
			return openAiReply('x') as unknown as Response
		}
		await chatCompletion(CONFIG, { system: 'sys', user: 'u' }, fetchImpl)
		expect((body as unknown as { messages: unknown[] }).messages[0]).toMatchObject({ role: 'system', content: 'sys' })
	})

	it('answers an HTTP failure with a structured error (kind http)', async () => {
		const fetchImpl: FetchLike = async () =>
			({ ok: false, status: 502, text: async () => 'bad gateway' }) as unknown as Response
		const error = await chatCompletion(CONFIG, { user: 'hi' }, fetchImpl).catch((e) => e)
		expect(error).toBeInstanceOf(OmppLlmError)
		expect(error.kind).toBe('http')
		expect(error.status).toBe(502)
		expect(error.message).toContain('502')
	})

	it('answers an unreachable gateway with a structured error (kind network)', async () => {
		const fetchImpl: FetchLike = async () => {
			throw new Error('ECONNREFUSED')
		}
		const error = await chatCompletion(CONFIG, { user: 'hi' }, fetchImpl).catch((e) => e)
		expect(error).toBeInstanceOf(OmppLlmError)
		expect(error.kind).toBe('network')
	})

	it('aborts a hanging gateway with a structured error (kind timeout)', async () => {
		// A fetch that never resolves but honors the abort signal — the timeout path.
		const fetchImpl: FetchLike = (_url, init) =>
			new Promise((_resolve, reject) => {
				init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
			})
		const error = await chatCompletion({ ...CONFIG, timeoutMs: 20 }, { user: 'hi', timeoutMs: 20 }, fetchImpl).catch((e) => e)
		expect(error).toBeInstanceOf(OmppLlmError)
		expect(error.kind).toBe('timeout')
		expect(error.message).toContain('did not answer')
	})

	it('answers a non-JSON / empty reply with a structured error (kind bad-response)', async () => {
		const notJson: FetchLike = async () =>
			({ ok: true, status: 200, json: async () => { throw new Error('invalid json') } }) as unknown as Response
		expect((await chatCompletion(CONFIG, { user: 'hi' }, notJson).catch((e) => e)).kind).toBe('bad-response')

		const empty: FetchLike = async () =>
			({ ok: true, status: 200, json: async () => ({ choices: [{ message: {} }] }) }) as unknown as Response
		expect((await chatCompletion(CONFIG, { user: 'hi' }, empty).catch((e) => e)).kind).toBe('bad-response')
	})
})

describe('usage totals', () => {
	it('accumulates across a multi-call flow', () => {
		let total = emptyUsage()
		total = addUsage(total, { promptTokens: 10, completionTokens: 5, totalTokens: 15 })
		total = addUsage(total, { promptTokens: 20, completionTokens: 8, totalTokens: 28 })
		expect(total).toEqual({ promptTokens: 30, completionTokens: 13, totalTokens: 43, calls: 2 })
	})
})
