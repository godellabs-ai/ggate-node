import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withNotices } from "../adapters/common.js";
import { decisionFromResponse } from "../core/decision.js";
import { Client, ConsoleTransport, GgateBlockedError, instrument, instrumentOpenAI, langchainCallback, scanDownload, semanticKernelFilters } from "../index.js";
import { Config } from "../core/config.js";

const identity = { agentName: "Test", team: "Test" };
const INSTALL = { command: "npm install left-pad@1.0.0", timeout: 5 };
const CALL_NOTICE = "[godel-gate] left-pad 1.0.0 has a known vulnerability.";
const RESULT_NOTICE = "[godel-gate] minimist 0.0.8 has a known vulnerability.";

/** A Console that answers each scan with what `answer` returns for its event, else a plain pass. */
function setup(options: Record<string, unknown> = {}, answer: (event: any) => object | undefined = () => undefined) {
  const requests: any[] = [];
  const sdk = new Client({ ...identity, mode: "sync", ...options } as any, {
    async request(request: any) {
      if (request.op !== "scan_text") return { kind: "ok" };
      requests.push(request);
      return { verdict: "pass", message: "allowed", ...answer(request.event) };
    },
  });
  return { sdk, requests };
}

/** Warns about every tool call and its result, naming the tool, as a 0.9.0 Console does for a package. */
const warnings = (event: any) => ({
  mcp_tool: { verdict: "warn", agent_notice: `${CALL_NOTICE} (${event.payload.tool})` },
  tool_result: { verdict: "warn", agent_notice: `${RESULT_NOTICE} (${event.payload.tool})` },
} as Record<string, object>)[event.payload.surface];

const both = (tool: string) => `${CALL_NOTICE} (${tool})\n\n${RESULT_NOTICE} (${tool})`;

test("a decision carries the Console's notice, and a block's error says it", () => {
  const blocked = decisionFromResponse({ verdict: "block", message: "policy matched", agent_notice: CALL_NOTICE });
  assert.equal(blocked.agent_notice, CALL_NOTICE);
  assert.equal(new GgateBlockedError(blocked).message, CALL_NOTICE);
  // Consoles before 0.9.0 send none.
  const old = decisionFromResponse({ verdict: "block", message: "policy matched" });
  assert.equal(old.agent_notice, undefined);
  assert.equal(new GgateBlockedError(old).message, "policy matched");
});

test("a tool call sends the command, or the path and text, that its summary has lost the names of", async () => {
  const { sdk, requests } = setup();
  const sent = async (summary: unknown, input: unknown) => {
    await sdk.scanToolCall("run", summary, { input });
    const request = requests.at(-1);
    assert.deepEqual(request.event.payload.input_summary, summary);
    assert.equal(request.event.payload.input, undefined);
    return request.tool_input;
  };
  assert.deepEqual(await sent("npm install", INSTALL), { command: INSTALL.command });
  assert.deepEqual(await sent("npm install", JSON.stringify(INSTALL)), { command: INSTALL.command });
  assert.deepEqual(await sent("npm install", new Map([["cmd", "npm i a"]])), { cmd: "npm i a" });
  assert.deepEqual(await sent("run", { commands: ["cd app", "npm i a"] }), { commands: ["cd app", "npm i a"] });
  assert.deepEqual(await sent("write", { file_path: "package.json", text: "{}", mode: 420 }), { file_path: "package.json", text: "{}" });
  assert.deepEqual(await sent({ step: 1 }, INSTALL), { command: INSTALL.command });
});

test("any other tool call sends no tool_input", async () => {
  const { sdk, requests } = setup();
  for (const [summary, input] of [
    ["weather in Paris", { city: "Paris" }],
    ["reads a file", { path: "package.json" }],
    ["says something", { text: "npm install left-pad" }],
    ["plain text", "npm install left-pad"],
    ["empty", { command: "", commands: [] }],
    ["no input", undefined],
    // The Console reads these from the summary itself.
    [INSTALL, INSTALL],
    [INSTALL, JSON.stringify(INSTALL)],
    [JSON.stringify(INSTALL), INSTALL],
    // Over 1 MiB.
    ["writes a file", { path: "package.json", content: "é".repeat(600 * 1024) }],
  ]) {
    await sdk.scanToolCall("run", summary, { input });
    assert.equal(requests.at(-1).tool_input, undefined, JSON.stringify(summary));
  }
});

test("tool_input is redacted with the payload, and queued in async mode", async () => {
  const { sdk, requests } = setup({ mode: "async", redact: true });
  await sdk.scanToolCall("run", "npm install", { input: { command: "TOKEN=abc1234567890 npm i a" } });
  await sdk.flush();
  assert.deepEqual(requests[0].tool_input, { command: "[REDACTED] npm i a" });
});

