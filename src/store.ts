import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { KungFu } from './kungfu.js';
import {
  type Action,
  type Color,
  type FlightView,
  normalizeFog,
  normalizeStackPlacement,
  type Settings,
  type SpreadView,
  type State,
} from './rules.js';

export type Input = Record<string, unknown>;
export type Preset = { name: string; settings: Settings };
export type GameVisibility = 'full' | 'review' | 'private';
export type Setup = { settings: Settings; color: Color | 'random'; visibility: GameVisibility; local: boolean };
export type Account = { id: string; name: string; prefs: Input; presets: Preset[]; setup?: Setup };
export type Transfer = { owner: string; starter: string; claimant?: string; expires: number };
export type History = {
  action?: Action;
  spread?: SpreadView;
  state: State;
  actor?: Color;
  label?: string;
  at?: number;
  flights?: FlightView[];
  clocks?: Record<Color, number>;
  // Server-private; only the final entry of an undoable turn or Simultak round carries this snapshot.
  undo?: { token: string; clocks?: Record<Color, number> };
};
export type Game = {
  id: string;
  seats: Partial<Record<Color, string>>;
  settings: Settings;
  status: 'open' | 'live' | 'finished';
  created: number;
  local: boolean;
  visibility: GameVisibility;
  invite?: string;
  pieAt?: number;
  state: State;
  history: History[];
  clocks?: Record<Color, number>;
  clockAt?: number;
  undoRequest?: { by: Color; id: string };
  choices?: Partial<Record<Color, Action>>;
  bans?: Record<Color, Action[]>;
  runtime?: KungFu;
};
export type GameSummaryRow = {
  id: string;
  seats: Partial<Record<Color, string>>;
  players: Partial<Record<Color, string>>;
  settings: Settings;
  status: Game['status'];
  result?: State['result'];
  created: number;
  local: boolean;
  visibility: GameVisibility;
  invite?: string;
};
export type GameUpdate = {
  game: Game;
  prevHistoryLen: number;
  prevStartAt: number | undefined;
  prevStartClocks?: Record<Color, number>;
};
type StoredSetup = Omit<Setup, 'visibility'> & { visibility?: GameVisibility; spectators?: boolean };
type LegacyGame = Omit<Game, 'visibility'> & { spectators?: boolean };
type LegacyData = {
  accounts: Record<string, Omit<Account, 'setup'> & { setup?: StoredSetup }>;
  sessions: Record<string, string>;
  transfers: Record<string, Transfer>;
  games: Record<string, LegacyGame>;
};

type AccountRow = { id: string; name: string; data: string };
type TransferRow = { code: string; owner: string; starter: string; claimant: string | null; expires: number };
type GameRow = {
  id: string;
  status: Game['status'];
  created: number;
  local: number;
  visibility: GameVisibility;
  invite: string | null;
  seat_w: string | null;
  seat_b: string | null;
  pie_at: number | null;
  result: string | null;
  settings: string;
  state: string;
  clocks: string | null;
  clock_at: number | null;
  choices: string | null;
  bans: string | null;
  runtime: string | null;
  undo_request: string | null;
};
type SummarySqlRow = {
  id: string;
  status: Game['status'];
  created: number;
  local: number;
  visibility: GameVisibility;
  invite: string | null;
  seat_w: string | null;
  seat_b: string | null;
  player_w: string | null;
  player_b: string | null;
  settings: string;
  result: string | null;
};

const finishedCacheLimit = 16;

// History entries share almost all of each full position snapshot. Store a
// compressed JSON patch against the previous entry, and a full snapshot every
// HISTORY_KEYFRAME entries so a single archived position can be forked without
// replaying the whole game. Legacy rows remain plain JSON text and are compacted
// once in place by Store's migration.
const HISTORY_KEYFRAME = 64;
const HISTORY_FULL = 1;
const HISTORY_DELTA = 2;
// The dictionary bytes are part of the on-disk format: older compact rows can
// only be inflated with the exact same dictionary. If this list must change,
// introduce a new entry marker/version and keep the old dictionary for reads.
const historyFields = [
  'state',
  'board',
  'reserves',
  'ply',
  'turn',
  'duck',
  'duckBy',
  'result',
  'last',
  'swap',
  'action',
  'spread',
  'flights',
  'actor',
  'label',
  'at',
  'undo',
  'from',
  'to',
  'depart',
  'arrive',
  'pieces',
  'color',
  'kind',
  'count',
  'drops',
  'carry',
  'id',
  'type',
  'place',
  'pass',
  'pie',
  'x',
  'y',
  'stones',
  'caps',
  'winner',
  'reason',
  'W',
  'B',
  'F',
  'S',
  'C',
];
const HISTORY_DICTIONARY = Buffer.from(
  historyFields.flatMap(a => historyFields.map(b => `${a}/${b}/`)).join('') +
    Array.from({ length: 81 }, (_, i) => `${i % 9},${Math.floor(i / 9)}`).join('/'),
  'utf8',
);
type StoredHistoryEntry = string | Uint8Array;
type HistoryPatch = [string] | [string, unknown];

