/**
 * M3b (atomic-pipeline): the decompose channel behind the "build the whole graph
 * from one sentence" entry (PLAN AI scene 3). One task in → a validated graph
 * draft out: the model answers a forced-JSON { nodes, edges } draft (built from
 * the repo template `server/prompts/decompose.md`, which carries the frozen
 * atomic whitelist and the code-card spec), the server validates it against the
 * decomposition rules (shared/pipelineDecompose.ts — whitelist kinds, legal edge
 * directions, acyclic, every code card with a declared output schema), and the
 * client places the cards.
 *
 * A first reply that fails to parse OR to validate is retried ONCE with every
 * problem fed back; a second failure is the structured error. Failures are
 * structured `{ ok: false, error, phase }` — the route never leaks a stack.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fillTemplate, defaultCodegenDeps, RequestError, type CodegenDeps } from './pipelineCodegen'
import { addUsage, emptyUsage, type ChatCompletionReply, type UsageTotal } from './omppLlm'
import {
	DecomposeValidationError,
	validateDecomposeGraph,
	type DecomposeFailure,
	type DecomposeGraphDraft,
	type DecomposeReply,
	type DecomposeRequest,
} from '../shared/pipelineDecompose'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** The repo template file (reviewable — never hardcoded here). */
function readDecomposeTemplate(): string {
	return readFileSync(join(REPO_ROOT, 'server', 'prompts', 'decompose.md'), 'utf8')
}

export type { DecomposeRequest, DecomposeReply } from '../shared/pipelineDecompose'

/** Validate a decompose request up front: a bad one is a 400, never an LLM call. */
export function validateDecomposeRequest(body: unknown): DecomposeRequest {
	const request = body as Partial<DecomposeRequest> | null
	if (!request || typeof request.task !== 'string' || !request.task.trim()) {
		throw new RequestError('task is required')
	}
	return { task: request.task }
}

/** The model's reply had no usable JSON object (a reply-level failure → one retry). */
export class DecomposeParseError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'DecomposeParseError'
	}
}

/** Pull one JSON object out of the reply (fence- and prose-tolerant). */
export function parseDecomposeJson(text: string): unknown {
	let candidate = text.trim()
	const fence = candidate.match(/```(?:json)?\s*([\s\S]*?)```/)
	if (fence) candidate = fence[1].trim()
	const start = candidate.indexOf('{')
	const end = candidate.lastIndexOf('}')
	if (start < 0 || end <= start) {
		throw new DecomposeParseError('the reply contains no JSON object')
	}
	try {
		return JSON.parse(candidate.slice(start, end + 1))
	} catch (e) {
		throw new DecomposeParseError(`the reply's JSON did not parse: ${(e as Error).message}`)
	}
}

/**
 * The decompose flow: template → gateway → JSON draft (one retry carrying the
 * problems) → validated graph. Never throws for a flow failure.
 */
export async function handlePipelineDecompose(
	request: DecomposeRequest,
	deps: CodegenDeps = defaultCodegenDeps()
): Promise<DecomposeReply> {
	const started = Date.now()
	try {
		const template = readDecomposeTemplate()
		const user = fillTemplate(template, { TASK: request.task.trim() })

		let usage: UsageTotal = emptyUsage()
		const attempt = async (complaint: string | null): Promise<DecomposeGraphDraft> => {
			const prompt = complaint ? `${user}\n\nYour previous reply was rejected:\n${complaint}\n\nReturn the FULL corrected graph as JSON — one object, no fence, no prose.` : user
			const reply: ChatCompletionReply = await deps.chat(undefined, prompt)
			usage = addUsage(usage, reply.usage)
			const parsed = parseDecomposeJson(reply.text)
			return validateDecomposeGraph(parsed)
		}

		let graph: DecomposeGraphDraft
		try {
			graph = await attempt(null)
		} catch (e) {
			// The one allowed retry: a malformed reply or a rule-breaking graph gets its
			// whole problem list fed back verbatim. A gateway failure is not a model
			// mistake — it propagates at once (no second call into a dead gateway).
			const complaint = complaintFor(e)
			if (complaint === null) throw e
			graph = await attempt(complaint)
		}
		return { ok: true, graph, usage, ms: Date.now() - started }
	} catch (e) {
		const { message, phase } = failureFor(e)
		return { ok: false, error: message, phase }
	}
}

/** The retry complaint for a reply-level failure, or null (not retryable: gateway). */
function complaintFor(e: unknown): string | null {
	if (e instanceof DecomposeValidationError) {
		return `- ${e.problems.join('\n- ')}`
	}
	if (e instanceof DecomposeParseError) return 'the reply was not a single valid JSON object.'
	return null
}

function failureFor(e: unknown): { message: string; phase: DecomposeFailure['phase'] } {
	if (e instanceof DecomposeValidationError) {
		return { message: `the decompose draft broke the graph rules: ${e.problems.join('; ')}`, phase: 'validate' }
	}
	return { message: (e as Error).message, phase: 'llm' }
}
