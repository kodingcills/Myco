/**
 * The subscription-quota wording the classifier tests share. It imports nothing, so a test of the
 * classifier alone does not reach the pilot runner through the shared test helpers (#890 round
 * 2, B2: the draft CI plan's related-test cap for the runner). The shared helpers re-export all
 * of it; the values are unchanged.
 */

/** Subscription-quota wording (lead ruling, PR #598 round 2, D3): each one stops the run. */
export const USAGE_LIMIT_PHRASES = [
  "Claude AI usage limit reached|1700000000",
  "Claude usage limit reached. Your limit will reset at 3pm (America/New_York).",
  "5-hour limit reached ∙ resets 3pm",
  "5 hour limit reached",
  "Weekly limit reached ∙ resets Mon",
  "weekly limit reached",
  "Opus limit reached ∙ resets 11pm",
  "Sonnet limit reached · resets 3pm",
  "Your limit will reset at 5pm",
  "Limit resets at 9am",
  "daily limit exceeded",
  "usage_limit_reached",
  // #607 round 2, B1: none of these matched before the phrase was added.
  "You've hit your limit",
  `You${String.fromCharCode(0x2019)}ve hit your limit`,
  "YOU'VE HIT YOUR LIMIT",
  "You have reached your limit",
] as const;

/** ZWSP (U+200B). */
export const ZWSP = String.fromCharCode(0x200b);

/** NBSP (U+00A0). */
export const NBSP = String.fromCharCode(0x00a0);

/** `phrase` with every ASCII space replaced by `space`. */
export const spaced = (phrase: string, space: string) => phrase.replaceAll(" ", space);
