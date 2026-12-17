// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
const vscode = require('vscode');
const crypto = require('crypto');
const childProcess = require('child_process');
const readline = require('readline');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {BehaviorSubject,combineLatest,map} = require('rxjs');

const outputChannel = vscode.window.createOutputChannel('lmcli Claude CLI');
const SESSION_MAP_KEY = 'lmcli.sessionByReply';
const SESSION_MAP_LIMIT = 200;
// How long a CLI run may wait for VS Code to return a tool result.
const TOOL_WAIT_MS = 30 * 60 * 1000;
const SYSTEM_PROMPT = 'You are running as the model behind VS Code chat. You have no built-in tools. '
	+ 'Use only the mcp__vscode__* tools: they are VS Code\'s own chat tools (file reads and edits, search, terminal, etc.) '
	+ 'and are executed by VS Code, which handles user approval. Follow each tool\'s description for its parameters.';

/**
 * A Claude CLI process; it stays alive across VS Code requests while VS Code runs its tool calls.
 * @typedef {{
 *   id: string,
 *   child: any,
 *   tools: Map<string,vscode.LanguageModelChatTool>,
 *   queue: any[],
 *   waiter: ((item: any) => void) | undefined,
 *   pending: Map<string,(result: any) => void>,
 *   resumeId: string | undefined,
 *   sessionId: string | undefined,
 *   result: any,
 *   modelId: string,
 *   windowKey: string,
 *   lastUsage: any,
 *   stderr: string,
 *   configPath: string,
 *   idleTimer: NodeJS.Timeout | undefined,
 *   killTimer: NodeJS.Timeout | undefined,
 *   active: boolean,
 *   stopping: boolean,
 *   done: boolean,
 *   ephemeral: boolean
 * }} CliRun
 */

/**
 * @param {string} rawArgs
 * @returns {string[]}
 */
function splitArgs(rawArgs) {
	if(!rawArgs || rawArgs.trim().length === 0)
		return [];

	const re = /(?:(?:"([^"]*)")|([^\s"]+))/g;
	const args = [];
	let match;
	while((match = re.exec(rawArgs)))
		args.push(match[1] ?? match[2]);
	return args;
}

// Not in the published @types/vscode; present at runtime and rendered by Copilot Chat as a collapsible block.
/** @type {(new (value: string, id?: string, metadata?: {[key: string]: any}) => any) | undefined} */
const ThinkingPart = /** @type {any} */ (vscode).LanguageModelThinkingPart;

// Copilot echoes data parts with this mime type back in later assistant messages, encoded as `<modelId>\<marker>`.
const STATEFUL_MARKER_MIME = 'stateful_marker';
const CLI_COMMAND_RE = /<lmcli-command>\s*\/([\w-]+)\s*<\/lmcli-command>/;

/**
 * @param {string} modelId
 * @param {string} sessionId
 */
function statefulMarkerPart(modelId,sessionId) {
	return new vscode.LanguageModelDataPart(Buffer.from(`${modelId}\\${sessionId}`,'utf8'),STATEFUL_MARKER_MIME);
}

/**
 * The CLI session id from the newest stateful marker at or before `upTo`, if VS Code kept one.
 * @param {readonly vscode.LanguageModelChatRequestMessage[]} messages
 * @param {number} upTo
 */
function findSessionMarker(messages,upTo) {
	for(let i = upTo;i >= 0;i--)
	{
		if(messages[i].role !== vscode.LanguageModelChatMessageRole.Assistant)
			continue;
		for(const part of messages[i].content)
		{
			if(!(part instanceof vscode.LanguageModelDataPart) || part.mimeType !== STATEFUL_MARKER_MIME)
				continue;
			const value = Buffer.from(part.data).toString('utf8');
			const sep = value.indexOf('\\');
			const sessionId = sep >= 0 ? value.slice(sep + 1) : value;
			if(/^[\w-]+$/.test(sessionId))
				return sessionId;
		}
	}
	return undefined;
}

/**
 * @param {unknown} part
 * @returns {string}
 */
function flattenPart(part) {
	if(part instanceof vscode.LanguageModelTextPart)
		return part.value;

	if(ThinkingPart && part instanceof ThinkingPart)
		return '';

	if(part instanceof vscode.LanguageModelDataPart)
		return isTextMime(part.mimeType) ? Buffer.from(part.data).toString('utf8') : (attachmentBlock(part) ? `[${part.mimeType} attachment]` : '');

	if(Array.isArray(part))
		return part.map(flattenPart).join('');

	if(!part || typeof part !== 'object')
		return String(part ?? '');

	if('value' in part && typeof part.value === 'string')
		return part.value;

	return JSON.stringify(part);
}

const IMAGE_MIMES = ['image/png','image/jpeg','image/gif','image/webp'];

/** @param {string} mime */
function isTextMime(mime) {
	return mime.startsWith('text/') || mime === 'application/json' || mime.endsWith('+json') || mime.endsWith('+xml');
}

/**
 * Anthropic content block for a binary attachment, or undefined if unsupported.
 * @param {vscode.LanguageModelDataPart} part
 */
function attachmentBlock(part) {
	const data = Buffer.from(part.data).toString('base64');
	if(IMAGE_MIMES.includes(part.mimeType))
		return {type: 'image',source: {type: 'base64',media_type: part.mimeType,data}};
	if(part.mimeType === 'application/pdf')
		return {type: 'document',source: {type: 'base64',media_type: 'application/pdf',data}};
	return undefined;
}

/**
 * @param {any[]} blocks
 * @param {string} text
 */
function appendText(blocks,text) {
	if(!text)
		return;
	const last = blocks[blocks.length - 1];
	if(last?.type === 'text')
		last.text += text;
	else
		blocks.push({type: 'text',text});
}

/**
 * @param {readonly vscode.LanguageModelChatRequestMessage[] | readonly vscode.LanguageModelChatMessage[]} messages
 * @param {number} index
 */
function messageText(messages,index) {
	return messages[index].content.map((part) => {
		if(part instanceof vscode.LanguageModelToolCallPart)
			return `[tool call ${part.name}: ${JSON.stringify(part.input)}]`;
		if(part instanceof vscode.LanguageModelToolResultPart)
			return `[tool result: ${flattenPart(part.content)}]`;
		return flattenPart(part);
	}).join('');
}

/**
 * Appends a message's content as Anthropic content blocks, keeping images and PDFs as binary blocks.
 * @param {readonly vscode.LanguageModelChatRequestMessage[] | readonly vscode.LanguageModelChatMessage[]} messages
 * @param {number} index
 * @param {any[]} blocks
 */
function appendMessageBlocks(messages,index,blocks) {
	for(const part of messages[index].content)
	{
		const block = part instanceof vscode.LanguageModelDataPart && !isTextMime(part.mimeType) ? attachmentBlock(part) : undefined;
		if(block)
			blocks.push(block);
		else
			appendText(blocks,messageText([{...messages[index],content: [part]}],0));
	}
}

/**
 * Normalized hash of an assistant reply, used to find which CLI session produced it.
 * @param {string} text
 */
function replyKey(text) {
	const normalized = text.replace(/\s+/g,' ').trim();
	return normalized ? crypto.createHash('sha256').update(normalized).digest('hex') : '';
}

/**
 * On Windows `claude` runs behind a wrapper, so a plain kill orphans the real process.
 * @param {{pid?: number, kill: () => unknown}} child
 */
function killTree(child) {
	if(process.platform === 'win32' && child.pid)
		childProcess.spawn('taskkill',['/pid',String(child.pid),'/T','/F'],{windowsHide: true}).on('error',() => {});
	else
		child.kill();
}

