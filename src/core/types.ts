export type Mode = "sync" | "async";
export type Verdict = "system" | "pass" | "warn" | "block";
export type Severity = "info" | "low" | "medium" | "high" | "critical";
export type DetectionClass = "d0" | "d1" | "d2" | "d3" | "d4" | "d5" | "d6" | "d7" | "d8" | "d9";

/** Which protection fired, mirroring the Rust `DetectionSummary`. Present on warn/block. */
export interface DetectionSummary {
  source:
    | "ioc"
    | "security_classification"
    | "data_authority"
    | "sensitive_data"
    | "detection_rule"
    | "organization_policy";
  detail: string;
  other_sources?: number;
}

export interface FrameworkMappings {
  asi?: string[];
  llm?: string[];
  atlas?: string[];
  attack?: string[];
  nist?: string[];
}

export interface EvidenceProvenance {
  source: string;
  source_id?: string;
  source_version?: string;
  ingested_at?: string;
  first_seen?: string;
  last_seen?: string;
  expires_at?: string;
  freshness?: string;
  confidence?: string;
  reason?: string;
}

export interface MatchEvidence {
  provenance?: EvidenceProvenance[];
  origins?: string[];
  data_labels?: string[];
  entities?: string[];
  channel?: string;
  rationale?: string;
  hit_count?: number;
  /** Versioned model-routing evidence; its nested schema is owned by the active model bundle. */
  model_routing?: Record<string, unknown>;
}

export interface DetectorMatch {
  detector_id: string;
  category: string;
  severity: Severity;
  action: Verdict;
  detection_class: DetectionClass;
  confidence: number;
  message: string;
  owasp?: string[];
  frameworks?: FrameworkMappings;
  evidence?: MatchEvidence;
  matched_text?: string;
}

export interface PolicySource {
  id?: string;
  name: string;
  description?: string;
}

export interface TopicClassification {
  label: string;
  confidence: number;
  runner_up?: string;
  runner_up_confidence?: number;
  resolution?: TopicResolution;
  aggregation?: TopicAggregation;
}

export interface TopicAggregation {
  method: string;
  evaluated_windows: number;
  classified_windows: number;
  classified_fraction: number;
}

export interface TopicResolution {
  method: string;
  uncertain: boolean;
  reason: string;
  evidence_ids?: string[];
  raw_label: string;
  raw_confidence: number;
  raw_runner_up: string;
  raw_runner_up_confidence: number;
}

export interface ClassificationLabel {
  key: string;
  provider: string;
  account_id?: string;
  account_name?: string;
  kind: string;
  external_id: string;
  display_name: string;
  group_name: string;
  active: boolean;
}

export interface FileClassification {
  status: string;
  labels: ClassificationLabel[];
  gate_sensitivity_available?: boolean;
}

export interface PipelineIssue {
  code: string;
  message: string;
}

/** Scan coverage and media evidence; these do not change the security verdict. */
export interface PipelineStatus {
  repository_file_exemptions?: {
    filename: string;
    repository: string;
    relative_path: string;
    content_sha256?: string;
  }[];
  file_extension_exemptions?: { filename: string; extension: string }[];
  errors?: PipelineIssue[];
  warnings?: PipelineIssue[];
  media?: Record<string, unknown>[];
  visual_codes?: Record<string, unknown>[];
}

export interface DocumentTaxonomy {
  topic: TopicClassification;
  content_types?: string[];
  business_domains?: string[];
  overall_confidence: number;
}

export interface SensitivityClassification {
  severity: Severity;
  sensitive_data_classes?: string[];
  business_confidentiality_classes?: string[];
  privacy_classes?: string[];
  rights_and_restrictions?: string[];
  required_handling?: string[];
}

export interface ClassificationCoverage {
  samples: { chunk_index: number; start_byte: number; end_byte: number }[];
  input_bytes: number;
  selected_bytes: number;
  total_chunks: number;
  selected_chunk_indices: number[];
  classified_samples: number;
  selection_method: string;
}

/** Document classification context returned beside the scan decision. */
export interface DocumentIntelligence {
  coverage?: ClassificationCoverage;
  file_classification?: FileClassification;
  taxonomy: DocumentTaxonomy;
  sensitivity: SensitivityClassification;
  matched_text?: string;
}

