import { expect, test } from "bun:test";
import { miniMaxBody, requireMiniMax } from "../../src/trade/gate.js";
import { serve } from "../../src/trade/main.js";
import type { FromDebate } from "../../src/trade/protocol.js";
import { parseRating } from "../../src/trade/rating.js";

const sse = (delta: object, finish: string) =>
  new Response(
    `data: ${JSON.stringify({ id: "x", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({ id: "x", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n` +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );

/** Lines the host would write, fed by the test as the debate asks. */
function host(start: object, answer: (message: FromDebate) => object | undefined) {
  const queue: string[] = [JSON.stringify(start)];
  let wake: (() => void) | undefined;
  const sent: FromDebate[] = [];
  async function* lines() {
    for (;;) {
      while (queue.length) yield queue.shift() as string;
      await new Promise<void>((resolve) => (wake = resolve));
    }
  }
  const send = (message: FromDebate) => {
    sent.push(message);
    const reply = answer(message);
    if (reply) {
      queue.push(JSON.stringify(reply));
      wake?.();
    }
  };
  return { lines: lines(), send, sent };
}

const start = {
  type: "start",
  ticker: "^NSEI",
  trade_date: "2026-12-28",
  model: {
    base_url: "https://api.minimax.io/v1",
    deep: "MiniMax-M3",
    quick: "MiniMax-M3",
    key_env: "MINIMAX_API_KEY",
  },
  instrument_context: "The instrument to analyze is `^NSEI`.",
  rounds: { debate: 1, risk: 1, tools: 4 },
  analysts: [
    {
      key: "market",
      tools: [
        {
          name: "get_stock_data",
          description: "prices",
          inputSchema: { type: "object", properties: { symbol: { type: "string" } }, required: ["symbol"] },
        },
      ],
    },
  ],
};
const reply = (message: FromDebate) =>
  message.type === "slot"
    ? { type: "reply", id: message.id }
    : message.type === "tool"
      ? { type: "reply", id: message.id, output: "Date,Close\n2026-12-28,26000" }
      : undefined;

test("a debate reads through the host's tools and ends with the portfolio manager's rating", async () => {
  const bodies: Record<string, unknown>[] = [];
  const fake = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string);
    bodies.push(body);
    if (bodies.length === 1) {
      return sse(
        {
          tool_calls: [
            {
              index: 0,
              id: "c1",
              type: "function",
              function: { name: "get_stock_data", arguments: '{"symbol":"^NSEI"}' },
            },
          ],
        },
        "tool_calls",
      );
    }
    return sse({ content: "**Rating**: Overweight\n\nbecause" }, "stop");
  }) as typeof fetch;
  const io = host(start, reply);
  expect(await serve({ ...io, env: { MINIMAX_API_KEY: "k" }, fetch: fake })).toBe(0);
  const result = io.sent.at(-1) as Extract<FromDebate, { type: "result" }>;
  expect(result.state.rating).toBe("Overweight");
  expect(result.state.market_report).toContain("because");
  expect(io.sent.find((m) => m.type === "tool")).toMatchObject({
    name: "get_stock_data",
    args: { symbol: "^NSEI" },
  });
  // Every request waited for the host's pace, and asked MiniMax to keep reasoning out of the text.
  expect(io.sent.filter((m) => m.type === "slot").length).toBe(bodies.length);
  expect(bodies.every((body) => body.reasoning_split === true && !("max_tokens" in body))).toBe(true);
  expect(JSON.stringify(bodies[1])).toContain("2026-12-28,26000");
});

test("a blank answer fails the debate instead of carrying on", async () => {
  const fake = (async () => sse({ content: "" }, "stop")) as unknown as typeof fetch;
  const io = host(start, reply);
  expect(await serve({ ...io, env: { MINIMAX_API_KEY: "k" }, fetch: fake })).toBe(1);
  expect(io.sent.at(-1)).toMatchObject({ type: "error" });
});

test("only MiniMax is served", async () => {
  for (const url of [
    "https://openrouter.ai/api/v1",
    "https://api.openai.com/v1",
    "http://api.minimax.io/v1",
  ]) {
    expect(() => requireMiniMax(url)).toThrow("MiniMax only");
  }
  const io = host({ ...start, model: { ...start.model, base_url: "https://openrouter.ai/api/v1" } }, reply);
  expect(await serve({ ...io, env: { MINIMAX_API_KEY: "k" } })).toBe(1);
  expect(miniMaxBody({ max_tokens: 5 })).toMatchObject({ max_completion_tokens: 5 });
});

test("a rating is read from the decision's own label, else REVIEW", () => {
  expect(parseRating("**Rating**: Buy\n\nConsensus rating: Sell")).toBe("Buy");
  expect(parseRating("## Decision\n- **Final Rating**: underweight")).toBe("Underweight");
  expect(parseRating("We would not Sell here.")).toBe("REVIEW");
  expect(parseRating("Rating Scale: Buy, Hold, Sell")).toBe("REVIEW");
});

test("the host's output cap is asked of MiniMax on every request", async () => {
  const bodies: Record<string, unknown>[] = [];
  const fake = (async (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(init?.body as string));
    return sse({ content: "**Rating**: Hold" }, "stop");
  }) as typeof fetch;
  const io = host({ ...start, model: { ...start.model, max_tokens: 777 } }, reply);
  expect(await serve({ ...io, env: { MINIMAX_API_KEY: "k" }, fetch: fake })).toBe(0);
  expect(bodies.every((body) => body.max_completion_tokens === 777)).toBe(true);
});

test("an interrupted debate resumes after the last acknowledged role", async () => {
  const saved: Record<string, string> = {};
  const interrupted = host({ ...start, checkpoint: {} }, (message) => {
    if (message.type !== "checkpoint") return reply(message);
    if (message.step === "investment:0") {
      return { type: "reply", id: message.id, isError: true, output: "disk unavailable" };
    }
    saved[message.step] = message.answer;
    return { type: "reply", id: message.id };
  });
  const fake = (async () => sse({ content: "**Rating**: Hold" }, "stop")) as unknown as typeof fetch;
  expect(await serve({ ...interrupted, env: { MINIMAX_API_KEY: "k" }, fetch: fake })).toBe(1);
  expect(interrupted.sent[0]).toEqual({ type: "checkpoint_ready" });
  expect(Object.keys(saved)).toEqual(["analyst:market"]);
  expect(interrupted.sent.at(-1)).toMatchObject({ type: "error", message: "disk unavailable" });

  const resumed = host({ ...start, checkpoint: saved }, (message) =>
    message.type === "checkpoint" ? { type: "reply", id: message.id } : reply(message),
  );
  expect(await serve({ ...resumed, env: { MINIMAX_API_KEY: "k" }, fetch: fake })).toBe(0);
  expect(resumed.sent.filter((message) => message.type === "stage").map((message) => message.name))
    .not.toContain("market analyst");
  expect(resumed.sent.at(-1)).toMatchObject({ type: "result", state: { market_report: saved["analyst:market"] } });
});
