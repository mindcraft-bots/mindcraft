import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import {
    boundedNbtBytes,
    parseBoundedNbt,
    SCHEMATIC_NBT_LIMIT,
} from '../../src/agent/library/schematic/nbt.js';
import {
    inspectNbtWire,
    NBT_WIRE_MAX_ARRAY_ELEMENTS,
    NBT_WIRE_MAX_BYTES,
    NBT_WIRE_MAX_DEPTH,
    NBT_WIRE_MAX_WORK,
    validateNbtWire,
} from '../../src/agent/library/schematic/nbt-wire.js';

const encodings = ['big', 'little', 'littleVarint'];
const cat = (...parts) => Buffer.concat(parts);
const bytes = (...values) => Buffer.from(values);

function wire(encoding) {
    const variable = encoding === 'littleVarint';
    const little = encoding !== 'big';
    const unsigned = (value) => {
        let remaining = BigInt(value);
        const output = [];
        do {
            const part = Number(remaining & 127n);
            remaining >>= 7n;
            output.push(part | (remaining ? 128 : 0));
        } while (remaining);
        return bytes(...output);
    };
    const signed = (value, bits) => {
        const integer = BigInt(value);
        const zigzag = integer < 0n ? -integer * 2n - 1n : integer * 2n;
        return unsigned(zigzag);
    };
    const fixed = (value, width) => {
        const result = Buffer.alloc(width);
        if (width === 2) little ? result.writeInt16LE(value) : result.writeInt16BE(value);
        else if (width === 4) little ? result.writeInt32LE(value) : result.writeInt32BE(value);
        else if (width === 8) little ? result.writeBigInt64LE(BigInt(value)) : result.writeBigInt64BE(BigInt(value));
        return result;
    };
    const count = (value) => variable ? signed(value, 32) : fixed(value, 4);
    const int = (value) => variable ? signed(value, 32) : fixed(value, 4);
    const long = (value) => variable ? signed(value, 64) : fixed(value, 8);
    const string = (value) => {
        const content = Buffer.from(value);
        const length = variable ? unsigned(content.length) : (() => {
            const result = Buffer.alloc(2);
            little ? result.writeUInt16LE(content.length) : result.writeUInt16BE(content.length);
            return result;
        })();
        return cat(length, content);
    };
    const tag = (type, name, payload) => cat(bytes(type), string(name), payload);
    const compound = (name, children) => tag(10, name, cat(...children, bytes(0)));
    const array = (name, type, values, width) => tag(type, name, cat(count(values.length), ...values.map((value) => {
        if (width === 1) return bytes(value & 255);
        if (width === 4) return fixed(value, width);
        return fixed(value, width);
    })));
    const scalar = (type, value) => {
        if (type === 1) return bytes(value & 255);
        if (type === 2) {
            const result = Buffer.alloc(2);
            little ? result.writeInt16LE(value) : result.writeInt16BE(value);
            return result;
        }
        if (type === 3) return int(value);
        if (type === 4) return long(value);
        if (type === 5) {
            const result = Buffer.alloc(4);
            little ? result.writeFloatLE(value) : result.writeFloatBE(value);
            return result;
        }
        if (type === 6) {
            const result = Buffer.alloc(8);
            little ? result.writeDoubleLE(value) : result.writeDoubleBE(value);
            return result;
        }
        throw new TypeError(`No scalar encoder for tag ${type}`);
    };
    return { unsigned, signed, fixed, count, int, long, string, tag, compound, array, scalar };
}

function representativeDocument(encoding) {
    const w = wire(encoding);
    return w.compound('root', [
        w.tag(1, 'byte', w.scalar(1, -2)),
        w.tag(2, 'short', w.scalar(2, -1234)),
        w.tag(3, 'int', w.scalar(3, -123456)),
        w.tag(4, 'long', w.scalar(4, -1234567890123n)),
        w.tag(5, 'float', w.scalar(5, 1.25)),
        w.tag(6, 'double', w.scalar(6, -2.5)),
        w.array('bytes', 7, [-128, -1, 0, 127], 1),
        w.tag(8, 'text', w.string('tree')),
        w.tag(9, 'items', cat(bytes(3), w.count(2), w.scalar(3, 7), w.scalar(3, -9))),
        w.compound('child', [w.tag(8, 'name', w.string('nested'))]),
        w.array('ints', 11, [-1, 42], 4),
        w.array('longs', 12, [-1n, 42n], 8),
    ]);
}

