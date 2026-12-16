/* Pitwall 0.4.2 — live standings derivation from the bounded opponent snapshot.
 * Pure functions (no React), unit-testable. Source of truth: v3_normalized.opponents
 * (0.4.1 connector) + v3_normalized.position (own car). No table queries, no history.
 */
import type { V3Normalized, V3Opponent } from "./pitwallHelpers";

export interface StandingsRow extends V3Opponent {
  /** True for the player's own car row. */
  isPlayer: boolean;
}

export interface StandingsDerivation {
  /** Own car overall position (from own v3_normalized.position, fallback: player row). */
  overallPosition: number | null;
  /** Own car class position. */
  classPosition: number | null;
  /** Sorted standings (by overall position asc, player first when tied). Bound ≤ cap+1. */
  rows: StandingsRow[];
  /** Directly ahead: nearest active connected opponent in race order. null if none/unavailable. */
  ahead: V3Opponent | null;
  /** Directly behind: nearest active connected opponent behind. null if none/unavailable. */
  behind: V3Opponent | null;
  /** Closing rate (s/lap, + = opponent closing) for the ahead car. null when unreliable. */
  aheadTrend: number | null;
  /** Closing rate (s/lap, + = opponent closing) for the behind car. null when unreliable. */
  behindTrend: number | null;
  /** True when no opponent array present (clean empty state). */
  noData: boolean;
}

/** A row participates in ahead/behind if it is active + connected + not the player. */
const isActiveRow = (o: V3Opponent): boolean =>
  o.connected !== false && !o.isPlayer;

/** Sort key: overall position asc; missing position sorts last; player first only when tied. */
const positionKey = (o: V3Opponent): number =>
  typeof o.position === "number" ? o.position : Number.MAX_SAFE_INTEGER;

const playerRank = (o: V3Opponent): number => (o.isPlayer ? 0 : 1);

/** Sorteersleutel voor de klasse. Onbekend sorteert achteraan. */
const classKey = (o: V3Opponent): string =>
  String(o.carClassId ?? o.carClass ?? "zzz").toLowerCase();

/** Binnen de klasse op klassepositie; zonder klassepositie op algemene positie. */
const classPositionKey = (o: V3Opponent): number =>
  typeof o.classPosition === "number" ? o.classPosition : positionKey(o);

/** Never combine ranks from conflicting snapshots or multiple player rows. */
export function ownPosition(v3?: V3Normalized | null) {
  const direct = v3?.position;
  const players = Array.isArray(v3?.opponents) ? v3.opponents.filter(row => row.isPlayer) : [];
  const player = players.length === 1 && players[0].connected !== false ? players[0] : null;
  const conflict = (direct?.position != null && player?.position != null && direct.position !== player.position)
    || (direct?.classPosition != null && player?.classPosition != null && direct.classPosition !== player.classPosition);
  return {
    overallPosition: direct?.position ?? (conflict ? null : player?.position ?? null),
    classPosition: direct?.classPosition ?? (conflict ? null : player?.classPosition ?? null),
    gapToLeaderSeconds: direct?.gapToLeaderSeconds ?? null,
    conflict: conflict || (players.length > 0 && !player),
    player,
  };
}

export function extractPosition(v3?: V3Normalized | null) {
  const { overallPosition, classPosition, gapToLeaderSeconds } = ownPosition(v3);
  return overallPosition == null && classPosition == null && gapToLeaderSeconds == null
    ? null : { overallPosition, classPosition, gapToLeaderSeconds };
}

/** Derive standings from the current V3 snapshot. Bound ≤ opponent cap + player.
 *  Optional `trends`: opponent-id → closingRatePerLap (from bounded OpponentHistory). */
/**
 * Een ronde die sneller is dan de beste ronde van dezelfde auto kan niet geldig
 * zijn: een geldige snellere ronde zou zelf de beste zijn geworden. Dit is wat
 * er gebeurt als de auto naar de pit reset of wordt getowd — de sim levert dan
 * een korte "ronde" die geen rondetijd is.
 */