export interface Decision {
  verdict: Verdict;
  reason_codes: string[];
  message: string;
  matched_detectors: DetectorMatch[];
  policy_source: PolicySource | null;
  /** All matched policies, including monitor rules, when supplied by the Console. */
  matched_policies?: PolicySource[];
  detection?: DetectionSummary;
  detection_url?: string;
  /**
   * What to tell the agent about a file it downloaded. Present only when that alone decided a `warn`
   * (the agent decides what to do) or a `block` (it asks the user). Absent from Consoles before 0.9.0.
   */
  agent_notice?: string;
  console_outage_action?: "allow" | "block";
  console_outage_fallback?: "allow" | "block";
  /** Present on waited scans when the Console produced document classification. */
  document_intelligence: DocumentIntelligence | null;
  /** Absent when the Console reports no pipeline issues or media evidence. */
  pipeline_status?: PipelineStatus;
  /** Model execution coverage returned with a policy-resolved partial scan. */
  model_status?: { state: string; reason_codes?: string[]; attempted?: number; completed?: number };
  /** Media policy decision returned by Gate 0.2.1. */
  media_gate?: Record<string, unknown>;
  fail_open: boolean;
  blocked: boolean;
  allowed: boolean;
  /** The Console's Kill Switch has locked this agent. Also true on a `warn` for a delivered event. */
  contained: boolean;
}

export interface Attachment {
  id?: string;
  filename?: string;
  mime_type?: string;
  size?: number;
  sha256?: string;
  source?: "upload" | "paste" | "file_ref" | "generated" | "other";
  capture?: "metadata_only" | "text" | "content";
  text?: string;
  content_base64?: string;
  truncated?: boolean;
  redaction_count?: number;
  /** The address a downloaded file came from. */
  downloaded_from?: string;
}

/** Token accounting for one model turn (Anthropic naming, matching the wire `TokenUsage`). */
export interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
}

export interface ScanOptions {
  /** Server-verified endpoint identity. null/blank clears the configured or scoped user. */
  user?: string | null;
  /** Content is still withheld from its recipient. Makes response/result scans enforceable. */
  before_delivery?: boolean;
  source_trust?: "PUBLIC_OPEN_SOURCE_REPOSITORY" | "INTERNAL_MANAGED_REPOSITORY";
  framework?: string;
  provider?: string;
  model?: string;
  session_id?: string;
  conversation_id?: string;
  request_id?: string;
  correlation_id?: string;
  parent_event_id?: string;
  repo?: string;
  permission_mode?: string;
  source_detail?: unknown;
  attachments?: Attachment[];
  /** Response-only turn telemetry. */
  thinking?: string;
  thinking_len?: number;
  thinking_redacted?: boolean;
  stop_reason?: string;
  usage?: TokenUsage;
  api_calls?: number;
  tool_calls?: number;
  duration_ms?: number;
  subagent_type?: string;
  agent_id?: string;
  agent_type?: string;
  /**
   * Tool-result-only: the call's arguments, as an object or its JSON text. Only the top-level
   * string and number arguments are sent (strings up to 2,048 characters), so the Console can name
   * the record the call read (a GitHub issue, a Jira ticket) when the output does not. They are
   * not stored with the result: the call's own scan keeps its arguments.
   */
  call_id?: string;
  /** Tool-call/tool-result-only: MCP server + recognized external service. */
  server?: string;
  service?: string;
  server_info?: Record<string, unknown>;
  /**
   * Tool-call/tool-result-only: the call's arguments, as an object or its JSON text.
   *
   * On a call, only the command it runs, or the path and text of the file it writes, are sent, so the
   * Console can check the packages they add when the input summary has lost the argument names. They
   * are left out above 1 MiB, and are not stored.
   *
   * On a result, only the top-level string and number arguments are sent (strings up to 2,048
   * characters), so the Console can name the record the call read (a GitHub issue, a Jira ticket)
   * when the output does not. They are not stored with the result: the call's own scan keeps its
   * arguments.
   */
  input?: unknown;
  /** Tool-result-only: which kind of tool produced the output. */
  kind?: "shell" | "file_read" | "web" | "mcp" | "other";
  /** Tool-result-only execution metadata. `output_len` is needed only for truncated output. */
  output_len?: number;
  truncated?: boolean;
  exit_code?: number;
  ok?: boolean;
}

