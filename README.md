# Gödel Gate Node.js SDK

`@ggate/sdk` turns an AI agent application into a Gödel Gate collector: a few lines of code
capture framework activity (prompts, responses, tool calls, tool results, file access) as
`gate/v1` runtime events, send them for detection + policy evaluation, and — in sync mode —
enforce the returned verdict.

SDK events carry `identity.agent_source = "agent-framework"` and
`collector.collector_type = "sdk"`; the specific AI framework (langchain, openai, autogen, …)
travels in `collector.labels.framework` and `source.client`, which the Console renders as
`agent-framework:<framework>` connectors.

The Python SDK is [godellabs-ai/ggate-python](https://github.com/godellabs-ai/ggate-python).

## Release compatibility

SDK **0.9.0** targets Gödel Gate Console **0.9.0**.
Install a release tag rather than the moving default branch. Keep the SDK release selected by your Console when maintaining an older deployment.
SDK patch releases may advance independently within **0.7.x**. Keep an older SDK release for an older Console and validate minor upgrades together.

### Microsoft 365 Agents SDK

```ts
import { init, instrument } from "@ggate/sdk";

const gate = init({ agentName: "Microsoft 365 Assistant", team: "Platform Engineering", mode: "sync" });
// adapter is your existing Microsoft Agents CloudAdapter.
const middleware = instrument("microsoft-365-agents", { adapter, sdkClient: gate });
```

The middleware checks incoming content and outgoing sends/updates through public TurnContext
hooks, including inline cards and invoke values. It throws `GgateBlockedError` before continuing
a blocked operation. Catch it at your application's error boundary without echoing blocked content.
No Microsoft package is loaded by Gate itself; the host application supplies its Agents SDK.

Model calls and tools inside handlers still require their own adapter or explicit scans. Use
`middleware.metadata(context)` as scan options to correlate these calls with the same conversation.
Remote attachments are metadata-only, and Microsoft-managed internal execution is not visible.

### Changes in 0.4.0

- On HTTP 503 or 504, the SDK honors a Console policy decision tied to the submitted event.
  Inspect `model_status` for coverage. An allowed partial scan sets `fail_open`.
- Blocked decisions expose `detection_url` when the Console supplies an event link.
- Document intelligence includes classification coverage and topic aggregation when available.
- A response without a verdict is marked fail-open. A previously confirmed Kill Switch lock stays in force until the Console confirms release.

### Changes in 0.3.1

- Decisions type the Console's optional `pipeline_status.file_extension_exemptions`: the files
  whose extension a Console exemption excluded from scanning, as `{ filename, extension }` entries.
  It reports scan coverage and does not change the verdict.
- Documents that Gate masks evaluated events before storage; SDK redaction remains optional.
- Released with Console 0.3.1. No runtime or API behavior changes from 0.3.0.

### Changes in 0.3.0

- **Kill Switch.** A lock in the Console raises `GgateAgentContainedError` (a `GgateBlockedError`) in
  `sync` and `async` mode, even where the caller did not pass `enforce`. In `async` mode the first
  queued verdict turns scanning synchronous, so an unlock is seen at the next scan. A known lock stays
  in force while the Console cannot confirm its release; an outage with no lock still fails open.
- **Sessions.** `await withSession(conversationId, () => runAgent(text))` puts every event of a turn in
  one session, across all adapters. LangChain and LangGraph also read `session_id` / `thread_id` from
  run metadata and share a session across nested runs.
- **One event, one text.** Prompts hold the newest user message, not the resent history. Responses hold
  the answer, without the task or an echoed prompt or chat template. LlamaIndex records only LLM events.
- **Responses in `sync` mode** are checked by adapters before they are returned, so a block withholds
  the answer. This adds one waited scan per model call. Streamed text cannot be recalled.
- **Streaming** OpenAI calls are recorded when the stream ends. LangChain adapters stop on a block by
  themselves, and `runStream` wrappers stay async iterables.
- **Media.** Audio and video parts join images and files: OpenAI `input_audio`, LangChain `audio`/`video`
  blocks, Anthropic-style `source` blocks, and `@openai/agents` tools through `instrument("openai-agents", { agent })`.

### Changes in 0.2.1

- `enforce: true` always waits, even when the default mode is `async`.
- `scanResponse` and `scanToolResult` accept `enforce: true`: content is checked before delivery,
  with `phase: "pre"`, and a block throws. Call these before releasing the content.
- `before_delivery: true` waits and declares the same boundary but returns the verdict for the
  caller to handle. `wait: true` alone remains a `post` audit scan.
- Decisions preserve Gate's `media_gate`, and scan options accept explicit `source_trust`.
- The [Jira example](examples/jira-project-assistant/README.md) uses delivery preflights for tool
  results, attachments, and the final answer, with refreshed dependencies and lockfile.

## Install

```bash
npm install --allow-git=root "git+https://github.com/godellabs-ai/ggate-node.git#v0.9.0"
```

npm 12 and later block packages from git by default. Add `allow-git=root` to your project's
`.npmrc` so later `npm install` and `npm ci` runs work too.

The package compiles on install (`prepare`), so no separate build step is needed. Node 22.19.0+.

## Quickstart

```ts
import { init, scanPrompt, scanResponse, instrument } from "@ggate/sdk";

init({
  agentName: "JIRA Project Assistant", // required: what the Console lists this agent as
  team: "Platform Engineering",        // required: who owns it
  mode: "sync",
});

const decision = await scanPrompt("Summarize this document", {
  framework: "langchain",
  model: "gpt-4o",
});
if (decision.blocked) throw new Error(decision.message);

await scanResponse("Summary text", { framework: "langchain", model: "gpt-4o" });

const openai = instrument("openai", { client: new OpenAI() });
```

When you scan a tool result yourself, pass the call's arguments as `input`:
`scanToolResult("jira_get_issue", output, { kind: "mcp", server: "jira", input: { issue_key: "OPS-12" } })`.
The Console uses them to name the record the result came from (a GitHub issue, a Jira ticket) in the
Data Authority Graph and the event drawer. Only the top-level string and number arguments are sent.
The LangChain, OpenAI Agents, Semantic Kernel and OpenAI Chat Completions adapters pass them for you.

Framework instrumentation — see [docs/framework-coverage.md](docs/framework-coverage.md) for the
full matrix of what each adapter hooks and where it can enforce.

### Naming your agent

`agentName` and `team` are required, and `init()` throws without them (or without
`GGATE_AGENT_NAME` / `GGATE_TEAM`). They are the two facts the SDK cannot work out for itself:

- **`agentName`** is what this agent *is*, as an operator would name it — `"JIRA Project
  Assistant"`, not the framework it is built on. The Console lists sessions under this name, so
  three assistants built on LangGraph stay three distinguishable agents. The framework is still
  reported alongside it and still drives the connector view.
- **`team`** is the workload's owning team. User identity comes from the configured `user` /
  `GGATE_USER`, falling back to the runtime machine's `<os-user>@<hostname>`. Shared applications
  should bind their authenticated user per request as described below.

`agentName` usually belongs in code (every install of an app is the same named agent), while
`team` usually belongs in the environment (it varies per deployment).

### AI access rules and application users

The Console's **Policies → Authorised AI** access rules apply to SDK scans. Select the named
application (`agentName`), its framework, or all supported agents. The Console resolves users,
groups, and user tags from its endpoint directory. `team` describes workload ownership; it does
not grant directory group membership.

In a shared application, bind the authenticated user's endpoint email or directory alias for the
whole request. Use a value verified by your server's authentication layer, never an identity
supplied directly in a prompt or request body:

```ts
import { withUser, withSession, scanPrompt, scanResponse } from "@ggate/sdk";

await withUser(authenticatedUserEmail, () => withSession(conversationId, async () => {
  // Explicit preflight waits even if GGATE_MODE=async; a block throws GgateBlockedError.
  await scanPrompt(prompt, { framework: "langgraph", enforce: true });
  const answer = await runAgent(prompt);
  await scanResponse(answer, { framework: "langgraph", enforce: true });
  // Deliver only after the final scan returns.
}));
```

`withUser` follows async calls and instrumented adapters and restores the previous identity on
exit. A scan's `{ user }` option overrides the scope; the scope overrides configured `user` /
`GGATE_USER`. An explicit `null` or blank user means anonymous and clears the fallback. Set it
explicitly for unauthenticated requests. Without an override, existing single-user/service
deployments keep their configured identity. `currentUser()` returns the scoped value, or
`undefined` outside a scope.

Block rules prevent operations only when scans run before the operation with `enforce: true`, or
the application checks the returned verdict. Adapter enforcement follows `GGATE_MODE=sync`.
Audit calls cannot prevent an operation already performed. Warn remains an allowed decision for
the application to present; `decision.policy_source` and `decision.matched_policies` retain policy
IDs and names, including Monitor matches. Ordinary access blocks are evaluated again at the next
scan. Cached Kill Switch locks are separate per user and framework; `client.contained` means at
least one such lock is known.

SDK API keys do not establish a human provider login or subscription plan. Approved **provider
account domains** and observed plan tags come from coding-agent/browser collectors. SDK access
rules use the endpoint user's Console identity and existing directory tags; the SDK does not
claim provider email, plan, groups, or tags from request metadata. Existing transport fail-open
behavior is unchanged; applications requiring fail-closed preflight must also check `decision.fail_open`.

## Connecting to a Console

The Console is the SDK's only destination. Set its URL and an IAM API key (Console UI →
**Admin → API keys**) and scans go to `POST /api/v1/scan`, which runs the full pipeline —
normalize, OCR/extraction of image and file attachments, deterministic rules, the security
classifier, DLP, threat intel, document intelligence, and policy — records the event, and
returns the verdict plus any topic/sensitivity classification:

