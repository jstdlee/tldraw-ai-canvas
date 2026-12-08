import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
	DefaultMainMenu,
	DefaultMainMenuContent,
	DefaultToolbar,
	CommentToolbarItem,
	DefaultToolbarContent,
	ToolbarItem,
	Editor,
	TLComponents,
	TLShape,
	Tldraw,
	TldrawOptions,
	TldrawUiButton,
	TldrawUiButtonLabel,
	TldrawUiMenuGroup,
	TldrawUiMenuItem,
	TldrawUiToastsProvider,
	TLUiOverrides,
	useEditor,
	useToasts,
	useValue,
} from 'tldraw'
import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite'
import {
	$aiConfig,
	$aiConfigError,
	$providersDialogOpen,
	openProvidersDialog,
	refreshAIConfig,
} from './ai/aiConfig'
import { AIProvidersDialog } from './ai/AIProvidersDialog'
import { $modelHealth, refreshModelHealth } from './ai/modelHealth'
import { TldrawAgentApp } from './agent/TldrawAgentApp'
import {
	TldrawAgentAppContextProvider,
	TldrawAgentAppProvider,
} from './agent/TldrawAgentAppProvider'
import { $agentPanelRequest, openAgentPanel } from './agent/agentPanelState'
import { AgentDock } from './components/AgentDock'
import { $aiBarApp, AiBarHost } from './components/AiBar'
import { CustomHelperButtons } from './components/CustomHelperButtons'
import { AgentHighlightOverlayUtil } from './overlays/AgentHighlightOverlayUtil'
import { ImagePipelineSidebar } from './pipeline/components/ImagePipelineSidebar'
import { CanvasExtras } from './pipeline/components/CanvasExtras'
import { VariablesMenuItem } from './pipeline/components/FlowToasts'
import { commentToolOverrides, commentTools } from '@tldraw/commenting'
import { CommentsLayer, CommentsMenuGroup, useCanvasStore } from './comments/comments'
import { canvasTipTapExtensions, ListsRichTextToolbar, registerChecklistClicks } from './text/listFormat'
import { installAltScroll } from './pipeline/altScroll'
import { registerNodeGuards } from './pipeline/nodeGuards'
import { OnCanvasNodePicker } from './pipeline/components/OnCanvasNodePicker'
import { PipelineRegions } from './pipeline/components/PipelineRegions'
import { TemplatePicker } from './pipeline/components/TemplatePicker'
import { overrides as pipelineOverrides } from './pipeline/components/PipelineToolbar'
import { ConnectionBindingUtil } from './pipeline/connection/ConnectionBindingUtil'
import { ConnectionCenterHandleOverlayUtil } from './pipeline/connection/ConnectionCenterHandleOverlayUtil'
import { ConnectionShapeUtil } from './pipeline/connection/ConnectionShapeUtil'
import { keepConnectionsAtBottom } from './pipeline/connection/keepConnectionsAtBottom'
import { ZipSliderLayer } from './pipeline/connection/ZipSliderLayer'
import { disableTransparency } from './pipeline/disableTransparency'
import { NodeShapeUtil } from './pipeline/nodes/NodeShapeUtil'
import { insertBlankTable, TableShapeUtil } from './pipeline/table/TableShapeUtil'
import { TableInsertMenu } from './pipeline/table/TableInsertMenu'
import { PointingPort } from './pipeline/ports/PointingPort'
import { isBoxOpen, isPacked, watchPackedNodes } from './pipeline/subgraph'
import { watchFieldPortAnchors } from './pipeline/ports/fieldAnchors'
import { TargetAreaTool } from './tools/TargetAreaTool'
import { TargetShapeTool } from './tools/TargetShapeTool'
import { canvasActionOverrides, CanvasContextMenu, CanvasToolsMenuGroup, ExamplesMenu, MarkdownIcon, MermaidIcon } from './clips/CanvasMenus'
import { registerClipHandlers, registerLoadImagePaste } from './clips/canvasFeatures'
import { clipShapeUtils, clipTools } from './clips/ClipShapes'
import { FindBar } from './clips/FindBar'
import { installKeepGroup } from './pipeline/groups/KeepGroupShapeUtil'
import { ShellChrome } from './shell/ShellChrome'
import { $featuresOpen, $libraryRail, $mapOpen, saveBackup, writeLibraryRail } from './shell/shellState'
import { ImageEditorModal } from './clips/ImageEditor'
import { RewriteDialogs } from './clips/RewriteDialogs'
import { RatioImageShapeUtil } from './clips/shapeOptions'
import { CAMERA_OPTIONS, installViewBehaviour, showContentOnLoad, zoomActionOverrides } from './view/viewCamera'

