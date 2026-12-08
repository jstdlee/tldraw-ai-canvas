/** Ports the agent and the example canvases may wire. */

export interface NodePortList {
	in: string[]
	out: string[]
	fields: string[]
}

export const NODE_PORTS: Record<string, NodePortList> = {
	prompt: { in: [], out: ['output'], fields: ['text'] },
	prompt_concat: { in: ['prefix', 'main', 'suffix'], out: ['output'], fields: ['separator'] },
	text_tool: { in: ['input', 'input2'], out: ['output'], fields: ['op', 'a', 'b'] },
	http: { in: ['url', 'body', 'request'], out: ['output'], fields: ['method', 'url', 'query', 'headers', 'body', 'auth', 'authValue', 'extractText', 'extract', 'selector', 'attribute'] },
	download: { in: ['url'], out: ['output'], fields: ['url', 'fileName'] },
	net_tool: { in: ['target'], out: ['output'], fields: ['tool', 'target', 'option'] },
	postgres: { in: ['input'], out: ['output'], fields: ['mode', 'sql', 'csv', 'sourceUrl'] },
	text_ai: { in: ['input', 'model', 'system', 'params'], out: ['output'], fields: ['operation', 'option', 'instruction', 'model', 'system', 'promptOverride'] },
	generate_text: { in: ['input', 'prompt', 'model', 'system', 'params'], out: ['output'], fields: ['model', 'system', 'promptText'] },
	chat: { in: ['parent', 'attach', 'model', 'system', 'params'], out: ['output'], fields: ['userMessage', 'model', 'system'] },
	model_source: { in: [], out: ['model', 'modelId', 'baseURL'], fields: ['baseURL', 'keyRef', 'model', 'filter', 'kind'] },
	jev: { in: ['context', 'question', 'input'], out: ['output', 'probs', 'final', 'yes', 'no'], fields: ['kind', 'question', 'options', 'filter'] },
	decision_switch: {
		in: ['decision', 'value'],
		out: ['yes', 'no', 'unsure', 'other'],
		fields: ['mode', 'threshold', 'margin', 'options', 'bands'],
	},
	load_image: { in: ['url'], out: ['output'], fields: ['imageUrl', 'source'] },
	camera: { in: [], out: ['output'], fields: [] },
	capture: { in: [], out: ['output'], fields: [] },
	crop: { in: ['image'], out: ['output'], fields: [] },
	image_resize: { in: ['image'], out: ['output'], fields: [] },
	image_filter: { in: ['image'], out: ['output'], fields: ['brightness', 'contrast', 'saturate', 'preset'] },
	image_tool: { in: ['image'], out: ['output'], fields: ['tool', 'a', 'b'] },
	adjust: { in: ['image'], out: ['output'], fields: [] },
	number: { in: [], out: ['output'], fields: ['value'] },
	random: { in: ['list', 'a', 'b'], out: ['output'], fields: ['mode'] },
	if: { in: ['input', 'test'], out: ['then', 'else'], fields: ['condition', 'operand'] },
	logic: { in: ['a', 'b'], out: ['output'], fields: ['op'] },
	for_each: { in: ['list', 'result'], out: ['item', 'output'], fields: ['noResult', 'collect', 'resultColumn'] },
	while: { in: ['initial', 'result'], out: ['value', 'iteration', 'output', 'count'], fields: ['condition', 'operand', 'maxIterations', 'noResult'] },
	router: { in: ['input'], out: ['out_0', 'out_1', 'out_2'], fields: ['outputCount'] },
	code: { in: ['in1', 'in2'], out: ['output'], fields: ['lang', 'code', 'inputCount', 'outputCount', 'inputNames', 'outputNames', 'timeoutSec'] },
	subgraph: { in: [], out: [], fields: ['title'] },
	output: { in: ['input'], out: ['output'], fields: ['kind'] },
	save: { in: ['input'], out: ['output'], fields: ['fileName', 'mode'] },
	table: { in: ['data', 'extra'], out: ['output'], fields: ['text', 'format', 'op', 'columns', 'columns2', 'column', 'expr', 'pattern', 'name', 'totals'] },
	chart: {
		in: ['data'],
		out: ['output'],
		fields: [
			'kind', 'xCol', 'yCol', 'text', 'dualScale', 'series', 'aggregate', 'stack', 'sort', 'top', 'otherRow',
			'bins', 'title', 'xLabel', 'yLabel', 'labels', 'smooth',
		],
	},
	profile: { in: ['data'], out: ['output'], fields: ['text'] },
	// M5: the chart atomic family (docs/refactor/atomic-catalog.md's M5 section) —
	// one visual mapping each, converged parameters (x / y / agg / title + text).
	chart_line: { in: ['data'], out: ['output'], fields: ['text', 'x', 'y', 'agg', 'title'] },
	chart_bar: { in: ['data'], out: ['output'], fields: ['text', 'x', 'y', 'agg', 'title'] },
	chart_pie: { in: ['data'], out: ['output'], fields: ['text', 'x', 'y', 'agg', 'title'] },
	database: { in: ['sql', 'rows'], out: ['output', 'schema'], fields: ['sql', 'source'] },
	openrouter: { in: [], out: ['output'], fields: ['model'] },
	raw_model: { in: ['prompt', 'model'], out: ['output'], fields: ['url', 'model', 'keyRef', 'system', 'temperature', 'thinking', 'maxTokens'] },
	video: { in: ['url'], out: ['output'], fields: ['url', 'autoplay'] },
	file_in: { in: ['url'], out: ['output'], fields: ['source', 'url', 'asText', 'action'] },
	url_in: { in: [], out: ['output'], fields: ['url', 'fetchBody'] },
	sleep: { in: ['input'], out: ['output'], fields: ['ms'] },
	image_gen: { in: ['prompt', 'image', 'model', 'system', 'params'], out: ['output', 'images'], fields: ['model', 'prompt', 'n', 'size', 'negative', 'seed'] },
	web_search: {
		in: ['query'],
		out: ['output', 'results', 'urls', 'answer'],
		fields: ['provider', 'query', 'count', 'tavilyDepth', 'tavilyIncludeAnswer', 'exaIncludeText', 'keyRef'],
	},
	agent: {
		in: ['context', 'task', 'model'],
		out: ['output', 'steps'],
		fields: ['model', 'task', 'search', 'mcpServers', 'skills', 'systemPrompt', 'maxSteps'],
	},
	table_view: { in: ['data'], out: ['output', 'json'], fields: ['text'] },
	html_preview: {
		in: ['text', 'html', 'css', 'js'],
		out: ['output'],
		fields: ['text', 'html', 'css', 'js', 'allowNetwork', 'heightPx'],
	},
	html_form: {
		in: ['text', 'html', 'css', 'js'],
		out: ['output', 'json', 'value'],
		fields: ['text', 'html', 'css', 'js', 'allowNetwork', 'heightPx'],
	},
	json_fields: { in: ['json'], out: ['rest'], fields: ['json', 'paths'] },
	extract: { in: ['text'], out: ['table', 'json', 'code', 'list'], fields: ['text', 'find', 'lang', 'clean'] },
	// WP50: AI cards
	doc_qa: { in: ['documents', 'question', 'model'], out: ['answer', 'sources'], fields: ['documents', 'question', 'chunkSize', 'overlap', 'topK', 'model', 'embedModel'] },
	classify: { in: ['input', 'model'], out: ['label', 'table'], fields: ['input', 'labels', 'multiLabel', 'column', 'model'] },
	speech_to_text: { in: ['audio', 'model'], out: ['text', 'segments'], fields: ['audio', 'language', 'model'] },
	text_to_speech: { in: ['text', 'model'], out: ['output'], fields: ['text', 'voice', 'format', 'model'] },
	template: { in: [], out: ['output'], fields: ['template', 'escape'] },
	merge: { in: ['in1', 'in2'], out: ['output'], fields: ['mode', 'separator'] },
	gallery: { in: ['images'], out: ['output'], fields: ['columns'] },
	// Flow safety (WP49)
	try_catch: { in: ['input', 'result'], out: ['body', 'output', 'error'], fields: ['retries', 'waitSec'] },
	ask_user: { in: ['input'], out: ['answer', 'rejected'], fields: ['question', 'answerType', 'options', 'timeoutMin'] },
	set_variable: { in: ['value'], out: ['output'], fields: ['name'] },
	get_variable: { in: ['after'], out: ['output'], fields: ['name'] },
	notify: { in: ['input'], out: ['output'], fields: ['title', 'message', 'sound'] },
}

export function catalogPrompt(): string {
	return Object.entries(NODE_PORTS)
		.map(([type, info]) => {
			const inputs = info.in.length ? info.in.join(', ') : 'none'
			const outputs = info.out.length ? info.out.join(', ') : 'none'
			const fields = info.fields.length ? info.fields.join(', ') : 'none'
			return `${type}: inputs [${inputs}]; outputs [${outputs}]; fields [${fields}]`
		})
		.join('\n')
}
