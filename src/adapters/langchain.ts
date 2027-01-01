import { Client } from "../core/client.js";
import { getClient } from "../index.js";
import { currentSessionId } from "../core/context.js";
import { extractAttachments, lastUserMessage, reasoningOf, stripPromptEcho, templateUserText, textify } from "./common.js";

const MAX_TRACKED_RUNS = 10_000;

interface Run {
  session_id?: string;
  agent_id?: string;
  agent_type?: string;
  prompt?: string;
  model?: string;
  tool?: string;
  /** The tool call's arguments, sent with its result to name the record it read. */
  input?: string;
}

export function langchainCallback(options: { framework?: string; sdkClient?: Client; session_id?: string; agent_id?: string; agent_type?: string } = {}) {
  const sdk = options.sdkClient ?? getClient();
  const framework = options.framework ?? "langchain";
  const enforce = () => sdk.config.mode === "sync";
  // LangChain passes run metadata to start callbacks only, so what a run started with is kept for its
  // end callback and for the runs nested inside it.
  const runs = new Map<string, Run>();

  /**
   * The app's conversation id wins: run metadata (`session_id`, or LangGraph's `thread_id`), the
   * session an enclosing run is in, withSession(), then the handler's option. Only without any of
   * those does the outermost run become the session, keeping one invocation's events together.
   */
  const track = (runId?: string, parentRunId?: string, metadata?: Record<string, any>): Run => {
    const key = runId ?? "";
    const known = runs.get(key) ?? (parentRunId ? runs.get(parentRunId) : undefined);
    const sessionId = metadata?.session_id ?? metadata?.thread_id ?? known?.session_id ?? currentSessionId()
      ?? options.session_id ?? parentRunId ?? runId;
    const run = runs.get(key) ?? {};
    run.session_id = sessionId ? String(sessionId) : undefined;
    run.agent_id = metadata?.agent_id ?? known?.agent_id ?? options.agent_id;
    run.agent_type = metadata?.agent_type ?? known?.agent_type ?? options.agent_type;
    runs.delete(key);
    runs.set(key, run);
    if (runs.size > MAX_TRACKED_RUNS) runs.delete(runs.keys().next().value!);
    return run;
  };
  const forget = (runId?: string): Run => {
    const run = runs.get(runId ?? "") ?? {};
    runs.delete(runId ?? "");
    return run;
  };

  return {
    name: "ggate",
    // LangChain JS runs handlers in the background and ignores their errors by default, so the model
    // call went ahead before the scan returned and a block was never raised.
    awaitHandlers: true,
    raiseError: true,
    handleChainStart(_chain: unknown, _inputs: unknown, runId?: string, parentRunId?: string, _tags?: string[], metadata?: Record<string, any>) {
      track(runId, parentRunId, metadata);
    },
    handleChainEnd(_outputs: unknown, runId?: string) {
      forget(runId);
    },
    handleChainError(_error: unknown, runId?: string) {
      forget(runId);
    },
    async handleLLMStart(_llm: unknown, prompts: string[], runId?: string, parentRunId?: string, extra?: Record<string, any>, _tags?: string[], metadata?: Record<string, any>) {
      const raw = (prompts || []).join("\n");
      const run = track(runId, parentRunId, metadata);
      run.prompt = raw;
      run.model = calledModel(extra, metadata);
      await sdk.scanPrompt(templateUserText(raw), { enforce: enforce(), framework, model: run.model, request_id: runId, session_id: run.session_id, agent_id: run.agent_id, agent_type: run.agent_type });
    },
    async handleChatModelStart(_llm: unknown, messages: any[][], runId?: string, parentRunId?: string, extra?: Record<string, any>, _tags?: string[], metadata?: Record<string, any>) {
      const run = track(runId, parentRunId, metadata);
      run.model = calledModel(extra, metadata);
      for (const batch of messages || []) {
        const latest: any = lastUserMessage(batch);
        if (latest === undefined) continue; // a later step of this turn: handleToolEnd scanned its results
        await sdk.scanPrompt(textify(latest.content ?? latest), {
          enforce: enforce(),
          framework,
          model: run.model,
          request_id: runId,
          session_id: run.session_id, agent_id: run.agent_id, agent_type: run.agent_type,
          attachments: extractAttachments(latest, sdk),
        });
      }
    },
    async handleLLMEnd(output: any, runId?: string) {
      const run = forget(runId);
      const text = stripPromptEcho(llmOutputToText(output), run.prompt);
      if (text) await sdk.scanResponse(text, { enforce: enforce(), framework, model: run.model ?? modelName(output?.llmOutput), request_id: runId, session_id: run.session_id, agent_id: run.agent_id, agent_type: run.agent_type, ...reasoningOf(output) });
    },
    handleLLMError(_error: unknown, runId?: string) {
      forget(runId);
    },
    async handleToolStart(tool: any, input: string, runId?: string, parentRunId?: string, _tags?: string[], metadata?: Record<string, any>, name?: string) {
      const run = track(runId, parentRunId, metadata);
      run.tool = name || tool?.name || "tool";
      run.input = input;
      await sdk.scanToolCall(run.tool ?? "tool", input, { enforce: enforce(), framework, input, request_id: runId, session_id: run.session_id, agent_id: run.agent_id, agent_type: run.agent_type });
    },
    // A callback cannot change the result the model reads, so a warning's `agent_notice` is not added to it.
    async handleToolEnd(output: unknown, runId?: string) {
      const run = forget(runId);
      await sdk.scanToolResult(run.tool || "tool", textify(output) || String(output), { enforce: enforce(), framework, request_id: runId, session_id: run.session_id, agent_id: run.agent_id, agent_type: run.agent_type, input: run.input });
    },
    handleRetrieverStart(_retriever: unknown, _query: string, runId?: string, parentRunId?: string, _tags?: string[], metadata?: Record<string, any>) {
      track(runId, parentRunId, metadata);
    },
    async handleRetrieverEnd(documents: Array<{ pageContent?: string; metadata?: unknown }>, runId?: string) {
      const run = forget(runId);
      for (const document of documents ?? []) {
        const content = document.pageContent ?? textify(document);
        const output = document.metadata == null ? content : `${content}\nMetadata:\n${JSON.stringify(document.metadata)}`;
        await sdk.scanToolResult("retriever", output, {
          enforce: enforce(), before_delivery: enforce(), framework, request_id: runId, session_id: run.session_id, agent_id: run.agent_id, agent_type: run.agent_type,
        });
      }
    },
    handleRetrieverError(_error: unknown, runId?: string) { forget(runId); },
    handleToolError(_error: unknown, runId?: string) {
      forget(runId);
    },
  };
}

/** The model in a call's parameters, under whichever name its provider's integration uses. */
function modelName(params: any): string | undefined {
  return [params?.model, params?.modelName, params?.model_name, params?.modelId, params?.model_id].find((name) => typeof name === "string" && name);
}

/**
 * The model a call goes to. `ls_model_name` is the name every LangChain chat model reports about
 * itself. A tool call or its result is not the model's, so those events go without one, as in the
 * OpenAI adapter.
 */
function calledModel(extra?: Record<string, any>, metadata?: Record<string, any>): string | undefined {
  const named = metadata?.ls_model_name;
  return typeof named === "string" && named ? named : modelName(extra?.invocation_params);
}

function llmOutputToText(output: any): string {
  if (!output?.generations) return "";
  return output.generations
    .flat()
    .map((generation: any) => generation.text || textify(generation.message?.content) || "")
    .filter(Boolean)
    .join("\n");
}
