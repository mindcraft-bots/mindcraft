// Original source: nbt.test.mjs; local scope preserves suite-level fixture isolation.
await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const { Buffer } = await import('node:buffer');
    const { gzipSync } = await import('node:zlib');
    const test = (await import('node:test')).default;
    const { boundedNbtBytes, parseBoundedNbt, SCHEMATIC_NBT_LIMIT } = await import('../../src/agent/library/schematic/nbt.js');
    const { inspectNbtWire, NBT_WIRE_MAX_ARRAY_ELEMENTS, NBT_WIRE_MAX_BYTES, NBT_WIRE_MAX_DEPTH, NBT_WIRE_MAX_WORK, validateNbtWire } = await import('../../src/agent/library/schematic/nbt-wire.js');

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
})();

// Original source: formats.test.mjs; local scope preserves suite-level fixture isolation.
await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const { Buffer } = await import('node:buffer');
    const test = (await import('node:test')).default;
    const { validateMcEditStructure, validateSpongeStructure } = await import('../../src/agent/library/schematic/formats.js');
    const { parseBoundedNbt } = await import('../../src/agent/library/schematic/nbt.js');
    const { readValidatedSchematicTree } = await import('../../src/agent/library/schematic/readers.js');

    const concat = (...parts) => Buffer.concat(parts);
    const byte = (value) => Buffer.from([value & 0xff]);
    const short = (value) => { const out = Buffer.alloc(2); out.writeInt16BE(value); return out; };
    const int = (value) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
    const string = (value) => { const data = Buffer.from(value); const size = Buffer.alloc(2); size.writeUInt16BE(data.length); return concat(size, data); };
    const tag = (type, name, payload) => concat(byte(type), string(name), payload);
    const compound = (name, children) => tag(10, name, concat(...children, byte(0)));
    const byteArray = (name, values) => tag(7, name, concat(int(values.length), Buffer.from(values.map((value) => value & 0xff))));
    const intArray = (name, values) => tag(11, name, concat(int(values.length), ...values.map(int)));
    const compoundList = (name, entries) => tag(9, name,
        concat(byte(10), int(entries.length), ...entries.map((children) => concat(...children, byte(0)))));

    function shoppingEntry(state, count, { stateType = 8, countType = 3 } = {}) {
        return [tag(stateType, 'State', stateType === 8 ? string(state) : int(7)),
            tag(countType, 'Count', int(count))];
    }

    function shoppingMetadata({ schema = 1, target = '1.21.6', dataVersion = 1234,
        entries = [['minecraft:stone', 1]], listType = 10 } = {}) {
        const entryList = compoundList('Entries', entries.map(([state, count, options]) => shoppingEntry(state, count, options)));
        const summary = compound('MindcraftShoppingList', [tag(3, 'SchemaVersion', int(schema)),
            tag(8, 'TargetVersion', string(target)), tag(3, 'DataVersion', int(dataVersion)),
            ...(listType === 10 ? [entryList] : [tag(listType, 'Entries', int(0))])]);
        return [summary];
    }

    function spongeDocument({ dataVersion = 1234, blockData = [0], palette = ['minecraft:stone'],
        compiler = false, dims = [1, 1, 1], metadata = null } = {}) {
        const paletteTag = compound('Palette', palette.map((state, index) => tag(3, state, int(index))));
        return compound('', [
            tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(dataVersion)),
            tag(2, 'Width', short(dims[0])), tag(2, 'Height', short(dims[1])), tag(2, 'Length', short(dims[2])),
            tag(3, 'PaletteMax', int(palette.length)), paletteTag, byteArray('BlockData', blockData),
            ...(metadata === null ? [] : [compound('Metadata', metadata)]),
            ...(compiler ? [intArray('Offset', [0, 0, 0]), tag(9, 'BlockEntities', concat(byte(10), int(0))),
                tag(9, 'Entities', concat(byte(10), int(0)))] : []),
        ]);
    }

    function mceditDocument({ dataVersion = 1234, id = 1, metadata = 0, addBlocks = null, offsets = false } = {}) {
        const tags = [tag(3, 'DataVersion', int(dataVersion)), tag(2, 'Width', short(1)),
            tag(2, 'Height', short(1)), tag(2, 'Length', short(1)), byteArray('Blocks', [id]),
            byteArray('Data', [metadata])];
        if (addBlocks) tags.push(byteArray('AddBlocks', addBlocks));
        if (offsets) tags.push(tag(3, 'WEOffsetX', int(0)), tag(3, 'WEOffsetY', int(0)), tag(3, 'WEOffsetZ', int(0)));
        return compound('', tags);
    }

    async function parsed(bytes) {
        return (await parseBoundedNbt(bytes, 'big')).parsed;
    }

    const states = [
        { name: 'axis', values: ['x', 'y', 'z'] },
        { name: 'waterlogged', type: 'bool' },
    ];
    function activeRegistry(dataVersion = 1234, release = '1.21.6') {
        return { release, dataVersion, blocksByName: {
            stone: { states: [] }, oak_log: { states }, air: { states: [] },
            cave_air: { states: [] }, void_air: { states: [] },
        } };
    }

    test('selected Sponge v2 validates default shape and preserves palette voxel semantics', async () => {
        const tree = await parsed(spongeDocument());
        const result = readValidatedSchematicTree(tree, '1.21.6', 'sponge', { registry: activeRegistry() });
        assert.deepEqual(result, {
            format: 'sponge', version: '1.21.6', dataVersion: 1234, dims: [1, 1, 1],
            states: [{ name: 'stone', properties: {} }], indices: [0], warnings: [],
        });
        assert.equal(validateSpongeStructure(tree).format, 'sponge');
        assert.throws(() => validateSpongeStructure(tree, { compilerShape: true }), /compiler Offset/);
        assert.equal(validateSpongeStructure(await parsed(spongeDocument({ compiler: true })),
            { compilerShape: true }).format, 'sponge');
    });

    test('Sponge exposes only isolated complete shopping metadata validated against mandatory wire frequencies', async () => {
        const metadata = shoppingMetadata({ entries: [['minecraft:stone', 2]] });
        const tree = await parsed(spongeDocument({ dims: [2, 1, 1], blockData: [0, 0], metadata }));
        const structure = validateSpongeStructure(tree, { release: '1.21.6' });
        assert.deepEqual(structure.shoppingList, {
            targetVersion: '1.21.6', dataVersion: 1234,
            entries: [{ state: 'minecraft:stone', count: 2 }],
        });
        assert.ok(Object.isFrozen(structure.shoppingList));
        assert.ok(Object.isFrozen(structure.shoppingList.entries));
        const validated = readValidatedSchematicTree(tree, '1.21.6', 'sponge', { registry: activeRegistry() });
        assert.deepEqual(validated.shoppingList, structure.shoppingList);
        assert.deepEqual(validated.warnings, []);
    });

    test('malformed, legacy, duplicate, air, and same-volume-stale summaries are nonfatal structured fallbacks', async () => {
        const cases = [
            ['wrong summary tag', [tag(3, 'MindcraftShoppingList', int(1))]],
            ['wrong schema', shoppingMetadata({ schema: 2 })],
            ['wrong target release', shoppingMetadata({ target: '1.21.5' })],
            ['wrong summary DataVersion', shoppingMetadata({ dataVersion: 1235 })],
            ['wrong State tag', shoppingMetadata({ entries: [['minecraft:stone', 1, { stateType: 3 }]] })],
            ['wrong Entries tag', shoppingMetadata({ listType: 3 })],
            ['duplicate states', shoppingMetadata({ entries: [['minecraft:stone', 1], ['minecraft:stone', 1]] })],
            ['air state', shoppingMetadata({ entries: [['minecraft:air', 1]] })],
            ['empty entries for occupied volume', shoppingMetadata({ entries: [] })],
            ['same-volume wrong state/count', shoppingMetadata({ entries: [['minecraft:dirt', 1]] })],
        ];
        for (const [label, metadata] of cases) {
            const tree = await parsed(spongeDocument({ metadata }));
            const result = readValidatedSchematicTree(tree, '1.21.6', 'sponge', { registry: activeRegistry() });
            assert.equal(result.shoppingList, undefined, label);
            assert.equal(result.warnings[0]?.code, 'shopping-list-invalid', label);
            assert.match(result.warnings[0]?.reason ?? '', /.+/, label);
            assert.equal(result.states[0].name, 'stone', label);
        }
        const legacy = readValidatedSchematicTree(await parsed(spongeDocument()),
            '1.21.6', 'sponge', { registry: activeRegistry() });
        assert.equal(legacy.shoppingList, undefined);
        assert.deepEqual(legacy.warnings, []);
    });

    test('empty summary is valid for an all-air grid, while malformed optional metadata cannot bypass fatal validation', async () => {
        const allAir = await parsed(spongeDocument({ palette: ['minecraft:air', 'minecraft:cave_air', 'minecraft:void_air'],
            blockData: [0, 1, 2], dims: [3, 1, 1], metadata: shoppingMetadata({ entries: [] }) }));
        const valid = readValidatedSchematicTree(allAir, '1.21.6', 'sponge', { registry: activeRegistry() });
        assert.deepEqual(valid.shoppingList.entries, []);
        assert.deepEqual(valid.warnings, []);

        const badSummary = await parsed(spongeDocument({ metadata: [tag(3, 'MindcraftShoppingList', int(1))] }));
        const badWire = await parsed(spongeDocument({ blockData: [1],
            metadata: [tag(3, 'MindcraftShoppingList', int(1))] }));
        assert.throws(() => readValidatedSchematicTree(badWire, '1.21.6', 'sponge', {
            registry: activeRegistry(),
        }), /out-of-range palette index/);
        const wrongRegistry = activeRegistry();
        delete wrongRegistry.blocksByName.stone;
        assert.throws(() => readValidatedSchematicTree(badSummary, '1.21.6', 'sponge', {
            registry: wrongRegistry,
        }), /absent from the active registry/);
        const wrongRootMetadata = await parsed(spongeDocument());
        wrongRootMetadata.value.Metadata = { type: 'int', value: 1 };
        assert.throws(() => validateSpongeStructure(wrongRootMetadata), /Metadata must be a compound/);
    });

    test('selected MCEdit maps own exact metadata first and discloses own zero fallback', async () => {
        const legacyBlocks = Object.assign(Object.create(null), {
            '1:0': 'minecraft:stone',
            '1:2': 'minecraft:oak_log[axis=y,waterlogged=false]',
        });
        const exact = readValidatedSchematicTree(await parsed(mceditDocument({ metadata: 2 })),
            '1.21.6', 'mcedit', { registry: activeRegistry(), legacyBlocks });
        assert.equal(exact.states[0].name, 'oak_log');
        assert.deepEqual(exact.warnings, []);

        const fallback = readValidatedSchematicTree(await parsed(mceditDocument({ metadata: 3 })),
            '1.21.6', 'mcedit', { registry: activeRegistry(), legacyBlocks });
        assert.equal(fallback.states[0].name, 'stone');
        assert.equal(fallback.warnings[0].code, 'legacy-metadata-zero-fallback');
        assert.equal(fallback.warnings[0].uncertainCells, 1);
    });

    test('legacy mappings must be own entries and missing mappings reject', async () => {
        const inherited = Object.create({ '1:0': 'minecraft:stone' });
        const inheritedTree = await parsed(mceditDocument());
        assert.throws(() => readValidatedSchematicTree(inheritedTree, '1.21.6', 'mcedit', {
            registry: activeRegistry(), legacyBlocks: inherited,
        }), /no own supported legacy mapping/);
        const missingTree = await parsed(mceditDocument({ id: 2, metadata: 4 }));
        assert.throws(() => readValidatedSchematicTree(missingTree,
            '1.21.6', 'mcedit', { registry: activeRegistry(), legacyBlocks: { '1:0': 'minecraft:stone' } }),
        /no own supported legacy mapping/);
    });

    test('release, DataVersion, and active block-state mismatches fail closed', async () => {
        const tree = await parsed(spongeDocument());
        assert.throws(() => readValidatedSchematicTree(tree, '1.21.6', 'sponge', {
            registry: activeRegistry(1235),
        }), /does not match active registry DataVersion/);
        assert.throws(() => readValidatedSchematicTree(tree, '1.21.6', 'sponge', {
            registry: activeRegistry(1234, '1.21.5'),
        }), /release must exactly match/);
        const invalidState = await parsed(spongeDocument({ palette: ['minecraft:oak_log[axis=q]'] }));
        assert.throws(() => readValidatedSchematicTree(invalidState,
            '1.21.6', 'sponge', { registry: activeRegistry() }), /inactive or invalid state/);
        const missingBlock = await parsed(mceditDocument());
        assert.throws(() => readValidatedSchematicTree(missingBlock, '1.21.6', 'mcedit', {
            registry: activeRegistry(), legacyBlocks: { '1:0': 'minecraft:missing' },
        }), /absent from the active registry/);
    });

    test('selected malformed structures never fall through to another format or injected reader', async () => {
        let spongeCalls = 0;
        let mceditCalls = 0;
        const readers = {
            sponge: () => { spongeCalls++; },
            mcedit: () => { mceditCalls++; },
        };
        const options = { registry: activeRegistry(), legacyBlocks: { '1:0': 'minecraft:stone' }, readers };
        const malformedSponge = await parsed(spongeDocument({ blockData: [1] }));
        assert.throws(() => readValidatedSchematicTree(malformedSponge,
            '1.21.6', 'sponge', options), /out-of-range palette index/);
        const wrongVersionMcedit = await parsed(mceditDocument({ dataVersion: 1235 }));
        assert.throws(() => readValidatedSchematicTree(wrongVersionMcedit,
            '1.21.6', 'mcedit', options), /does not match active registry DataVersion/);
        assert.equal(spongeCalls, 0);
        assert.equal(mceditCalls, 0);
        assert.throws(() => readValidatedSchematicTree({ type: 'compound', value: {} }, '1.21.6', 'sponge', options),
            /isolated tree returned by parseBoundedNbt/);
        const validTree = await parsed(spongeDocument());
        assert.throws(() => readValidatedSchematicTree(validTree, '1.21.6', 'legacy', options),
            /selected format must be sponge or mcedit/);
    });

    test('MCEdit structural validator rejects malformed arrays and incomplete WorldEdit offsets', async () => {
        const malformed = await parsed(mceditDocument({ offsets: true }));
        const offset = malformed.value.WEOffsetZ;
        delete malformed.value.WEOffsetZ;
        assert.throws(() => validateMcEditStructure(malformed), /WEOffsetZ must be an int/);
        malformed.value.WEOffsetZ = offset;
        assert.equal(validateMcEditStructure(malformed).format, 'mcedit');

        const wrongBlocks = await parsed(mceditDocument());
        wrongBlocks.value.Blocks.value.length = 0;
        assert.throws(() => validateMcEditStructure(wrongBlocks), /Blocks must be a byteArray matching/);
    });
})();


