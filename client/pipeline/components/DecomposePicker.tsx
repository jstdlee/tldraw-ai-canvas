import { useEffect, useRef, useState } from 'react'
import { tlmenus, useMaybeEditor, type Editor } from '@tldraw/editor'
import {
	TldrawUiButton,
	TldrawUiButtonIcon,
	TldrawUiButtonLabel,
	TldrawUiPopover,
	TldrawUiPopoverContent,
	TldrawUiPopoverTrigger,
} from 'tldraw'
import { decomposeAndPlace } from '../decompose'
import { PipelineGraphIcon } from './icons/PipelineGraphIcon'

/** The popover's menu id — onBuild closes it in tlmenus under the same key tldraw's
 * useMenuIsOpen registered (context-editor keyed inside <Tldraw />, plain outside). */
const POPOVER_ID = 'decompose-picker'

/**
 * M3b (atomic-pipeline): the "build the whole graph from one sentence" entry
 * (PLAN AI scene 3). One sentence in; the server's decompose channel validates
 * the graph draft and this places every card (DAG layout, wires, each code card
 * self-verifying through M3a's fixture flow). The canvas is never blocked: the
 * popover shows the live phase and closes when the cards are placed (the code
 * cards keep verifying on their own).
 *
 * It mounts in the pipeline sidebar's header (M3b e2e: App.tsx's DefaultToolbar
 * overflows at 1680px and clips the entry to invisibility — the sidebar is a
 * spot M3a/M3b explicitly allows). There it sits outside <Tldraw /> and takes
 * the editor as a prop; inside Tldraw (toolbar / future callers) it falls back
 * to the ambient editor context.
 */
export function DecomposePicker({ editor: editorProp }: { editor?: Editor }) {
	// useMaybeEditor stays unconditional (rules of hooks); the prop just wins when given.
	const ctxEditor = useMaybeEditor()
	const [isOpen, setIsOpen] = useState(false)
	const [task, setTask] = useState('')
	const [busy, setBusy] = useState<string | null>(null)
	const [error, setError] = useState<string | null>(null)
	const inputRef = useRef<HTMLTextAreaElement>(null)
	const editor = editorProp ?? ctxEditor

	useEffect(() => {
		if (isOpen) inputRef.current?.focus()
	}, [isOpen])

	if (!editor) return null

	const onBuild = async () => {
		if (!task.trim() || busy) return
		setBusy('Decomposing…')
		setError(null)
		try {
			await decomposeAndPlace(editor, task, { onPhase: setBusy })
			setTask('')
			// A controlled TldrawUiPopover's open is `state || tlmenus-tracked` — setting
			// the state alone leaves the popover open (e2e blocker). Close it in the same
			// global registry tldraw's useMenuIsOpen registered it under, id derivation
			// mirrored: the CONTEXT editor keys the id, not the prop one.
			tlmenus.deleteOpenMenu(ctxEditor ? `${POPOVER_ID}-${ctxEditor.contextId}` : POPOVER_ID)
			setIsOpen(false)
		} catch (e) {
			setError((e as Error).message)
		} finally {
			setBusy(null)
		}
	}

	return (
		<TldrawUiPopover id={POPOVER_ID} open={isOpen} onOpenChange={setIsOpen}>
			<TldrawUiPopoverTrigger>
				<TldrawUiButton type="icon" title="Build the whole graph from one sentence">
					<TldrawUiButtonIcon icon={<PipelineGraphIcon />} />
				</TldrawUiButton>
			</TldrawUiPopoverTrigger>
			<TldrawUiPopoverContent side="bottom" align="start" sideOffset={8}>
				<div className="DecomposePicker-popover">
					<div className="TemplatePicker-header">Build the whole graph</div>
					<textarea
						ref={inputRef}
						className="DecomposePicker-task"
						placeholder="One sentence, e.g. Read this CSV, add a total column (qty × price), keep only product and total, show the result"
						value={task}
						disabled={!!busy}
						onChange={(e) => setTask(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void onBuild()
						}}
					/>
					<div className="TemplatePicker-save">
						<TldrawUiButton type="primary" disabled={!!busy || !task.trim()} onClick={() => void onBuild()}>
							<TldrawUiButtonLabel>{busy ?? 'Build graph'}</TldrawUiButtonLabel>
						</TldrawUiButton>
					</div>
					{error && <div className="DecomposePicker-error">{error}</div>}
				</div>
			</TldrawUiPopoverContent>
		</TldrawUiPopover>
	)
}
