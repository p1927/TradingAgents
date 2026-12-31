/**
 * The analyst and debate pipeline on the engine's own agent loop: the analysts read through the
 * host's tools, bull and bear argue, the research manager plans, the trader proposes, three risk
 * analysts argue, and the portfolio manager decides. Every data read is the host's (see protocol.ts).
 */
import { z } from "zod";
import { type AgentSpec, runAgent } from "../agents/loop.js";
import type { JsonValue, ModelClient, Usage } from "../contracts/index.js";
import { ToolRegistry } from "../tools/registry.js";
import type { Tool, ToolContext } from "../tools/tool.js";
import * as P from "./prompts.js";
import type { AnalystKey, DebateState, Start } from "./protocol.js";
import { parseRating } from "./rating.js";

/** A host tool's result is read whole up to this: price tables are longer than an engine result. */
const TOOL_RESULT_CHARS = 60_000;

export type Host = {
  tool(name: string, args: JsonValue, signal: AbortSignal): Promise<{ output: string; isError: boolean }>;
  usage(model: string, usage: Usage): void;
  stage(name: string): void;
  checkpoint?(step: string, answer: string): Promise<void>;
};

export type Clients = { deep: ModelClient; quick: ModelClient };

class HostRegistry extends ToolRegistry {
  override execute(...[call, allowed, context]: Parameters<ToolRegistry["execute"]>) {
    return super.execute(call, allowed, context, TOOL_RESULT_CHARS);
  }
}

function hostTool(spec: Start["analysts"][number]["tools"][number], host: Host): Tool {
  return {
    name: spec.name,
    description: spec.description,
    // The host's own JSON Schema, shown to the model as it is; the host validates the call.
    input: z.fromJSONSchema(spec.inputSchema as Parameters<typeof z.fromJSONSchema>[0]),
    parallelSafe: true,
    kind: "control",
    runsAtCap: false as true,
    async run(args: unknown, context: ToolContext) {
      const { output, isError } = await host.tool(spec.name, args as JsonValue, context.signal);
      if (isError) throw new Error(output);
      return { text: output };
    },
  } as unknown as Tool;
}

type Ask = {
  name: string;
  step: string;
  client: ModelClient;
  system: string;
  brief: string;
  tools?: Tool[];
  steps: number;
  maxTokens?: number | undefined;
};

/** One role's answer. An answer that is blank, or a run that failed, ends the debate: nothing is guessed. */
async function ask(role: Ask, host: Host, signal: AbortSignal): Promise<string> {
  host.stage(role.name);
  const registry = new HostRegistry(role.tools ?? []);
  const spec: AgentSpec = {
    name: role.name,
    system: role.system,
    tools: (role.tools ?? []).map((tool) => tool.name),
    caps: { steps: role.steps },
    ...(role.maxTokens ? { maxOutputTokens: role.maxTokens } : {}),
  };
  const outcome = await runAgent(spec, role.brief, {
    client: role.client,
    registry,
    signal,
    emit: () => {},
  });
  host.usage(role.client.model, outcome.usage);
  if (outcome.status === "failed" || outcome.status === "cancelled") {
    throw new Error(`${role.name}: ${outcome.error?.message ?? outcome.status}`);
  }
  const answer = outcome.answer.trim();
  if (!answer) throw new Error(`${role.name} gave no answer`);
  return answer;
}

const orAbsent = (text: string, source: string): string =>
  text.trim() || `(No ${source} report in this run: it is not available, not an empty finding.)`;
const orOpening = (text: string, opponent: string): string =>
  text.trim() || `(The ${opponent} has not spoken yet — open the debate with your own case.)`;

const PLAIN = "You are a member of a trading firm's research team. Answer in your own voice.";