await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const { Buffer } = await import('node:buffer');
    const test = (await import('node:test')).default;
    const { createActiveRegistryAdapter } = await import('../../src/agent/library/schematic/registry.js');
    const { parseBoundedNbt } = await import('../../src/agent/library/schematic/nbt.js');
    const { readValidatedSchematicTree } = await import('../../src/agent/library/schematic/readers.js');

const concat = (...parts) => Buffer.concat(parts);
const byte = (value) => Buffer.from([value & 0xff]);
const short = (value) => { const out = Buffer.alloc(2); out.writeInt16BE(value); return out; };
const int = (value) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
const string = (value) => { const data = Buffer.from(value); const size = Buffer.alloc(2); size.writeUInt16BE(data.length); return concat(size, data); };
const tag = (type, name, payload) => concat(byte(type), string(name), payload);
const compound = (name, children) => tag(10, name, concat(...children, byte(0)));
const byteArray = (name, values) => tag(7, name, concat(int(values.length), Buffer.from(values)));
const intArray = (name, values) => tag(11, name, concat(int(values.length), ...values.map(int)));
const palette = [
    'minecraft:air', 'minecraft:stone', 'minecraft:oak_log[axis=x]',
    'minecraft:oak_log[axis=y]', 'minecraft:oak_log[axis=z]',
];
const blockIndices = [0, 1, 2, 3, 4, 0, 1, 2, 3, 4, 0, 1];

