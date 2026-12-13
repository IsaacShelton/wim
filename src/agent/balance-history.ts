// A record of the account balance over time, so the panel can show how much
// has been spent. Samples are kept in a small JSON file in the user's state
// directory (the same place recent projects go).

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** One observed balance. */
export interface BalanceSample {
    /** When it was seen, in ms since the epoch. */
    at: number;
    /** The balance left, in the account's currency. */
    available: number;
    /** The currency code, e.g. "USD". */
    currency: string;
}

/** How far back each range looks. */
export const SPEND_RANGES = {
    week: 7 * 24 * 60 * 60 * 1000,
    month: 30 * 24 * 60 * 60 * 1000,
    year: 365 * 24 * 60 * 60 * 1000,
} as const;

export type SpendRange = keyof typeof SPEND_RANGES;

/** Don't record the same balance again within this long. */
const MIN_GAP = 5 * 60 * 1000;
/** Bound the file size (a year of 5-minute samples is ~105k; keep plenty). */
const MAX_SAMPLES = 12000;

/** Where balance samples are kept. */
export function balanceHistoryPath(): string {
    if (process.platform === 'darwin') {
        return path.join(os.homedir(), 'Library', 'Application Support', 'wim', 'balance-history.json');
    }
    if (process.platform === 'win32') {
        return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'wim', 'balance-history.json');
    }
    return path.join(process.env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state'), 'wim', 'balance-history.json');
}

function isSample(v: unknown): v is BalanceSample {
    if (!v || typeof v !== 'object') return false;
    const s = v as Record<string, unknown>;
    return typeof s.at === 'number' && Number.isFinite(s.at)
        && typeof s.available === 'number' && Number.isFinite(s.available)
        && typeof s.currency === 'string' && s.currency.length > 0;
}

/** Read recorded samples, oldest first, ignoring anything malformed. */
export function readBalanceHistory(file = balanceHistoryPath()): BalanceSample[] {
    let data: unknown;
    try {
        data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return [];
    }
    if (!Array.isArray(data)) return [];
    return data.filter(isSample).sort((a, b) => a.at - b.at);
}

function writeBalanceHistory(file: string, samples: BalanceSample[]): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(samples)}\n`);
}

/** Record a balance sample, unless it is a duplicate of the latest one. */
export function recordBalanceSample(sample: BalanceSample, file = balanceHistoryPath()): void {
    const samples = readBalanceHistory(file);
    const last = samples[samples.length - 1];
    if (last && last.currency === sample.currency && last.available === sample.available && sample.at - last.at < MIN_GAP) return;
    if (last && sample.at - last.at < MIN_GAP && last.currency === sample.currency) {
        // Recent but different: replace the latest so we keep the newest value.
        samples[samples.length - 1] = sample;
    } else {
        samples.push(sample);
    }
    const trimmed = samples.length > MAX_SAMPLES ? samples.slice(samples.length - MAX_SAMPLES) : samples;
    try {
        writeBalanceHistory(file, trimmed);
    } catch {
        // Balance history is a convenience: a read-only state directory just
        // means the graph starts fresh next time.
    }
}

/** A point on the "spent over time" graph. */
export interface SpendPoint {
    at: number;
    /** How much has been spent, in the account's currency. */
    spent: number;
}

/**
 * Cumulative amount spent over `range`, derived from balance samples.
 * A drop in balance counts as spend; a rise (top-up) resets the baseline so
 * the cumulative total keeps counting up from where it was.
 */
export function cumulativeSpent(samples: BalanceSample[], range: SpendRange, now = Date.now(), currency?: string): SpendPoint[] {
    const since = now - SPEND_RANGES[range];
    const inCurrency = currency ? samples.filter((s) => s.currency === currency) : samples;
    const relevant = inCurrency.filter((s) => s.at >= since);
    const before = inCurrency.filter((s) => s.at < since);
    if (relevant.length === 0) {
        // No samples in the window: flat line if we have any history at all.
        if (before.length === 0) return [];
        return [{ at: since, spent: 0 }, { at: now, spent: 0 }];
    }

    // Baseline is the last sample before the window, or the first in it.
    let prev = before.length > 0 ? before[before.length - 1].available : relevant[0].available;
    let spent = 0;
    const points: SpendPoint[] = [];
    // Start the graph at the window edge so the x-axis covers the full range.
    if (before.length > 0) points.push({ at: since, spent: 0 });
    for (const s of relevant) {
        if (s.available < prev) spent += prev - s.available;
        // On top-up (balance rises), just move the baseline; spent stays.
        prev = s.available;
        points.push({ at: s.at, spent });
    }
    return points;
}