const escapePath = (path: readonly (string | number)[]): string =>
  path.map(segment => String(segment).replace(/~/g, '~0').replace(/\//g, '~1')).join('/');
const unescapePath = (path: string): string[] =>
  path.split('/').map(segment => segment.replace(/~1/g, '/').replace(/~0/g, '~'));

function diffHistory(prev: unknown, next: unknown, path: (string | number)[], ops: HistoryPatch[]): void {
  if (prev === next) return;
  if (
    prev !== null &&
    next !== null &&
    typeof prev === 'object' &&
    typeof next === 'object' &&
    !Array.isArray(prev) &&
    !Array.isArray(next)
  ) {
    const before = prev as Record<string, unknown>;
    const after = next as Record<string, unknown>;
    for (const key of Object.keys(after)) {
      if (Object.hasOwn(before, key)) diffHistory(before[key], after[key], [...path, key], ops);
      else ops.push([escapePath([...path, key]), after[key]]);
    }
    for (const key of Object.keys(before)) if (!(key in after)) ops.push([escapePath([...path, key])]);
    return;
  }
  if (Array.isArray(prev) && Array.isArray(next) && prev.length === next.length) {
    for (let i = 0; i < next.length; i++) diffHistory(prev[i], next[i], [...path, i], ops);
    return;
  }
  // A different scalar or array length replaces the value at this path.
  ops.push([escapePath(path), next]);
}

function applyHistoryPatch(prev: History, ops: readonly HistoryPatch[]): History {
  // JSON round-tripping matches what the previous entry looked like on disk and
  // keeps sibling entries from sharing mutable objects.
  const out = JSON.parse(JSON.stringify(prev)) as History;
  for (const op of ops) {
    const path = unescapePath(op[0]);
    let node = out as unknown as Record<string, unknown>;
    for (let i = 0; i < path.length - 1; i++) node = node[path[i]] as Record<string, unknown>;
    const last = path[path.length - 1];
    if (op.length === 1) delete node[last];
    else node[last] = op[1];
  }
  return out;
}

function encodeHistoryEntry(entry: History, prev: History | undefined, index: number): Uint8Array {
  const full = !prev || index % HISTORY_KEYFRAME === 0;
  let json: string;
  if (full) json = JSON.stringify(entry);
  else {
    // Match what the old full-JSON rows stored: optional properties that are
    // explicitly undefined were omitted, so diff against their JSON shape.
    const before = JSON.parse(JSON.stringify(prev)) as History;
    const after = JSON.parse(JSON.stringify(entry)) as History;
    const ops: HistoryPatch[] = [];
    diffHistory(before, after, [], ops);
    json = JSON.stringify(ops);
  }
  const body = deflateRawSync(Buffer.from(json, 'utf8'), { level: 9, dictionary: HISTORY_DICTIONARY });
  const stored = new Uint8Array(body.length + 1);
  stored[0] = full ? HISTORY_FULL : HISTORY_DELTA;
  stored.set(body, 1);
  return stored;
}

function decodeHistoryEntry(stored: StoredHistoryEntry, prev?: History): History {
  if (typeof stored === 'string') return JSON.parse(stored) as History;
  if (stored.length < 1) throw new Error('Corrupt history entry');
  const json = inflateRawSync(stored.subarray(1), { dictionary: HISTORY_DICTIONARY }).toString('utf8');
  if (stored[0] === HISTORY_FULL) return JSON.parse(json) as History;
  if (stored[0] !== HISTORY_DELTA) throw new Error('Unknown history entry format');
  if (!prev) throw new Error('History delta has no base entry');
  return applyHistoryPatch(prev, JSON.parse(json) as HistoryPatch[]);
}

function decodeHistoryRows(rows: readonly { entry: StoredHistoryEntry }[]): History[] {
  const history: History[] = [];
  let prev: History | undefined;
  for (const row of rows) {
    prev = decodeHistoryEntry(row.entry, prev);
    history.push(prev);
  }
  return history;
}

export const normalizeName = (name: string) => name.normalize('NFKC').toLowerCase();

export function resolveDbPath(dataFile: string): { dbFile: string; legacyJson?: string } {
  if (dataFile.endsWith('.sqlite') || dataFile.endsWith('.db')) return { dbFile: dataFile };
  if (dataFile.endsWith('.json')) return { dbFile: `${dataFile.slice(0, -5)}.sqlite`, legacyJson: dataFile };
  return { dbFile: `${dataFile}.sqlite`, legacyJson: dataFile };
}

export const legacyVisibility = (spectators: boolean | undefined): GameVisibility =>
  spectators === false ? 'review' : 'full';

function restoreSetup({ settings, color, local, visibility, spectators }: StoredSetup): Setup {
  return { settings, color, local, visibility: local ? 'private' : (visibility ?? legacyVisibility(spectators)) };
}

function parseAccount(row: AccountRow): Account {
  const extra = JSON.parse(row.data) as { prefs?: Input; presets?: Preset[]; setup?: StoredSetup };
  return {
    id: row.id,
    name: row.name,
    prefs: extra.prefs ?? {},
    presets: extra.presets ?? [],
    ...(extra.setup !== undefined ? { setup: restoreSetup(extra.setup) } : {}),
  };
}

function serializeAccountData(account: Account): string {
  return JSON.stringify({
    prefs: account.prefs,
    presets: account.presets,
    ...(account.setup !== undefined ? { setup: account.setup } : {}),
  });
}

function parseGameSettings(json: string): Settings {
  const settings = JSON.parse(json) as Settings;
  for (const side of Object.values(settings.sides)) {
    side.placeOnOwnStacks = normalizeStackPlacement(side.placeOnOwnStacks);
    side.fog = normalizeFog(side.fog);
  }
  return settings;
}

function hydrateGame(row: GameRow, history: History[]): Game {
  const seats: Partial<Record<Color, string>> = {};
  if (row.seat_w) seats.W = row.seat_w;
  if (row.seat_b) seats.B = row.seat_b;
  return {
    id: row.id,
    seats,
    settings: parseGameSettings(row.settings),
    status: row.status,
    created: row.created,
    local: row.local !== 0,
    visibility: row.local ? 'private' : row.visibility,
    ...(row.invite !== null ? { invite: row.invite } : {}),
    ...(row.pie_at !== null ? { pieAt: row.pie_at } : {}),
    state: JSON.parse(row.state) as State,
    history,
    ...(row.clocks !== null ? { clocks: JSON.parse(row.clocks) as Record<Color, number> } : {}),
    ...(row.clock_at !== null ? { clockAt: row.clock_at } : {}),
    ...(row.choices !== null ? { choices: JSON.parse(row.choices) as Partial<Record<Color, Action>> } : {}),
    ...(row.bans !== null ? { bans: JSON.parse(row.bans) as Record<Color, Action[]> } : {}),
    ...(row.runtime !== null ? { runtime: JSON.parse(row.runtime) as KungFu } : {}),
    ...(row.undo_request !== null ? { undoRequest: JSON.parse(row.undo_request) as Game['undoRequest'] } : {}),
  };
}

function hydrateSummary(row: SummarySqlRow): GameSummaryRow {
  const seats: Partial<Record<Color, string>> = {};
  const players: Partial<Record<Color, string>> = {};
  if (row.seat_w) {
    seats.W = row.seat_w;
    if (row.player_w !== null) players.W = row.player_w;
  }
  if (row.seat_b) {
    seats.B = row.seat_b;
    if (row.player_b !== null) players.B = row.player_b;
  }
  return {
    id: row.id,
    seats,
    players,
    settings: parseGameSettings(row.settings),
    status: row.status,
    result: row.result !== null ? (JSON.parse(row.result) as State['result']) : undefined,
    created: row.created,
    local: row.local !== 0,
    visibility: row.local ? 'private' : row.visibility,
    ...(row.invite !== null ? { invite: row.invite } : {}),
  };
}

export class Store {
  private readonly db: DatabaseSync;
  private readonly finishedCache = new Map<string, Game>();
  private closed = false;

  private readonly stmtAccountBySession: StatementSync;
  private readonly stmtAccountName: StatementSync;
  private readonly stmtAccountByNameKey: StatementSync;
  private readonly stmtAccountByNameKeyExcluding: StatementSync;
  private readonly stmtInsertAccount: StatementSync;
  private readonly stmtUpdateAccount: StatementSync;
  private readonly stmtUpsertSession: StatementSync;

  private readonly stmtActiveTransfer: StatementSync;
  private readonly stmtPruneTransfers: StatementSync;
  private readonly stmtDeleteStarterTransfers: StatementSync;
  private readonly stmtGetTransfer: StatementSync;
  private readonly stmtHasTransfer: StatementSync;
  private readonly stmtInsertTransfer: StatementSync;
  private readonly stmtClaimTransfer: StatementSync;
  private readonly stmtDeleteTransfer: StatementSync;

  private readonly stmtLoadLiveGames: StatementSync;
  private readonly stmtGetGame: StatementSync;
  private readonly stmtGetHistory: StatementSync;
  private readonly stmtGetHistoryRange: StatementSync;
  private readonly stmtGetHistoryCount: StatementSync;
  private readonly stmtGetHistoryEntry: StatementSync;
  private readonly stmtInsertGame: StatementSync;
  private readonly stmtUpdateGame: StatementSync;
  private readonly stmtInsertHistory: StatementSync;
  private readonly stmtUpdateHistoryEntry: StatementSync;
  private readonly stmtTruncateHistory: StatementSync;
  private readonly stmtDeleteGame: StatementSync;

  private readonly stmtListOpen: StatementSync;
  private readonly stmtListLive: StatementSync;
  private readonly stmtListFinishedAll: StatementSync;
  private readonly stmtCountFinishedPublic: StatementSync;
  private readonly stmtListFinishedPublicPage: StatementSync;
  private readonly stmtCountFinishedPublicQuery: StatementSync;
  private readonly stmtListFinishedPublicQueryPage: StatementSync;
  private readonly stmtCountFinishedMine: StatementSync;
  private readonly stmtListFinishedMinePage: StatementSync;
  private readonly stmtCountFinishedMineQuery: StatementSync;
  private readonly stmtListFinishedMineQueryPage: StatementSync;

  constructor(dataFile: string) {
    const { dbFile, legacyJson } = resolveDbPath(dataFile);
    mkdirSync(dirname(dbFile), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dbFile);
    try {
      chmodSync(dbFile, 0o600);
    } catch {
      /* Best effort on platforms without POSIX modes. */
    }
    try {
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA temp_store = MEMORY;
        PRAGMA busy_timeout = 5000;

        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS accounts (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          name_key TEXT NOT NULL,
          data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_accounts_name_key ON accounts(name_key);

        CREATE TABLE IF NOT EXISTS sessions (
          token TEXT PRIMARY KEY,
          account_id TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS transfers (
          code TEXT PRIMARY KEY,
          owner TEXT NOT NULL,
          starter TEXT NOT NULL,
          claimant TEXT,
          expires INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_transfers_starter ON transfers(starter);
        CREATE INDEX IF NOT EXISTS idx_transfers_expires ON transfers(expires);

        CREATE TABLE IF NOT EXISTS games (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          created INTEGER NOT NULL,
          local INTEGER NOT NULL,
          visibility TEXT NOT NULL DEFAULT 'full' CHECK (visibility IN ('full', 'review', 'private')),
          invite TEXT,
          seat_w TEXT,
          seat_b TEXT,
          pie_at INTEGER,
          result TEXT,
          settings TEXT NOT NULL,
          state TEXT NOT NULL,
          clocks TEXT,
          clock_at INTEGER,
          choices TEXT,
          bans TEXT,
          runtime TEXT,
          undo_request TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_games_status_created ON games(status, created DESC);
        CREATE INDEX IF NOT EXISTS idx_games_seat_w ON games(seat_w, status, created DESC) WHERE seat_w IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_games_seat_b ON games(seat_b, status, created DESC) WHERE seat_b IS NOT NULL;

        CREATE TABLE IF NOT EXISTS game_history (
          game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          entry TEXT NOT NULL,
          PRIMARY KEY (game_id, seq)
        );
      `);

      // CREATE TABLE IF NOT EXISTS leaves existing SQLite stores at their old schema.
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('games') WHERE name = 'undo_request'").get()) {
        this.db.exec('ALTER TABLE games ADD COLUMN undo_request TEXT');
      }
      if (this.db.prepare("SELECT 1 FROM pragma_table_info('games') WHERE name = 'spectators'").get()) {
        this.transaction(() =>
          this.db.exec(`
          ALTER TABLE games ADD COLUMN visibility TEXT NOT NULL DEFAULT 'full' CHECK (visibility IN ('full', 'review', 'private'));
          UPDATE games SET visibility = CASE WHEN local != 0 THEN 'private' ELSE 'review' END
            WHERE local != 0 OR spectators = 0;
          ALTER TABLE games DROP COLUMN spectators;
        `),
        );
      }

      this.stmtAccountBySession = this.db.prepare(
        'SELECT a.id, a.name, a.data FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token = ?',
      );
      this.stmtAccountName = this.db.prepare('SELECT name FROM accounts WHERE id = ?');
      this.stmtAccountByNameKey = this.db.prepare('SELECT id FROM accounts WHERE name_key = ? LIMIT 1');
      this.stmtAccountByNameKeyExcluding = this.db.prepare(
        'SELECT id FROM accounts WHERE name_key = ? AND id != ? LIMIT 1',
      );
      this.stmtInsertAccount = this.db.prepare('INSERT INTO accounts (id, name, name_key, data) VALUES (?, ?, ?, ?)');
      this.stmtUpdateAccount = this.db.prepare('UPDATE accounts SET name = ?, name_key = ?, data = ? WHERE id = ?');
      this.stmtUpsertSession = this.db.prepare('INSERT OR REPLACE INTO sessions (token, account_id) VALUES (?, ?)');

      this.stmtActiveTransfer = this.db.prepare(
        'SELECT code, claimant FROM transfers WHERE starter = ? AND expires > ? LIMIT 1',
      );
      this.stmtPruneTransfers = this.db.prepare('DELETE FROM transfers WHERE expires <= ?');
      this.stmtDeleteStarterTransfers = this.db.prepare('DELETE FROM transfers WHERE starter = ?');
      this.stmtGetTransfer = this.db.prepare(
        'SELECT code, owner, starter, claimant, expires FROM transfers WHERE code = ?',
      );
      this.stmtHasTransfer = this.db.prepare('SELECT 1 AS found FROM transfers WHERE code = ?');
      this.stmtInsertTransfer = this.db.prepare(
        'INSERT INTO transfers (code, owner, starter, claimant, expires) VALUES (?, ?, ?, ?, ?)',
      );
      this.stmtClaimTransfer = this.db.prepare('UPDATE transfers SET claimant = ? WHERE code = ?');
      this.stmtDeleteTransfer = this.db.prepare('DELETE FROM transfers WHERE code = ?');

      this.stmtLoadLiveGames = this.db.prepare("SELECT * FROM games WHERE status = 'live'");
      this.stmtGetGame = this.db.prepare('SELECT * FROM games WHERE id = ?');
      this.stmtGetHistory = this.db.prepare('SELECT entry FROM game_history WHERE game_id = ? ORDER BY seq ASC');
      this.stmtGetHistoryRange = this.db.prepare(
        'SELECT entry FROM game_history WHERE game_id = ? AND seq >= ? AND seq <= ? ORDER BY seq ASC',
      );
      this.stmtGetHistoryCount = this.db.prepare('SELECT COUNT(*) AS count FROM game_history WHERE game_id = ?');
      this.stmtGetHistoryEntry = this.db.prepare('SELECT entry FROM game_history WHERE game_id = ? AND seq = ?');
      this.stmtInsertGame = this.db.prepare(`
        INSERT INTO games (
          id, status, created, local, visibility, invite, seat_w, seat_b, pie_at,
          result, settings, state, clocks, clock_at, choices, bans, runtime, undo_request
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      this.stmtUpdateGame = this.db.prepare(`
        UPDATE games SET
          status = ?, seat_w = ?, seat_b = ?, pie_at = ?, result = ?,
          state = ?, clocks = ?, clock_at = ?, choices = ?, bans = ?, runtime = ?, undo_request = ?
        WHERE id = ?
      `);
      this.stmtInsertHistory = this.db.prepare('INSERT INTO game_history (game_id, seq, entry) VALUES (?, ?, ?)');
      this.stmtUpdateHistoryEntry = this.db.prepare('UPDATE game_history SET entry = ? WHERE game_id = ? AND seq = ?');
      this.stmtTruncateHistory = this.db.prepare('DELETE FROM game_history WHERE game_id = ? AND seq >= ?');
      this.stmtDeleteGame = this.db.prepare('DELETE FROM games WHERE id = ?');

      const summaryCols = `
        SELECT g.id, g.status, g.created, g.local, g.visibility, g.invite,
               g.seat_w, g.seat_b, aw.name AS player_w, ab.name AS player_b,
               g.settings, g.result
      `;
      const summaryFrom = `
        FROM games g
        LEFT JOIN accounts aw ON aw.id = g.seat_w
        LEFT JOIN accounts ab ON ab.id = g.seat_b
      `;
      this.stmtListOpen = this.db.prepare(`
        ${summaryCols} ${summaryFrom}
        WHERE g.status = 'open'
          AND ((g.local = 0 AND g.invite IS NULL) OR g.seat_w = ? OR g.seat_b = ? OR g.invite = ?)
        ORDER BY g.created DESC, g.rowid ASC
      `);
      this.stmtListLive = this.db.prepare(`
        ${summaryCols} ${summaryFrom}
        WHERE g.status = 'live'
          AND ((g.local = 0 AND g.visibility = 'full') OR g.seat_w = ? OR g.seat_b = ?)
        ORDER BY g.created DESC, g.rowid ASC
      `);

      const finishedPublicFrom = `
        ${summaryFrom}
        WHERE g.status = 'finished'
          AND ((g.local = 0 AND g.visibility IN ('full', 'review')) OR g.seat_w = ? OR g.seat_b = ?)
      `;
      const finishedMineFrom = `
        ${summaryFrom}
        WHERE g.id IN (
          SELECT id FROM games WHERE seat_w = ? AND status = 'finished'
          UNION
          SELECT id FROM games WHERE seat_b = ? AND status = 'finished'
        )
      `;
      const queryFilter = " AND (INSTR(COALESCE(aw.name_key, ''), ?) > 0 OR INSTR(COALESCE(ab.name_key, ''), ?) > 0)";
      this.stmtListFinishedAll = this.db.prepare(
        `${summaryCols} ${finishedPublicFrom} ORDER BY g.created DESC, g.rowid ASC`,
      );
      this.stmtCountFinishedPublic = this.db.prepare(`SELECT COUNT(*) AS count ${finishedPublicFrom}`);
      this.stmtListFinishedPublicPage = this.db.prepare(
        `${summaryCols} ${finishedPublicFrom} ORDER BY g.created DESC, g.rowid ASC LIMIT ? OFFSET ?`,
      );
      this.stmtCountFinishedPublicQuery = this.db.prepare(
        `SELECT COUNT(*) AS count ${finishedPublicFrom}${queryFilter}`,
      );
      this.stmtListFinishedPublicQueryPage = this.db.prepare(
        `${summaryCols} ${finishedPublicFrom}${queryFilter} ORDER BY g.created DESC, g.rowid ASC LIMIT ? OFFSET ?`,
      );
      this.stmtCountFinishedMine = this.db.prepare(`SELECT COUNT(*) AS count ${finishedMineFrom}`);
      this.stmtListFinishedMinePage = this.db.prepare(
        `${summaryCols} ${finishedMineFrom} ORDER BY g.created DESC, g.rowid ASC LIMIT ? OFFSET ?`,
      );
      this.stmtCountFinishedMineQuery = this.db.prepare(`SELECT COUNT(*) AS count ${finishedMineFrom}${queryFilter}`);
      this.stmtListFinishedMineQueryPage = this.db.prepare(
        `${summaryCols} ${finishedMineFrom}${queryFilter} ORDER BY g.created DESC, g.rowid ASC LIMIT ? OFFSET ?`,
      );

      this.initialize(legacyJson);
      this.migrateHistory();
    } catch (err) {
      this.close();
      throw err;
    }
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* Already rolled back. */
      }
      throw err;
    }
  }

  private initialize(legacyJson?: string): void {
    const initialized = this.db.prepare("SELECT value FROM meta WHERE key = 'initialized'").get() as
      | { value: string }
      | undefined;
    if (initialized) return;

    let legacy: LegacyData | undefined;
    if (legacyJson) {
      try {
        const snapshot = JSON.parse(readFileSync(legacyJson, 'utf8')) as LegacyData | null;
        // All JSON-store versions wrote these maps, even when empty. Never mark
        // a truncated or unrelated JSON document as successfully imported.
        if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot))
          throw new Error('Invalid legacy store');
        for (const field of ['accounts', 'sessions', 'transfers', 'games'] as const) {
          const map = snapshot[field];
          if (!map || typeof map !== 'object' || Array.isArray(map))
            throw new Error(`Invalid legacy store: expected ${field} map`);
        }
        legacy = snapshot;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }

    this.transaction(() => {
      if (legacy) {
        for (const account of Object.values(legacy.accounts)) {
          this.stmtInsertAccount.run(
            account.id,
            account.name,
            normalizeName(account.name),
            serializeAccountData({ ...account, setup: account.setup && restoreSetup(account.setup) }),
          );
        }
        for (const [token, accountId] of Object.entries(legacy.sessions)) {
          this.stmtUpsertSession.run(token, accountId);
        }
        for (const [code, t] of Object.entries(legacy.transfers)) {
          this.stmtInsertTransfer.run(code, t.owner, t.starter, t.claimant ?? null, t.expires);
        }
        for (const { spectators, ...game } of Object.values(legacy.games)) {
          this.insertGameInner({ ...game, visibility: game.local ? 'private' : legacyVisibility(spectators) });
        }
      }
      this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('initialized', '1')").run();
      // Everything written through this version already uses the compact history codec.
      this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('history_codec', '1')").run();
    });
  }

  /** Re-encode plain-JSON history rows from older versions once, then reclaim their pages. */
  private migrateHistory(): void {
    if (this.db.prepare("SELECT 1 AS found FROM meta WHERE key = 'history_codec'").get()) return;
    const games = this.db.prepare("SELECT DISTINCT game_id FROM game_history WHERE typeof(entry) = 'text'").all() as {
      game_id: string;
    }[];
    for (const { game_id } of games) {
      const rows = this.stmtGetHistory.all(game_id) as { entry: StoredHistoryEntry }[];
      const history = decodeHistoryRows(rows);
      this.transaction(() => {
        for (let i = 0; i < history.length; i++) {
          this.stmtUpdateHistoryEntry.run(encodeHistoryEntry(history[i], history[i - 1], i), game_id, i);
        }
      });
    }
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('history_codec', '1')").run();
    // The rows are much smaller now, but SQLite only releases the freed pages
    // when asked to rebuild the file. Keep a failure here from blocking startup.
    if (games.length) {
      try {
        this.db.exec('VACUUM');
        // In WAL mode the rebuilt pages sit in the log until a checkpoint.
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        /* Disk pressure or another maintenance job. */
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.finishedCache.clear();
    this.db.close();
  }

  accountBySession(token: string): Account | undefined {
    const row = this.stmtAccountBySession.get(token) as AccountRow | undefined;
    return row ? parseAccount(row) : undefined;
  }

  accountName(id: string): string | undefined {
    const row = this.stmtAccountName.get(id) as { name: string } | undefined;
    return row?.name;
  }

  accountIdByName(nameKey: string, excludeId?: string): string | undefined {
    const row = (
      excludeId !== undefined
        ? this.stmtAccountByNameKeyExcluding.get(nameKey, excludeId)
        : this.stmtAccountByNameKey.get(nameKey)
    ) as { id: string } | undefined;
    return row?.id;
  }

  createGuest(account: Account, token: string): void {
    this.transaction(() => {
      this.stmtInsertAccount.run(account.id, account.name, normalizeName(account.name), serializeAccountData(account));
      this.stmtUpsertSession.run(token, account.id);
    });
  }

  updateAccount(account: Account): void {
    this.stmtUpdateAccount.run(account.name, normalizeName(account.name), serializeAccountData(account), account.id);
  }

  activeTransferForStarter(starter: string, now: number): { code: string; claimed: boolean } | undefined {
    const row = this.stmtActiveTransfer.get(starter, now) as { code: string; claimant: string | null } | undefined;
    return row ? { code: row.code, claimed: !!row.claimant } : undefined;
  }

  pruneTransfers(now: number): void {
    this.stmtPruneTransfers.run(now);
  }

  hasTransfer(code: string): boolean {
    return !!this.stmtHasTransfer.get(code);
  }

  getTransfer(code: string): Transfer | undefined {
    const row = this.stmtGetTransfer.get(code) as TransferRow | undefined;
    if (!row) return undefined;
    return {
      owner: row.owner,
      starter: row.starter,
      ...(row.claimant !== null ? { claimant: row.claimant } : {}),
      expires: row.expires,
    };
  }

  replaceStarterTransfer(starter: string, code: string, transfer: Transfer): void {
    this.transaction(() => {
      this.stmtDeleteStarterTransfers.run(starter);
      this.stmtInsertTransfer.run(code, transfer.owner, transfer.starter, transfer.claimant ?? null, transfer.expires);
    });
  }

  claimTransfer(code: string, claimant: string): void {
    this.stmtClaimTransfer.run(claimant, code);
  }

  confirmTransfer(code: string, claimant: string, ownerId: string): void {
    this.transaction(() => {
      this.stmtUpsertSession.run(claimant, ownerId);
      this.stmtDeleteTransfer.run(code);
    });
  }

  loadLiveGames(): Game[] {
    const rows = this.stmtLoadLiveGames.all() as GameRow[];
    return rows.map(row => {
      const historyRows = this.stmtGetHistory.all(row.id) as { entry: StoredHistoryEntry }[];
      return hydrateGame(row, decodeHistoryRows(historyRows));
    });
  }

  getGame(id: string): Game | undefined {
    const cached = this.finishedCache.get(id);
    if (cached) {
      this.finishedCache.delete(id);
      this.finishedCache.set(id, cached);
      return cached;
    }
    const row = this.stmtGetGame.get(id) as GameRow | undefined;
    if (!row) return undefined;
    const historyRows = this.stmtGetHistory.all(id) as { entry: StoredHistoryEntry }[];
    const game = hydrateGame(row, decodeHistoryRows(historyRows));
    if (game.status === 'finished') this.cacheFinished(game);
    return game;
  }

  getGameMeta(id: string): { game: Omit<Game, 'history'>; historyLength: number } | undefined {
    const cached = this.finishedCache.get(id);
    if (cached) {
      const { history, ...rest } = cached;
      return { game: rest, historyLength: history.length };
    }
    const row = this.stmtGetGame.get(id) as GameRow | undefined;
    if (!row) return undefined;
    const { count } = this.stmtGetHistoryCount.get(id) as { count: number };
    const { history: _, ...game } = hydrateGame(row, []);
    return { game, historyLength: count };
  }

  getHistoryEntry(gameId: string, index: number): History | undefined {
    const cached = this.finishedCache.get(gameId);
    if (cached) return cached.history[index];
    const row = this.stmtGetHistoryEntry.get(gameId, index) as { entry: StoredHistoryEntry } | undefined;
    if (!row) return undefined;
    // A legacy JSON row or a keyframe is self-contained; a delta needs its chain.
    if (typeof row.entry === 'string' || row.entry[0] === HISTORY_FULL) return decodeHistoryEntry(row.entry);
    const start = Math.max(0, index - (index % HISTORY_KEYFRAME));
    let rows = this.stmtGetHistoryRange.all(gameId, start, index) as { entry: StoredHistoryEntry }[];
    if (
      rows.length !== index - start + 1 ||
      (start > 0 && typeof rows[0].entry !== 'string' && rows[0].entry[0] !== HISTORY_FULL)
    ) {
      rows = this.stmtGetHistoryRange.all(gameId, 0, index) as { entry: StoredHistoryEntry }[];
    }
    const decoded = decodeHistoryRows(rows);
    return decoded[decoded.length - 1];
  }

  private cacheFinished(game: Game): void {
    this.finishedCache.delete(game.id);
    if (this.finishedCache.size >= finishedCacheLimit) {
      const oldest = this.finishedCache.keys().next().value;
      if (oldest !== undefined) this.finishedCache.delete(oldest);
    }
    this.finishedCache.set(game.id, game);
  }

  private insertGameInner(game: Game): void {
    this.stmtInsertGame.run(
      game.id,
      game.status,
      game.created,
      game.local ? 1 : 0,
      game.local ? 'private' : game.visibility,
      game.invite ?? null,
      game.seats.W ?? null,
      game.seats.B ?? null,
      game.pieAt ?? null,
      game.state.result ? JSON.stringify(game.state.result) : null,
      JSON.stringify(game.settings),
      JSON.stringify(game.state),
      game.clocks ? JSON.stringify(game.clocks) : null,
      game.clockAt ?? null,
      game.choices ? JSON.stringify(game.choices) : null,
      game.bans ? JSON.stringify(game.bans) : null,
      game.runtime ? JSON.stringify(game.runtime) : null,
      game.undoRequest ? JSON.stringify(game.undoRequest) : null,
    );
    for (let i = 0; i < game.history.length; i++) {
      this.stmtInsertHistory.run(game.id, i, encodeHistoryEntry(game.history[i], game.history[i - 1], i));
    }
  }

  private updateGameInner({ game, prevHistoryLen, prevStartAt, prevStartClocks }: GameUpdate): void {
    this.stmtUpdateGame.run(
      game.status,
      game.seats.W ?? null,
      game.seats.B ?? null,
      game.pieAt ?? null,
      game.state.result ? JSON.stringify(game.state.result) : null,
      JSON.stringify(game.state),
      game.clocks ? JSON.stringify(game.clocks) : null,
      game.clockAt ?? null,
      game.choices ? JSON.stringify(game.choices) : null,
      game.bans ? JSON.stringify(game.bans) : null,
      game.runtime ? JSON.stringify(game.runtime) : null,
      game.undoRequest ? JSON.stringify(game.undoRequest) : null,
      game.id,
    );
    if (game.history.length < prevHistoryLen) this.stmtTruncateHistory.run(game.id, game.history.length);
    if (
      prevHistoryLen > 0 &&
      game.history[0] &&
      (game.history[0].at !== prevStartAt || game.history[0].clocks !== prevStartClocks)
    ) {
      this.stmtUpdateHistoryEntry.run(encodeHistoryEntry(game.history[0], undefined, 0), game.id, 0);
    }
    for (let i = prevHistoryLen; i < game.history.length; i++) {
      this.stmtInsertHistory.run(game.id, i, encodeHistoryEntry(game.history[i], game.history[i - 1], i));
    }
  }

  insertGame(game: Game): void {
    this.finishedCache.delete(game.id);
    this.transaction(() => this.insertGameInner(game));
    if (game.status === 'finished') this.cacheFinished(game);
  }

  updateGame(update: GameUpdate): void {
    this.finishedCache.delete(update.game.id);
    this.transaction(() => this.updateGameInner(update));
    if (update.game.status === 'finished') this.cacheFinished(update.game);
  }

  updateGamesBatch(updates: GameUpdate[]): void {
    if (!updates.length) return;
    for (const { game } of updates) this.finishedCache.delete(game.id);
    this.transaction(() => {
      for (const update of updates) this.updateGameInner(update);
    });
    for (const { game } of updates) {
      if (game.status === 'finished') this.cacheFinished(game);
    }
  }

  deleteGame(id: string): void {
    this.finishedCache.delete(id);
    this.stmtDeleteGame.run(id);
  }

  listOpen(accountId: string): GameSummaryRow[] {
    return (this.stmtListOpen.all(accountId, accountId, accountId) as SummarySqlRow[]).map(hydrateSummary);
  }

  listLive(accountId: string): GameSummaryRow[] {
    return (this.stmtListLive.all(accountId, accountId) as SummarySqlRow[]).map(hydrateSummary);
  }

  listFinished(accountId: string): GameSummaryRow[] {
    return (this.stmtListFinishedAll.all(accountId, accountId) as SummarySqlRow[]).map(hydrateSummary);
  }

  queryFinished(
    accountId: string,
    opts: { limit: number; offset: number; mine?: boolean; query?: string },
  ): { games: GameSummaryRow[]; total: number; hasMore: boolean } {
    const query = opts.query ? normalizeName(opts.query.trim()) : '';
    let total: number;
    let rows: SummarySqlRow[];
    if (opts.mine) {
      if (query) {
        total = (this.stmtCountFinishedMineQuery.get(accountId, accountId, query, query) as { count: number }).count;
        rows = this.stmtListFinishedMineQueryPage.all(
          accountId,
          accountId,
          query,
          query,
          opts.limit,
          opts.offset,
        ) as SummarySqlRow[];
      } else {
        total = (this.stmtCountFinishedMine.get(accountId, accountId) as { count: number }).count;
        rows = this.stmtListFinishedMinePage.all(accountId, accountId, opts.limit, opts.offset) as SummarySqlRow[];
      }
    } else if (query) {
      total = (this.stmtCountFinishedPublicQuery.get(accountId, accountId, query, query) as { count: number }).count;
      rows = this.stmtListFinishedPublicQueryPage.all(
        accountId,
        accountId,
        query,
        query,
        opts.limit,
        opts.offset,
      ) as SummarySqlRow[];
    } else {
      total = (this.stmtCountFinishedPublic.get(accountId, accountId) as { count: number }).count;
      rows = this.stmtListFinishedPublicPage.all(accountId, accountId, opts.limit, opts.offset) as SummarySqlRow[];
    }
    const games = rows.map(hydrateSummary);
    return { games, total, hasMore: opts.offset + games.length < total };
  }
}