```bash
GGATE_CONSOLE_URL=https://godel-gate.example.com
GGATE_API_KEY=godel_...
```

The API key is exchanged at `/api/v1/detection-engine/token` for an access/refresh token pair.
The SDK rotates that pair through `/api/v1/detection-engine/token/refresh`, so per-scan auth is a
stateless signature check and hourly access-token renewal does not repeat the API-key hash.

For a Console signed by a private CA, set `GGATE_CONSOLE_CA_CERT=/path/to/ca.pem`. TLS verification
stays enabled. `GGATE_CONSOLE_INSECURE=1` is an explicit development-only escape hatch.

Both are required. With either missing the SDK logs one warning at startup and every scan fails
open with a message naming what is unset — a configuration mistake must not break the
application, and it must not silently look like an all-clear either.

The SDK sends **unredacted** content by default. The Console is the detection engine, so
client-side masking would hide exactly the secrets it exists to catch; set `GGATE_REDACT=1` for
deployments that would rather lose those detections than let the content leave the process.

Gate is responsible for masking the evaluated event before storage, including nested tool
arguments and detected personal data. Keep Gate updated with its storage-redaction fixes;
an SDK update cannot protect records written by an older server. A block prevents the guarded
action, but the content has already been sent to Gate for evaluation. SDK masking is an optional,
pattern-based privacy control, not a substitute for server-side storage masking.