function spongeDocument({ offset = [2, -1, 3], anchor = [1, 0, 1], metadata = true } = {}) {
    const paletteTag = compound('Palette', palette.map((state, index) => tag(3, state, int(index))));
    const tags = [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(1234)),
        tag(2, 'Width', short(3)), tag(2, 'Height', short(2)), tag(2, 'Length', short(2)),
        tag(3, 'PaletteMax', int(palette.length)), paletteTag, byteArray('BlockData', blockIndices),
        intArray('Offset', offset)];
    if (metadata) tags.push(compound('Metadata', anchor === null ? [] : [intArray('MindcraftAnchor', anchor)]));
    return compound('', tags);
}

async function readSponge(options = {}) {
    const parsed = await parseBoundedNbt(spongeDocument(options), 'big');
    return readValidatedSchematicTree(parsed.parsed, '1.21.6', 'sponge', { registry: activeRegistry() });
}

function activeRegistry() {
    const blocksByName = Object.create(null);
    const blocksByStateId = [];
    let nextStateId = 0;
    function addBlock(name, propertiesList) {
        const propertyNames = [...new Set(propertiesList.flatMap((properties) => Object.keys(properties)))];
        const definition = { name, states: propertyNames.map((property) => ({ name: property,
            values: [...new Set(propertiesList.map((properties) => String(properties[property])))] })), schematicStates: [] };
        for (const properties of propertiesList) {
            const state = { stateId: nextStateId++, properties: { ...properties } };
            definition.schematicStates.push(state);
            blocksByStateId[state.stateId] = definition;
        }
        blocksByName[name] = definition;
    }
    addBlock('air', [{}]);
    addBlock('stone', [{}]);
    addBlock('oak_log', [{ axis: 'x' }, { axis: 'y' }, { axis: 'z' }]);
    const canonical = { blocksByName, blocksByStateId };
    const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry: canonical });
    return { release: '1.21.6', dataVersion: 1234, registry: canonical, adapter, blocksByName };
}