// Every tldraw asset (fonts, icons, translations) is bundled, so the app works offline.
const assetUrls = getAssetUrlsByImport()

// Pipeline nodes + wires (image pipeline / branching chat kits)
// RatioImageShapeUtil replaces tldraw's image util (adds the keep-ratio switch).
installKeepGroup()

const shapeUtils = [NodeShapeUtil, ConnectionShapeUtil, ...clipShapeUtils, RatioImageShapeUtil, TableShapeUtil]
const bindingUtils = [ConnectionBindingUtil]
// Agent highlight overlay + "insert node" handle on wires
const overlayUtils = [ConnectionCenterHandleOverlayUtil, AgentHighlightOverlayUtil]
// Agent context pickers
const tools = [TargetShapeTool, TargetAreaTool, ...clipTools, ...commentTools]

// Shapes packed into a group node stay in the document but are hidden.
// Must be a stable function: a new one each render would rebuild the editor.
const getShapeVisibility = (shape: TLShape) =>
	(isPacked(shape) || isBoxOpen(shape) ? 'hidden' : 'inherit') as 'hidden' | 'inherit'

const options: Partial<TldrawOptions> = {
	actionShortcutsLocation: 'menu',
	// WP46: zoom steps 5–800 %, plain wheel pans, Ctrl+wheel / pinch zoom around the pointer.
	camera: CAMERA_OPTIONS,
	// Bullets, numbers and checklists in every rich-text shape.
	text: { tipTapConfig: { extensions: canvasTipTapExtensions } },
}

const PANEL_KEY = 'oh-my-tldraw:panels'

function loadPanels(): { library: boolean; chat: boolean } {
	// On a narrow window start with only the agent panel, so the canvas has room.
	const defaults = { library: window.innerWidth >= 1100, chat: false }
	try {
		return { ...defaults, ...JSON.parse(localStorage.getItem(PANEL_KEY) ?? '{}') }
	} catch {
		return defaults
	}
}