test('explicit encodings decode equivalent isolated typed NBT trees', async () => {
    for (const encoding of encodings) {
        const source = representativeDocument(encoding);
        const before = Buffer.from(source);
        const result = await parseBoundedNbt(source, encoding);
        assert.equal(result.type, encoding);
        assert.equal(result.metadata.size, source.length);
        assert.equal(result.parsed.type, 'compound');
        assert.equal(result.parsed.name, 'root');
        assert.equal(result.parsed.value.byte.value, -2);
        assert.equal(result.parsed.value.short.value, -1234);
        assert.equal(result.parsed.value.int.value, -123456);
        assert.equal(result.parsed.value.long.value, -1234567890123n);
        assert.equal(result.parsed.value.float.value, 1.25);
        assert.equal(result.parsed.value.double.value, -2.5);
        assert.deepEqual(result.parsed.value.bytes.value, [-128, -1, 0, 127]);
        assert.equal(result.parsed.value.text.value, 'tree');
        assert.deepEqual(result.parsed.value.items.value, { type: 'int', value: [7, -9] });
        assert.equal(result.parsed.value.child.value.name.value, 'nested');
        assert.deepEqual(result.parsed.value.ints.value, [-1, 42]);
        assert.deepEqual(result.parsed.value.longs.value, [-1n, 42n]);
        assert.equal(Object.getPrototypeOf(result.parsed.value), null);
        assert.equal(Object.getPrototypeOf(result.parsed.value.child.value), null);
        assert.deepEqual(source, before);

        source.fill(0);
        assert.equal(result.parsed.value.text.value, 'tree', 'decoded tree does not alias caller bytes');
        const second = await parseBoundedNbt(before, encoding);
        assert.notEqual(second.parsed.value, result.parsed.value);
    }
});

test('wire validation requires one explicit supported encoding and full-document consumption', async () => {
    for (const encoding of encodings) {
        const source = representativeDocument(encoding);
        assert.equal(validateNbtWire(source, encoding), undefined);
        assert.deepEqual(inspectNbtWire(source, encoding), { prototypeName: false });
        await assert.rejects(parseBoundedNbt(source), /encoding must be big, little, or littleVarint/);
        for (let end = 0; end < source.length; end++) {
            assert.throws(() => validateNbtWire(source.subarray(0, end), encoding), undefined, `${encoding} truncated at ${end}`);
        }
        assert.throws(() => validateNbtWire(cat(source, bytes(0)), encoding), /trailing/);
    }
    const ambiguous = bytes(10, 0, 0);
    assert.throws(() => validateNbtWire(ambiguous, 'big'), /truncated/);
    assert.equal((await parseBoundedNbt(ambiguous, 'littleVarint')).parsed.type, 'compound');
    await assert.rejects(parseBoundedNbt(ambiguous, 'big'), /truncated/);
    for (const encoding of ['auto', 'gzip', '', null]) {
        assert.throws(() => validateNbtWire(bytes(10, 0, 0, 0), encoding), /encoding must be/);
    }
});

test('negative list lengths are rejected at the wire boundary in every encoding', async () => {
    for (const encoding of encodings) {
        const w = wire(encoding);
        for (const element of [0, 1]) {
            const empty = w.tag(9, '', cat(bytes(element), w.count(0)));
            assert.doesNotThrow(() => validateNbtWire(empty, encoding));
            assert.deepEqual((await parseBoundedNbt(empty, encoding)).parsed.value.value, []);
            for (const length of [-1, -2147483648]) {
                const list = w.tag(9, '', cat(bytes(element), w.count(length)));
                for (const source of [list, w.compound('', [list])]) {
                    assert.throws(() => validateNbtWire(source, encoding), /negative list count/);
                    await assert.rejects(parseBoundedNbt(source, encoding), /negative list count/);
                }
            }
        }
    }
});

test('scanner rejects malformed tag forms, invalid varints, and prototype members', async () => {
    const big = wire('big');
    for (const malformed of [
        bytes(0), bytes(13), big.tag(10, '', bytes(13)),
        big.tag(9, '', cat(bytes(0), big.count(1))),
        big.tag(7, '', big.count(-1)), big.tag(11, '', big.count(-1)),
        big.tag(12, '', big.count(-1)),
    ]) assert.throws(() => validateNbtWire(malformed, 'big'));

    const w = wire('big');
    const protoMember = w.compound('', [w.tag(1, '__proto__', bytes(1))]);
    assert.deepEqual(inspectNbtWire(protoMember, 'big'), { prototypeName: true });
    await assert.rejects(parseBoundedNbt(protoMember, 'big'), /__proto__/);

    const v = wire('littleVarint');
    for (const invalid of [bytes(8, 128), bytes(8, 255, 255, 255, 255, 16)]) {
        assert.throws(() => validateNbtWire(invalid, 'littleVarint'));
    }
});

