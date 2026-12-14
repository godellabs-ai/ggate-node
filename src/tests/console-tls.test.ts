import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Config } from "../core/config.js";
import { ConsoleTransport, GgateConsoleUnreachableError } from "../core/console-transport.js";

process.env.GGATE_AGENT_NAME ??= "Test Agent";
process.env.GGATE_TEAM ??= "Test Team";

/** A throwaway self-signed certificate for localhost, or undefined when openssl is unavailable. */
function selfSigned(): { cert: string; key: string } | undefined {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ggate-tls-"));
  const cert = path.join(dir, "cert.pem");
  const key = path.join(dir, "key.pem");
  try {
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1",
        "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
      { stdio: "ignore" },
    );
  } catch {
    return undefined;
  }
  return { cert, key };
}

const pem = selfSigned();
const skip = pem ? false : "openssl is not available to make a test certificate";

/** Scan once against a local HTTPS Console that presents the self-signed certificate. */
async function scanOverTls(options: { consoleCaCert?: string; consoleInsecureTls?: boolean }) {
  const paths: string[] = [];
  const server = https.createServer({ cert: fs.readFileSync(pem!.cert), key: fs.readFileSync(pem!.key) }, (req, res) => {
    paths.push(req.url ?? "");
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url?.includes("/token")
      ? { access_token: "token", expires_in: 3600 }
      : { kind: "verdict", verdict: "pass", message: "allowed" }));
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const transport = new ConsoleTransport(new Config({
      consoleUrl: `https://localhost:${port}`, apiKey: "godel_test", timeoutMs: 5000, ...options,
    }));
    const result = await transport.request({ op: "scan_text", event: { id: "tls-event" }, redaction: {} });
    return { result, paths };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("a private CA certificate verifies a Console that presents it", { skip }, async () => {
  const { result, paths } = await scanOverTls({ consoleCaCert: pem!.cert });
  assert.equal(result.verdict, "pass");
  assert.deepEqual(paths, ["/api/v1/detection-engine/token", "/api/v1/scan"]);
});

test("the insecure dev switch accepts a self-signed Console", { skip }, async () => {
  const { result } = await scanOverTls({ consoleInsecureTls: true });
  assert.equal(result.verdict, "pass");
});

test("without either, a self-signed Console is unreachable", { skip }, async () => {
  await assert.rejects(scanOverTls({}), GgateConsoleUnreachableError);
});