/** @param {number} n */
function formatTokens(n) {
	return n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}K` : String(n);
}

/**
 * Tokens currently in context, from the usage of the last API call in a turn.
 * @param {any} usage
 */
function contextTokens(usage) {
	return (usage?.input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0);
}

/**
 * VS Code fills the chat's context-window widget from a JSON data part with mime type 'usage'.
 * @param {any} usage Anthropic usage object
 */
function usagePart(usage) {
	const promptTokens = contextTokens(usage);
	const completionTokens = usage?.output_tokens ?? 0;
	if(promptTokens <= 0 && completionTokens <= 0)
		return undefined;
	return vscode.LanguageModelDataPart.json({
		prompt_tokens: promptTokens,
		completion_tokens: completionTokens,
		total_tokens: promptTokens + completionTokens,
		prompt_tokens_details: {cached_tokens: usage?.cache_read_input_tokens ?? 0}
	},'usage');
}

/** @param {string} value e.g. `18.6k`, `1m`, `950` */
function parseTokenCount(value) {
	const match = /^([\d.]+)\s*([km]?)$/i.exec(value.trim());
	if(!match)
		return 0;
	const unit = match[2].toLowerCase();
	return Math.round(Number(match[1]) * (unit === 'm' ? 1000000 : unit === 'k' ? 1000 : 1));
}

/**
 * Reads `**Tokens:** 18.6k / 1m (2%)` from the CLI's `/context` output.
 * @param {string} text
 */
function parseContextText(text) {
	const match = /Tokens:\**\s*([\d.]+\s*[km]?)\s*\/\s*([\d.]+\s*[km]?)\s*\(/i.exec(text);
	if(!match)
		return undefined;
	const limit = parseTokenCount(match[2]);
	return limit > 0 ? {used: parseTokenCount(match[1]),limit} : undefined;
}

/**
 * Maps a failed CLI result to a LanguageModelError code VS Code understands.
 * @param {any} result the stream-json `result` event, if any
 * @param {string} detail
 */
function cliError(result,detail) {
	const message = `Claude CLI failed: ${detail}`;
	const status = Number(result?.api_error_status) || 0;
	if(status === 401 || status === 403 || /\b(not (logged|signed) in|log ?in again|authenticat|unauthori[sz]ed|invalid api key|oauth token)/i.test(detail))
		return vscode.LanguageModelError.NoPermissions(message);
	if(status === 429 || /\b(rate.?limit|usage limit|limit reached)/i.test(detail))
		return vscode.LanguageModelError.Blocked(message);
	if(status === 404 || /\b(not_found_error|model\b.*\bnot (found|available))/i.test(detail))
		return vscode.LanguageModelError.NotFound(message);
	return new vscode.LanguageModelError(message);
}

function getConfig() {
	const config = vscode.workspace.getConfiguration('lmcli');
	return {
		cliPath: config.get('claudeCliPath','claude') || 'claude',
		extraArgs: splitArgs(config.get('claudeCliArgs','')),
		cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
	};
}

/**
 * @param {vscode.ExtensionContext} context
 */
async function activate(context) {
	if(!vscode.lm || typeof vscode.lm.registerLanguageModelChatProvider !== 'function')
	{
		console.error('Language Model Chat API is not available in this VS Code version.');
		return;
	}

	const {execa} = await import('execa');
	context.subscriptions.push(outputChannel);

	/** @type {Record<string,string>} reply hash -> Claude CLI session id */
	const sessionByReply = {...context.workspaceState.get(SESSION_MAP_KEY,{})};
	function rememberSession(/** @type {string} */ key,/** @type {string} */ sessionId) {
		if(!key || !sessionId)
			return;
		delete sessionByReply[key];
		sessionByReply[key] = sessionId;
		const keys = Object.keys(sessionByReply);
		for(const old of keys.slice(0,Math.max(0,keys.length - SESSION_MAP_LIMIT)))
			delete sessionByReply[old];
		void context.workspaceState.update(SESSION_MAP_KEY,sessionByReply);
	}

	/**
	 * Asks the CLI for its model list via the stream-json `initialize` control request.
	 * @returns {Promise<{version: string, models: any[], account: any}>}
	 */
	function queryCliModels() {
		const {cliPath,cwd} = getConfig();
		return new Promise((resolve,reject) => {
			const child = childProcess.spawn(cliPath,['-p','--input-format=stream-json','--output-format=stream-json','--verbose'],{cwd,windowsHide: true});
			let stderr = '';
			let settled = false;
			/** @param {Error | undefined} error @param {any} [info] */
			function finish(error,info) {
				if(settled)
					return;
				settled = true;
				clearTimeout(timer);
				lines.close();
				// Closing stdin lets the CLI exit cleanly; a hard kill can orphan its helper process on Windows.
				child.stdin.end();
				if(error)
				{
					child.kill();
					reject(error);
				}
				else
					resolve({
						version: String(info?.claude_code_version ?? ''),
						models: Array.isArray(info?.models) ? info.models : [],
						account: info?.account && typeof info.account === 'object' ? info.account : undefined
					});
			}

			const timer = setTimeout(() => finish(new Error('Timed out waiting for Claude CLI initialize response')),60000);
			const lines = readline.createInterface({input: child.stdout});
			lines.on('line',(line) => {
				/** @type {any} */
				let event;
				try
				{
					event = JSON.parse(line);
				}
				catch
				{
					return;
				}
				if(event.type !== 'control_response' || event.response?.request_id !== 'lmcli-init')
					return;
				if(event.response.subtype === 'error')
					finish(new Error(event.response.error || 'Claude CLI initialize failed'));
				else
					finish(undefined,event.response.response);
			});
			child.stderr.on('data',(chunk) => {
				stderr += chunk;
			});
			child.on('error',(error) => finish(error));
			child.on('close',(code) => finish(new Error(stderr.trim() || `Claude CLI exited with code ${code} before responding`)));
			child.stdin.on('error',() => {});
			child.stdin.write(JSON.stringify({type: 'control_request',request_id: 'lmcli-init',request: {subtype: 'initialize'}}) + '\n');
		});
	}

	/** @type {Promise<vscode.LanguageModelChatInformation[]> | undefined} */
	let modelsPromise;
	const onDidChangeModels = new vscode.EventEmitter();
	context.subscriptions.push(onDidChangeModels);

	const CONTEXT_WINDOW_KEY = 'lmcli.contextWindows';
	/** @type {Record<string,number>} model id -> context window reported by the CLI */
	const contextWindows = {...context.globalState.get(CONTEXT_WINDOW_KEY,{})};
	const DEFAULT_EFFORT_KEY = 'lmcli.defaultEfforts';
	/** @type {Record<string,string>} model id -> effort the CLI's /model reports; absent when the CLI sends none */
	const defaultEfforts = {...context.globalState.get(DEFAULT_EFFORT_KEY,{})};

	const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right,100);
	statusItem.name = 'Claude CLI usage';
	context.subscriptions.push(statusItem);

	const LONG_CONTEXT = 1000000;
	/** @type {{label: string, percent: number, resets: string}[]} plan limits from /usage, mirrored here because models are built before the usage state exists */
	let modelQuota = [];
	/** @type {{resetsAt: number} | undefined} set while the CLI's latest rate_limit_event reports `rejected` */
	let rateLimitBlock;
	let rateLimitWarning = false;
	/** @type {NodeJS.Timeout | undefined} */
	let rateLimitTimer;

	/** @param {any} m model entry from the CLI initialize response */
	function supportsLongContext(m) {
		const base = contextWindows[m.value];
		// The CLI accepts `[1m]` on any model, so Haiku is excluded by name.
		return !!base && base < LONG_CONTEXT && !/haiku/i.test(`${m.resolvedModel ?? m.value}`);
	}

	/**
	 * Picker options (not in @types/vscode); `group` places them in VS Code's effort and context sections,
	 * and the choices arrive in `options.modelConfiguration`.
	 * @param {any} m model entry from the CLI initialize response
	 */
	function configurationSchema(m) {
		/** @type {Record<string,any>} */
		const properties = {};
		const levels = Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.filter((/** @type {unknown} */ l) => typeof l === 'string') : [];
		if(m.supportsEffort && levels.length > 0)
		{
			properties.reasoningEffort = {
				type: 'string',
				group: 'navigation',
				title: 'Thinking Effort',
				enum: levels,
				enumItemLabels: levels.map((/** @type {string} */ l) => l === 'xhigh' ? 'Extra High' : l[0].toUpperCase() + l.slice(1)),
				// No default when the CLI sets none: VS Code shows "Model default" and no --effort is passed.
				...(levels.includes(defaultEfforts[m.value]) ? {default: defaultEfforts[m.value]} : {})
			};
		}
		if(supportsLongContext(m))
		{
			const base = contextWindows[m.value];
			properties.contextSize = {
				type: 'number',
				group: 'tokens',
				title: 'Context Size',
				enum: [base,LONG_CONTEXT],
				enumItemLabels: [formatTokens(base),'1M'],
				enumDescriptions: ['Standard context window','Long context (`[1m]` model); may cost more beyond the standard window'],
				default: base
			};
		}
		return Object.keys(properties).length > 0 ? {configurationSchema: {properties}} : {};
	}

	/** @type {{version: string, models: any[], account: any} | undefined} */
	let cliInfo;

	/**
	 * Hover banners and picker icon from what the CLI reports: plan limits, rate limiting and the CLI's "more" flag.
	 * @param {any} m model entry from the CLI initialize response
	 */
	function modelNotes(m) {
		/** @type {Record<string,string>} */
		const info = {};
		/** @type {Record<string,string>} */
		const warning = {};
		const names = `${m.displayName ?? ''} ${m.resolvedModel ?? ''} ${m.value}`.toLowerCase();
		let planHigh = false;
		for(const q of modelQuota)
		{
			const scope = /\(([^)]+)\)/.exec(q.label)?.[1]?.toLowerCase() ?? '';
			const family = scope.split(/\s+/)[0];
			if(!family || scope.startsWith('all'))
			{
				planHigh ||= q.percent >= 80;
				continue;
			}
			if(!names.includes(family))
				continue;
			const text = `${q.label}: ${q.percent}% of its own plan limit used${q.resets && q.resets !== '—' ? `, resets ${q.resets.replace(/\s*\([^)]*\)\s*$/,'')}` : ''}.`;
			if(q.percent >= 80)
				warning.model_limit = text;
			else
				info.model_limit = text;
		}
		if(rateLimitBlock)
			warning.rate_limit = `Claude plan rate limit reached; resets ${resetText(rateLimitBlock.resetsAt)}.`;
		if(m.overflow)
			info.older_model = 'Listed under "more" in Claude Code\'s `/model`.';
		const icon = rateLimitBlock ? 'circle-slash' : (warning.model_limit || planHigh || rateLimitWarning) ? 'warning' : undefined;
		return {
			...(Object.keys(info).length > 0 ? {infoText: info} : {}),
			...(Object.keys(warning).length > 0 ? {warningText: warning} : {}),
			...(icon ? {statusIcon: new vscode.ThemeIcon(icon)} : {})
		};
	}

	/**
	 * Proposed-API fields (isDefault, isUserSelectable, maxContextWindowTokens, infoText, warningText, statusIcon, isBYOK)
	 * are passed as-is for VS Code to read. editTools and requiresAuthorization are left out: without the `chatProvider`
	 * proposal VS Code throws on editTools (failing the whole model list) and ignores requiresAuthorization.
	 * @param {any} m model entry from the CLI initialize response
	 * @param {string} version
	 */
	function modelInfo(m,version) {
		const window = contextWindows[m.value] ?? 200000;
		const account = cliInfo?.account;
		const accountLabel = String(account?.email || account?.organization || '');
		return {
			id: m.value,
			name: m.displayName || m.value,
			family: m.resolvedModel || m.value,
			version: version || m.resolvedModel || m.value,
			detail: m.description,
			tooltip: [m.description,m.resolvedModel,`${formatTokens(window)} context`].filter(Boolean).join(' — '),
			maxInputTokens: window,
			maxOutputTokens: 32000,
			maxContextWindowTokens: window,
			isDefault: m.value === 'default',
			// The CLI's /model tucks overflow models under "more"; VS Code keeps these in Manage Models until enabled.
			isUserSelectable: !m.overflow,
			isBYOK: true,
			...modelNotes(m),
			capabilities: {
				imageInput: true,
				toolCalling: true
			},
			...configurationSchema(m)
		};
	}

	function buildModels() {
		const version = cliInfo?.version ?? '';
		/** @type {vscode.LanguageModelChatInformation[]} */
		// No fast-mode twins: `-p` reports fast mode on but the API still serves standard speed.
		const models = (cliInfo?.models ?? []).filter((m) => m && typeof m.value === 'string').map((m) => modelInfo(m,version));

		// Always offer the CLI default so the provider stays usable if listing fails.
		if(models.length === 0)
		{
			models.push({
				id: 'default',
				name: 'Claude CLI',
				family: 'claude',
				version: '',
				tooltip: 'Local Claude CLI using its configured default model',
				maxInputTokens: contextWindows.default ?? 200000,
				maxOutputTokens: 32000,
				capabilities: {
					imageInput: true,
					toolCalling: true
				}
			});
		}
		return models;
	}

	function publishModels() {
		modelsPromise = Promise.resolve(buildModels());
		onDidChangeModels.fire(undefined);
	}

	/**
	 * @param {{label: string, percent: number, resets: string}[]} quota
	 * @param {any} limitInfo latest stream-json `rate_limit_info`
	 */
	function setModelQuota(quota,limitInfo) {
		const resetsAt = Number(limitInfo?.resetsAt) || 0;
		const block = limitInfo?.status === 'rejected' && resetsAt * 1000 > Date.now() ? {resetsAt} : undefined;
		const warn = limitInfo?.status === 'allowed_warning';
		const changed = JSON.stringify(quota) !== JSON.stringify(modelQuota) || JSON.stringify(block) !== JSON.stringify(rateLimitBlock) || warn !== rateLimitWarning;
		modelQuota = quota;
		rateLimitBlock = block;
		rateLimitWarning = warn;
		clearTimeout(rateLimitTimer);
		// No event arrives when the limit lifts, so clear the block at its reset time.
		if(block)
			rateLimitTimer = setTimeout(() => {
				rateLimitBlock = undefined;
				if(cliInfo)
					publishModels();
			},block.resetsAt * 1000 - Date.now());
		if(changed && cliInfo)
			publishModels();
	}

	/**
	 * Headless `/context` (no API call, no cost) for a model, or for a stored session when `sessionId` is given.
	 * @param {string} model
	 * @param {string} [sessionId]
	 */
	async function queryContext(model,sessionId) {
		const {cliPath,cwd} = getConfig();
		const args = ['-p','/context','--output-format=json','--no-session-persistence'];
		if(sessionId)
			args.push('--resume',sessionId);
		if(model !== 'default')
			args.push('--model',model);
		const result = await execa(cliPath,args,{cwd,reject: false,timeout: 60000});
		try
		{
			return parseContextText(String(JSON.parse(String(result.stdout)).result ?? ''));
		}
		catch
		{
			return undefined;
		}
	}

	/** @param {string} model */
	async function queryContextWindow(model) {
		return (await queryContext(model))?.limit ?? 0;
	}

	/**
	 * Effort the CLI would use for a model, from local `/model` ("Current model: `Opus 5.5` (effort: medium)").
	 * @param {string} model
	 */
	async function queryDefaultEffort(model) {
		const {cliPath,cwd} = getConfig();
		const args = ['-p','/model','--output-format=json','--no-session-persistence'];
		if(model !== 'default')
			args.push('--model',model);
		const result = await execa(cliPath,args,{cwd,reject: false,timeout: 60000});
		try
		{
			return /^Current model:.*\(effort:\s*([a-z]+)\)/im.exec(String(JSON.parse(String(result.stdout)).result ?? ''))?.[1];
		}
		catch
		{
			return undefined;
		}
	}

	const PROBED_VERSION_KEY = 'lmcli.contextProbeVersion';
	// Bump when the probe collects something new, so existing installs re-probe.
	const PROBE_FORMAT = 2;
	let probing = false;

	/** Queries every model's context window and default effort once per CLI version, then republishes the models. */
	async function probeContextWindows() {
		const version = cliInfo?.version ? `${cliInfo.version}#${PROBE_FORMAT}` : undefined;
		if(probing || !version || context.globalState.get(PROBED_VERSION_KEY) === version)
			return;
		probing = true;
		try
		{
			const queue = (cliInfo?.models ?? []).map((m) => m?.value).filter((v) => typeof v === 'string');
			async function worker() {
				for(let model = queue.shift();model !== undefined;model = queue.shift())
				{
					const [size,effort] = await Promise.all([queryContextWindow(model),queryDefaultEffort(model)]);
					if(size > 0)
						contextWindows[model] = size;
					if(effort)
						defaultEfforts[model] = effort;
					else
						delete defaultEfforts[model];
				}
			}
			await Promise.all([worker(),worker(),worker()]);
			await context.globalState.update(CONTEXT_WINDOW_KEY,contextWindows);
			await context.globalState.update(DEFAULT_EFFORT_KEY,defaultEfforts);
			outputChannel.appendLine(`Default efforts: ${Object.entries(defaultEfforts).map(([k,v]) => `${k}=${v}`).join(', ') || 'none set by the CLI'}`);
			await context.globalState.update(PROBED_VERSION_KEY,version);
			outputChannel.appendLine(`Context windows: ${Object.entries(contextWindows).map(([k,v]) => `${k}=${formatTokens(v)}`).join(', ')}`);
			publishModels();
		}
		finally
		{
			probing = false;
		}
	}

	async function loadModels() {
		try
		{
			cliInfo = await queryCliModels();
			outputChannel.appendLine(`Loaded ${cliInfo.models.length} models from Claude CLI ${cliInfo.version}`);
			void probeContextWindows();
		}
		catch(error)
		{
			outputChannel.appendLine(`Failed to list Claude CLI models: ${error instanceof Error ? error.message : String(error)}`);
		}
		return buildModels();
	}

	function refreshModels() {
		modelsPromise = loadModels();
		void modelsPromise.then(() => onDidChangeModels.fire(undefined));
	}

	refreshModels();
	context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
		if(e.affectsConfiguration('lmcli.claudeCliPath'))
			refreshModels();
	}));

	/** @type {Map<string,CliRun>} */
	const runs = new Map();
	/** @type {Map<string,CliRun>} tool call id -> run waiting for VS Code to return its result */
	const runByCallId = new Map();

	/** @param {CliRun} run @param {any} item */
	function push(run,item) {
		const waiter = run.waiter;
		if(waiter)
		{
			run.waiter = undefined;
			waiter(item);
		}
		else
			run.queue.push(item);
	}

	/**
	 * @param {CliRun} run
	 * @param {number} [timeoutMs] resolves undefined when nothing arrives in time
	 * @returns {Promise<any>}
	 */
	function next(run,timeoutMs) {
		if(run.queue.length > 0)
			return Promise.resolve(run.queue.shift());
		return new Promise((resolve) => {
			/** @type {NodeJS.Timeout | undefined} */
			let timer;
			if(timeoutMs !== undefined)
				timer = setTimeout(() => {
					run.waiter = undefined;
					resolve(undefined);
				},timeoutMs);
			run.waiter = (item) => {
				clearTimeout(timer);
				resolve(item);
			};
		});
	}

	/** @param {CliRun} run @param {string} text */
	function rejectPending(run,text) {
		for(const resolve of run.pending.values())
			resolve({content: [{type: 'text',text}],isError: true});
		run.pending.clear();
	}

	/** @param {CliRun} run */
	function stopRun(run) {
		if(run.done || run.stopping)
			return;
		run.stopping = true;
		clearTimeout(run.idleTimer);
		outputChannel.appendLine(`Stop requested: sending interrupt to Claude CLI (run ${run.id})`);
		rejectPending(run,'Cancelled by user');
		if(run.child.stdin?.writable)
		{
			run.child.stdin.write(JSON.stringify({type: 'control_request',request_id: `lmcli-interrupt-${crypto.randomUUID()}`,request: {subtype: 'interrupt'}}) + '\n');
			run.child.stdin.end();
		}
		run.killTimer = setTimeout(() => {
			outputChannel.appendLine('Claude CLI did not exit after interrupt; killing process tree');
			killTree(run.child);
		},5000);
	}

	/** @param {CliRun} run */
	function finishRun(run) {
		if(run.done)
			return;
		run.done = true;
		clearTimeout(run.idleTimer);
		clearTimeout(run.killTimer);
		runs.delete(run.id);
		for(const [callId,owner] of runByCallId)
			if(owner === run)
				runByCallId.delete(callId);
		rejectPending(run,'Claude CLI run ended');
		fs.rm(run.configPath,{force: true},() => {});
		push(run,{kind: 'exit'});
	}

	/**
	 * Minimal MCP server (JSON-RPC over streamable HTTP) exposing VS Code's chat tools to one CLI run.
	 * @param {CliRun} run
	 * @param {any} message
	 */
	async function handleMcp(run,message) {
		if(message?.id === undefined)
			return undefined;
		/** @param {any} result */
		const ok = (result) => ({jsonrpc: '2.0',id: message.id,result});
		switch(message.method)
		{
			case 'initialize':
				return ok({protocolVersion: message.params?.protocolVersion ?? '2025-06-18',capabilities: {tools: {}},serverInfo: {name: 'vscode',version: '1.0.0'}});
			case 'ping':
				return ok({});
			case 'tools/list':
				return ok({tools: [...run.tools].map(([name,tool]) => ({name,description: tool.description,inputSchema: tool.inputSchema ?? {type: 'object',properties: {}}}))});
			case 'tools/call':
			{
				const tool = run.tools.get(message.params?.name);
				if(!tool || run.stopping || run.done)
					return ok({content: [{type: 'text',text: tool ? 'Cancelled by user' : `Unknown tool ${message.params?.name}`}],isError: true});
				const callId = `lmcli_${crypto.randomUUID()}`;
				const result = await new Promise((resolve) => {
					run.pending.set(callId,resolve);
					push(run,{kind: 'tool',callId,name: tool.name,input: message.params?.arguments ?? {}});
				});
				return ok(result);
			}
			default:
				return {jsonrpc: '2.0',id: message.id,error: {code: -32601,message: `Method not found: ${message.method}`}};
		}
	}

	const mcpServer = http.createServer((req,res) => {
		const match = /^\/mcp\/([\w-]+)$/.exec(req.url ?? '');
		const run = match ? runs.get(match[1]) : undefined;
		if(!run || req.method !== 'POST')
		{
			res.writeHead(run ? 405 : 404).end();
			return;
		}
		let body = '';
		req.setEncoding('utf8');
		req.on('data',(chunk) => {
			body += chunk;
		});
		req.on('end',() => {
			/** @type {any} */
			let message;
			try
			{
				message = JSON.parse(body);
			}
			catch
			{
				res.writeHead(400).end();
				return;
			}
			/** @type {Promise<any>} */
			const reply = Array.isArray(message)
				? Promise.all(message.map((m) => handleMcp(run,m))).then((r) => r.filter(Boolean))
				: handleMcp(run,message);
			void reply.then((value) => {
				if(!value || (Array.isArray(value) && value.length === 0))
				{
					res.writeHead(202).end();
					return;
				}
				res.writeHead(200,{'Content-Type': 'application/json'});
				res.end(JSON.stringify(value));
			});
		});
	});
	// A tool call stays open while VS Code waits for the user to approve it.
	mcpServer.requestTimeout = 0;
	mcpServer.timeout = 0;
	/** @type {number} */
	const mcpPort = await new Promise((resolve,reject) => {
		mcpServer.once('error',reject);
		mcpServer.listen(0,'127.0.0.1',() => resolve(/** @type {import('net').AddressInfo} */ (mcpServer.address()).port));
	});
	context.subscriptions.push({
		dispose: () => {
			for(const run of runs.values())
				stopRun(run);
			mcpServer.close();
		}
	});

	/**
	 * @param {string} cliPath
	 * @param {string[]} args
	 * @param {string | undefined} cwd
	 * @param {readonly vscode.LanguageModelChatTool[]} vscodeTools
	 * @param {string | undefined} resumeId
	 * @returns {CliRun}
	 */
	function startRun(cliPath,args,cwd,vscodeTools,resumeId) {
		const id = crypto.randomUUID();
		/** @type {Map<string,vscode.LanguageModelChatTool>} */
		const tools = new Map();
		for(const tool of vscodeTools)
			tools.set(tool.name.replace(/[^\w-]/g,'_').slice(0,50),tool);
		const configPath = path.join(os.tmpdir(),`lmcli-mcp-${id}.json`);
		const runArgs = [...args];
		if(tools.size > 0)
		{
			fs.writeFileSync(configPath,JSON.stringify({mcpServers: {vscode: {type: 'http',url: `http://127.0.0.1:${mcpPort}/mcp/${id}`}}}));
			runArgs.push('--mcp-config',configPath,'--allowedTools','mcp__vscode');
		}

		outputChannel.appendLine(`> ${cliPath} ${runArgs.map((arg) => arg === '' ? '""' : arg.includes(' ') ? JSON.stringify(arg) : arg).join(' ')}`);
		/** @type {any} */
		const child = execa(cliPath,runArgs,{cwd,reject: false,buffer: false,stripFinalNewline: false,env: {MCP_TOOL_TIMEOUT: String(TOOL_WAIT_MS)}});
		/** @type {CliRun} */
		const run = {
			id,child,tools,queue: [],waiter: undefined,pending: new Map(),resumeId,sessionId: resumeId,result: undefined,modelId: '',windowKey: '',lastUsage: undefined,
			stderr: '',configPath,idleTimer: undefined,killTimer: undefined,active: false,stopping: false,done: false,ephemeral: false
		};
		runs.set(id,run);

		child.stdin?.on('error',() => {});
		child.stderr?.on('data',(/** @type {Buffer} */ chunk) => {
			run.stderr += chunk;
		});
		readline.createInterface({input: child.stdout}).on('line',(line) => {
			/** @type {any} */
			let event;
			try
			{
				event = JSON.parse(line);
			}
			catch
			{
				outputChannel.appendLine(line);
				return;
			}
			if(event.type === 'rate_limit_event' && event.rate_limit_info)
			{
				rateLimit$.next({info: event.rate_limit_info,at: Date.parse(event.written_at) || Date.now()});
				saveShared();
			}
			push(run,{kind: 'event',event});
		});
		Promise.resolve(child).then((/** @type {any} */ completed) => {
			if(completed?.failed && !run.stderr)
				run.stderr = completed.message ?? '';
		},(/** @type {unknown} */ error) => {
			run.stderr ||= String(error);
		}).finally(() => finishRun(run));
		return run;
	}

	/**
	 * Streams one VS Code response from a run. It ends at the first batch of tool calls, which VS Code then executes,
	 * or when the CLI finishes the turn.
	 * @param {CliRun} run
	 * @param {vscode.Progress<vscode.LanguageModelResponsePart>} progress
	 * @param {vscode.CancellationToken} token
	 */
	async function pump(run,progress,token) {
		clearTimeout(run.idleTimer);
		if(token.isCancellationRequested)
		{
			stopRun(run);
			return;
		}
		run.active = true;
		let reply = '';
		/** @param {string} text */
		function report(text) {
			reply += text;
			progress.report(new vscode.LanguageModelTextPart(text));
		}
		const cancel = token.onCancellationRequested(() => {
			stopRun(run);
			push(run,{kind: 'cancel'});
		});

		try
		{
			for(;;)
			{
				const item = await next(run);
				if(item.kind === 'cancel')
					return;
				if(item.kind === 'exit')
					break;
				if(item.kind === 'tool')
				{
					// Parallel tool calls arrive as separate MCP requests; batch them into one response.
					const calls = [item];
					for(;;)
					{
						const more = await next(run,300);
						if(!more)
							break;
						if(more.kind !== 'tool')
						{
							run.queue.unshift(more);
							break;
						}
						calls.push(more);
					}
					for(const call of calls)
					{
						runByCallId.set(call.callId,run);
						progress.report(new vscode.LanguageModelToolCallPart(call.callId,call.name,call.input));
					}
					const part = usagePart(run.lastUsage);
					if(part)
						progress.report(part);
					if(run.sessionId && !run.ephemeral)
						progress.report(statefulMarkerPart(run.modelId,run.sessionId));
					run.idleTimer = setTimeout(() => {
						outputChannel.appendLine(`No tool result from VS Code after ${TOOL_WAIT_MS / 60000} minutes; stopping run ${run.id}`);
						stopRun(run);
					},TOOL_WAIT_MS);
					return;
				}

				const event = item.event;
				if(event.session_id)
					run.sessionId = event.session_id;

				// Skip subagent traffic; only surface the main conversation.
				if(event.parent_tool_use_id)
					continue;

				if(event.type === 'assistant' && event.message?.usage)
					run.lastUsage = event.message.usage;

				if(event.type === 'stream_event')
				{
					const delta = event.event?.delta;
					if(event.event?.type === 'content_block_delta' && delta?.type === 'text_delta' && delta.text)
						report(delta.text);
					else if(event.event?.type === 'content_block_delta' && delta?.type === 'thinking_delta' && delta.thinking && ThinkingPart)
						progress.report(new ThinkingPart(delta.thinking,`${run.id}:${event.event.index ?? 0}`));
					else if(event.event?.type === 'content_block_delta' && delta?.type === 'signature_delta' && delta.signature && ThinkingPart)
						progress.report(new ThinkingPart('',`${run.id}:${event.event.index ?? 0}`,{signature: delta.signature}));
					else if(event.event?.type === 'content_block_start' && event.event.content_block?.type === 'text' && reply && !reply.endsWith('\n'))
						report('\n\n');
				}
				else if(event.type === 'result')
				{
					run.result = event;
					run.child.stdin?.end();
				}
			}
		}
		finally
		{
			cancel.dispose();
			run.active = false;
		}

		if(token.isCancellationRequested)
			return;

		const result = run.result;
		if(!result || result.is_error || result.subtype !== 'success')
		{
			const detail = result?.result || (Array.isArray(result?.errors) ? result.errors.join('\n') : '') || run.stderr || 'no result';
			// The stored session may be gone; forget it so the next attempt replays history.
			if(run.resumeId)
			{
				for(const [key,value] of Object.entries(sessionByReply))
					if(value === run.resumeId)
						delete sessionByReply[key];
				void context.workspaceState.update(SESSION_MAP_KEY,sessionByReply);
			}
			const error = cliError(result,detail);
			if(error.code === vscode.LanguageModelError.NoPermissions.name)
				void offerLogin();
			throw error;
		}

		if(!reply && result.result)
			report(result.result);

		recordUsage(run,result);
		let part = usagePart(run.lastUsage ?? result.usage);
		// Local commands (/context, /compact, ...) make no API call, so take the count from /context instead.
		if(!part)
		{
			const counted = parseContextText(String(result.result ?? '')) ?? (run.sessionId && !run.ephemeral && !token.isCancellationRequested ? await queryContext(run.windowKey,run.sessionId) : undefined);
			if(counted)
			{
				recordContext(run,counted);
				part = usagePart({input_tokens: counted.used});
			}
		}
		if(part)
			progress.report(part);
		if(run.ephemeral)
			return;
		if(run.sessionId)
			progress.report(statefulMarkerPart(run.modelId,run.sessionId));

		rememberSession(replyKey(reply),run.sessionId ?? '');
	}

	/**
	 * Updates the model's context window and the status bar; returns a one-line usage summary.
	 * @param {CliRun} run
	 * @param {any} result
	 */
	function recordUsage(run,result) {
		const modelUsage = result.modelUsage && typeof result.modelUsage === 'object' ? Object.values(result.modelUsage) : [];
		const windowSize = Math.max(0,...modelUsage.map((/** @type {any} */ m) => Number(m?.contextWindow) || 0));
		if(windowSize > 0 && contextWindows[run.windowKey] !== windowSize)
		{
			contextWindows[run.windowKey] = windowSize;
			void context.globalState.update(CONTEXT_WINDOW_KEY,contextWindows);
			publishModels();
		}

		const usage = result.usage ?? {};
		const used = contextTokens(run.lastUsage ?? usage);
		const limit = windowSize || contextWindows[run.windowKey] || 0;
		const parts = [];
		if(used)
			parts.push(`context ${formatTokens(used)}${limit ? ` / ${formatTokens(limit)} (${Math.round(used / limit * 100)}%)` : ''}`);
		parts.push(`in ${formatTokens(usage.input_tokens ?? 0)} · out ${formatTokens(usage.output_tokens ?? 0)}`);
		if(usage.cache_read_input_tokens)
			parts.push(`cache read ${formatTokens(usage.cache_read_input_tokens)}`);
		if(usage.cache_creation_input_tokens)
			parts.push(`cache write ${formatTokens(usage.cache_creation_input_tokens)}`);
		if(typeof result.total_cost_usd === 'number')
			parts.push(`$${result.total_cost_usd.toFixed(4)}`);
		if(result.duration_ms)
			parts.push(`${(result.duration_ms / 1000).toFixed(1)}s`);
		if(result.num_turns)
			parts.push(`${result.num_turns} turn${result.num_turns === 1 ? '' : 's'}`);
		const line = parts.join(' · ');
		outputChannel.appendLine(`Usage: ${line}`);

		lastTurn = {
			modelId: run.modelId,
			used,
			limit,
			input: usage.input_tokens ?? 0,
			output: usage.output_tokens ?? 0,
			cacheRead: usage.cache_read_input_tokens ?? 0,
			cacheWrite: usage.cache_creation_input_tokens ?? 0,
			cost: typeof result.total_cost_usd === 'number' ? result.total_cost_usd : undefined,
			seconds: result.duration_ms ? result.duration_ms / 1000 : undefined,
			turns: result.num_turns,
			at: Date.now()
		};
		saveShared();
		renderStatus();
		void refreshPlanUsage();
		return line;
	}

	/**
	 * Applies a `/context` reading to the model's window and the usage popup.
	 * @param {CliRun} run
	 * @param {{used: number, limit: number}} counted
	 */
	function recordContext(run,counted) {
		if(contextWindows[run.windowKey] !== counted.limit)
		{
			contextWindows[run.windowKey] = counted.limit;
			void context.globalState.update(CONTEXT_WINDOW_KEY,contextWindows);
			publishModels();
		}
		lastTurn = {...lastTurn,modelId: run.modelId,used: counted.used,limit: counted.limit,at: Date.now()};
		saveShared();
		renderStatus();
	}

	/** @type {any} */
	let lastTurn;
	let planQuotaError = '';
	let planQuotaBusy = false;

	/** @typedef {{label: string, percent: number, resets: string}} PlanWindow */
	/** @typedef {{quota: PlanWindow[], drivers: string[], summary: string, at: number}} PlanReport */

	/** @type {BehaviorSubject<PlanReport | undefined>} latest `/usage` reading */
	const usageReport$ = new BehaviorSubject(/** @type {PlanReport | undefined} */ (undefined));
	/** @type {BehaviorSubject<{info: any, at: number} | undefined>} latest stream-json `rate_limit_event` */
	const rateLimit$ = new BehaviorSubject(/** @type {{info: any, at: number} | undefined} */ (undefined));

	const RATE_WINDOWS = [
		{key: 'five_hour',label: 'Session',match: /^session$/i},
		{key: 'seven_day',label: 'Week (all models)',match: /^week(?:\s*\(all\b[^)]*\))?$/i}
	];

	/** @param {number} seconds */
	function resetText(seconds) {
		return new Date(seconds * 1000).toLocaleString([],{month: 'short',day: 'numeric',hour: 'numeric',minute: '2-digit'});
	}

	/**
	 * The newer reading wins per window; per-model windows and drivers exist only in `/usage`.
	 * @param {PlanReport | undefined} report
	 * @param {{info: any, at: number} | undefined} limit
	 * @returns {PlanReport}
	 */
	function combinePlan(report,limit) {
		const quota = (report?.quota ?? []).map((q) => ({...q}));
		const windows = limit?.info?.unifiedWindows ?? {};
		for(const {key,label,match} of RATE_WINDOWS)
		{
			const w = windows[key];
			if(!limit || typeof w?.utilization !== 'number')
				continue;
			const existing = quota.find((q) => match.test(q.label));
			if(existing && (report?.at ?? 0) > limit.at)
				continue;
			const reading = {label: existing?.label ?? label,percent: Math.round(w.utilization * 100),resets: w.resetsAt ? resetText(w.resetsAt) : (existing?.resets ?? '—')};
			if(existing)
				Object.assign(existing,reading);
			else
				quota.push(reading);
		}
		return {quota,drivers: report?.drivers ?? [],summary: report?.summary ?? '',at: Math.max(report?.at ?? 0,limit?.at ?? 0)};
	}

	/** @type {PlanReport} */
	let plan = combinePlan(undefined,undefined);

	// VS Code pushes globalState changes to every window's extension host, so this is shared live across windows.
	const USAGE_STATE_KEY = 'lmcli.usageState';
	const PLAN_FRESH_MS = 5 * 60 * 1000;
	let lastSharedJson = '';

	/** @typedef {{loggedIn: boolean, email: string, org: string, plan: string, method: string, at: number}} AuthStatus */
	/** @type {AuthStatus | undefined} latest `claude auth status` reading */
	let auth;

	/**
	 * Stores a reading; a different account drops the old account's usage and reloads the models.
	 * @param {AuthStatus} next
	 * @returns {boolean} whether the account changed
	 */
	function applyAuth(next) {
		/** @param {AuthStatus} a */
		const key = (a) => a.loggedIn ? `${a.method}|${a.email}|${a.org}` : '';
		const changed = !!auth && key(auth) !== key(next);
		auth = next;
		if(changed)
		{
			planQuotaError = '';
			usageReport$.next(undefined);
			rateLimit$.next(undefined);
			refreshModels();
		}
		return changed;
	}

	/** @returns {Promise<boolean>} whether the account changed */
	async function refreshAuth() {
		const {cliPath,cwd} = getConfig();
		const completed = await execa(cliPath,['auth','status','--json'],{cwd,reject: false,timeout: 60000});
		/** @type {any} */
		let status;
		try
		{
			status = JSON.parse(String(completed.stdout));
		}
		catch
		{
			// not JSON; reported below
		}
		if(typeof status?.loggedIn !== 'boolean')
		{
			outputChannel.appendLine(`Could not read Claude auth status: ${String(completed.stderr || completed.shortMessage || 'unexpected output')}`);
			return false;
		}
		const changed = applyAuth({
			loggedIn: status.loggedIn,
			email: String(status.email ?? ''),
			org: String(status.orgName ?? ''),
			plan: String(status.subscriptionType ?? ''),
			method: String(status.authMethod ?? ''),
			at: Date.now()
		});
		saveShared();
		renderStatus();
		return changed;
	}

	function accountText() {
		if(!auth)
			return '';
		if(!auth.loggedIn)
			return 'Not signed in';
		const planName = auth.plan && auth.plan[0].toUpperCase() + auth.plan.slice(1);
		return [auth.email || auth.method,auth.org,planName].filter(Boolean).join(' · ');
	}

	const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
	/** @type {Promise<string> | undefined} */
	let loginPromise;
	/** @type {(() => void) | undefined} */
	let cancelLogin;
	context.subscriptions.push({dispose: () => cancelLogin?.()});

	/** Runs `claude auth login`, which signs in through the browser; callers during a login share it. */
	function login() {
		loginPromise ??= runLogin().finally(() => {
			loginPromise = undefined;
			cancelLogin = undefined;
		});
		return loginPromise;
	}

	/** @returns {Promise<string>} outcome to show the user */
	async function runLogin() {
		const {cliPath,cwd} = getConfig();
		let stopped = '';
		const completed = await vscode.window.withProgress({
			location: vscode.ProgressLocation.Notification,
			title: 'Claude login',
			cancellable: true
		},async (progress,token) => {
			progress.report({message: 'finish signing in in your browser.'});
			/** @type {any} */
			const child = execa(cliPath,['auth','login'],{cwd,reject: false});
			/** @param {string} reason */
			function stop(reason) {
				stopped ||= reason;
				killTree(child);
			}
			cancelLogin = () => stop('Claude login cancelled.');
			const cancel = token.onCancellationRequested(cancelLogin);
			const timer = setTimeout(() => stop('Claude login timed out.'),LOGIN_TIMEOUT_MS);
			readline.createInterface({input: child.stdout}).on('line',(line) => {
				const url = /https:\/\/[^\s)]+/.exec(line)?.[0];
				if(url)
					progress.report({message: `finish signing in in your browser. [Open the login page](${url}) if it did not open.`});
			});
			try
			{
				return await child;
			}
			finally
			{
				clearTimeout(timer);
				cancel.dispose();
			}
		});

		const changed = await refreshAuth();
		if(stopped)
			return stopped;
		if(completed.failed || !auth?.loggedIn)
		{
			outputChannel.appendLine(`Claude login failed: ${String(completed.stderr || completed.shortMessage || 'still signed out')}`);
			return 'Claude login failed; see the "lmcli Claude CLI" output for details.';
		}
		if(!changed)
			refreshModels();
		void refreshPlanUsage();
		return `Signed in to Claude: ${accountText()}`;
	}

	let loginOffered = false;

	async function offerLogin() {
		if(loginOffered || loginPromise)
			return;
		loginOffered = true;
		try
		{
			if(await vscode.window.showErrorMessage('Claude CLI could not authenticate.','Login') === 'Login')
				await vscode.commands.executeCommand('lmcli.login');
		}
		finally
		{
			loginOffered = false;
		}
	}

	function saveShared() {
		const shared = {lastTurn,auth,usageReport: usageReport$.value,rateLimit: rateLimit$.value};
		lastSharedJson = JSON.stringify(shared);
		void context.globalState.update(USAGE_STATE_KEY,shared);
	}

	function loadShared() {
		const shared = context.globalState.get(USAGE_STATE_KEY);
		if(!shared || typeof shared !== 'object')
			return;
		const json = JSON.stringify(shared);
		if(json === lastSharedJson)
			return;
		lastSharedJson = json;
		/** @type {any} */
		const s = shared;
		// Before the usage fields: an account change clears the old account's readings.
		if(s.auth && (s.auth.at ?? 0) > (auth?.at ?? 0))
			applyAuth(s.auth);
		if(s.lastTurn && (!lastTurn || (s.lastTurn.at ?? 0) >= (lastTurn.at ?? 0)))
			lastTurn = s.lastTurn;
		// Older versions stored the /usage reading as flat plan* fields.
		const report = s.usageReport ?? (Array.isArray(s.planQuota) ? {quota: s.planQuota,drivers: s.planDrivers ?? [],summary: s.planSummary ?? '',at: s.planAt ?? 0} : undefined);
		if(Array.isArray(report?.quota) && (report.at ?? 0) > (usageReport$.value?.at ?? 0))
		{
			planQuotaError = '';
			usageReport$.next(report);
		}
		if(s.rateLimit?.info && (s.rateLimit.at ?? 0) > (rateLimit$.value?.at ?? 0))
			rateLimit$.next(s.rateLimit);
		renderStatus();
	}

	/** @param {number} percent */
	function bar(percent) {
		const filled = Math.round(Math.min(100,Math.max(0,percent)) / 10);
		return '█'.repeat(filled) + '░'.repeat(10 - filled);
	}

	/** @param {number} at */
	function clock(at) {
		return new Date(at).toLocaleTimeString([],{hour: '2-digit',minute: '2-digit'});
	}

	/** @param {string} text */
	function escapeMd(text) {
		return text.replace(/[\\`*_[\]|<>]/g,'\\$&');
	}

	function renderStatus() {
		const parts = [];
		const session = plan.quota.find((q) => /session/i.test(q.label));
		if(session)
			parts.push(`Session ${session.percent}%`);
		const week = plan.quota.find((q) => /week/i.test(q.label));
		if(week)
			parts.push(`Week ${week.percent}%`);
		const stale = plan.quota.length > 0 && !!planQuotaError;
		statusItem.text = `${stale ? '$(warning)' : '$(pulse)'} ${parts.length > 0 ? parts.join(' · ') : 'Claude'}`;

		const md = new vscode.MarkdownString('',true);
		md.isTrusted = {enabledCommands: ['lmcli.refreshUsage']};
		md.supportThemeIcons = true;

		md.appendMarkdown('**$(pulse) Claude CLI**\n\n');
		if(auth)
			md.appendMarkdown(`$(account) ${escapeMd(accountText())}\n\n`);
		if(lastTurn)
		{
			const t = lastTurn;
			const percent = t.limit ? Math.round(t.used / t.limit * 100) : undefined;
			md.appendMarkdown(`**Context** · ${escapeMd(String(t.modelId ?? ''))}\n`);
			md.appendCodeblock(`${percent !== undefined ? `${bar(percent)}  ${String(percent).padStart(3)}%` : ''}  ${formatTokens(t.used)} / ${t.limit ? formatTokens(t.limit) : '?'}`,'text');
			const turn = [`${formatTokens(t.input + t.cacheRead + t.cacheWrite)} in`,`${formatTokens(t.output)} out`];
			if(t.cacheRead)
				turn.push(`${formatTokens(t.cacheRead)} cached`);
			if(t.cost !== undefined)
				turn.push(`$${t.cost.toFixed(2)}`);
			if(t.seconds !== undefined)
				turn.push(`${t.seconds.toFixed(1)}s`);
			md.appendMarkdown(`Last turn${t.at ? ` (${clock(t.at)})` : ''}: ${turn.join(' · ')}\n\n`);
		}

		md.appendMarkdown('**Plan**\n');
		if(plan.quota.length > 0)
		{
			const width = Math.max(...plan.quota.map((q) => q.label.length));
			md.appendCodeblock(plan.quota.map((q) => {
				const resets = q.resets && q.resets !== '—' ? `  resets ${q.resets.replace(/\s*\([^)]*\)\s*$/,'')}` : '';
				return `${q.label.padEnd(width)}  ${bar(q.percent)}  ${String(q.percent).padStart(3)}%${resets}`;
			}).join('\n'),'text');
			if(stale)
				md.appendMarkdown(`$(warning) _Stale, last refresh failed: ${escapeMd(planQuotaError)}_\n\n`);
		}
		else
			md.appendMarkdown(planQuotaBusy ? '_Loading…_\n\n' : `_${escapeMd(planQuotaError || 'Not loaded yet.')}_\n\n`);

		const tips = plan.drivers.filter((line) => /^\d+%/.test(line)).slice(0,3);
		if(tips.length > 0)
		{
			if(plan.summary)
				md.appendMarkdown(`${escapeMd(plan.summary)}\n\n`);
			for(const tip of tips)
			{
				const [, percent,text] = /^(\d+%)\s+(.*)$/.exec(tip) ?? [];
				md.appendMarkdown(`- **${percent}** ${escapeMd(text ?? tip)}\n`);
			}
			md.appendMarkdown('\n');
		}

		md.appendMarkdown(`[$(refresh) Refresh](command:lmcli.refreshUsage)${plan.at ? ` · updated ${clock(plan.at)}` : ''}`);
		statusItem.tooltip = md;
		statusItem.show();
	}

	/** Runs the CLI's local `/usage` command (no model call) and parses the plan quota lines. */
	async function refreshPlanUsage() {
		if(planQuotaBusy)
			return;
		planQuotaBusy = true;
		renderStatus();
		try
		{
			const {cliPath,cwd} = getConfig();
			const completed = await execa(cliPath,['-p','/usage','--output-format=json','--no-session-persistence'],{cwd,reject: false,timeout: 60000});
			let text = '';
			try
			{
				const parsed = JSON.parse(String(completed.stdout));
				if(typeof parsed?.result === 'string')
					text = parsed.result;
			}
			catch
			{
				// not JSON; fall through to the error message below
			}
			// The section after "What's contributing" lists usage drivers, e.g. "73%  Start fresh … · run /clear".
			/** @type {string[]} */
			const drivers = [];
			let summary = '';
			const section = text.split(/What's contributing to your usage\?/i)[1] ?? '';
			for(const line of section.split(/\r?\n/))
			{
				const trimmed = line.trim();
				if(!trimmed || /^Approximate/i.test(trimmed))
					continue;
				if(/^Last 7d/i.test(trimmed))
					break;
				if(/^Last \d+h/i.test(trimmed))
					summary = trimmed;
				else
					drivers.push(trimmed);
			}
			/** @type {PlanWindow[]} */
			const quota = [];
			// e.g. "Current session: 4% used · 13m of 5h · resets Dec 15, 4pm (Asia/Bangkok)"
			for(const match of text.matchAll(/^\s*(Current [^:]+):\s*(\d+)%\s*used(?:.*?\bresets\s+(.+))?$/gim))
				quota.push({label: match[1].replace(/^Current /,'').replace(/^\w/,(c) => c.toUpperCase()),percent: Number(match[2]),resets: (match[3] ?? '—').trim()});
			if(quota.length > 0)
			{
				planQuotaError = '';
				usageReport$.next({quota,drivers,summary,at: Date.now()});
				saveShared();
			}
			else
				planQuotaError = text.split(/\r?\n/)[0] || String(completed.stderr) || 'No plan usage returned.';
		}
		catch(error)
		{
			planQuotaError = error instanceof Error ? error.message : String(error);
		}
		finally
		{
			planQuotaBusy = false;
			renderStatus();
		}
	}

	// Both sources hold a latest snapshot and either may update first, so combineLatest re-merges on every emission.
	const planSubscription = combineLatest([usageReport$,rateLimit$]).pipe(map(([report,limit]) => combinePlan(report,limit))).subscribe((combined) => {
		plan = combined;
		setModelQuota(plan.quota,rateLimit$.value?.info);
		renderStatus();
	});
	context.subscriptions.push({dispose: () => {
		planSubscription.unsubscribe();
		clearTimeout(rateLimitTimer);
	}});

	statusItem.command = 'lmcli.refreshUsage';
	// Auth first: an account change clears the usage readings.
	context.subscriptions.push(vscode.commands.registerCommand('lmcli.refreshUsage',async () => {
		await refreshAuth();
		await refreshPlanUsage();
	}));
	context.subscriptions.push(vscode.commands.registerCommand('lmcli.login',async () => {
		const outcome = await login();
		void vscode.window.showInformationMessage(outcome);
	}));
	// globalState has no change event; reading it is an in-memory lookup.
	const syncTimer = setInterval(loadShared,2000);
	context.subscriptions.push({dispose: () => clearInterval(syncTimer)});
	loadShared();
	renderStatus();
	void refreshAuth().then(() => {
		// Another window may have refreshed moments ago; skip the CLI call while that data is fresh.
		if(Date.now() - (usageReport$.value?.at ?? 0) > PLAN_FRESH_MS)
			return refreshPlanUsage();
	});

	/** @param {vscode.LanguageModelToolResultPart} part */
	function toolResultContent(part) {
		const content = [];
		for(const item of part.content)
		{
			if(item instanceof vscode.LanguageModelDataPart && IMAGE_MIMES.includes(item.mimeType))
				content.push({type: 'image',data: Buffer.from(item.data).toString('base64'),mimeType: item.mimeType});
			else
			{
				const text = flattenPart(item);
				if(text)
					content.push({type: 'text',text});
			}
		}
		return {content: content.length > 0 ? content : [{type: 'text',text: '(no output)'}]};
	}

	const disposable = vscode.lm.registerLanguageModelChatProvider('lmcli',{
		onDidChangeLanguageModelChatInformation: onDidChangeModels.event,
		async provideLanguageModelChatInformation(_options,_token) {
			void _options;
			void _token;
			if(!modelsPromise)
				refreshModels();
			return modelsPromise;
		},
		async provideLanguageModelChatResponse(model,messages,options,progress,token) {
			const {cliPath,extraArgs,cwd} = getConfig();

			// Tool results from VS Code go back to the CLI run that is still waiting on them.
			/** @type {CliRun | undefined} */
			let waitingRun;
			const lastMessage = messages[messages.length - 1];
			if(lastMessage?.role === vscode.LanguageModelChatMessageRole.User)
			{
				for(const part of lastMessage.content)
				{
					if(!(part instanceof vscode.LanguageModelToolResultPart))
						continue;
					const run = runByCallId.get(part.callId);
					const resolve = run?.pending.get(part.callId);
					if(!run || !resolve)
						continue;
					runByCallId.delete(part.callId);
					run.pending.delete(part.callId);
					resolve(toolResultContent(part));
					waitingRun = run;
				}
			}
			if(waitingRun && !waitingRun.done && !waitingRun.active)
			{
				await pump(waitingRun,progress,token);
				return;
			}

			let lastAssistant = -1;
			for(let i = messages.length - 1;i >= 0;i--)
			{
				if(messages[i].role === vscode.LanguageModelChatMessageRole.Assistant)
				{
					lastAssistant = i;
					break;
				}
			}

			// After Compact Conversation VS Code drops the old markers, so the compacted history is replayed into a fresh session.
			const resumeId = lastAssistant >= 0
				? findSessionMarker(messages,lastAssistant) ?? sessionByReply[replyKey(messageText(messages,lastAssistant))]
				: undefined;
			/** @type {any[]} */
			const blocks = [];
			const command = CLI_COMMAND_RE.exec(messageText(messages,messages.length - 1))?.[1];
			const toolCount = options.tools?.length ?? 0;
			if(command === 'login')
			{
				// Tool-less requests may be Copilot's own (e.g. chat titles quoting the prompt); those must not open a browser.
				if(toolCount === 0)
				{
					progress.report(new vscode.LanguageModelTextPart('Claude login: run "lmcli: Log In or Switch Claude Account" from the Command Palette.'));
					return;
				}
				progress.report(new vscode.LanguageModelTextPart('Finish signing in in your browser.\n\n'));
				const outcome = login();
				const cancel = token.onCancellationRequested(() => cancelLogin?.());
				try
				{
					progress.report(new vscode.LanguageModelTextPart(await outcome));
				}
				finally
				{
					cancel.dispose();
				}
				return;
			}
			// requestInitiator can't tell chat from utility calls (Copilot Chat sends both), so tool-less requests with no session count as background.
			const background = toolCount === 0 && !resumeId && !command;
			if(command)
				appendText(blocks,`/${command}`);
			// No known CLI session for this conversation: replay history as context in a fresh session.
			else if(!resumeId && lastAssistant >= 0)
			{
				const history = [];
				for(let i = 0;i <= lastAssistant;i++)
				{
					const role = messages[i].role === vscode.LanguageModelChatMessageRole.Assistant ? 'Assistant' : 'User';
					history.push(`${role}: ${messageText(messages,i)}`);
				}
				appendText(blocks,`Previous conversation:\n\n${history.join('\n\n')}\n\nCurrent request:\n\n`);
			}
			for(let i = lastAssistant + 1;i < messages.length && !command;i++)
			{
				if(i > lastAssistant + 1)
					appendText(blocks,'\n\n');
				appendMessageBlocks(messages,i,blocks);
			}
			// The system prompt is snapshotted per session, so a per-request requirement goes in the message.
			if(toolCount > 0 && options.toolMode === vscode.LanguageModelChatToolMode.Required)
				appendText(blocks,'\n\n(This request requires a tool call: respond by calling one of the available tools.)');
			const input = JSON.stringify({type: 'user',message: {role: 'user',content: blocks}}) + '\n';

			// Stop during a tool call leaves that run waiting with no token to cancel; end it before resuming its session.
			const abandoned = [...runs.values()].filter((old) => resumeId && old.sessionId === resumeId && !old.done);
			for(const old of abandoned)
			{
				outputChannel.appendLine(`Run ${old.id} was abandoned mid tool call; stopping it before resuming its session`);
				stopRun(old);
			}
			// stopRun kills the tree after 5s, so this wait is bounded.
			await Promise.all(abandoned.map((old) => Promise.resolve(old.child).catch(() => {})));

			const sessionArgs = resumeId ? ['--resume',resumeId] : background ? ['--no-session-persistence'] : ['--session-id',crypto.randomUUID()];
			// The CLI acts purely as the model: no built-in tools, only VS Code's tools via MCP.
			const args = [
				'-p',
				'--input-format=stream-json',
				'--output-format=stream-json',
				'--verbose',
				'--include-partial-messages',
				'--tools','',
				'--strict-mcp-config',
				'--append-system-prompt',SYSTEM_PROMPT,
				...sessionArgs
			];
			/** @type {any} */
			const anyOptions = options;
			const baseId = model.id;
			const cliModel = cliInfo?.models.find((m) => m?.value === baseId);
			const wantsLongContext = Number(anyOptions.modelConfiguration?.contextSize) >= LONG_CONTEXT && !!cliModel && supportsLongContext(cliModel);
			// `default[1m]` is not a model name, so long context uses the model it resolves to.
			const modelArg = wantsLongContext ? `${baseId === 'default' ? cliModel.resolvedModel ?? baseId : baseId}[1m]` : baseId;
			if(modelArg !== 'default' && !extraArgs.some((arg) => arg === '--model' || arg.startsWith('--model=')))
				args.push('--model',modelArg);
			const effort = anyOptions.modelConfiguration?.reasoningEffort ?? anyOptions.modelOptions?.reasoningEffort;
			if(typeof effort === 'string' && /^[a-z]+$/.test(effort) && !extraArgs.some((arg) => arg === '--effort' || arg.startsWith('--effort=')))
				args.push('--effort',effort);
			args.push(...extraArgs);

			/** @type {any} */
			const initiator = anyOptions.requestInitiator;
			outputChannel.appendLine(`Request from ${initiator || 'editor'}: ${toolCount} tools${background ? ', background (session not saved)' : ''}`);
			const run = startRun(cliPath,args,cwd,options.tools ?? [],resumeId);
			run.ephemeral = background;
			run.modelId = model.id;
			run.windowKey = modelArg;
			// stdin stays open so a stop can send an interrupt; it is closed once the result arrives.
			run.child.stdin?.write(input);
			await pump(run,progress,token);
		},
		provideTokenCount(_model,text,_token) {
			void _token;
			const content = typeof text === 'string' ? text : JSON.stringify(text);
			return Promise.resolve(Math.ceil(content.length / 4));
		}
	});

	context.subscriptions.push(disposable);
}

// This method is called when your extension is deactivated
function deactivate() { }

module.exports = {
	activate,
	deactivate
};
