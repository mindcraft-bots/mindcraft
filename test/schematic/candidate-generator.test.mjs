import assert from 'node:assert/strict';
import test from 'node:test';
import { candidateOffsets, generateCandidateOrigins } from '../../src/agent/library/schematic/candidate-generator.js';

test('candidate generation is lazy, origin-first, disk ordered, and stably deduplicated', () => {
    const stream = generateCandidateOrigins({ origin: { x: 10, y: 64, z: -4 },
        scopes: ['origin', 'disk', 'disk'], radius: 1, strategy: 'all' });
    assert.equal(typeof stream.next, 'function');
    assert.deepEqual([...stream].map(({ x, y, z }) => [x, y, z]), [
        [10, 64, -4], [9, 64, -4], [10, 64, -5], [10, 64, -3], [11, 64, -4],
    ]);
});

test('all, stepped, and bisect preserve their deterministic horizontal samples', () => {
    assert.deepEqual(candidateOffsets({ radius: 1, strategy: 'all' }).map(({ dx, dz }) => [dx, dz]),
        [[0, 0], [-1, 0], [0, -1], [0, 1], [1, 0]]);
    assert.deepEqual(candidateOffsets({ radius: 2, strategy: 'stepped', step: 2 }).map(({ dx, dz }) => [dx, dz]),
        [[0, 0], [-2, 0], [0, -2], [0, 2], [2, 0]]);
    assert.deepEqual(candidateOffsets({ radius: 2, strategy: 'bisect', step: 2, bisectDepth: 1 }).map(({ dx, dz }) => [dx, dz]),
        [[0, 0], [-1, -1], [-1, 1], [1, -1], [1, 1]]);
});

test('vertical scopes increase absolute displacement, prefer positive ties, and respect Y bounds', () => {
    const candidates = [...generateCandidateOrigins({ origin: { x: 0, y: 64, z: 0 }, scopes: ['origin', 'vertical'],
        maxVerticalShift: 3, strategy: 'all', minY: 63, maxY: 66 })];
    assert.deepEqual(candidates.map(({ y, dy, scope }) => [y, dy, scope]), [
        [64, 0, 'origin'], [65, 1, 'vertical'], [63, -1, 'vertical'], [66, 2, 'vertical'],
    ]);
});

test('raise-style vertical generation can be constrained to upward shifts', () => {
    const candidates = [...generateCandidateOrigins({ origin: { x: 0, y: 64, z: 0 }, scopes: ['vertical'],
        maxVerticalShift: 5, step: 2, strategy: 'stepped', allowNegativeVertical: false, minY: 64, maxY: 68 })];
    assert.deepEqual(candidates.map(({ dy }) => dy), [2, 4]);
});

