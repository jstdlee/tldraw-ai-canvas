/**
 * M3a (atomic-pipeline): the request/reply contract between the Code card's AI
 * generate button and the server's codegen channel (`/api/pipeline/codegen`,
 * server/pipelineCodegen.ts). Shared pure types only — the server fills them,
 * the card lands them.
 */

/** The languages a Code card runs (mirrors the card's Language select). */
export const PIPELINE_CODEGEN_LANGS = ['py', 'js', 'ts'] as const
export type PipelineCodegenLang = (typeof PIPELINE_CODEGEN_LANGS)[number]

/**
 * Self-repair round cap (PLAN: fixture failure goes back to the model ≤3 times;
 * past that the card stays a draft with the last mismatch for a human).
 */
export const CODEGEN_MAX_REPAIR_ROUNDS = 3

export interface PipelineCodegenRequest {
	/** The task, one sentence as the user typed it on the card. */
	task: string
	lang: PipelineCodegenLang
	/** The card's input variable names, in port order (first one carries the table). */
	inputNames: string[]
	/** The card's output variable names, in port order. */
	outNames: string[]
	/** Declared input column constraints ("name:type, …"), if the card has one. */
	inputSchema?: string | null
	/** Declared output schema on the card before generation, if any. */
	outputSchema?: string | null
	/** First rows of the wired upstream's table (CSV text), when one is wired. */
	inputSample?: string | null
	/** The code being replaced (the model may keep or rewrite it). */
	currentCode?: string | null
	/** The card's last run error, if any. */
	lastError?: string | null
	// --- M3b (decompose verify): a code draft that already exists (from the decompose
	// call) skips generation and goes straight into the fixture probe + repair loop. ---
	seedCode?: string | null
	/** The seeded draft's own fixture proposal (used only when nothing is wired upstream). */
	seedFixture?: string | null
	// --- M4 (promotion): the card that owns this flow — the usage record's dedup
	// fingerprint is "same card + same code does not count twice". ---
	nodeId?: string | null
}

/** Token usage accumulated across the flow's LLM calls. */
export interface PipelineCodegenUsage {
	promptTokens: number
	completionTokens: number
	totalTokens: number
	calls: number
}

/**
 * How the flow ended:
 * - `verified`  — the generated (or repaired) code passed the fixture mini-test server-side;
 * - `exhausted` — 3 repair rounds spent, still failing: the code is still landed (a draft)
 *                 with the LAST structured mismatch for a human; no more retries;
 * - `generated` — code generated; the caller runs the fixture mini-test (M2's own path).
 */
export type PipelineCodegenOutcome = 'generated' | 'verified' | 'exhausted'

export interface PipelineCodegenResult {
	ok: true
	outcome: PipelineCodegenOutcome
	code: string
	lang: PipelineCodegenLang
	/** The declared output schema the model committed to ("name:type, …"). */
	outputSchema: string | null
	/** The fixture sample the model proposed (CSV text), to land on the card. */
	fixture: string | null
	/** Repair rounds actually used (0 = passed without any repair). */
	rounds: number
	/** Last structured fixture mismatch list, when `outcome === 'exhausted'`. */
	mismatches?: import('./frameSchema').SchemaMismatch[]
	/** Last fixture error text, when `outcome === 'exhausted'`. */
	error?: string
	usage: PipelineCodegenUsage
	ms: number
}

export interface PipelineCodegenFailure {
	ok: false
	/** Structured error text (the model could not be reached / never produced usable JSON / …). */
	error: string
	/** Which stage failed: the gateway call, JSON parsing, the fixture run, or the request. */
	phase: 'llm' | 'parse' | 'fixture' | 'request'
}

export type PipelineCodegenReply = PipelineCodegenResult | PipelineCodegenFailure

// --- M3b: the "derive from library" scene (scene 4) --------------------------

/** Derive a library item into a new code draft adapted to the card's context. */
export interface PipelineLibraryDeriveRequest {
	/** The library entry to derive from: its exact id or (family) name. */
	source: string
	/**
	 * What the derived card should become. Empty/omitted → the default job:
	 * "adapt the item to the card's current upstream and downstream schemas".
	 */
	task?: string | null
	lang: PipelineCodegenLang
	inputNames: string[]
	outNames: string[]
	inputSchema?: string | null
	outputSchema?: string | null
	inputSample?: string | null
	currentCode?: string | null
	lastError?: string | null
	/** The card that owns this flow (the usage record's dedup fingerprint; M4). */
	nodeId?: string | null
}

/** The new library entry a successful derive wrote (the version chain's link). */
export interface PipelineLibraryDerived {
	id: string
	name: string
	version: number
	parentId: string | null
}

export interface PipelineLibraryDeriveResult extends PipelineCodegenResult {
	/** The library entry this derive created (absent when the flow ended exhausted —
	 * a failing adaptation is never saved into the chain). */
	library?: PipelineLibraryDerived
	/** Display text for the card: "derived from <name> v<version>". */
	derivedFrom: string
}

export type PipelineLibraryDeriveReply = PipelineLibraryDeriveResult | PipelineCodegenFailure

/** The library list the Code card's picker reads (no code bodies — the server owns those). */
export interface PipelineLibraryListItem {
	id: string
	name: string
	lang: string
	version: number
	parentId: string | null
	description?: string
	outputSchema?: string | null
	// --- M4 (promotion): the data-driven nomination fields -----------------------
	/** How many verified uses this entry has on record (direct derives + same-task codegens). */
	uses?: number
	/** A human already marked this entry a builtin candidate (the nomination's checkbox state). */
	builtinCandidate?: boolean
}

/** The whole GET /api/pipeline/library payload (M4 adds the promotion threshold). */
export interface PipelineLibraryList {
	promotionThreshold?: number
	entries: PipelineLibraryListItem[]
}
