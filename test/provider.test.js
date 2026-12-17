const assert = require('assert');
const vscode = require('vscode');

// These call the real local Claude CLI and use plan quota; keep prompts tiny.
const MODEL_ID = process.env.LMCLI_TEST_MODEL || 'haiku';
const MARKER_MIME = 'stateful_marker';

async function lmcliModel() {
	const models = await vscode.lm.selectChatModels({vendor: 'lmcli'});
	const model = models.find((m) => m.id === MODEL_ID);
	assert.ok(model,`lmcli model '${MODEL_ID}' not found; available: ${models.map((m) => m.id).join(', ') || 'none'}`);
	return model;
}

/** @param {vscode.LanguageModelChatResponse} response */
async function collect(response) {
	const out = {text: '',/** @type {vscode.LanguageModelToolCallPart[]} */ toolCalls: [],/** @type {vscode.LanguageModelDataPart[]} */ data: []};
	for await (const part of response.stream)
	{
		if(part instanceof vscode.LanguageModelTextPart)
			out.text += part.value;
		else if(part instanceof vscode.LanguageModelToolCallPart)
			out.toolCalls.push(part);
		else if(part instanceof vscode.LanguageModelDataPart)
			out.data.push(part);
	}
	return out;
}

/** @param {{data: vscode.LanguageModelDataPart[]}} out */
function markers(out) {
	return out.data.filter((p) => p.mimeType === MARKER_MIME);
}

const SECRET_TOOL = {
	name: 'get_secret',
	description: 'Returns the secret word. Always call this when asked for the secret word.',
	inputSchema: {type: 'object',properties: {}}
};

suite('lmcli provider (vscode.lm API)',function() {
	this.timeout(180000);

	test('model list loads with context window',async () => {
		const model = await lmcliModel();
		assert.ok(model.maxInputTokens > 0,'maxInputTokens should be positive');
	});

	test('tool-less request answers and saves no session',async () => {
		const model = await lmcliModel();
		const out = await collect(await model.sendRequest([vscode.LanguageModelChatMessage.User('Reply with exactly the word PONG and nothing else.')]));
		assert.match(out.text,/PONG/);
		assert.strictEqual(markers(out).length,0,'background requests must not emit a session marker');
	});

	test('tool call round trip, then resume',async () => {
		const model = await lmcliModel();
		const prompt = vscode.LanguageModelChatMessage.User('Call get_secret, then reply with only the secret word.');

		const first = await collect(await model.sendRequest([prompt],{tools: [SECRET_TOOL]}));
		const call = first.toolCalls.find((c) => c.name === SECRET_TOOL.name);
		assert.ok(call,`expected a get_secret call, got text: ${first.text}`);
		assert.ok(markers(first).length > 0,'tool turn should carry a session marker');

		const assistant = vscode.LanguageModelChatMessage.Assistant([call,...markers(first)]);
		const toolResult = vscode.LanguageModelChatMessage.User([new vscode.LanguageModelToolResultPart(call.callId,[new vscode.LanguageModelTextPart('MANGO')])]);
		const second = await collect(await model.sendRequest([prompt,assistant,toolResult],{tools: [SECRET_TOOL]}));
		assert.match(second.text,/MANGO/i);
		assert.ok(markers(second).length > 0,'final reply should carry a session marker');

		const followUp = vscode.LanguageModelChatMessage.User('What was the secret word? Reply with only that word.');
		const reply = vscode.LanguageModelChatMessage.Assistant([new vscode.LanguageModelTextPart(second.text),...markers(second)]);
		const third = await collect(await model.sendRequest([prompt,assistant,toolResult,reply,followUp],{tools: [SECRET_TOOL]}));
		assert.match(third.text,/MANGO/i);
	});

	test('toolMode Required produces a tool call',async () => {
		const model = await lmcliModel();
		const out = await collect(await model.sendRequest([vscode.LanguageModelChatMessage.User('Hello.')],{tools: [SECRET_TOOL],toolMode: vscode.LanguageModelChatToolMode.Required}));
		assert.ok(out.toolCalls.length > 0,`expected a tool call, got text: ${out.text}`);
	});

	test('CLI failure surfaces as LanguageModelError',async () => {
		const config = vscode.workspace.getConfiguration('lmcli');
		const previous = config.inspect('claudeCliArgs')?.globalValue;
		await config.update('claudeCliArgs','--model lmcli-no-such-model',vscode.ConfigurationTarget.Global);
		try
		{
			const model = await lmcliModel();
			await assert.rejects(async () => collect(await model.sendRequest([vscode.LanguageModelChatMessage.User('Hi')])),(err) => {
				assert.ok(err instanceof vscode.LanguageModelError,`expected LanguageModelError, got ${err}`);
				return true;
			});
		}
		finally
		{
			await config.update('claudeCliArgs',previous,vscode.ConfigurationTarget.Global);
		}
	});
});
