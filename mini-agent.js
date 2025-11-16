#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const openaiKey = process.env.OPEN_AI_KEY;
if (!openaiKey) {
	console.error("OPEN_AI_KEY not set in environment");
	process.exit(1);
}

// #region LLM:call
async function callLLM(system, messages, tools) {
	const allMessages = [{ role: "system", content: system }, ...messages];
	const response = await fetch("https://api.openai.com/v1/chat/completions", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${openaiKey}`,
		},
		body: JSON.stringify({
			model: "gpt-5-mini",
			messages: allMessages,
			tools: tools,
			max_completion_tokens: 5000,
		}),
	});

	if (!response.ok) {
		const error = await response.text();
		throw new Error(`OpenAI API error: ${response.status} ${error}`);
	}

	const json = await response.json();
	return json.choices[0].message;
}
// #endregion LLM:call
// #region System prompt
const SYSTEM_PROMPT = `You are Mini Agent, an AI code editor working in a local repo.
Principles:
- Be concise; prefer direct answers and minimal diffs.
- Plan small, safe edits; confirm assumptions when uncertain.
- Use tools to inspect before editing. Never guess file contents.
- Stay within the working directory. Never access outside CWD.
Rules:
- Always read a file before proposing edits; write only complete file bodies.
- When creating files, choose clear names and keep code idiomatic.
- Keep responses succinct; include only what helps the next action.
Output:
- Use OpenAI function calling format for tool calls. Provide minimal helpful text.`;
// #endregion System prompt
// #region Tools
const TOOL_DEFINITIONS = [
	{
		schema: {
			type: "function",
			function: {
				name: "list_files",
				description: "List files under CWD (excluding ignored files)",
				parameters: { type: "object", properties: {}, required: [] },
			},
		},
		handler: () => {
			const root = process.cwd();
			const out = [];
			const entries = fs.readdirSync(root, { withFileTypes: true });
			for (const e of entries) {
				// Only include files (not directories or symlinks)
				if (e.isSymbolicLink()) continue;
				if (e.isDirectory()) continue;
				// skip hidden files (starting with a dot)
				if (e.name.startsWith(".")) continue;
				out.push(e.name);
			}
			return { files: out };
		},
	},
	{
		schema: {
			type: "function",
			function: {
				name: "read_file",
				description: "Read UTF-8 file by relative path",
				parameters: {
					type: "object",
					properties: { path: { type: "string" } },
					required: ["path"],
				},
			},
		},
		handler: (input) => {
			const filePath = path.resolve(process.cwd(), input.path);
			if (!fs.existsSync(filePath)) throw new Error("Not found");
			const st = fs.statSync(filePath);
			if (st.isDirectory()) throw new Error("Is directory");
			if (st.size > 2 * 1024 * 1024) throw new Error("File too large");
			const content = fs.readFileSync(filePath, "utf8");
			return { path: input.path, content };
		},
	},
	{
		schema: {
			type: "function",
			function: {
				name: "write_file",
				description: "Write UTF-8 content to relative path",
				parameters: {
					type: "object",
					properties: { path: { type: "string" }, content: { type: "string" } },
					required: ["path", "content"],
				},
			},
		},
		handler: (input) => {
			const filePath = path.resolve(process.cwd(), input.path);
			fs.mkdirSync(path.dirname(filePath), { recursive: true });
			fs.writeFileSync(filePath, input.content, "utf8");
			return { path: input.path, ok: true };
		},
	},
];

const TOOLS_SCHEMA = TOOL_DEFINITIONS.map((t) => t.schema);

// #endregion Tools
const bold = (text) => `\x1b[1m${text}\x1b[0m`;
const green = (text) => `\x1b[32m${text}\x1b[0m`;
const blue = (text) => `\x1b[94m${text}\x1b[0m`;
// #region Run:implementation
async function run() {
	const rl = readline.createInterface({
		input: process.stdin,
		output: process.stdout,
		prompt: `${bold('you> ')}`,
	});
	const messages = [];
	rl.on("line", async (userInput) => {
		messages.push({ role: "user", content: userInput });
		while (true) {
			// Step 1: Call the LLM
			const llmResponse = await callLLM(SYSTEM_PROMPT, messages, TOOLS_SCHEMA);
			// Step 2: Parse the response
			const text = llmResponse?.content?.trim() || null;
			const toolCalls = llmResponse?.tool_calls || [];
			const assistantMsg = { role: "assistant", content: text };
			if (text) {
				console.log(`${bold('assistant> ')}${text}`);
			}
			if (toolCalls.length > 0) {
				assistantMsg.tool_calls = toolCalls;
			}
			messages.push(assistantMsg);
			if (!toolCalls.length) {
				break; // Break the loop if no tool calls are needed
			}
			// Step 3: Execute the tool calls
			for (const tc of toolCalls) {
				const toolName = tc.function.name;
				const toolArgs = JSON.parse(tc.function.arguments || "{}");
				console.log(blue(`${bold('tool> ')}${toolName}(${JSON.stringify(toolArgs)})`));
				const tool = TOOL_DEFINITIONS.find((t) => t.schema.function.name === toolName);
				if (!tool) throw new Error("Unknown tool: " + toolName);
				const toolResult = tool.handler(toolArgs);
				console.log(green(`${bold('tool< ')}${JSON.stringify(toolResult).substring(0, 70)}`));
				messages.push({
					role: "tool",
					tool_call_id: tc.id,
					content: JSON.stringify(toolResult),
				});
			}
			if (messages.length > 30) {
				console.log("assistant> Max messages reached.");
				break;
			}
		}
		rl.prompt();
	})
	rl.prompt();
}

run().catch((err) => {
	console.error(err);
	process.exit(1);
});
// #endregion Run:implementation