test("the new fields go beside the event, and only when there is something to send", async () => {
  const bodies: any[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/token")) return Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600 });
    bodies.push(JSON.parse(String(options!.body)));
    return Response.json({ verdict: "pass" });
  };
  try {
    const sdk = new Client(identity, new ConsoleTransport(new Config({ ...identity, consoleUrl: "https://console.invalid", apiKey: "k" })));
    await sdk.scanToolCall("get_weather", { city: "Paris" }, { input: { city: "Paris" } });
    await sdk.scanToolCall("run", "npm install", { input: INSTALL });
    await sdk.scanDownload({ content: "#!/bin/sh", filename: "install.sh" }, { url: "https://example.com/install.sh" });
  } finally { globalThis.fetch = original; }
  assert.deepEqual(bodies.map((body) => Object.keys(body)), [["event", "redaction"], ["event", "redaction", "tool_input"], ["event", "redaction", "downloads"]]);
});

test("only a download scan may take longer than the configured timeout", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/token")) return Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600 });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 200);
      options!.signal!.addEventListener("abort", () => { clearTimeout(timer); reject(options!.signal!.reason); });
    });
    return Response.json({ verdict: "block" });
  };
  try {
    const sdk = new Client({ ...identity, cooldownSecs: 0 }, new ConsoleTransport(new Config({ ...identity, consoleUrl: "https://console.invalid", apiKey: "k", timeoutMs: 40 })));
    assert.equal((await sdk.scanDownload({ content: "x", filename: "a.sh" }, { url: "https://example.com/a.sh" })).verdict, "block");
    assert.equal((await sdk.scanToolCall("run", "npm install", { input: INSTALL })).verdict, "pass");
  } finally { globalThis.fetch = original; }
});

test("scanDownload sends a saved file whatever the capture setting says", async () => {
  assert.equal(typeof scanDownload, "function");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ggate-download-"));
  try {
    const { sdk, requests } = setup({ captureFileText: false, maxFileBytes: 5 });
    const filename = path.join(directory, "tool.bin");
    const bytes = crypto.randomBytes(100_000);
    fs.writeFileSync(filename, bytes);
    const decision = await sdk.scanDownload({ path: filename }, { url: "https://example.com/tool.bin", framework: "langgraph", session_id: "s-1" });
    assert.equal(decision.verdict, "pass");
    const [{ event, downloads }] = requests;
    assert.equal(event.phase, "pre");
    assert.equal(event.session.session_id, "s-1");
    assert.equal(event.source.client, "langgraph");
    assert.deepEqual(event.payload, { surface: "file_write", action: "write", path: filename, content_len: bytes.length });
    assert.deepEqual(downloads, [{
      downloaded_from: "https://example.com/tool.bin", filename: "tool.bin", mime_type: "application/octet-stream", size: bytes.length,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"), capture: "content", content_base64: bytes.toString("base64"), truncated: false,
    }]);
  } finally { fs.rmSync(directory, { recursive: true }); }
});

test("scanDownload sends the first 16 MiB of a larger file, with the whole file's size and hash", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ggate-download-"));
  try {
    const { sdk, requests } = setup();
    const limit = 16 * 1024 * 1024;
    for (const [size, truncated] of [[limit, false], [limit + 1, true]] as const) {
      const bytes = Buffer.alloc(size, 7);
      const filename = path.join(directory, "large.zip");
      fs.writeFileSync(filename, bytes);
      await sdk.scanDownload({ path: filename }, { url: "https://example.com/large.zip" });
      const [file] = requests.at(-1).downloads;
      assert.equal(file.size, size);
      assert.equal(file.sha256, crypto.createHash("sha256").update(bytes).digest("hex"));
      assert.equal(file.truncated, truncated);
      assert.equal(Buffer.from(file.content_base64, "base64").length, limit);
    }
  } finally { fs.rmSync(directory, { recursive: true }); }
});

test("scanDownload takes content, and redaction masks its address but not its bytes", async () => {
  const { sdk, requests } = setup({ redact: true });
  const script = "PASSWORD=abc1234567890 ./run";
  for (const content of [script, new Uint8Array(Buffer.from(script))]) {
    await sdk.scanDownload({ content, filename: "run.sh" }, { url: "https://example.com/run.sh?token=abc1234567890" });
    const { event, downloads: [file] } = requests.at(-1);
    assert.equal(event.payload.path, "run.sh");
    assert.equal(Buffer.from(file.content_base64, "base64").toString(), script);
    assert.equal(file.downloaded_from, "https://example.com/run.sh?[REDACTED]");
  }
});

