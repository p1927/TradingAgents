/**
 * The contract between a host application (Trade) and the debate: one JSON object per line.
 * The host starts it, serves its data tools and its model-request pace, and reads the result.
 * The host keeps every data read; the debate only asks.
 */
import { z } from "zod";

export const ANALYSTS = ["market", "social", "news", "fundamentals"] as const;
export type AnalystKey = (typeof ANALYSTS)[number];

const tool = z.object({
  name: z.string().min(1),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
});

export const startSchema = z.object({
  type: z.literal("start"),
  ticker: z.string().min(1),
  trade_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  asset_type: z.string().default("stock"),
  model: z.object({
    base_url: z.url(),
    deep: z.string().min(1),
    quick: z.string().min(1),
    /** The environment variable the key is read from: a key never travels in the request. */
    key_env: z.string().min(1),
    /** The host's output cap per request; absent means the model's own limit (reasoning counts against it). */
    max_tokens: z.number().int().positive().optional(),
  }),
  instrument_context: z.string().min(1),
  portfolio_context: z.string().default(""),
  past_context: z.string().default(""),
  language_instruction: z.string().default(""),
  rounds: z.object({
    debate: z.number().int().positive(),
    risk: z.number().int().positive(),
    tools: z.number().int().positive(),
  }),
  analysts: z
    .array(
      z.object({
        key: z.enum(ANALYSTS),
        tools: z.array(tool).default([]),
        /** The host's extra guidance for this analyst's tools. */
        guidance: z.string().default(""),
      }),
    )
    .min(1),
  /** The data the sentiment analyst reads, fetched by the host. */
  sentiment: z
    .object({
      start_date: z.string(),
      news: z.string(),
      stocktwits: z.string(),
      reddit: z.string(),
      extra_data: z.string().default(""),
      extra_framing: z.string().default(""),
    })
    .optional(),
  stall_ms: z.number().int().positive().default(150_000),
  checkpoint: z.record(z.string(), z.string().min(1)).optional(),
});
export type Start = z.infer<typeof startSchema>;

export const replySchema = z.object({
  type: z.literal("reply"),
  id: z.string(),
  output: z.string().default(""),
  isError: z.boolean().default(false),
});
export type Reply = z.infer<typeof replySchema>;

export type FromDebate =
  | { type: "tool"; id: string; name: string; args: unknown }
  /** One model request is about to go out: the host replies when the account's pace allows it. */
  | { type: "slot"; id: string }
  | { type: "usage"; model: string; input_tokens: number; output_tokens: number }
  | { type: "stage"; name: string }
  | { type: "checkpoint_ready" }
  | { type: "checkpoint"; id: string; step: string; answer: string }
  | { type: "result"; state: DebateState }
  | { type: "error"; message: string };

export type DebateState = {
  company_of_interest: string;
  trade_date: string;
  market_report: string;
  sentiment_report: string;
  news_report: string;
  fundamentals_report: string;
  investment_debate_state: {
    history: string;
    bull_history: string;
    bear_history: string;
    /** The research manager's plan, the debate's last word. */
    current_response: string;
    judge_decision: string;
  };
  investment_plan: string;
  trader_investment_plan: string;
  risk_debate_state: {
    history: string;
    aggressive_history: string;
    conservative_history: string;
    neutral_history: string;
    judge_decision: string;
  };
  final_trade_decision: string;
  rating: string;
};
