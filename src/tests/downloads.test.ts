import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decisionFromResponse } from "../core/decision.js";
import { Client, ConsoleTransport, GgateBlockedError, scanDownload } from "../index.js";
import { Config } from "../core/config.js";

const identity = { agentName: "Test", team: "Test" };
const NOTICE = "[godel-gate] run.sh matched a malware rule.";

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

test("a decision carries the Console's notice, and a block's error says it", () => {
  const blocked = decisionFromResponse({ verdict: "block", message: "policy matched", agent_notice: NOTICE });
  assert.equal(blocked.agent_notice, NOTICE);
  assert.equal(new GgateBlockedError(blocked).message, NOTICE);
  // Consoles before 0.9.0 send none.
  const old = decisionFromResponse({ verdict: "block", message: "policy matched" });
  assert.equal(old.agent_notice, undefined);
  assert.equal(new GgateBlockedError(old).message, "policy matched");
});

test("a downloaded file goes beside its event, and no other scan carries one", async () => {
  const bodies: any[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/token")) return Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600 });
    bodies.push(JSON.parse(String(options!.body)));
    return Response.json({ verdict: "pass" });
  };
  try {
    const sdk = new Client(identity, new ConsoleTransport(new Config({ ...identity, consoleUrl: "https://console.invalid", apiKey: "k" })));
    await sdk.scanToolCall("run", { command: "ls" });
    await sdk.scanDownload({ content: "#!/bin/sh", filename: "install.sh" }, { url: "https://example.com/install.sh" });
  } finally { globalThis.fetch = original; }
  assert.deepEqual(bodies.map((body) => Object.keys(body)), [["event", "redaction"], ["event", "redaction", "downloads"]]);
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
    assert.equal((await sdk.scanToolCall("run", "ls")).verdict, "pass");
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
  const blocked = { verdict: "block", message: "policy matched", agent_notice: NOTICE };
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
