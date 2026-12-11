/**
 * The BTC-level delta (owner, 11 Dec 2026: "btc levels, time range, delta choose setting ... ui backend db build ... account
 * wise"): the delta a new sale takes is read from a table of BTC price levels by time sessions -- the lower BTC has fallen,
 * the further out the strike -- in place of the strategy's own. A blank cell keeps the strategy's own delta.
 *
 * Offered when switched on: the owner's own table of 11 Dec 2026 ("tpaste" in the 11 Dec delta-pick study), morning (the
 * desk's day up to 13:00, night entries included) and afternoon (13:00–17:30). Replayed 13 Oct – 10 Dec 2026 on every live
 * setting, the distance rule still first: net +₹8,043 (₹164,069 against ₹156,026), losses ₹904 fewer, worst day −₹4,715 →
 * −₹3,292, losing days 6 → 8 (their sum −₹14,413 → −₹9,589). The same table 0.01 lower ("tpaste1"): +₹1,960, losses ₹10,759
 * fewer. Lower only (`lowerOnly`): a cell above the strategy's own delta is not taken.
 *
 * The distance rule (distance-delta.ts), where it fires, is read after this one and wins, as in the replay. Kept per
 * account (`BTC_LEVEL_DELTA_KEY`); off until it is switched on. Open trades are not touched.
 */
export type BtcLevelSession = { from: string; to: string };
export type BtcLevel = { from: number; deltas: (number | null)[] };
export type BtcLevelDelta = { on: boolean; lowerOnly: boolean; sessions: BtcLevelSession[]; levels: BtcLevel[] };
export const BTC_LEVEL_DELTA_KEY = 'signal_btc_level_delta';

const MORNING: BtcLevelSession = { from: '17:30', to: '13:00' };
const AFTERNOON: BtcLevelSession = { from: '13:00', to: '17:30' };
/** The owner's table of 11 Dec 2026, offered when it is switched on: [BTC at or over, morning, afternoon]. */
const TABLE: [number, number, number][] = [
  [0, 0.07, 0.05], [45_000, 0.07, 0.05], [50_000, 0.09, 0.05], [55_000, 0.11, 0.06], [60_000, 0.13, 0.09], [65_000, 0.14, 0.11],
  [70_000, 0.14, 0.11], [75_000, 0.14, 0.13], [80_000, 0.14, 0.13], [85_000, 0.14, 0.13], [90_000, 0.14, 0.13], [95_000, 0.14, 0.13],
];
export const BTC_LEVEL_DELTA_DEFAULT: BtcLevelDelta = {
  on: false, lowerOnly: false, sessions: [MORNING, AFTERNOON],
  levels: TABLE.map(([from, am, pm]) => ({ from, deltas: [am, pm] })),
};
export const BTC_LEVEL_MAX_SESSIONS = 4;
export const BTC_LEVEL_MAX_LEVELS = 20;

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const mins = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
const num = (n: unknown, lo: number, hi: number): n is number => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;

