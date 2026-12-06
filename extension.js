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
 *   lastUsage: any,
 *   stderr: string,
 *   configPath: string,
 *   idleTimer: NodeJS.Timeout | undefined,
 *   killTimer: NodeJS.Timeout | undefined,
 *   active: boolean,
 *   stopping: boolean,
 *   done: boolean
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

/**
 * @param {unknown} part
 * @returns {string}
 */
function flattenPart(part) {
	if(part instanceof vscode.LanguageModelTextPart)
		return part.value;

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
	 * @returns {Promise<{version: string, models: any[]}>}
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
						models: Array.isArray(info?.models) ? info.models : []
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

	const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right,100);
	statusItem.name = 'Claude CLI usage';
	context.subscriptions.push(statusItem);

	async function loadModels() {
		/** @type {vscode.LanguageModelChatInformation[]} */
		let models = [];
		try
		{
			const {version,models: cliModels} = await queryCliModels();
			models = cliModels.filter((m) => m && typeof m.value === 'string').map((m) => ({
				id: m.value,
				name: m.displayName || m.value,
				family: m.resolvedModel || m.value,
				version: version || m.resolvedModel || m.value,
				detail: m.description,
				tooltip: [m.description,m.resolvedModel].filter(Boolean).join(' — '),
				maxInputTokens: contextWindows[m.value] ?? 200000,
				maxOutputTokens: 32000,
				capabilities: {
					imageInput: true,
					toolCalling: true
				}
			}));
			outputChannel.appendLine(`Loaded ${models.length} models from Claude CLI ${version}: ${models.map((m) => m.id).join(', ')}`);
		}
		catch(error)
		{
			outputChannel.appendLine(`Failed to list Claude CLI models: ${error instanceof Error ? error.message : String(error)}`);
		}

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
			id,child,tools,queue: [],waiter: undefined,pending: new Map(),resumeId,sessionId: resumeId,result: undefined,modelId: '',lastUsage: undefined,
			stderr: '',configPath,idleTimer: undefined,killTimer: undefined,active: false,stopping: false,done: false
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
			throw new Error(`Claude CLI failed: ${detail}`);
		}

		if(!reply && result.result)
			report(result.result);

		recordUsage(run,result);
		const part = usagePart(run.lastUsage ?? result.usage);
		if(part)
			progress.report(part);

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
		if(windowSize > 0 && contextWindows[run.modelId] !== windowSize)
		{
			contextWindows[run.modelId] = windowSize;
			void context.globalState.update(CONTEXT_WINDOW_KEY,contextWindows);
			refreshModels();
		}

		const usage = result.usage ?? {};
		const used = contextTokens(run.lastUsage ?? usage);
		const limit = windowSize || contextWindows[run.modelId] || 0;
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
			turns: result.num_turns
		};
		statusItem.text = `$(pulse) ${used ? formatTokens(used) : '?'}${limit ? ` / ${formatTokens(limit)}` : ''}`;
		renderTooltip();
		statusItem.show();
		void refreshPlanUsage();
		return line;
	}

	/** @type {any} */
	let lastTurn;
	/** @type {{label: string, percent: number, resets: string}[]} */
	let planQuota = [];
	let planQuotaError = '';
	let planQuotaBusy = false;

	/** @param {number} percent */
	function bar(percent) {
		const filled = Math.round(Math.min(100,Math.max(0,percent)) / 10);
		return '█'.repeat(filled) + '░'.repeat(10 - filled);
	}

	function renderTooltip() {
		const md = new vscode.MarkdownString('',true);
		md.isTrusted = {enabledCommands: ['lmcli.refreshUsage']};
		md.supportThemeIcons = true;
		md.appendMarkdown('**$(pulse) Claude CLI**\n\n');
		if(lastTurn)
		{
			const t = lastTurn;
			md.appendMarkdown(`**Context** · ${t.modelId}\n\n`);
			md.appendMarkdown('| | Used | Limit | % |\n|---|---:|---:|---:|\n');
			md.appendMarkdown(`| Window | ${formatTokens(t.used)} | ${t.limit ? formatTokens(t.limit) : '?'} | ${t.limit ? `\`${bar(t.used / t.limit * 100)}\` ${Math.round(t.used / t.limit * 100)}%` : '?'} |\n\n`);
			md.appendMarkdown('**Last turn**\n\n');
			md.appendMarkdown('| Input | Output | Cache read | Cache write | Cost | Time |\n|---:|---:|---:|---:|---:|---:|\n');
			md.appendMarkdown(`| ${formatTokens(t.input)} | ${formatTokens(t.output)} | ${formatTokens(t.cacheRead)} | ${formatTokens(t.cacheWrite)} | ${t.cost !== undefined ? `$${t.cost.toFixed(4)}` : '—'} | ${t.seconds !== undefined ? `${t.seconds.toFixed(1)}s` : '—'} |\n\n`);
		}
		else
			md.appendMarkdown('_No Claude CLI turn yet._\n\n');

		md.appendMarkdown('**Plan usage**\n\n');
		if(planQuota.length > 0)
		{
			md.appendMarkdown('| Quota | Used | Resets |\n|---|---|---|\n');
			for(const q of planQuota)
				md.appendMarkdown(`| ${q.label} | \`${bar(q.percent)}\` ${q.percent}% | ${q.resets} |\n`);
			md.appendMarkdown('\n');
		}
		else
			md.appendMarkdown(planQuotaBusy ? '_Loading…_\n\n' : `_${planQuotaError || 'Not loaded yet.'}_\n\n`);
		md.appendMarkdown('[$(refresh) Refresh](command:lmcli.refreshUsage)');
		statusItem.tooltip = md;
	}

	/** Runs the CLI's local `/usage` command (no model call) and parses the plan quota lines. */
	async function refreshPlanUsage() {
		if(planQuotaBusy)
			return;
		planQuotaBusy = true;
		renderTooltip();
		try
		{
			const {cliPath,cwd} = getConfig();
			const completed = await execa(cliPath,['-p','--input-format=stream-json','--output-format=stream-json','--verbose','--no-session-persistence'],{
				cwd,reject: false,timeout: 60000,
				input: JSON.stringify({type: 'user',message: {role: 'user',content: '/usage'}}) + '\n'
			});
			let text = '';
			for(const line of String(completed.stdout).split(/\r?\n/))
			{
				try
				{
					const event = JSON.parse(line);
					if(event.type === 'result' && typeof event.result === 'string')
						text = event.result;
				}
				catch
				{
					// not JSON
				}
			}
			/** @type {{label: string, percent: number, resets: string}[]} */
			const quota = [];
			for(const match of text.matchAll(/^\s*(Current [^:]+):\s*(\d+)%\s*used(?:\s*[·•]\s*resets\s*(.+))?$/gim))
				quota.push({label: match[1].replace(/^Current /,'').replace(/^\w/,(c) => c.toUpperCase()),percent: Number(match[2]),resets: (match[3] ?? '—').trim()});
			planQuota = quota;
			planQuotaError = quota.length > 0 ? '' : (text.split(/\r?\n/)[0] || completed.stderr || 'No plan usage returned.');
		}
		catch(error)
		{
			planQuotaError = error instanceof Error ? error.message : String(error);
		}
		finally
		{
			planQuotaBusy = false;
			renderTooltip();
		}
	}

	statusItem.command = 'lmcli.refreshUsage';
	statusItem.text = '$(pulse) Claude';
	renderTooltip();
	statusItem.show();
	context.subscriptions.push(vscode.commands.registerCommand('lmcli.refreshUsage',() => refreshPlanUsage()));
	void refreshPlanUsage();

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

			const resumeId = lastAssistant >= 0 ? sessionByReply[replyKey(messageText(messages,lastAssistant))] : undefined;
			/** @type {any[]} */
			const blocks = [];
			// No known CLI session for this conversation: replay history as context in a fresh session.
			if(!resumeId && lastAssistant >= 0)
			{
				const history = [];
				for(let i = 0;i <= lastAssistant;i++)
				{
					const role = messages[i].role === vscode.LanguageModelChatMessageRole.Assistant ? 'Assistant' : 'User';
					history.push(`${role}: ${messageText(messages,i)}`);
				}
				appendText(blocks,`Previous conversation:\n\n${history.join('\n\n')}\n\nCurrent request:\n\n`);
			}
			for(let i = lastAssistant + 1;i < messages.length;i++)
			{
				if(i > lastAssistant + 1)
					appendText(blocks,'\n\n');
				appendMessageBlocks(messages,i,blocks);
			}
			const input = JSON.stringify({type: 'user',message: {role: 'user',content: blocks}}) + '\n';

			const sessionArgs = resumeId ? ['--resume',resumeId] : ['--session-id',crypto.randomUUID()];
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
			if(model.id !== 'default' && !extraArgs.some((arg) => arg === '--model' || arg.startsWith('--model=')))
				args.push('--model',model.id);
			args.push(...extraArgs);

			const run = startRun(cliPath,args,cwd,options.tools ?? [],resumeId);
			run.modelId = model.id;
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
