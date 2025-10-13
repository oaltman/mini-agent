#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const envPath = path.resolve(process.cwd(), ".env");
let heraSecret;
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, "utf-8");
  const match = envContent.match(/^HERA_SECRET=(.*)$/m);
  if (match) {
    heraSecret = match[1].trim();
  }
}
heraSecret = heraSecret || process.env.HERA_SECRET;
if (!heraSecret) {
  console.error("HERA_SECRET not set in .env or environment");
  process.exit(1);
}

// #region LLM:call
async function callLLM(payload) {
  const response = await fetch("https://api.ccl/6/dev~amazon/bedrock/proxy", {
    method: "POST",
    body: JSON.stringify({
      apiVersion: "1.0",
      method: "POST",
      operationName: "mini-cursor",
      path: "/model/anthropic.claude-3-5-haiku-20241022-v1:0/invoke",
      headers: {
        "Content-Type": "application/json",
      },
      body: {
        max_tokens: 5000,
        anthropic_version: "bedrock-2023-05-31",
        ...payload,
      },
    }),
    headers: {
      "Content-Type": "application/json",
      "x-token": heraSecret,
    },
  });
  const json = await response.json();
  return json.data.response;
}
// #endregion LLM:call
// #region System prompt
const SYSTEM_PROMPT = `You are Mini Cursor, an AI code editor working in a local repo.
Principles:
- Be concise; prefer direct answers and minimal diffs.
- Plan small, safe edits; confirm assumptions when uncertain.
- Use tools to inspect before editing. Never guess file contents.
- Stay within the working directory. Never access outside CWD.
Tools:
- list_files() -> enumerate files honoring root .gitignore
- read_file(path) -> read UTF-8 file by relative path
- write_file(path, content) -> write full file content (create/overwrite)
Rules:
- Always read a file before proposing edits; write only complete file bodies.
- Do not modify ignored/generated artifacts unless explicitly asked.
- When creating files, choose clear names and keep code idiomatic.
- Keep responses succinct; include only what helps the next action.
Output:
- Use Claude-style tool_use for tool calls. Provide minimal helpful text.`;

// #endregion System prompt
// #region Tools:declaration
const TOOLS = [
  {
    name: "list_files",
    description: "List files under CWD honoring root .gitignore",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "read_file",
    description: "Read UTF-8 file by relative path",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Write UTF-8 content to relative path",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
];
// #endregion Tools:declaration
// #region Tools:implementation
function loadGitignore(root) {
  const file = path.join(root, ".gitignore");
  try {
    return fs.readFileSync(file, "utf8").split(/\r?\n/);
  } catch {
    return [];
  }
}

function patternToRule(raw) {
  let line = raw.trim();
  if (!line || line.startsWith("#")) return null;
  let neg = false;
  if (line.startsWith("!")) {
    neg = true;
    line = line.slice(1);
  }
  const dirOnly = line.endsWith("/");
  const rootAnchored = line.startsWith("/");
  const esc = (s) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const segs = line
    .split("/")
    .filter(Boolean)
    .map((seg) =>
      esc(seg)
        .replace(/\\\*\\\*/g, ".*")
        .replace(/\\\*/g, "[^/]*")
        .replace(/\\\?/g, "[^/]")
    );
  let body = segs.join("/");
  if (!rootAnchored) body = "(?:^|/)" + body;
  if (dirOnly) body += "/";
  return { neg, dirOnly, re: new RegExp("^" + body + "$") };
}

function buildIgnore(lines) {
  const rules = lines.map(patternToRule).filter(Boolean);
  return function shouldIgnore(relPath, isDir) {
    let p = relPath.replace(/\\/g, "/");
    const pDir = p.endsWith("/") ? p : p + "/";
    let ignored = false;
    for (const r of rules) {
      const target = r.dirOnly ? pDir : p;
      if (r.re.test(target)) ignored = !r.neg;
    }
    return ignored;
  };
}

function safePath(rel) {
  const root = process.cwd();
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep))
    throw new Error("Path escapes CWD");
  return abs;
}