/** What is wrong with a setting, in words; empty when it can be kept. */
export function btcLevelDeltaProblems(x: unknown): string[] {
  if (!x || typeof x !== 'object') return ['Give the switch, the sessions and the BTC levels.'];
  const v = x as Partial<BtcLevelDelta>;
  const bad: string[] = [];
  if (typeof v.on !== 'boolean') bad.push('The switch is on or off.');
  if (typeof v.lowerOnly !== 'boolean') bad.push('Lower only is on or off.');
  if (!Array.isArray(v.sessions) || v.sessions.length < 1 || v.sessions.length > BTC_LEVEL_MAX_SESSIONS) {
    bad.push(`Give 1 to ${BTC_LEVEL_MAX_SESSIONS} time sessions.`);
    return bad;
  }
  v.sessions.forEach((s, i) => {
    const n = `Session ${i + 1}`;
    if (!s || typeof s !== 'object' || typeof s.from !== 'string' || typeof s.to !== 'string' || !HM.test(s.from) || !HM.test(s.to)) bad.push(`${n} is a start and an end, HH:MM.`);
    else if (s.from === s.to) bad.push(`${n} starts and ends at different times.`);
  });
  if (!Array.isArray(v.levels) || v.levels.length < 1 || v.levels.length > BTC_LEVEL_MAX_LEVELS) {
    bad.push(`Give 1 to ${BTC_LEVEL_MAX_LEVELS} BTC levels.`);
    return [...new Set(bad)];
  }
  let prev: number | null = null;
  v.levels.forEach((l, i) => {
    const n = `Level ${i + 1}`;
    if (!l || typeof l !== 'object' || !num(l.from, 0, 1_000_000)) { bad.push(`${n} starts at a BTC price, 0 to 1,000,000.`); return; }
    if (prev !== null && !(l.from > prev)) bad.push(`${n} starts above the level before it.`);
    prev = l.from;
    if (!Array.isArray(l.deltas) || l.deltas.length !== v.sessions!.length) { bad.push(`${n} has one delta for each session.`); return; }
    l.deltas.forEach((d, j) => {
      if (d !== null && !num(d, 0.02, 0.5)) bad.push(`${n}, session ${j + 1}: a delta is 0.02 to 0.5, or blank for the strategy's own.`);
    });
  });
  return [...new Set(bad)];
}
/** Only the setting's own fields, as kept. */
export const keptBtcLevelDelta = (v: BtcLevelDelta): BtcLevelDelta => ({
  on: v.on, lowerOnly: v.lowerOnly,
  sessions: v.sessions.map((s) => ({ from: s.from, to: s.to })),
  levels: v.levels.map((l) => ({ from: l.from, deltas: l.deltas.map((d) => (d === null ? null : d)) })),
});
/** A kept setting, read: anything that will not read is off, with the owner's table. */
export function parseBtcLevelDelta(raw: string | null | undefined): BtcLevelDelta {
  if (!raw) return BTC_LEVEL_DELTA_DEFAULT;
  try {
    const v = JSON.parse(raw) as BtcLevelDelta;
    return btcLevelDeltaProblems(v).length ? BTC_LEVEL_DELTA_DEFAULT : keptBtcLevelDelta(v);
  } catch {
    return BTC_LEVEL_DELTA_DEFAULT;
  }
}

/** Whether a session covers an IST minute of the day; one that ends at or before it starts runs over midnight. */
export const sessionCovers = (s: BtcLevelSession, istMin: number): boolean => {
  const a = mins(s.from), b = mins(s.to);
  return a < b ? istMin >= a && istMin < b : istMin >= a || istMin < b;
};
/** The first session covering the minute, or null. */
export const btcSessionAt = (s: BtcLevelDelta, istMin: number): number | null => {
  const i = s.sessions.findIndex((x) => sessionCovers(x, istMin));
  return i < 0 ? null : i;
};
/** The level BTC is in: the highest whose start it is at or over, or null under the first. */
export const btcLevelAt = (s: BtcLevelDelta, btc: number): number | null => {
  let k: number | null = null;
  s.levels.forEach((l, i) => { if (btc >= l.from) k = i; });
  return k;
};
const money = (n: number) => Math.round(n).toLocaleString('en-IN');
export const levelSpan = (s: BtcLevelDelta, i: number): string => {
  const here = s.levels[i]!, next = s.levels[i + 1];
  return next ? `${money(here.from)}–${money(next.from)}` : `${money(here.from)}+`;
};
export const sessionSpan = (x: BtcLevelSession): string => `${x.from}–${x.to}`;

/**
 * The delta a sale takes now, and why in words; `delta` null: the strategy's own (off, no BTC price, no session, a blank
 * cell, BTC under the first level, or lower only and the table's above the strategy's own).
 */
export function btcLevelPick(s: BtcLevelDelta, btc: number | null, istMin: number, own: number | null):
  { delta: number | null; session: number | null; level: number | null; why: string } {
  if (!s.on) return { delta: null, session: null, level: null, why: 'off' };
  if (btc === null || !(btc > 0)) return { delta: null, session: null, level: null, why: 'no BTC price' };
  const session = btcSessionAt(s, istMin);
  const level = btcLevelAt(s, btc);
  if (session === null) return { delta: null, session, level, why: 'no session now: the strategy\'s own' };
  if (level === null) return { delta: null, session, level, why: `BTC ${money(btc)} under the first level: the strategy's own` };
  const where = `BTC ${money(btc)} in ${levelSpan(s, level)}, ${sessionSpan(s.sessions[session]!)}`;
  const cell = s.levels[level]!.deltas[session] ?? null;
  if (cell === null) return { delta: null, session, level, why: `${where}: blank, the strategy's own` };
  if (s.lowerOnly && own !== null && cell >= own - 1e-9) return { delta: null, session, level, why: `${where}: ${cell} not under the strategy's own ${own} (lower only)` };
  return { delta: cell, session, level, why: `${where} → delta ${cell}` };
}
