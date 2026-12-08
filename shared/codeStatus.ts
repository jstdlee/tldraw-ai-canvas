/**
 * M2 (atomic-pipeline): the Code card's three-state lifecycle — ghost (a draft, not
 * verified), verified (its declared contract held on a run), stale (verified, but the
 * upstream frame schemas changed since) — as pure functions, so the card, the run cache
 * and the tests all agree. The states are local in M2 (AI generation is M3):
 *
 *   code/schema edit  → ghost   (schemaVersion + 1, carry-on forgotten)
 *   fixture pass / clean run → verified (records the upstream schema key)
 *   fixture fail      → ghost   (structured mismatch list shown on the card)
 *   upstream key ≠ recorded key → displays stale; a stale card is re-run (never
 *   silently served from cache) unless the user pressed "carry on"
 *
 * Pure: no tldraw. Tested in tests/codeStatus.test.ts.
 */

export type CodeCardStatus = 'ghost' | 'verified' | 'stale'

/** Display state: `stale` also covers "stale but the user confirmed to carry on". */
export type CodeCardDisplayStatus = CodeCardStatus | 'carried'

/** The schemaVersion a fresh card starts at. */
export const CODE_SCHEMA_VERSION_START = 1

/** Any edit bumps the card's schema version: the declared contract is now a new one. */
export function nextSchemaVersion(version: number | null | undefined): number {
	return Math.max(CODE_SCHEMA_VERSION_START, Math.round(version ?? CODE_SCHEMA_VERSION_START)) + 1
}

/** Status after any edit to the code or a declared schema: a fresh draft. */
export function statusAfterEdit(_current: string | null | undefined): CodeCardStatus {
	return 'ghost'
}

/** Status after a failed fixture run: back to a draft, with the mismatches displayed. */
export function statusAfterFixtureFailure(_current: string | null | undefined): CodeCardStatus {
	return 'ghost'
}

/** Status after a passing fixture run or a clean full run: verified. */
export function statusAfterPass(_current: string | null | undefined): CodeCardStatus {
	return 'verified'
}

/**
 * Whether a verified card is stale right now: its recorded upstream schema key no longer
 * matches the current one. `null` on either side means "nothing to compare" (no upstream
 * tables, or the card never recorded one) — that is not staleness.
 */
export function isStaleUpstream(
	currentKey: string | null | undefined,
	recordedKey: string | null | undefined,
	carryOn: boolean | undefined
): boolean {
	if (carryOn) return false
	if (!currentKey || !recordedKey) return false
	return currentKey !== recordedKey
}

/**
 * The badge to show: ghost/verified as stored; a verified card whose upstream schema
 * changed shows stale (yellow) unless the user pressed "carry on", in which case it shows
 * carried (stale, acknowledged).
 */
export function displayStatus(
	status: string | null | undefined,
	opts: { currentUpstreamKey?: string | null; verifiedUpstreamKey?: string | null; carryOn?: boolean }
): CodeCardDisplayStatus {
	const base = status === 'verified' ? 'verified' : 'ghost'
	if (base !== 'verified') return base
	const stale = isStaleUpstream(opts.currentUpstreamKey, opts.verifiedUpstreamKey, false)
	if (!stale) return 'verified'
	// Acknowledged staleness stays visible: the badge turns to "carried", it never quietly
	// turns back to verified without a run.
	return opts.carryOn ? 'carried' : 'stale'
}