function App() {
	const [app, setApp] = useState<TldrawAgentApp | null>(null)
	const [editor, setEditor] = useState<Editor | null>(null)
	const [panels, setPanels] = useState(loadPanels)

	useEffect(() => {
		refreshAIConfig()
		refreshModelHealth()
	}, [])

	useEffect(() => {
		try {
			localStorage.setItem(PANEL_KEY, JSON.stringify(panels))
		} catch {
			// Private mode: panel state just isn't remembered.
		}
	}, [panels])

	const togglePanel = useCallback(
		(panel: 'library' | 'chat') => setPanels((p) => ({ ...p, [panel]: !p[panel] })),
		[]
	)

	const handleUnmount = useCallback(() => setApp(null), [])
	const closeChat = useCallback(() => setPanels((p) => ({ ...p, chat: false })), [])

	// WP44/WP48: a request sent from the AI bar (and Adjust, sheets) opens the docked panel.
	const panelRequest = useValue('agent panel request', () => $agentPanelRequest.get(), [])
	useEffect(() => {
		if (panelRequest) setPanels((p) => (p.chat ? p : { ...p, chat: true }))
	}, [panelRequest])

	useEffect(() => {
		$aiBarApp.set(app)
	}, [app])

	// Dev only: lets scripts and tests drive the agent and the node library.
	useEffect(() => {
		if (!import.meta.env.DEV) return
		;(window as any).agentApp = app
		import('./pipeline/customNodes').then((m) => ((window as any).customNodes = m))
		import('./pipeline/subgraph').then((m) => ((window as any).subgraph = m))
		import('./pipeline/loadExample').then((m) => ((window as any).loadExample = m.loadExample))
		import('../shared/examples').then((m) => ((window as any).canvasExamples = m.EXAMPLES))
	}, [app])

	const overrides: TLUiOverrides = useMemo(
		() => ({
			tools: (editor, tools, helpers) => {
				const withNodes = pipelineOverrides.tools!(editor, tools, helpers)
				return {
					...withNodes,
					'target-area': {
						id: 'target-area',
						label: 'Pick Area',
						// C belongs to the comment tool.
						kbd: '?a',
						icon: 'tool-frame',
						onSelect() {
							editor.setCurrentTool('target-area')
						},
					},
					markdown: {
						id: 'markdown',
						label: 'Markdown clip',
						icon: MarkdownIcon,
						kbd: '?m',
						onSelect() {
							editor.setCurrentTool('markdown')
						},
					},
					mermaid: {
						id: 'mermaid',
						label: 'Mermaid diagram',
						icon: MermaidIcon,
						kbd: '?g',
						onSelect() {
							editor.setCurrentTool('mermaid')
						},
					},
					'target-shape': {
						id: 'target-shape',
						label: 'Pick Shape',
						kbd: 's',
						icon: 'tool-frame',
						onSelect() {
							editor.setCurrentTool('target-shape')
						},
					},
				}
			},
			actions: (editor, actions, helpers) => ({
				...actions,
				...zoomActionOverrides(editor, actions),
				...canvasActionOverrides(editor, helpers, actions),
				'ai-providers': {
					id: 'ai-providers',
					label: 'AI providers…',
					icon: 'external-link',
					onSelect() {
						openProvidersDialog()
					},
				},
				'toggle-node-library': {
					id: 'toggle-node-library',
					label: 'Node library',
					kbd: 'shift+n',
					onSelect() {
						togglePanel('library')
					},
				},
				'toggle-agent-chat': {
					id: 'toggle-agent-chat',
					label: 'Agent panel',
					kbd: 'shift+a',
					onSelect() {
						togglePanel('chat')
					},
				},
			}),
		}),
		[togglePanel]
	)

	const store = useCanvasStore('oh-my-tldraw', shapeUtils, bindingUtils)

	const components: TLComponents = useMemo(
		() => ({
			RichTextToolbar: ListsRichTextToolbar,
			// Module-level (stable), so opening the dock does not remount the canvas layers (WP48).
			InFrontOfTheCanvas: CanvasFront,
			MainMenu: () => (
				<DefaultMainMenu>
					<CommentsMenuGroup />
					<TldrawUiMenuGroup id="ai">
						<ExamplesMenu />
						<CanvasToolsMenuGroup />
						<TldrawUiMenuItem
							id="insert-table"
							label="Insert table"
							onSelect={() => {
								if (editor) insertBlankTable(editor, 4, 3)
							}}
						/>
						<TldrawUiMenuItem
							id="ai-providers"
							label="AI providers…"
							onSelect={() => openProvidersDialog()}
						/>
						<TldrawUiMenuItem
							id="rewrite-presets"
							label="Rewrite presets…"
							onSelect={() => openAgentPanel({ sheet: 'presets' })}
						/>
						<TldrawUiMenuItem
							id="toggle-node-library"
							label="Show/hide node library"
							kbd="shift+n"
							onSelect={() => togglePanel('library')}
						/>
						<TldrawUiMenuItem
							id="toggle-agent-chat"
							label="Show/hide agent panel"
							kbd="shift+a"
							onSelect={() => togglePanel('chat')}
						/>
						<VariablesMenuItem />
						<TldrawUiMenuItem id="map-view" label="Map view" onSelect={() => { $mapOpen.set(!$mapOpen.get()) }} />
						<TldrawUiMenuItem id="feature-list" label="Features vs tldraw" onSelect={() => { $featuresOpen.set(true) }} />
						<TldrawUiMenuItem id="backup-15" label="Auto backup every 15 min" onSelect={() => saveBackup({ minutes: 15, target: 'folder' })} />
						<TldrawUiMenuItem id="backup-off" label="Auto backup off" onSelect={() => saveBackup({ minutes: 0, target: 'folder' })} />
					</TldrawUiMenuGroup>
					<DefaultMainMenuContent />
				</DefaultMainMenu>
			),
			// All default tldraw tools, plus the node-template picker.
			Toolbar: () => (
				<DefaultToolbar>
					<DefaultToolbarContent />
					<ToolbarItem tool="markdown" />
					<ToolbarItem tool="mermaid" />
					<CommentToolbarItem />
					<TableInsertMenu />
					{/* DecomposePicker moved to ImagePipelineSidebar's header: this toolbar
					    overflows at 1680px and clipped the entry invisible (M3b e2e blocker). */}
					<TemplatePicker />
				</DefaultToolbar>
			),
			ContextMenu: CanvasContextMenu,
			SharePanel: () => <PanelToggles panels={panels} toggle={togglePanel} />,
			HelperButtons: () =>
				app && (
					<TldrawAgentAppContextProvider app={app}>
						<CustomHelperButtons />
					</TldrawAgentAppContextProvider>
				),
		}),
		[app, panels, togglePanel, editor]
	)

	const rail = useValue('library rail', () => $libraryRail.get(), [])
	const isDark = useValue('dark mode', () => editor?.user.getIsDarkMode() ?? false, [editor])
	useEffect(() => {
		writeLibraryRail(rail)
	}, [rail])
	return (
		<TldrawUiToastsProvider>
			<div
				className={
					'app-layout' +
					(panels.library ? '' : ' is-library-hidden') +
					(rail ? ' is-library-rail' : '')
				}
			>
				<div className={`image-pipeline-sidebar ${isDark ? 'tl-theme__dark' : 'tl-theme__light'}`}>
					{editor ? <ImagePipelineSidebar editor={editor} /> : <div />}
				</div>
				<div className="app-canvas">
					<Tldraw
						store={store}
						getShapeVisibility={getShapeVisibility}
						assetUrls={assetUrls}
						options={options}
						overrides={[commentToolOverrides, overrides]}
						shapeUtils={shapeUtils}
						bindingUtils={bindingUtils}
						overlayUtils={overlayUtils}
						tools={tools}
						components={components}
						onMount={(editor) => {
							;(window as any).editor = editor
							setEditor(editor)
							const select = editor.getStateDescendant('select')!
							if (!select.children?.[PointingPort.id]) select.addChild(PointingPort)
							keepConnectionsAtBottom(editor)
							disableTransparency(editor, ['connection'])
							registerClipHandlers(editor)
							registerChecklistClicks(editor)
						registerLoadImagePaste(editor)
							watchPackedNodes(editor)
							watchFieldPortAnchors(editor)
							registerNodeGuards(editor)
							installAltScroll()
							// WP46. Returned so React's StrictMode remount does not install it twice.
							const uninstallView = installViewBehaviour(editor)
							// After layout, so the toolbar and panels can be measured.
							const frame = requestAnimationFrame(() => showContentOnLoad(editor))
							return () => {
								cancelAnimationFrame(frame)
								uninstallView()
							}
						}}
					>
						<TldrawAgentAppProvider onMount={setApp} onUnmount={handleUnmount} />
						<CanvasExtras />
						<RewriteDialogs />
					</Tldraw>
				</div>
				<ProvidersModal editor={editor} />
				<ImageEditorModal editor={editor} />
				<ModelHealthToasts />
				<AgentDock app={app} open={panels.chat} isDark={isDark} onClose={closeChat} />
			</div>
		</TldrawUiToastsProvider>
	)
}