test('strict Sponge v2 reader preserves supported Offset and optional declared-grid anchor', async () => {
    const result = await readSponge();
    assert.deepEqual(result.offset, [2, -1, 3]);
    assert.deepEqual(result.anchor, [1, 0, 1]);
    assert.equal(result.indices.length, 12);
    assert.deepEqual(result.warnings, []);
});

test('third-party Sponge v2 without custom anchor uses implicit grid origin; malformed metadata rejects', async () => {
    const noAnchor = await readSponge({ offset: [-4, 2, 7], anchor: null, metadata: true });
    assert.deepEqual(noAnchor.offset, [-4, 2, 7]);
    assert.equal(Object.hasOwn(noAnchor, 'anchor'), false);

    const absentMetadata = await readSponge({ metadata: false });
    assert.equal(Object.hasOwn(absentMetadata, 'anchor'), false);
    const outsideGrid = await parseBoundedNbt(spongeDocument({ anchor: [3, 0, 0] }), 'big');
    assert.throws(() => readValidatedSchematicTree(outsideGrid.parsed, '1.21.6', 'sponge', {
        registry: activeRegistry(),
    }), /MindcraftAnchor must be within the declared grid/);
    const malformedAnchor = await parseBoundedNbt(spongeDocument({ anchor: [1, 0] }), 'big');
    assert.throws(() => readValidatedSchematicTree(malformedAnchor.parsed, '1.21.6', 'sponge', {
        registry: activeRegistry(),
    }), /Metadata\.MindcraftAnchor.*intArray of three signed integers/);
});

})();


