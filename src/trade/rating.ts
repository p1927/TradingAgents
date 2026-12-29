/**
 * The 5-tier rating, read from a decision's own "Rating:" label (the 0.7.x Python parser, ported).
 * A decision without one readable rating is REVIEW: never a tradeable position, never a guessed Hold.
 */
export const RATINGS = ["Buy", "Overweight", "Hold", "Underweight", "Sell"] as const;
export const REVIEW = "REVIEW";

const DASH = "[:\\-\\u2010-\\u2015]";
const LABEL = new RegExp(`(?<![a-z])rating\\b[^:\\-\\u2010-\\u2015]*${DASH}[\\s*]*(\\w+)`, "gi");
// The decision's own rating line; "Consensus rating: Buy" is someone else's.
const LINE = new RegExp(
  `^\\s*(?<item>(?:[-+*\\u2022]|\\d+[.)])\\s+)?[\\s*_#]*(?:(?:final|our|overall|my|recommended|updated|revised|new|current)\\s+)*rating[^\\w:\\-\\u2010-\\u2015]*${DASH}[\\s*]*(?<value>\\w+)`,
  "i",
);
const SCALE = /rating\s*(scale|options|legend)/i;

const asRating = (word: string): string | undefined =>
  RATINGS.find((rating) => rating.toLowerCase() === word.toLowerCase());

export function parseRating(text: string): string {
  const lines = text
    .normalize("NFKC")
    .split("\n")
    .filter((line) => line.trim() && !SCALE.test(line));
  const first = lines.find((line) => !line.trimStart().startsWith("#") || LINE.test(line)) ?? "";
  const match = LINE.exec(first);
  const opening = match ? asRating(match.groups?.value ?? "") : undefined;
  if (opening && !match?.groups?.item) return opening;

  const own: string[] = opening ? [opening] : [];
  const labels: string[] = [];
  for (const line of lines) {
    const found = LINE.exec(line);
    const value = found && !found.groups?.item ? asRating(found.groups?.value ?? "") : undefined;
    if (value) own.push(value);
    for (const label of line.matchAll(LABEL)) {
      const rating = asRating(label[1] ?? "");
      if (rating) labels.push(rating);
    }
  }
  const found = own.length ? own : labels;
  const agreed = new Set(found).size === 1 ? found[0] : undefined;
  return agreed ?? REVIEW;
}