export interface ShellScanOptions extends ScanOptions {
  argv?: string[];
  enforce?: boolean;
}

export interface FileScanOptions extends ScanOptions {
  action?: "read" | "write" | "edit" | "delete";
  /** Transient text/patch sent for scanning; it is removed by the product retention pass. */
  content?: string;
  content_len?: number;
  enforce?: boolean;
}

/** A file the agent downloaded: where it was saved, or its content and name. */
export type DownloadedFile = { path: string } | { content: Uint8Array | string; filename: string };

export interface DownloadScanOptions extends ScanOptions {
  /** The address the file came from. */
  url: string;
  enforce?: boolean;
}

export interface WebScanOptions extends ScanOptions {
  method?: string;
  domain?: string;
  enforce?: boolean;
}

/**
 * SDK settings with every field optional — the shape the `Client` constructor accepts, since
 * `agentName`/`team` may arrive from the environment instead. {@link ConfigOptions} is the
 * caller-facing version that requires them.
 */
export interface ConfigDefaults {
  mode?: Mode;
  timeoutMs?: number;
  /** Console base URL (e.g. https://godel-gate.example.com). Required, with apiKey — it is
   * where every scan goes. */
  consoleUrl?: string;
  /** IAM API key for the Console scan API (Console UI -> Admin -> API keys). Required. */
  apiKey?: string;
  /** Authoritative environment variable name; reread before authentication. */
  apiKeyEnv?: string;
  cloudInstanceMetadata?: boolean;
  workloadIdentity?: Record<string, string>;
  /** Mounted secret file, reread before authentication. */
  apiKeyFile?: string;
  /** Synchronous secret-provider callback for live credential rotation. */
  apiKeyProvider?: () => string | undefined;
  /** Skip TLS verification for the Console (dev only: accept a self-signed cert). */
  consoleInsecureTls?: boolean;
  /** PEM CA certificate used to verify a Console signed by a private CA. */
  consoleCaCert?: string;
  queueMax?: number;
  enabled?: boolean;
  orgId?: string;
  user?: string;
  workstationId?: string;
  collectorId?: string;
  labels?: Record<string, string>;
  redact?: boolean;
  /** Capture attachment bytes/text for Console extraction and document classification. */
  captureFileText?: boolean;
  /** Maximum attachment bytes captured; the full file is still hashed. */
  maxFileBytes?: number;
  /** Seconds to fail open instantly after a sync-scan transport failure. */
  cooldownSecs?: number;
  /** Default deadline for flush() in milliseconds. */
  flushTimeoutMs?: number;
  /** See {@link ConfigOptions.agentName}. Optional here only so `GGATE_AGENT_NAME` can supply it;
   * a `Client` still refuses to construct without one. */
  agentName?: string;
  /** See {@link ConfigOptions.team}. Optional here only so `GGATE_TEAM` can supply it. */
  team?: string;
}

/**
 * Settings for {@link init}. `agentName` and `team` are required: the Console lists a session
 * under the agent's name and holds its team accountable, and neither is something the SDK can
 * infer from the process it happens to be running in.
 *
 * Both may equivalently come from `GGATE_AGENT_NAME` / `GGATE_TEAM` for deployments that
 * configure through the environment; the `Client` constructor accepts either source and throws
 * when it ends up with neither.
 */
export interface ConfigOptions extends ConfigDefaults {
  /**
   * What this agent is, as an operator would name it — `"JIRA Project Assistant"`, not the
   * framework it is built on. It travels as `identity.agent_name` and is what the Console's
   * Session column shows, so two assistants built on the same framework stay distinguishable.
   */
  agentName: string;
  /**
   * The team or owner accountable for this agent — `"Platform Engineering"`.
   *
   * A deployed agent has no person at a keyboard: the seat identity would otherwise fall back to
   * the build machine's `<os-user>@<hostname>`, naming whoever ran the deploy rather than whoever
   * owns the workload. The seat identity is still reported unchanged (the Console scopes event
   * access by it); this is the name shown alongside it.
   */
  team: string;
}