function CanvasFront() {
	return (
		<>
			<OnCanvasNodePicker />
			<PipelineRegions />
			<ZipSliderLayer />
			<FindBarHost />
			<ShellChrome />
			<SetupBanner />
			<CommentsLayer />
			<AiBarHost />
		</>
	)
}

function FindBarHost() {
	const editor = useEditor()
	return <FindBar editor={editor} />
}

/** The AI providers dialog, over the whole window (not just the canvas column). */
function ProvidersModal({ editor }: { editor: Editor | null }) {
	const open = useValue('providers dialog open', () => $providersDialogOpen.get(), [])
	const isDark = useValue('dark mode', () => editor?.user.getIsDarkMode() ?? false, [editor])
	const close = useCallback(() => $providersDialogOpen.set(false), [])
	if (!open) return null
	return (
		<div
			className={`ai-modal-backdrop tl-container ${isDark ? 'tl-theme__dark' : 'tl-theme__light'}`}
			onPointerDown={(e) => e.target === e.currentTarget && close()}
		>
			<AIProvidersDialog onClose={close} />
		</div>
	)
}

/** One toast per broken default model, the first time its health is seen this session. */
function ModelHealthToasts() {
	const toasts = useToasts()
	const health = useValue('model health', () => $modelHealth.get(), [])
	const shown = useRef(false)
	useEffect(() => {
		if (!health || shown.current) return
		// A capability with no model set is not "broken" (nobody chose one); only report set ones.
		const broken = Object.entries(health).filter(([, info]) => info && !info.ok && info.model)
		if (!broken.length) return
		shown.current = true
		// Group capabilities that share a model, and keep the reason to its first sentence.
		const byModel = new Map<string, { caps: string[]; reason: string }>()
		for (const [capability, info] of broken) {
			const key = info!.model!
			const reason = (info!.error ?? 'unknown error').split(/[;.](\s|$)/)[0].slice(0, 120)
			const entry = byModel.get(key) ?? { caps: [], reason }
			entry.caps.push(capability)
			byModel.set(key, entry)
		}
		const lines = [...byModel].map(([model, { caps, reason }]) => `${caps.join(', ')}: ${model} — ${reason}`)
		const id = toasts.addToast({
			severity: 'warning',
			title: broken.length === 1 ? 'A default model is not available' : `${broken.length} default models are not available`,
			description: `${lines.join('\n')}\nPick others in AI providers.`,
			keepOpen: true,
			actions: [{ type: 'primary', label: 'AI providers…', onClick: () => openProvidersDialog() }],
		})
		// UI-12: `keepOpen` (tldraw's own toast API only offers "4s" or "forever" — no custom
		// duration) can otherwise sit indefinitely over a card panned into the same corner,
		// blocking its controls. This warning is worth more than the 4s default, but not forever:
		// remove it after a generous, fixed window if the user hasn't already dismissed it or
		// clicked through to AI providers.
		const dismissAfter = setTimeout(() => toasts.removeToast(id), 15_000)
		return () => clearTimeout(dismissAfter)
	}, [health, toasts])
	return null
}