await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const { Buffer } = await import('node:buffer');
    const { spawnSync } = await import('node:child_process');
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const { gzipSync, gunzipSync } = await import('node:zlib');
    const test = (await import('node:test')).default;
    const process = await import('node:process');
    const minecraftData = (await import('minecraft-data')).default;
    const { buildCommand, executeCommand } = await import('../../src/agent/commands/index.js');
    const { validateSpongeStructure } = await import('../../src/agent/library/schematic/formats.js');
    const { createActiveRegistryAdapter } = await import('../../src/agent/library/schematic/registry.js');
    const { parseBoundedNbt } = await import('../../src/agent/library/schematic/nbt.js');
    const { readValidatedSchematicTree } = await import('../../src/agent/library/schematic/readers.js');

{
const here = path.dirname(fileURLToPath(import.meta.url));
const compilerRoot = path.resolve(here, '../../../mindcraft-schems');
const fixtureProducer = path.join(compilerRoot, 'tests', 'emit_runtime_fixture.py');

function discoverPython() {
    const candidates = process.env.SCHEMATIC_COMPILER_PYTHON
        ? [process.env.SCHEMATIC_COMPILER_PYTHON] : ['python3', 'python'];
    for (const command of candidates) {
        const result = spawnSync(command, ['--version'], { encoding: 'utf8' });
        if (!result.error && result.status === 0) return command;
    }
    throw new Error(`Python interpreter unavailable; set SCHEMATIC_COMPILER_PYTHON or install python3 (checked: ${candidates.join(', ')})`);
}

function emitFixture(args = [], input = '') {
    const python = discoverPython();
    const result = spawnSync(python, [fixtureProducer, ...args], {
        cwd: compilerRoot,
        input,
        maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0,
        `compiler fixture producer failed (${python}): ${result.stderr?.toString('utf8') ?? ''}`);
    assert.ok(result.stdout.length > 0, 'fixture producer returns schematic bytes on stdout');
    return result.stdout;
}

function discoverSupportedActiveRegistry() {
    const releases = minecraftData.versions?.pc ?? [];
    for (const declared of releases) {
        const release = declared.minecraftVersion;
        if (typeof release !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(release)) continue;
        const data = minecraftData(release);
        const dataVersion = data?.version?.dataVersion ?? declared.dataVersion;
        if (!data || !Number.isSafeInteger(dataVersion) || dataVersion <= 0) continue;
        const blocks = Object.values(data.blocksByName ?? {}).filter((block) =>
            block && typeof block.name === 'string' && Array.isArray(block.states) && block.states.length === 0 &&
            Number.isSafeInteger(block.defaultState) && Array.isArray(block.drops) && block.drops.length === 1 &&
            data.items?.[block.drops[0]]?.name === block.name &&
            data.itemsByName?.[block.name] === data.items[block.drops[0]])
            .sort((left, right) => left.name.localeCompare(right.name));
        if (!blocks.length) continue;

        const source = blocks[0];
        const block = { ...source, schematicStates: [{ stateId: source.defaultState, properties: {} }] };
        const registry = {
            version: data.version ?? { dataVersion },
            items: data.items,
            itemsByName: data.itemsByName,
            blocksByName: Object.assign(Object.create(null), { [block.name]: block }),
            blocksByStateId: Object.assign(Object.create(null), { [block.defaultState]: block }),
        };
        return { release, dataVersion, block, registry };
    }
    throw new Error('No installed minecraft-data release has a canonical one-state block with an exact matching item drop');
}

function corruptOnlySummaryTarget(encoded, release) {
    const compressed = encoded[0] === 0x1f && encoded[1] === 0x8b;
    const nbt = compressed ? gunzipSync(encoded) : encoded;
    const text = nbt.toString('latin1');
    const index = text.lastIndexOf(release);
    assert.ok(index >= 0, 'production output contains its exact target release in summary metadata');
    const final = release.at(-1);
    const replacement = `${release.slice(0, -1)}${final === '9' ? '8' : '9'}`;
    const changed = Buffer.from(`${text.slice(0, index)}${replacement}${text.slice(index + release.length)}`, 'latin1');
    return compressed ? gzipSync(changed) : changed;
}

function withCountedBlockLookup(registry) {
    const definitions = registry.blocksByName;
    let reads = 0;
    const counted = { ...registry };
    Object.defineProperty(counted, 'blocksByName', {
        enumerable: true,
        get() { reads++; return definitions; },
    });
    return { registry: counted, get reads() { return reads; } };
}

async function runPreview(root, bytes, fixture) {
    const directory = path.join(root, 'compiler-integration', 'encoder-output');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, `${fixture.release}.schem`), bytes);

    const counted = withCountedBlockLookup(fixture.registry);
    const bot = {
        version: fixture.release,
        registry: counted.registry,
        game: { gameMode: 'survival' },
        entity: { position: { x: 0, y: 64, z: 0 } },
        inventory: { items: () => [{ type: fixture.block.drops[0], name: fixture.block.name, count: 1 }] },
        output: '',
        blockAt() { assert.fail('materials preview must not query world blocks'); },
        placeBlock() { assert.fail('materials preview must not place blocks'); },
    };
    const agent = { bot, actions: { async runAction(_label, action) {
        bot.output = '';
        await action();
        const message = bot.output;
        bot.output = '';
        return { message: `Action output:\n${message}`, interrupted: false, timedout: false };
    } } };
    const result = await executeCommand(agent, buildCommand('!previewSchematicMaterials', {
        pack: 'compiler-integration', name: 'encoder-output',
    }));
    return { result, reads: counted.reads };
}

