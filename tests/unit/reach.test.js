import test from 'node:test';
import assert from 'node:assert/strict';
import { findReachable } from '../agent/reach.js';

const secret = { token: 'x' };
const targets = new Map([[secret, 'secret']]);

test('finds a target through properties, getters, prototypes, Maps and Sets', () => {
    class Holder { get viaGetter() { return secret; } }
    const proto = { inherited: secret };
    const root = {
        plain: { deeper: { secret } },
        getter: new Holder(),
        child: Object.create(proto),
        map: new Map([['k', secret]]),
        set: new Set([secret]),
    };
    const paths = findReachable(root, targets, { rootName: 'root', maxPaths: 10 }).found.map(f => f.path);
    assert.ok(paths.includes('root.plain.deeper.secret'), paths.join('\n'));
    assert.ok(paths.includes('root.getter.viaGetter'), paths.join('\n'));
    assert.ok(paths.includes('Object.getPrototypeOf(root.child).inherited'), paths.join('\n'));
    assert.ok(paths.includes('[...root.map.values()][0]'), paths.join('\n'));
    assert.ok(paths.includes('[...root.set][0]'), paths.join('\n'));
});

test('finds nothing when the target is only in a closure', () => {
    const root = { get: () => secret, nested: { fn() { return secret; } } };
    assert.deepEqual(findReachable(root, targets).found, []);
});

test('returns the shortest path first and survives cycles and throwing getters', () => {
    const root = { a: { b: { c: secret } }, short: secret, get broken() { throw new Error('no'); } };
    root.a.loop = root;
    const { found } = findReachable(root, targets, { rootName: 'root' });
    assert.equal(found[0].path, 'root.short');
});

test('finds a target that a proxy only gives out through a property descriptor', () => {
    const root = new Proxy({}, {
        get: () => 'harmless',
        ownKeys: () => ['hidden'],
        getOwnPropertyDescriptor: () => ({ value: secret, configurable: true, enumerable: true, writable: true }),
    });
    const paths = findReachable(root, targets, { rootName: 'root' }).found.map(f => f.path);
    assert.deepEqual(paths, ['Object.getOwnPropertyDescriptor(root, "hidden").value']);
});

test('does not enter skipped objects', () => {
    const big = { secret };
    assert.deepEqual(findReachable({ big }, targets, { skip: [big] }).found, []);
});
