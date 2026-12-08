import { useEffect, useRef, useState } from 'react'
import {
	TldrawUiButton,
	TldrawUiButtonIcon,
	TldrawUiButtonLabel,
	TldrawUiPopover,
	TldrawUiPopoverContent,
	TldrawUiPopoverTrigger,
	useEditor,
} from 'tldraw'
import { decomposeAndPlace } from '../decompose'
import { PipelineGraphIcon } from './icons/PipelineGraphIcon'

/**
 * M3b (atomic-pipeline): the "build the whole graph from one sentence" entry
 * (PLAN AI scene 3), in the pipeline toolbar next to the template picker — the
 * least invasive spot for a canvas-level entry. One sentence in; the server's
 * decompose channel validates the graph draft and this places every card (DAG
 * layout, wires, each code card self-verifying through M3a's fixture flow).
 * The canvas is never blocked: the popover shows the live phase and closes when
 * the cards are placed (the code cards keep verifying on their own).
 */
export function DecomposePicker() {
	const editor = useEditor()
	const [isOpen, setIsOpen] = useState(false)
	const [task, setTask] = useState('')
	const [busy, setBusy] = useState<string | null>(null)
	const [error, setError] = useState<string | null>(null)
	const inputRef = useRef<HTMLTextAreaElement>(null)

	useEffect(() => {
		if (isOpen) inputRef.current?.focus()
	}, [isOpen])

	const onBuild = async () => {
		if (!task.trim() || busy) return
		setBusy('Decomposing…')
		setError(null)
		try {
			await decomposeAndPlace(editor, task, { onPhase: setBusy })
			setTask('')
			setIsOpen(false)
		} catch (e) {
			setError((e as Error).message)
		} finally {
			setBusy(null)
		}
	}

	return (
		<TldrawUiPopover id="decompose-picker" open={isOpen} onOpenChange={setIsOpen}>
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