## Verdicts

A scan returns a `Decision`: `verdict` (`pass` | `warn` | `block` | `system`),
`message`, `reason_codes`, and — on warn/block — a `detection` headline naming which protection
fired (`{ source: "sensitive_data", detail: "aws_access_key_id", … }`). `decision.blocked` /
`decision.allowed` are the convenience accessors; passing `enforce: true` throws
`GgateBlockedError` on a block instead.

When the Console produces document intelligence, a waited scan also returns
`decision.document_intelligence` in the same normalized shape stored in event JSON:

```ts
const intel = decision.document_intelligence;
console.log(intel?.taxonomy.topic.label, intel?.sensitivity.severity);
console.log(intel?.sensitivity.sensitive_data_classes);
```

This field is classification context, not an enforcement finding. It is available only when the
call waits for the Console (`sync` prompt/tool/file/shell/web scans, or `wait: true` on response and
tool-result scans). Queued calls return an immediate local pass with `document_intelligence: null`.

### Scan coverage and file classification

A successful HTTP response may include `decision.pipeline_status` with `errors`, `warnings`,
`media`, and `visual_codes`. These describe coverage and evidence, independently of the verdict:
a `pass` with `attachment_scan_incomplete` is not confirmation that every attachment was scanned.
Missing pipeline status on a queued/local pass does not establish coverage either.

Document intelligence can also include `file_classification` (provider-qualified labels,
`status`, and `gate_sensitivity_available`) and `taxonomy.topic.resolution` (topic uncertainty
and resolution provenance). An `unavailable` file-classification status is not a clean result.

