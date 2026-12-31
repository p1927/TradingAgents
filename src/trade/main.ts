/**
 * The debate as a child process of a host application: JSON lines on stdin and stdout (protocol.ts).
 * The host kills the process to cancel. No settings file, no stored key and no other data source is
 * read: what the debate knows is what the host sends and serves.
 */
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import type { JsonValue, ModelClient } from "../contracts/index.js";
import { openAICompatibleClient } from "../models/openai-compatible.js";
import { scrubbingSecrets } from "../models/scrub.js";
import { type Host, runDebate } from "./debate.js";
import { miniMaxBody, requireMiniMax } from "./gate.js";
import { type FromDebate, type Reply, replySchema, type Start, startSchema } from "./protocol.js";

type Serving = {
  lines: AsyncIterable<string>;
  send(message: FromDebate): void;
  env: Record<string, string | undefined>;
  fetch?: typeof globalThis.fetch;
};

export async function serve({ lines, send, env, fetch = globalThis.fetch }: Serving): Promise<number> {
  const gone = new AbortController();
  const waiting = new Map<string, (reply: Reply) => void>();
  const iterator = lines[Symbol.asyncIterator]();
  let next = 0;
  const call = (message: (id: string) => FromDebate): Promise<Reply> => {
    const id = String(++next);
    return new Promise((resolve, reject) => {
      if (gone.signal.aborted) return reject(new Error("the host went away"));
      const abort = () => {
        waiting.delete(id);
        reject(new Error("the host went away"));
      };
      waiting.set(id, (reply) => {
        gone.signal.removeEventListener("abort", abort);
        resolve(reply);
      });
      gone.signal.addEventListener("abort", abort, { once: true });
      send(message(id));
    });
  };

  try {
    const first = await iterator.next();
    if (first.done) throw new Error("no start message");
    const start: Start = startSchema.parse(JSON.parse(first.value));
    requireMiniMax(start.model.base_url);
    const apiKey = env[start.model.key_env];
    if (!apiKey) throw new Error(`${start.model.key_env} is not set`);

    // The host's replies are read for as long as the debate runs; the end of its input cancels it.
    void (async () => {
      for (let line = await iterator.next(); !line.done; line = await iterator.next()) {
        const reply = replySchema.parse(JSON.parse(line.value));
        waiting.get(reply.id)?.(reply);
        waiting.delete(reply.id);
      }
      gone.abort();
    })().catch(() => gone.abort());

    const paced: typeof globalThis.fetch = async (input, init) => {
      const slot = await call((id) => ({ type: "slot", id }));
      if (slot.isError) throw new Error(slot.output);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      return fetch(input, body ? { ...init, body: JSON.stringify(miniMaxBody(body)) } : init);
    };
    const client = (model: string): ModelClient =>
      scrubbingSecrets(
        openAICompatibleClient({
          baseURL: start.model.base_url,
          model,
          apiKey,
          fetch: paced,
          stallMs: start.stall_ms,
        }),
        () => [apiKey],
      );
    const host: Host = {
      async tool(name, args: JsonValue) {
        const reply = await call((id) => ({ type: "tool", id, name, args }));
        return { output: reply.output, isError: reply.isError };
      },
      usage: (model, usage) =>
        send({ type: "usage", model, input_tokens: usage.inputTokens, output_tokens: usage.outputTokens }),
      stage: (name) => send({ type: "stage", name }),
      ...(start.checkpoint === undefined
        ? {}
        : {
            async checkpoint(step: string, answer: string) {
              const reply = await call((id) => ({ type: "checkpoint", id, step, answer }));
              if (reply.isError) throw new Error(reply.output);
            },
          }),
    };
    if (start.checkpoint !== undefined) send({ type: "checkpoint_ready" });
    const state = await runDebate(
      start,
      { deep: client(start.model.deep), quick: client(start.model.quick) },
      host,
      gone.signal,
    );
    send({ type: "result", state });
    return 0;
  } catch (error) {
    send({ type: "error", message: error instanceof Error ? error.message : String(error) });
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await serve({
    lines: createInterface({ input: process.stdin }),
    send: (message) => process.stdout.write(`${JSON.stringify(message)}\n`),
    env: process.env,
  });
  process.stdout.write("", () => process.exit(code));
}