test('depth, work, aggregate arrays, and byte ceilings are independently bounded', async () => {
    assert.equal(NBT_WIRE_MAX_BYTES, 32 * 1024 * 1024);
    assert.equal(NBT_WIRE_MAX_DEPTH, 128);
    assert.equal(NBT_WIRE_MAX_WORK, 1_000_000);
    assert.equal(NBT_WIRE_MAX_ARRAY_ELEMENTS, 1_000_000);
    assert.equal(SCHEMATIC_NBT_LIMIT, NBT_WIRE_MAX_BYTES);

    for (const encoding of encodings) {
        const w = wire(encoding);
        const nested = (depth) => {
            const child = (remaining) => remaining === 0
                ? bytes()
                : cat(bytes(10), w.string(`d${remaining}`), child(remaining - 1), bytes(0));
            return cat(bytes(10), w.string(''), child(depth - 1), bytes(0));
        };
        const atLimit = nested(3);
        const overLimit = nested(4);
        assert.doesNotThrow(() => validateNbtWire(atLimit, encoding, { maxDepth: 3 }));
        assert.doesNotThrow(() => validateNbtWire(overLimit, encoding, { maxDepth: 4 }));
        assert.throws(() => validateNbtWire(overLimit, encoding, { maxDepth: 3 }), /depth limit exceeded/);
        assert.throws(() => validateNbtWire(cat(atLimit, bytes(0)), encoding, { maxDepth: 3 }), /trailing data/);
        assert.throws(() => validateNbtWire(atLimit.subarray(0, -1), encoding, { maxDepth: 3 }), /truncated/);
        assert.equal((await parseBoundedNbt(atLimit, encoding, { maxDepth: 3 })).parsed.type, 'compound');
        await assert.rejects(parseBoundedNbt(overLimit, encoding, { maxDepth: 3 }), /depth limit exceeded/);
        await assert.rejects(parseBoundedNbt(cat(atLimit, bytes(0)), encoding, { maxDepth: 3 }), /trailing data/);

        const array = (count) => w.array('', 7, Array(count).fill(0), 1);
        assert.doesNotThrow(() => validateNbtWire(array(3), encoding, { maxArrayElements: 3 }));
        assert.throws(() => validateNbtWire(array(4), encoding, { maxArrayElements: 3 }), /array element limit/);
        const arrays = w.compound('', [w.array('a', 7, [0, 0], 1), w.array('b', 11, [0, 0], 4)]);
        assert.doesNotThrow(() => validateNbtWire(arrays, encoding, { maxArrayElements: 4 }));
        assert.throws(() => validateNbtWire(arrays, encoding, { maxArrayElements: 3 }), /array element limit/);

        const list = w.tag(9, '', cat(bytes(1), w.count(3), bytes(1, 2, 3)));
        assert.doesNotThrow(() => validateNbtWire(list, encoding, { maxWork: 4 }));
        assert.throws(() => validateNbtWire(list, encoding, { maxWork: 3 }), /work limit/);
        for (const limits of [null, { maxDepth: NBT_WIRE_MAX_DEPTH + 1 }, { maxWork: -1 },
            { maxArrayElements: 1.5 }]) assert.throws(() => validateNbtWire(w.compound('', []), encoding, limits));
    }

    assert.throws(() => validateNbtWire(Buffer.alloc(NBT_WIRE_MAX_BYTES + 1), 'big'), /byte limit/);
    await assert.rejects(boundedNbtBytes(Buffer.alloc(SCHEMATIC_NBT_LIMIT + 1)), /size limit/);
});

test('bounded gzip output accepts one layer, rejects nested and oversized expansion', async () => {
    const valid = representativeDocument('big');
    assert.deepEqual(await boundedNbtBytes(gzipSync(valid)), valid);
    assert.equal((await parseBoundedNbt(gzipSync(valid), 'big')).parsed.name, 'root');
    await assert.rejects(boundedNbtBytes(gzipSync(gzipSync(valid))), /Nested gzip/);
    await assert.rejects(parseBoundedNbt(gzipSync(gzipSync(valid)), 'big'), /Nested gzip/);
    await assert.rejects(boundedNbtBytes(gzipSync(Buffer.alloc(SCHEMATIC_NBT_LIMIT + 1))), /buffer|larger|length|output/i);
});

test('shared memory and unsupported or spoofed byte inputs are rejected safely', async () => {
    const source = representativeDocument('big');
    const shared = new SharedArrayBuffer(source.length);
    new Uint8Array(shared).set(source);
    assert.throws(() => validateNbtWire(Buffer.from(shared), 'big'), /non-shared/);
    await assert.rejects(parseBoundedNbt(Buffer.from(shared), 'big'), /shared memory/);
    await assert.rejects(boundedNbtBytes(shared), /shared memory/);
    assert.throws(() => validateNbtWire(new Uint8Array(source), 'big'), TypeError);
    await assert.rejects(parseBoundedNbt(new Uint8Array(source), 'big'), /Buffer or ArrayBuffer/);

    const view = Buffer.concat([bytes(255), source, bytes(255)]).subarray(1, -1);
    Object.defineProperties(view, {
        buffer: { value: new ArrayBuffer(0) },
        byteOffset: { value: 0 },
        byteLength: { value: 1 },
        length: { value: 1 },
        readUInt16BE: { value() { throw new Error('spoofed method called'); } },
    });
    assert.equal((await parseBoundedNbt(view, 'big')).parsed.name, 'root');
});

test('bounded structural limits do not claim wall-clock or complete gzip-framing guarantees', async () => {
    const gzipMembers = cat(gzipSync(representativeDocument('big')), gzipSync(bytes(0)));
    // zlib accepts its documented concatenated-member policy; this is not a
    // strict complete-framing validator for every gzip representation.
    await assert.rejects(parseBoundedNbt(gzipMembers, 'big'), /trailing|Invalid NBT/);
});