test("scanDownload of an unreadable path still sends the event", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const { sdk, requests } = setup();
  for (const missing of [path.join(os.tmpdir(), "ggate-missing-download"), os.tmpdir()]) {
    assert.equal((await sdk.scanDownload({ path: missing }, { url: "https://example.com/a", enforce: true })).allowed, true);
    assert.deepEqual(requests.at(-1).event.payload, { surface: "file_write", action: "write", path: missing });
    assert.equal(requests.at(-1).downloads, undefined);
  }
  assert.equal(warn.mock.callCount(), 2);
});

test("scanDownload waits as scanFile does, and a block throws the notice", async () => {
  const blocked = { verdict: "block", message: "policy matched", agent_notice: "[godel-gate] run.sh matched a malware rule." };
  const file = { content: "x", filename: "run.sh" }, url = "https://example.com/run.sh";
  const { sdk, requests } = setup({ mode: "async" }, () => blocked);
  assert.equal((await sdk.scanDownload(file, { url })).verdict, "pass");
  await sdk.flush();
  assert.equal(requests[0].downloads.length, 1);
  await assert.rejects(sdk.scanDownload(file, { url, enforce: true }), { name: "GgateBlockedError", message: blocked.agent_notice });
  assert.equal((await setup({}, () => blocked).sdk.scanDownload(file, { url })).blocked, true);

  const off = setup({ enabled: false });
  assert.equal((await off.sdk.scanDownload({ path: "/missing" }, { url })).verdict, "pass");
  assert.equal(off.requests.length, 0);
});

test("notices are added as text in the result's own form, once, and only for a warning", () => {
  const warn = decisionFromResponse({ verdict: "warn", agent_notice: CALL_NOTICE });
  const pass = decisionFromResponse({ verdict: "pass" });
  const part = { type: "text", text: CALL_NOTICE };
  const image = { type: "image", image: "data:image/png;base64,AA" };
  assert.equal(withNotices("done", warn, undefined), `done\n\n${CALL_NOTICE}`);
  assert.equal(withNotices("done", warn, warn), `done\n\n${CALL_NOTICE}`);
  assert.equal(withNotices(undefined, warn), CALL_NOTICE);
  assert.equal(withNotices({ code: 0 }, warn), `{"code":0}\n\n${CALL_NOTICE}`);
  assert.equal(withNotices([], warn), `[]\n\n${CALL_NOTICE}`);
  assert.deepEqual(withNotices(image, warn), [image, part]);
  assert.deepEqual(withNotices([image, { type: "text", text: "done" }], warn), [image, { type: "text", text: "done" }, part]);
  // A result that cannot be written as JSON must not fail a tool that already ran.
  assert.equal(withNotices({ content: "done", id: 1n }, warn), `done\n\n${CALL_NOTICE}`);

  const result = { code: 0 };
  assert.equal(withNotices(result, pass, undefined), result);
  assert.equal(withNotices(result, decisionFromResponse({ verdict: "warn", message: "old Console" })), result);
  assert.equal(withNotices("done", decisionFromResponse({ verdict: "block", agent_notice: CALL_NOTICE })), "done");
  const told = withNotices("done", warn);
  assert.equal(withNotices(told, warn), told);
});

test("OpenAI Agents: a result carries its own call's notices", async () => {
  const { sdk, requests } = setup({}, warnings);
  const run = (name: string, ms: number, extra = {}) => ({ type: "function", name, ...extra, async invoke(_context: unknown, _input: string) { await new Promise((resolve) => setTimeout(resolve, ms)); return `${name} done`; } });
  const [slow, fast, typed] = [run("slow", 10), run("fast", 0), run("typed", 0, { outputSchema: { type: "string" } })];
  instrument("openai-agents", { agent: { tools: [slow, fast, typed] }, sdkClient: sdk });
  const input = JSON.stringify(INSTALL);
  assert.deepEqual(await Promise.all([slow.invoke({}, input), fast.invoke({}, input)]), [`slow done\n\n${both("slow")}`, `fast done\n\n${both("fast")}`]);
  assert.equal(await typed.invoke({}, input), "typed done");
  // The input is the call's own JSON text, which the Console reads as it is.
  assert.equal(requests[0].event.payload.input_summary, input);
  assert.equal(requests[0].tool_input, undefined);
});

test("OpenAI Agents: an old Console and async mode leave the result alone", async () => {
  const value = { code: 0 };
  for (const { sdk } of [setup({}, () => ({ verdict: "warn", message: "careful" })), setup({ mode: "async" }, warnings)]) {
    const tool = { type: "function", name: "run", async invoke(_context: unknown, _input: string): Promise<unknown> { return value; } };
    instrument("openai-agents", { agent: { tools: [tool] }, sdkClient: sdk });
    assert.equal(await tool.invoke({}, JSON.stringify(INSTALL)), value);
    await sdk.flush();
  }
});