/** Shown until at least one model is set up, or when the server is down. */
function SetupBanner() {
	const editor = useEditor()
	const config = useValue('ai config', () => $aiConfig.get(), [])
	const error = useValue('ai config error', () => $aiConfigError.get(), [])
	const isReadonly = useValue('readonly', () => editor.getIsReadonly(), [editor])
	const [dismissed, setDismissed] = useState(false)
	if (dismissed || isReadonly) return null
	if (error) {
		return (
			<div className="app-banner">
				<span>{error}. Start it with “npm run dev”.</span>
				<TldrawUiButton type="normal" onClick={() => refreshAIConfig()}>
					<TldrawUiButtonLabel>Retry</TldrawUiButtonLabel>
				</TldrawUiButton>
			</div>
		)
	}
	if (!config || config.models.length > 0) return null
	return (
		<div className="app-banner">
			<span>No AI models yet. Drawing works now; add a provider for AI features.</span>
			<TldrawUiButton type="primary" onClick={() => openProvidersDialog()}>
				<TldrawUiButtonLabel>Set up AI providers</TldrawUiButtonLabel>
			</TldrawUiButton>
			<TldrawUiButton type="icon" title="Hide" onClick={() => setDismissed(true)}>
				<TldrawUiButtonLabel>×</TldrawUiButtonLabel>
			</TldrawUiButton>
		</div>
	)
}

function PanelToggles({
	panels,
	toggle,
}: {
	panels: { library: boolean; chat: boolean }
	toggle(panel: 'library' | 'chat'): void
}) {
	return (
		<div className="app-panel-toggles tlui-style-panel__wrapper">
			<TldrawUiButton
				type="normal"
				isActive={panels.library}
				title="Show/hide node library (Shift+N)"
				onClick={() => toggle('library')}
			>
				<TldrawUiButtonLabel>Nodes</TldrawUiButtonLabel>
			</TldrawUiButton>
			<TldrawUiButton
				type="normal"
				isActive={panels.chat}
				title="Show/hide agent panel (Shift+A)"
				onClick={() => toggle('chat')}
			>
				<TldrawUiButtonLabel>Agent</TldrawUiButtonLabel>
			</TldrawUiButton>
		</div>
	)
}

export default App