## Package checks and downloaded files

The Console can look up the packages an agent installs in a vulnerability database, and scan the files
it downloads for malware. Both need Console 0.9.0 or later, and the policies are off until an
administrator turns them on in the Console. An older Console ignores the fields described here.

**Packages** are read from install commands (`scanShell`), from dependency files, Dockerfiles and
similar files the agent writes (`scanFile` with `action: "write"` and `content`), and from tool calls
and their results. In a tool call, the Console finds the command or the file by its argument name. If
your input summary is plain text, pass the arguments as `input` too:

```ts
const decision = await scanToolCall("run_command", "install left-pad", {
  input: { command: "npm install left-pad@1.0.0" },
});
```

Only the command, or the path and content of a written file, is sent from `input`. It is not stored.
Any other call sends nothing extra, and arguments above 1 MiB are left out. Adapters that scan tool
calls pass `input` for you.

**Downloaded files** are scanned when you call `scanDownload`, with a path or with the content. Call it
before the file is opened, unpacked or run:

```ts
import { scanDownload } from "@ggate/sdk";

const url = "https://example.com/tool.tar.gz";
await scanDownload({ path: "/tmp/tool.tar.gz" }, { url, enforce: true });
await scanDownload({ content: bytes, filename: "tool.tar.gz" }, { url, enforce: true });
```

- The file's bytes are sent even when `GGATE_CAPTURE_FILE_TEXT` is off, because you asked for this file
  to be scanned. `GGATE_REDACT` masks the URL but not the bytes.
- At most the first 16 MiB is sent, so a larger file is scanned in part. The size and SHA-256 are those
  of the whole file.
- It waits like `scanFile`: in `sync` mode, or with `enforce: true`. In `async` mode the bytes stay in
  memory until they are sent.
- A download scan waits up to 30 seconds, or `GGATE_TIMEOUT_MS` if that is longer, because the file has to
  be uploaded.
- If the file cannot be read, the SDK logs a warning and sends only its path. The file is then not
  scanned for malware.

**`decision.agent_notice`** is text for the agent. It is present only when a package or a downloaded
file alone decided the verdict. On `warn`, the agent is told and decides by itself. On `block`, the
action is stopped and the agent has to ask the user; the message of `GgateBlockedError` is then the
notice. A policy set to Monitor returns `pass` without a notice.