function toolListFiles() {
  const root = process.cwd();
  const ignore = buildIgnore(loadGitignore(root));
  const out = [];
  (function walk(dir, rel) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      const r = rel ? rel + "/" + e.name : e.name;
      // exclude any path with a dot-segment, and exclude symlinks
      if (r.split("/").some((seg) => seg.startsWith("."))) continue;
      if (e.isSymbolicLink && e.isSymbolicLink()) continue;
      const isDir = e.isDirectory();
      // if directory is ignored, do not descend
      if (ignore(r, isDir)) continue;
      const ap = path.join(dir, e.name);
      if (isDir) walk(ap, r);
      else out.push(r);
    }
  })(root, "");
  return out;
}

function toolReadFile(p) {
  const ap = safePath(p);
  if (!fs.existsSync(ap)) throw new Error("Not found");
  const st = fs.statSync(ap);
  if (st.isDirectory()) throw new Error("Is directory");
  if (st.size > 2 * 1024 * 1024) throw new Error("File too large");
  return fs.readFileSync(ap, "utf8");
}

function toolWriteFile(p, content) {
  const ap = safePath(p);
  fs.mkdirSync(path.dirname(ap), { recursive: true });
  fs.writeFileSync(ap, content, "utf8");
  return true;
}

function execTool(name, input) {
  if (name === "list_files") return { files: toolListFiles() };
  if (name === "read_file")
    return { path: input.path, content: toolReadFile(input.path) };
  if (name === "write_file")
    return { path: input.path, ok: toolWriteFile(input.path, input.content) };
  throw new Error("Unknown tool: " + name);
}

function partsText(parts) {
  return (Array.isArray(parts) ? parts : [])
    .filter((p) => p && p.type === "text")
    .map((p) => p.text)
    .join("\n")
    .trim();
}
// #endregion Tools:implementation
// #region Run:implementation
async function run() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "you> ",
    historySize: 1000,
  });
  const system = SYSTEM_PROMPT;
  const messages = [];
  console.log("Mini Cursor REPL started. :help for commands.");
  rl.on("line", async (line) => {
    const cmd = line.trim();
    if (!cmd) {
      rl.prompt();
      return;
    }
    if (cmd === ":q" || cmd === ":quit" || cmd === ":exit") {
      rl.close();
      return;
    }
    if (cmd === ":help") {
      console.log("Commands: :q quit, :reset clear history, :help");
      rl.prompt();
      return;
    }
    if (cmd === ":reset") {
      messages.length = 0;
      console.log("Conversation reset.");
      rl.prompt();
      return;
    }
    messages.push({ role: "user", content: cmd });
    let safetyCounter = 0;
    while (true) {
      const resp = await callLLM({ system, messages, tools: TOOLS });
      const content = (resp && resp.content) || [];
      const text = partsText(content);
      const toolUses = content.filter((p) => p && p.type === "tool_use");
      if (text) console.log("assistant> " + text);
      messages.push({ role: "assistant", content });
      if (!toolUses.length) break;
      for (const tu of toolUses) {
        let ok = true,
          result = null,
          error = null;
        try {
          result = execTool(tu.name, tu.input || {});
        } catch (e) {
          ok = false;
          error = String((e && e.message) || e);
        }
        const message = {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: tu.id,
              content: JSON.stringify(result),
            },
          ],
        };
        messages.push(message);
      }
      if (++safetyCounter > 12) {
        console.log("assistant> Max tool steps reached.");
        break;
      }
    }
    rl.prompt();
  }).on("close", () => {
    console.log("Bye");
    process.exit(0);
  });
  rl.prompt();
}

if (require.main === module)
  run().catch((err) => {
    console.error(err);
    process.exit(1);
  });
// #endregion Run:implementation
