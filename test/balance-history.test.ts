import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { cumulativeSpent, readBalanceHistory, recordBalanceSample, type BalanceSample } from '../src/agent/balance-history';

function tmp(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'wim-balance-'));
}

test('cumulativeSpent sums balance drops over a range', () => {
    const now = 1_000_000;
    const hour = 3600_000;
    const samples: BalanceSample[] = [
        { at: now - 5 * hour, available: 10, currency: 'USD' },
        { at: now - 4 * hour, available: 9, currency: 'USD' },   // spent 1
        { at: now - 2 * hour, available: 7.5, currency: 'USD' }, // spent 1.5
        { at: now - 1 * hour, available: 7.5, currency: 'USD' }, // no change
    ];
    const points = cumulativeSpent(samples, 'week', now, 'USD');
    assert.ok(points.length >= 2);
    assert.equal(points[0].spent, 0);
    assert.equal(points[points.length - 1].spent, 2.5);
});

test('cumulativeSpent ignores top-ups but keeps cumulative spend', () => {
    const now = 1_000_000;
    const hour = 3600_000;
    const samples: BalanceSample[] = [
        { at: now - 3 * hour, available: 10, currency: 'USD' },
        { at: now - 2 * hour, available: 8, currency: 'USD' },  // spent 2
        { at: now - 1 * hour, available: 20, currency: 'USD' }, // top-up
        { at: now - 0.5 * hour, available: 19, currency: 'USD' }, // spent 1 more
    ];
    const points = cumulativeSpent(samples, 'week', now, 'USD');
    assert.equal(points[points.length - 1].spent, 3);
});

test('cumulativeSpent returns flat line when no samples in range but history exists', () => {
    const now = 100 * 24 * 3600_000;
    const samples: BalanceSample[] = [
        { at: now - 40 * 24 * 3600_000, available: 10, currency: 'USD' },
    ];
    const points = cumulativeSpent(samples, 'week', now, 'USD');
    assert.deepEqual(points.map((p) => p.spent), [0, 0]);
});

test('cumulativeSpent returns empty when there is no history', () => {
    assert.deepEqual(cumulativeSpent([], 'week', 1000, 'USD'), []);
});

test('recordBalanceSample and readBalanceHistory round-trip', () => {
    const dir = tmp();
    const file = path.join(dir, 'balance-history.json');
    const gap = 6 * 60 * 1000; // beyond MIN_GAP
    recordBalanceSample({ at: 1000, available: 5, currency: 'USD' }, file);
    recordBalanceSample({ at: 1000 + gap, available: 4, currency: 'USD' }, file);
    const samples = readBalanceHistory(file);
    assert.equal(samples.length, 2);
    assert.deepEqual(samples[0], { at: 1000, available: 5, currency: 'USD' });
    assert.deepEqual(samples[1], { at: 1000 + gap, available: 4, currency: 'USD' });
});

test('recordBalanceSample replaces recent changed sample to avoid spam', () => {
    const dir = tmp();
    const file = path.join(dir, 'balance-history.json');
    recordBalanceSample({ at: 1000, available: 5, currency: 'USD' }, file);
    recordBalanceSample({ at: 2000, available: 4, currency: 'USD' }, file); // within MIN_GAP
    const samples = readBalanceHistory(file);
    assert.equal(samples.length, 1);
    assert.equal(samples[0].available, 4);
});