test("Semantic Kernel: the call's arguments are sent, and its notices reach the result", async () => {
  // `KernelArguments` keeps the arguments in a private field behind a getter.
  class KernelArguments { constructor(private _arguments: object) {} get arguments() { return this._arguments; } }
  const invoke = async (sdk: Client, args: unknown, value: unknown) => {
    const context: any = { function: { metadata: { name: "run" } }, arguments: args, result: {} };
    await semanticKernelFilters({ sdkClient: sdk }).functionInvocationFilter(context, async () => { context.result = { value }; });
    return context.result.value;
  };
  for (const args of [INSTALL, new KernelArguments(INSTALL)]) {
    const { sdk, requests } = setup({}, warnings);
    assert.equal(await invoke(sdk, args, "added 1 package"), `added 1 package\n\n${both("run")}`);
    assert.deepEqual(requests[0].tool_input, { command: INSTALL.command });
    assert.deepEqual(requests[1].event.payload.input, INSTALL);
  }
  const value = { code: 0 };
  assert.equal(await invoke(setup().sdk, INSTALL, value), value);
  assert.equal(await invoke(setup({ mode: "async" }, warnings).sdk, INSTALL, value), value);
});

test("OpenAI: a tool message's notice is added to the request, not to the app's messages", async () => {
  const { sdk } = setup({}, warnings);
  const sent: any[] = [];
  const openai: any = instrumentOpenAI({ chat: { completions: { create: async (params: any) => { sent.push(params); return { choices: [] }; } } } }, { sdkClient: sdk });
  const ask = async (content: unknown) => {
    const params = { model: "m", messages: [
      { role: "user", content: "install it" },
      { role: "assistant", tool_calls: [{ id: "c1", function: { name: "run", arguments: JSON.stringify(INSTALL) } }] },
      { role: "tool", tool_call_id: "c1", content }] };
    const before = structuredClone(params);
    await openai.chat.completions.create(params);
    assert.deepEqual(params, before);
    return sent.at(-1).messages;
  };
  const notice = `${RESULT_NOTICE} (run)`;
  const messages = await ask("added 1 package");
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[2], { role: "tool", tool_call_id: "c1", content: `added 1 package\n\n${notice}` });
  assert.deepEqual((await ask([{ type: "text", text: "added" }]))[2].content, [{ type: "text", text: "added" }, { type: "text", text: notice }]);
  // The wrapped tool of an OpenAI agent has already added it.
  assert.equal((await ask(`added\n\n${notice}`))[2].content, `added\n\n${notice}`);

  const params = { messages: [{ role: "tool", tool_call_id: "c1", content: "ok" }] };
  const plain: any = instrumentOpenAI({ chat: { completions: { create: async (received: any) => received } } }, { sdkClient: setup().sdk });
  assert.equal(await plain.chat.completions.create(params), params);
});

test("OpenAI Assistants: each tool output carries its own notice", async () => {
  const { sdk } = setup({}, (event) => event.payload.tool === "c1" ? warnings(event) : undefined);
  const openai: any = instrumentOpenAI({ beta: { threads: { runs: { submitToolOutputs: async (_thread: string, _run: string, params: any) => params } } } }, { sdkClient: sdk });
  const outputs = [{ tool_call_id: "c1", output: "one" }, { tool_call_id: "c2", output: "two" }];
  assert.deepEqual(await openai.beta.threads.runs.submitToolOutputs("t", "r", { tool_outputs: outputs, stream: false }), {
    tool_outputs: [{ tool_call_id: "c1", output: `one\n\n${RESULT_NOTICE} (c1)` }, { tool_call_id: "c2", output: "two" }], stream: false,
  });
});

test("LangChain: a call's JSON input is read from its summary, and a block says the notice", async () => {
  const { sdk, requests } = setup();
  await langchainCallback({ sdkClient: sdk }).handleToolStart({ name: "run" }, JSON.stringify(INSTALL), "r");
  assert.equal(requests[0].event.payload.input_summary, JSON.stringify(INSTALL));
  assert.equal(requests[0].tool_input, undefined);
  const blocking = setup({}, () => ({ verdict: "block", message: "policy matched", agent_notice: CALL_NOTICE }));
  await assert.rejects(langchainCallback({ sdkClient: blocking.sdk }).handleToolStart({ name: "run" }, JSON.stringify(INSTALL), "r"), { message: CALL_NOTICE });
});