export function geldigeLaatsteRonde(
  last: number | null | undefined,
  best: number | null | undefined,
): number | null {
  if (last == null) return null;
  if (best == null) return last;
  return last < best - 0.05 ? null : last;
}

export function deriveStandings(
  v3?: V3Normalized | null,
  maxRows = 40,
  trends?: Record<string, number | null> | null,
): StandingsDerivation {
  const opponents = v3?.opponents ?? [];
  const noData = !Array.isArray(v3?.opponents) || opponents.length === 0;

  const { overallPosition: ownOverall, classPosition: ownClass, player, conflict } = ownPosition(v3);
  // Keep the direct rank, but never invent a replacement rank for a displaced car.
  const rows = opponents.map(row => {
    if (!player) return row;
    if (row === player) return { ...row, position: ownOverall, classPosition: ownClass };
    const displaced = ownOverall != null && ownOverall !== player.position && row.position === ownOverall;
    const displacedInClass = ownClass != null && ownClass !== player.classPosition &&
      row.classPosition === ownClass && classKey(row) === classKey(player);
    if (!displaced && !displacedInClass) return row;
    return { ...row, position: displaced ? null : row.position, classPosition: displacedInClass ? null : row.classPosition };
  })
    .sort((a, b) => {
      // Eerst per klasse, anders lopen GT3 en de andere klasses door elkaar.
      const cls = classKey(a).localeCompare(classKey(b));
      if (cls !== 0) return cls;
      const inClass = classPositionKey(a) - classPositionKey(b);
      if (inClass !== 0) return inClass;
      return playerRank(a) - playerRank(b);
    })
    .slice(0, maxRows + 1)
    .map((o) => {
      // Een ronde die sneller is dan de beste ronde van dezelfde auto kan niet
      // geldig zijn: een geldige snellere ronde zou de beste zijn geworden. Dat
      // gebeurt bij een reset naar de pit of een tow. De tijd blijft in het frame
      // staan, maar wordt hier niet als rondetijd gepresenteerd.
      const ongeldig =
        o.lastLapSeconds != null &&
        o.bestLapSeconds != null &&
        o.lastLapSeconds < o.bestLapSeconds - 0.05;
      return {
        ...o,
        isPlayer: !!o.isPlayer,
        gapToPlayerSeconds: conflict ? null : o.gapToPlayerSeconds,
        lastLapInvalid: ongeldig,
        lastLapSeconds: ongeldig ? null : o.lastLapSeconds,
      };
    });

  // Nearest active neighbours by overall rank, independent of the class sort.
  let ahead: V3Opponent | null = null;
  let behind: V3Opponent | null = null;
  if (!conflict && typeof ownOverall === "number") {
    const active = opponents.filter(isActiveRow);
    const withPos = active.filter((o) => typeof o.position === "number") as Array<V3Opponent & { position: number }>;
    const aheadCand = withPos.filter((o) => o.position < ownOverall).sort((a, b) => b.position - a.position);
    const behindCand = withPos.filter((o) => o.position > ownOverall).sort((a, b) => a.position - b.position);
    ahead = aheadCand[0] ?? null;
    behind = behindCand[0] ?? null;
  }

  return {
    overallPosition: ownOverall,
    classPosition: ownClass,
    rows,
    ahead,
    behind,
    aheadTrend: ahead ? (trends?.[ahead.id] ?? null) : null,
    behindTrend: behind ? (trends?.[behind.id] ?? null) : null,
    noData,
  };
}

/** Render a gap value: prefer gapToPlayer for ahead/behind, else null. */
export function renderGap(o: V3Opponent | null, useLeader = false, live = true): string {
  if (!live || !o || o.connected === false) return "—";
  const secs = useLeader ? o.gapToLeaderSeconds : o.gapToPlayerSeconds;
  if (secs == null || isNaN(secs) || !isFinite(secs)) return "—";
  return `${secs >= 0 ? "+" : ""}${secs.toFixed(1)}s`;
}

export function renderPosition(value: number | null | undefined): string {
  return typeof value === "number" && value > 0 ? String(value) : "—";
}