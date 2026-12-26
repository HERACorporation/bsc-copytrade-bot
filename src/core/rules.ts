// Rejection reasons and the setting that softens each one (shown by /rejected and /scan).

/** "win rate 52% < 58%" and "win rate 49% < 58%" are one rule: the numbers are replaced so that the rules can be counted. */
export function ruleOf(reason: string): string {
  return reason.replace(/\$?-?\d[\d,.]*[kmb%]?/gi, '#').replace(/\s+/g, ' ').trim().slice(0, 90);
}

/**
 * The rules that can be softened with /set, written the way ruleOf() writes a reason (numbers replaced by #). A rule that guards
 * against bots, insiders and scams (red flags, scalper style, a contract address, GoPlus address flags, MEV, "too good to be true")
 * has no entry on purpose: it should not be softened.
 */
export const RULE_HINTS: [RegExp, string][] = [
  [/only "good pick" is accepted/, 'DT_REQUIRE_GOOD_PICK'],
  [/^win rate # < #$/, 'MIN_WIN_RATE_PCT'],
  [/^only # closed coins < #$/, 'DT_MIN_CLOSED'],
  [/^only # closed tokens < #$/, 'MIN_CLOSED_TOKENS'],
  [/^profit taken # < #$/, 'MIN_REALIZED_PNL_USD'],
  [/^realised PnL # < #$/, 'MIN_REALIZED_PNL_USD'],
  [/^# cautions: /, 'DT_MAX_CAUTIONS'],
  [/^score # < #$/, 'DT_MIN_SCORE'],
  [/^median hold # min/, 'MIN_MEDIAN_HOLD_MIN'],
  [/^ROI # < #$/, 'MIN_ROI_PCT'],
  [/^inactive for # days$/, 'MAX_INACTIVE_DAYS'],
  [/^one coin gave # of the profit$/, 'DT_MAX_BEST_COIN_SHARE_PCT'],
  [/^profit with unsold coins # is under #/, 'DT_MIN_ALLIN_RATIO'],
  [/coins went to zero/, 'DT_MAX_ZERO_COINS_PCT'],
  [/^profit per coin # > #/, 'DT_MAX_AVG_PROFIT_USD'],
  [/^only # transactions ever sent/, 'MIN_WALLET_TXS'],
  [/^holds only # BNB/, 'MIN_WALLET_BNB'],
  [/^wallet age #d < #d$/, 'MIN_WALLET_AGE_DAYS'],
  [/^# active days < #$/, 'MIN_ACTIVE_DAYS'],
  [/^best win streak # < #$/, 'MIN_WIN_STREAK'],
  [/^watchlist is full/, 'MAX_WATCHED_WALLETS'],
  [/tokens it bought are scam-grade/, 'WALLET_TOKEN_MIN_SAFE_PCT'],
  [/tokens it bought are clean/, 'WALLET_TOKEN_MIN_CLEAN_PCT'],
];

/** The setting that softens the rule behind a reason, if it may be softened at all. */
export const hintOf = (reason: string): string | undefined => RULE_HINTS.find(([pattern]) => pattern.test(ruleOf(reason)))?.[1];
