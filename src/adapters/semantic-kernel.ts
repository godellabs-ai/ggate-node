import { Client } from "../core/client.js";
import { getClient } from "../index.js";
import { readModel, textify, withNotices } from "./common.js";
import type { Decision } from "../core/types.js";

// Semantic Kernel filters are middleware: each receives the context and must hand it on with
// `next(context)`; the JavaScript kernel renders and invokes with the context it is given, so calling
// `next()` without it rendered nothing and the model was never called.
type Next = (context: any) => Promise<unknown>;

export function semanticKernelFilters(options: { framework?: string; sdkClient?: Client } = {}) {
  const sdk = options.sdkClient ?? getClient();
  const framework = options.framework ?? "semantic-kernel";
  return {
    // The prompt exists only after rendering, so render first and scan the result. A block throws
    // GgateBlockedError, which stops the invocation before the model is called.
    async promptRenderFilter(context: any, next: Next) {
      await next(context);
      const prompt = textify(context?.renderedPrompt ?? context?.prompt);
      if (prompt) await sdk.scanPrompt(prompt, { enforce: sdk.config.mode === "sync", framework, model: calledModel(context) });
    },
    async functionInvocationFilter(context: any, next: Next) {
      const name = context?.function?.metadata?.name || context?.function?.name || "function";
      // Prompt functions are scanned by the render filter; only real tools are tool calls.
      const isPromptFunction = String(context?.function?.constructor?.name ?? "").includes("FromPrompt");
      // The kernel's `KernelArguments` holds the arguments one level down.
      const input = context?.arguments?.arguments ?? context?.arguments;
      const call = isPromptFunction ? undefined
        : await sdk.scanToolCall(name, textify(context?.arguments), { enforce: sdk.config.mode === "sync", framework, input });
      await next(context);
      const scan = async (output: string, completion: any): Promise<Decision | undefined> => {
        if (!output) return undefined;
        if (isPromptFunction) {
          const model = calledModel(context) ?? readModel(() => completion.modelId);
          return sdk.scanResponse(output, { enforce: sdk.config.mode === "sync", framework, model });
        }
        return sdk.scanToolResult(name, output, { enforce: sdk.config.mode === "sync", framework, input });
      };
      const value = context?.result?.value;
      // `invokeStreaming` and `invokeStreamingPrompt`: nothing has run yet, not even the prompt's rendering.
      // The kernel streams to the app only, never to a model, so a streamed result gets no notice.
      if (typeof value?.[Symbol.asyncIterator] === "function") context.result.value = scanAtEnd(value, scan);
      else {
        const result = await scan(textify(value ?? context?.result), value);
        const told = withNotices(value, call, result);
        if (told !== value) context.result.value = told;
      }
    },
  };
}

/**
 * Pass a streamed result through unchanged and scan its whole text when it ends. The chunks have
 * already reached the app by then, so a block stops what follows but cannot recall them. A stream the
 * app leaves early is closed with it, and not scanned.
 */
async function* scanAtEnd(stream: AsyncIterable<any>, scan: (text: string, completion: any) => Promise<unknown>) {
  const answers = new Map<number, string>(); // a model asked for several answers streams them side by side
  let first: any;
  for await (const chunk of stream) {
    first ??= chunk;
    const index = chunk?.choiceIndex ?? 0;
    answers.set(index, (answers.get(index) ?? "") + textify(chunk));
    yield chunk;
  }
  await scan([...answers.values()].filter(Boolean).join("\n"), first);
}

/** Stands in for the kernel's own `ChatClient` class, which picks the chat clients out of its services. */
const ChatClient = { [Symbol.hasInstance]: (service: any) => typeof service?.getResponse === "function" };

/**
 * The model of a prompt function: the kernel's services choose the chat client for it, and its
 * settings can name another model than the client's own.
 */
function calledModel(context: any): string | undefined {
  return readModel(() => {
    const { service, executionSettings } = context.kernel.services.trySelectService({ serviceType: ChatClient, kernelFunction: context.function });
    return executionSettings?.modelId || service.metadata.modelId;
  });
}