In `sync` mode the OpenAI Agents, Semantic Kernel and OpenAI adapters add the notice of a `warn` to the
tool result the model reads. The other adapters cannot: call `scanToolCall` in your tool and add
`decision.agent_notice` to what the tool returns. See
[docs/framework-coverage.md](docs/framework-coverage.md#package-and-download-notices).

## Latency and failure semantics

Transport failures fail open; missing agent identity and explicit block enforcement can still raise errors:

- **Sync mode** blocks prompt, tool-call, file, shell, and web scans until the verdict. `GGATE_TIMEOUT_MS` (default 4000) applies to each HTTP request
  (Python uses a socket-operation timeout), not a whole-scan deadline. Token exchange, refresh,
  and retries can add to the total time. Raise it for attachments that need extraction or OCR. Responses and tool results are
  queued by default; pass `wait: true` to receive classification, or `enforce: true` for a
  block-capable tool-result boundary.
- **Async mode** (`init({ mode: "async" })`) queues preflight scans and returns an immediate local
  pass. Explicit `wait` on response/tool-result scans and all `enforce` calls still wait
  for the Console in either mode.
- **Fail open**: any problem reaching the Console (unreachable, restarting, slow, rejected key,
  unconfigured) yields an allow decision with `fail_open: true`. After a failure the SDK fails
  open instantly for a cooldown (`GGATE_COOLDOWN_SECS`, default 30) instead of re-calling a
  struggling Console on every request.
- **Console outages**: under Console Settings → General → *Behaviour when the Console is down*
  an administrator sets a default (fail open or fail closed) and exceptions that get the opposite —
  endpoint users, teams, user tags, coding agents, provider domains, or SDK agent names such as this
  client's `agent_name`. Every answered scan carries what applies to its user
  (`console_outage_action`) and to this agent's other users (`console_outage_fallback`); the SDK
  remembers both (`client.consoleOutageAction(user)`). When that answer is `block`, a waited-for scan
  that cannot reach the Console at all — no connection, or a gateway answering 502/503/504 for it — returns a `block`
  decision with reason code `console_unreachable` (raised by `enforce` calls), for the rest of the
  cooldown too. A Console that answered with an error, a scan still running when `GGATE_TIMEOUT_MS`
  ran out, and a process that has not yet heard from the Console keep failing open. Queued
  (audit) scans are never blocked.
- **Background queue**: bounded (`GGATE_QUEUE_MAX`, drop-oldest), retries transient failures
  with capped backoff, and its shutdown flush is deadline-bounded (`GGATE_FLUSH_TIMEOUT_MS`,
  default 3000) so application exit never hangs. Call `flush()` to drain explicitly.
- **Redaction**: with `GGATE_REDACT` on, known secret patterns are masked before anything leaves
  the process; the original content hash + mask count travel in the scan's redaction summary. The bytes
  of binary attachments and of files passed to `scanDownload` are not masked.

## Configuration

A Console URL and API key source are required, as are the agent's name and owning team
(in code or via `GGATE_AGENT_NAME` / `GGATE_TEAM`); everything else has a default. Identity
falls back to the device config at `~/.ggate/config.yaml` when an agent installed on the same
machine wrote one — also used for Console URL and credentials, so SDK events land under the same org/seat/device as
that machine's other collectors. Environment variables:

| Variable | Meaning | Default |
|---|---|---|
| `GGATE_AGENT_NAME` | agent name — **required** (or `agentName`) | unset |
| `GGATE_TEAM` | owning team — **required** (or `team`) | unset |
| `GGATE_MODE` | `sync` (enforce) or `async` (observe) | `sync` |
| `GGATE_CONSOLE_URL` | Console base URL override, e.g. `https://godel-gate.example.com` | config `api_url` |
| `GGATE_API_KEY` | Legacy environment fallback for the Console IAM API key | config `api_key` first |
| `GGATE_CONSOLE_CA_CERT` | PEM CA used to verify a private-CA Console | system trust |
| `GGATE_CONSOLE_INSECURE` | Dev only: accept a self-signed Console certificate | off |
| `GGATE_TIMEOUT_MS` | per-request timeout (Python: socket-operation timeout) | 4000 |
| `GGATE_DISABLED` | `1` disables the SDK entirely | off |
| `GGATE_HOME` | where the device config is looked for | `~/.ggate` |
| `GGATE_CONFIG` | device config.yaml path (identity defaults only) | `$GGATE_HOME/config.yaml` |
| `GGATE_ORG_ID` | organization id | config `org_id`, else `local` |
| `GGATE_USER` / `GGATE_USER_EMAIL` | seat identity | config `user_email`, else `<os-user>@<host>` |
| `GGATE_WORKSTATION_ID` | stable device id | config `workstation_id` |
| `GGATE_COLLECTOR_ID` | collector id | `<workstation_id>:ggate-node-sdk` |
| `GGATE_QUEUE_MAX` | background queue bound | 1024 |
| `GGATE_COOLDOWN_SECS` | fail-open cooldown after a failure | 30 |
| `GGATE_FLUSH_TIMEOUT_MS` | default/atexit flush deadline | 3000 |
| `GGATE_REDACT` | mask secrets before sending | off |
| `GGATE_CAPTURE_FILE_TEXT` | capture attachment content (else metadata only) | off |
| `GGATE_MAX_FILE_BYTES` | attachment capture cap | 65536 |

The same values can be passed programmatically to `init({ … })`.

## Example

[examples/jira-project-assistant](examples/jira-project-assistant) is a complete application: a
LangGraph Jira assistant whose prompts, MCP tool traffic, attachments, and answers are all
scanned, with blocking chat UX.

## Development

```bash
npm install
npm run build     # src/ -> dist/ (tsc)
npm test          # node --test dist/tests/
```

See [docs/testing-guide.md](docs/testing-guide.md) for the layered test approach — unit tests, a
live-Console smoke test, policy enforcement, and per-framework checks.

## License

Apache-2.0 — see [LICENSE](LICENSE).

## Credential rotation and workload identity

The SDK reads the optional collector config at `GGATE_CONFIG`, otherwise
`$GGATE_HOME/config.yaml` (default `~/.ggate/config.yaml`). Its `api_url` supplies the Console URL
when no explicit URL/environment override is set. The default API key comes from `api_key` in
that file; `GGATE_API_KEY` remains a fallback.

For an organization-managed environment secret, set `GGATE_API_KEY_ENV=COMPANY_GATE_KEY` or
`api_key_env: COMPANY_GATE_KEY` in the config. This selects the **name** of the environment
variable, not the secret. A selected source that is empty does not fall back to a stale config key.
All coding-agent hooks support the same config/environment selector. Environment updates must
reach the agent/service process (usually by relaunching it).

For live SDK rotation, use `GGATE_API_KEY_FILE=/mounted/secret` or a synchronous key-provider
callback. The SDK rereads the selected key source before authentication and discards cached
access/refresh tokens when it changes. Provider, named environment, and mounted file selectors
are authoritative in that order, followed by an explicit API key, config key and legacy environment
fallback. Update the selected source, verify a scan, then revoke the old key; this does not provide
a server-side rotation grace window or promise zero failed in-flight scans.

Enable `GGATE_CLOUD_INSTANCE_METADATA=1` and Console **Settings → General → Cloud instance
metadata** to include allowlisted AWS/GCP/Azure metadata plus pod/function identity. Kubernetes
uses `POD_NAMESPACE`, `POD_NAME`, `POD_UID`, `NODE_NAME`, `POD_SERVICE_ACCOUNT`; Lambda, Cloud Run
and Azure Functions use their service/function/instance variables. Metadata discovery never reads
role credentials or identity tokens. Explicit workload identity is also allowlisted. The discovered
identity is cached per client; recreate the client after a workload move.

Options are `apiKeyEnv`, `apiKeyFile`, `apiKeyProvider`, `cloudInstanceMetadata` and
`workloadIdentity`. For example: `init({ agentName: "Assistant", team: "Platform",
apiKeyProvider: () => secretCache.currentKey })`.

## Retrieval and memory protection

The LangChain/LangGraph callback includes `handleRetrieverStart`, `handleRetrieverEnd` and
`handleRetrieverError`. In sync mode, returned documents are scanned before reaching the model
and block exceptions propagate. Async mode remains observation. Run metadata `agent_id` and
`agent_type` is inherited from parent runs and carried on tool events; scan options accept them too.

Use `guardStore(store, { sdkClient: client })` from `@ggate/sdk` around a backing store with
`put/get`. Both facade methods are async. Writes are scanned before invoking the store and reads
before returning values. The facade always requests enforcement; batch/delete APIs are not
exposed. Use the wrapped instance for every protected access.

`client.scanMemoryWrite(content, { store: "memory", operation: "put" })` (also exported as
`scanMemoryWrite`) scans JSON-compatible plaintext and metadata before persistence. It always
waits, even in async mode, and throws `GgateBlockedError` on Block by default. With
`enforce: false`, the caller must inspect the returned decision before writing.

```ts
import { guardVectorStore } from "@ggate/sdk";

const protectedVectors = guardVectorStore(vectorStore, {
  sdkClient: client,
  contentOf: (_operation, args) => args[0], // addDocuments receives plaintext plus metadata
});
await protectedVectors.addDocuments([
  { pageContent: "The customer prefers concise answers.", metadata: { source: "support" } },
]);
```

The facade exposes the provider's existing `add`, `upsert`, `update`, `addDocuments`, `addTexts`
and `addVectors` methods as async functions. Each scans the whole batch before one provider call,
retaining its `this`, arguments and return value. No other methods are forwarded. Adapt
`contentOf` to include all original plaintext and metadata; for `addVectors(vectors, documents)`,
select `args[1]`. Embeddings alone cannot reveal instructions. You can instead call
`scanMemoryWrite` before embedding or before a custom provider write.

Enable **Block poisoned memory writes** in Console Policies and select **Block**; its shipped
default is Monitor. Requires SDK and Gate builds containing this control. Events use the existing
pre-action `mcp_tool` contract with tool `memory.write`, preserving normal rules, models,
attribution and storage redaction. Transport errors retain the SDK's outage/fail-open behavior.
Unwrapped writes, remote managed memory and delete APIs are not intercepted.