test('production compiler output parses as Sponge v2 and synthetic identity remains release-rejected', async () => {
    const bytes = emitFixture(['--target-version', 'fixture_gamma']);
    const { parsed } = await parseBoundedNbt(bytes, 'big');
    const structure = validateSpongeStructure(parsed, { release: 'fixture_gamma' });
    assert.equal(structure.version, 2);
    assert.equal(structure.dataVersion, 1003);
    assert.equal(structure.shoppingList.targetVersion, 'fixture_gamma');
    assert.equal(structure.shoppingList.dataVersion, structure.dataVersion);

    const frequencies = new Map();
    for (const paletteIndex of structure.indices) {
        const state = structure.states[paletteIndex];
        if (!/^minecraft:(?:air|cave_air|void_air)(?:\[|$)/.test(state)) {
            frequencies.set(state, (frequencies.get(state) ?? 0) + 1);
        }
    }
    const expected = [...frequencies].sort(([left], [right]) => left.localeCompare(right))
        .map(([state, count]) => ({ state, count }));
    assert.deepEqual(structure.shoppingList.entries, expected,
        'summary counts equal independently recounted migrated target cells, not palette membership');
    assert.ok(expected.length > 0, 'fixture exercises at least one non-air migrated target state');
    assert.throws(() => readValidatedSchematicTree(parsed, 'fixture_gamma', 'sponge', {
        registry: { release: 'fixture_gamma', dataVersion: structure.dataVersion },
    }), /exact Java release required/);
});

test('production encoder exact-release fixture matches the full-grid fallback through runtime preview', async (t) => {
    const fixture = discoverSupportedActiveRegistry();
    const adapter = createActiveRegistryAdapter({ version: fixture.release, registry: fixture.registry });
    assert.equal(adapter.release, fixture.release);
    assert.equal(adapter.registry, fixture.registry);

    const structure = {
        size: [2, 1, 1],
        blocks: [0, 1].map((x) => ({ pos: [x, 0, 0], state: {
            Name: `minecraft:${fixture.block.name}`, Properties: {},
        } })),
    };
    const encoded = emitFixture([
        '--target-version', fixture.release, '--data-version', String(fixture.dataVersion),
    ], JSON.stringify(structure));
    const parsed = await parseBoundedNbt(encoded, 'big');
    const validated = readValidatedSchematicTree(parsed.parsed, fixture.release, 'sponge', {
        registry: { release: fixture.release, registry: fixture.registry },
    });
    assert.deepEqual(validated.shoppingList, {
        targetVersion: fixture.release,
        dataVersion: fixture.dataVersion,
        entries: [{ state: `minecraft:${fixture.block.name}`, count: 2 }],
    });

    const fallbackBytes = corruptOnlySummaryTarget(encoded, fixture.release);
    const fallbackParsed = await parseBoundedNbt(fallbackBytes, 'big');
    const fallbackValidated = readValidatedSchematicTree(fallbackParsed.parsed, fixture.release, 'sponge', {
        registry: { release: fixture.release, registry: fixture.registry },
    });
    assert.equal(fallbackValidated.shoppingList, undefined);
    assert.deepEqual(fallbackValidated.warnings.map(({ code }) => code), ['shopping-list-invalid']);

    const originalSchematicsDir = process.env.SCHEMATICS_DIR;
    const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'compiler-shopping-runtime-'));
    process.env.SCHEMATICS_DIR = temporaryRoot;
    t.after(async () => {
        if (originalSchematicsDir === undefined) delete process.env.SCHEMATICS_DIR;
        else process.env.SCHEMATICS_DIR = originalSchematicsDir;
        await fs.rm(temporaryRoot, { recursive: true, force: true });
    });

    const fast = await runPreview(temporaryRoot, encoded, fixture);
    const fallback = await runPreview(temporaryRoot, fallbackBytes, fixture);
    assert.match(fast.result, new RegExp(`required 2, available 1, shortfall 1`));
    assert.match(fallback.result, new RegExp(`required 2, available 1, shortfall 1`));
    assert.equal(fast.result, fallback.result, 'summary and scanner previews render equivalent requirements');
    assert.equal(fast.reads, 3, 'fast path validates palette and resolves the summary without per-cell scanning');
    assert.ok(fallback.reads > fast.reads, 'metadata fallback performs the complete per-cell registry scan');
});
}

})();