export async function runDebate(
  start: Start,
  clients: Clients,
  host: Host,
  signal: AbortSignal,
): Promise<DebateState> {
  const { ticker, trade_date: date, instrument_context: instrument, asset_type: assetType } = start;
  const language = start.language_instruction;
  const target = assetType === "stock" ? "stock" : "asset";
  const portfolio =
    start.portfolio_context.trim() ||
    "Portfolio context: not provided. You do not know the caller's current holdings or cash, so do not " +
      "assume a flat book; give direction and sizing guidance in terms the caller can apply to their own position.";
  const complete = async (role: Ask): Promise<string> => {
    const saved = start.checkpoint?.[role.step];
    if (typeof saved === "string") return saved;
    const answer = await ask(role, host, signal);
    await host.checkpoint?.(role.step, answer);
    return answer;
  };
  const say = (role: Omit<Ask, "system" | "steps"> & { system?: string }) =>
    complete({ steps: 1, maxTokens: start.model.max_tokens, ...role, system: (role.system ?? PLAIN) + language });

  const analyst = async (entry: Start["analysts"][number]): Promise<[AnalystKey, string]> => {
    const name = `${entry.key} analyst`;
    const step = `analyst:${entry.key}`;
    if (entry.key === "social") {
      const data = start.sentiment;
      if (!data) throw new Error("the sentiment analyst needs the host's sentiment data");
      const report = await say({
        name,
        step,
        client: clients.quick,
        system:
          `You are a helpful AI assistant, collaborating with other assistants. Report what your tools support; ` +
          `another agent decides the trade. Today's date is ${date}; treat it as 'now' for all analysis. ` +
          `${instrument} ${P.NO_EXTERNAL_TOOLS}`,
        brief: P.SENTIMENT({
          ticker,
          start: data.start_date,
          end: date,
          news: data.news,
          stocktwits: data.stocktwits,
          reddit: data.reddit,
          extraData: data.extra_data,
          extraFraming: data.extra_framing,
        }),
      });
      return [entry.key, report];
    }
    const role =
      entry.key === "market"
        ? P.MARKET
        : entry.key === "news"
          ? P.NEWS(assetType === "stock" ? "company" : "asset", entry.guidance)
          : P.FUNDAMENTALS;
    const tools = entry.tools.map((tool) => hostTool(tool, host));
    const report = await complete({
      name,
      step,
      client: clients.quick,
      system:
        P.ANALYST_FRAME({ tools: tools.map((t) => t.name).join(", "), date, instrument, role }) + language,
      brief: ticker,
      tools,
      steps: start.rounds.tools,
      maxTokens: start.model.max_tokens,
    });
    return [entry.key, report];
  };

  const reports: Partial<Record<AnalystKey, string>> = Object.fromEntries(
    await Promise.all(start.analysts.map(analyst)),
  );
  const context = {
    instrument,
    market: orAbsent(reports.market ?? "", "market"),
    sentiment: orAbsent(reports.social ?? "", "sentiment"),
    news: orAbsent(reports.news ?? "", "news"),
    fundamentals: orAbsent(reports.fundamentals ?? "", "fundamentals"),
  };

  let history = "";
  let bull = "";
  let bear = "";
  let latest = "";
  for (let turn = 0; turn < 2 * start.rounds.debate; turn++) {
    const isBull = turn % 2 === 0;
    const who = isBull ? "Bull Analyst" : "Bear Analyst";
    const prompt = (isBull ? P.BULL : P.BEAR)({
      ...context,
      target,
      fundamentalsLabel:
        assetType === "stock"
          ? "Company fundamentals report"
          : "Asset fundamentals report (may be unavailable for crypto)",
      history,
      opponent: orOpening(latest, isBull ? "bear analyst" : "bull analyst"),
    });
    latest = `${who}: ${await say({ step: `investment:${turn}`, name: who, client: clients.quick, brief: prompt })}`;
    history += `\n${latest}`;
    if (isBull) bull += `\n${latest}`;
    else bear += `\n${latest}`;
  }

  const plan = await say({
    name: "Research Manager",
    step: "plan",
    client: clients.deep,
    brief: P.RESEARCH_MANAGER({ instrument, history }),
  });
  const trader = await say({
    name: "Trader",
    step: "trader",
    client: clients.quick,
    system: P.TRADER_SYSTEM(Boolean(reports.market?.trim())),
    brief: P.TRADER({
      ticker,
      instrument,
      market: reports.market?.trim() ?? "",
      portfolio,
      plan,
    }),
  });

  const said = { aggressive: "", conservative: "", neutral: "" };
  const risk = { aggressive: "", conservative: "", neutral: "" };
  let riskHistory = "";
  const speakers = [
    ["aggressive", "Aggressive Analyst", P.AGGRESSIVE],
    ["conservative", "Conservative Analyst", P.CONSERVATIVE],
    ["neutral", "Neutral Analyst", P.NEUTRAL],
  ] as const;
  for (let round = 0; round < start.rounds.risk; round++) {
    for (const [key, who, prompt] of speakers) {
      const text = await say({
        name: who,
        step: `risk:${round}:${key}`,
        client: clients.quick,
        brief: prompt({
          ...context,
          portfolio,
          history: riskHistory,
          trader,
          aggressive: orOpening(said.aggressive, "aggressive analyst"),
          conservative: orOpening(said.conservative, "conservative analyst"),
          neutral: orOpening(said.neutral, "neutral analyst"),
        }),
      });
      said[key] = `${who}: ${text}`;
      risk[key] += `\n${said[key]}`;
      riskHistory += `\n${said[key]}`;
    }
  }

  const decision = await say({
    name: "Portfolio Manager",
    step: "decision",
    client: clients.deep,
    brief: P.PORTFOLIO_MANAGER({
      instrument,
      portfolio,
      plan,
      trader,
      lessons: start.past_context
        ? `- Lessons from prior decisions and outcomes:\n${start.past_context}\n`
        : "",
      history: riskHistory,
    }),
  });

  return {
    company_of_interest: ticker,
    trade_date: date,
    market_report: reports.market ?? "",
    sentiment_report: reports.social ?? "",
    news_report: reports.news ?? "",
    fundamentals_report: reports.fundamentals ?? "",
    investment_debate_state: {
      history,
      bull_history: bull,
      bear_history: bear,
      current_response: plan,
      judge_decision: plan,
    },
    investment_plan: plan,
    trader_investment_plan: trader,
    risk_debate_state: {
      history: riskHistory,
      aggressive_history: risk.aggressive,
      conservative_history: risk.conservative,
      neutral_history: risk.neutral,
      judge_decision: decision,
    },
    final_trade_decision: decision,
    rating: parseRating(decision),
  };
}
