// Tests configuration, catalogs, registries, NBT, schematic formats, and transforms.

// Original source: config.test.mjs; local scope preserves suite-level fixture isolation.
await (async () => {
    const test = (await import('node:test')).default;
    const assert = (await import('node:assert/strict')).default;
    const fs = (await import('node:fs/promises')).default;
    const os = (await import('node:os')).default;
    const path = (await import('node:path')).default;
    const { DEFAULT_SCHEMATICS_DIR, RUNTIME_ROOT, resolveSchematicsDirectory } = await import('../../src/agent/library/schematic/config.js');
    const { discoverSchematics } = await import('../../src/agent/library/schematic/catalog.js');
    const { createActiveRegistryAdapter, requireExactJavaRelease } = await import('../../src/agent/library/schematic/registry.js');

    test('SCHEMATICS_DIR environment value overrides configuration', () => {
        assert.equal(resolveSchematicsDirectory({
            env: { SCHEMATICS_DIR: 'external-content' },
            config: { schematics_dir: 'configured-content' },
        }), path.join(RUNTIME_ROOT, 'external-content'));
    });

    test('configured relative paths resolve from the runtime root', () => {
        assert.equal(resolveSchematicsDirectory({
            env: {},
            config: { schematics_dir: 'configured-content' },
        }), path.join(RUNTIME_ROOT, 'configured-content'));
    });

    test('default content path is rooted at the runtime repository rather than the working directory', () => {
        const alternateRuntimeRoot = path.join(RUNTIME_ROOT, 'test-fixture-runtime-root');
        assert.equal(DEFAULT_SCHEMATICS_DIR, path.join(RUNTIME_ROOT, 'schematics', 'packs'));
        assert.equal(resolveSchematicsDirectory({
            env: {},
            config: {},
            projectRoot: alternateRuntimeRoot,
        }), path.join(alternateRuntimeRoot, 'schematics', 'packs'));
    });

    test('blank overrides fall through to the tracked runtime pack directory', () => {
        assert.equal(resolveSchematicsDirectory({ env: {}, config: {} }), DEFAULT_SCHEMATICS_DIR);
        assert.equal(resolveSchematicsDirectory({
            env: { SCHEMATICS_DIR: '   ' },
            config: { schematics_dir: '' },
        }), DEFAULT_SCHEMATICS_DIR);
    });

    test('the empty default pack directory stays empty and never searches the former scratch path', async (t) => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-default-root-'));
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        const defaultDirectory = path.join(root, 'schematics', 'packs');
        const formerDirectory = path.join(root, 'tmp', 'schematics');
        await fs.mkdir(defaultDirectory, { recursive: true });
        await fs.writeFile(path.join(defaultDirectory, '.gitkeep'), '');
        await fs.mkdir(formerDirectory, { recursive: true });
        await fs.mkdir(path.join(formerDirectory, 'legacy-pack', 'legacy-schematic'), { recursive: true });

        const catalog = await discoverSchematics({ env: {}, config: {}, projectRoot: root });
        assert.equal(catalog.directory, defaultDirectory);
        assert.deepEqual(catalog.entries, []);
        assert.equal(catalog.warnings[0].code, 'empty-directory');
    });

    test('the former scratch directory remains selectable explicitly through settings', () => {
        assert.equal(resolveSchematicsDirectory({
            env: {},
            config: { schematics_dir: 'tmp/schematics' },
        }), path.join(RUNTIME_ROOT, 'tmp', 'schematics'));
    });

    test('absolute overrides are preserved', () => {
        const absoluteDirectory = path.resolve(RUNTIME_ROOT, '..', 'external-schematics');
        assert.equal(resolveSchematicsDirectory({
            env: { SCHEMATICS_DIR: absoluteDirectory },
            config: {},
        }), absoluteDirectory);
    });

    test('exact Java release validation rejects aliases and non-release identifiers', () => {
        assert.equal(requireExactJavaRelease('1.21.6'), '1.21.6');
        assert.equal(requireExactJavaRelease('1.21'), '1.21');
        assert.equal(requireExactJavaRelease('1.8.9'), '1.8.9');
        assert.equal(requireExactJavaRelease('9.123.45'), '9.123.45');
        for (const version of ['auto', 'latest', '1.21.x', '1.21.6-pre1', '24w14a', '767',
            '01.21', '1.021', '1.21.6.1', '1.21\n', '', null]) {
            assert.throws(() => requireExactJavaRelease(version), /exact Java release required/);
        }
    });

    test('active registry adapter retains the bot registry identity and reads its own entries', () => {
        const stone = { name: 'stone', id: 1 };
        const registry = {
            blocksByName: Object.assign(Object.create({ inherited: { name: 'wrong' } }), { stone }),
            blocksByStateId: [stone],
        };
        const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry });

        assert.equal(adapter.release, '1.21.6');
        assert.equal(adapter.registry, registry);
        assert.equal(adapter.getBlockByName('stone'), stone);
        assert.equal(adapter.getBlockByName('inherited'), undefined);
        assert.equal(adapter.getBlockByStateId(0), stone);
        assert.equal(adapter.getBlockByStateId(-1), undefined);
        assert.equal(Object.isFrozen(adapter), true);
    });

    test('active registry adapter accepts an exact two-component release', () => {
        const registry = {};
        const adapter = createActiveRegistryAdapter({ version: '1.21', registry });
        assert.equal(adapter.release, '1.21');
        assert.equal(adapter.registry, registry);
    });

    test('active registry adapter rejects a missing or invalid bot release or registry', () => {
        for (const version of [undefined, 'auto', '1.21.x', '1.21\n']) {
            assert.throws(() => createActiveRegistryAdapter({ version, registry: {} }), /exact Java release required/);
        }
        assert.throws(() => createActiveRegistryAdapter({ version: '1.21.6' }), /active bot registry required/);
    });
})();

// Parser regressions for bounded elevation grammar; kept separate from format fixtures.
await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const test = (await import('node:test')).default;
    const { parseSchematicRequest } = await import('../../src/agent/commands/schematic-request.js');

    const english = [
        (n) => `at height ${n}`,
        (n) => `lift ${n}`,
        (n) => `elevate ${n}`,
        (n) => `elevation ${n}`,
        (n) => `altitude ${n}`,
        (n) => `${n} blocks high`,
        (n) => `${n} blocks above ground`,
        (n) => `in the air ${n}`,
    ];
    const ukrainian = [
        (n) => `на висоті ${n}`,
        (n) => `підніми на ${n}`,
        (n) => `підняти на ${n}`,
        (n) => `висота ${n}`,
        (n) => `на ${n} блоків вгору`,
        (n) => `у повітрі на ${n}`,
    ];
    const parse = (message) => parseSchematicRequest(message, { botName: 'Andy', knownBotNames: ['Alex'] });
    const parseDirect = (message) => parseSchematicRequest(message, { botName: 'Andy', knownBotNames: ['Alex'], direct: true });

    test('missing channel intent stays public-safe while direct intent accepts unprefixed natural forms', () => {
        assert.deepEqual(parse('build pack1/hall'), { kind: 'no-match' });
        assert.deepEqual(parse('find a spot for pack1/hall'), { kind: 'no-match' });

        assert.deepEqual(parseDirect('build pack1/hall'), {
            kind: 'request', commandName: '!buildSchematic', params: { pack: 'pack1', name: 'hall' },
        });
        assert.deepEqual(parseDirect('find a spot for pack1/hall'), {
            kind: 'request', commandName: '!findSchematicSite', params: { pack: 'pack1', name: 'hall' },
        });
        assert.deepEqual(parseDirect('where can you build #04 from pack1'), {
            kind: 'request', commandName: '!findSchematicSite', params: { pack: 'pack1', prefix: '04' },
        });
        assert.deepEqual(parseDirect('continue the last schematic'), {
            kind: 'request', commandName: '!continueSchematic', params: {},
        });
    });

    test('direct requests may optionally address this bot without changing the parsed request', () => {
        assert.deepEqual(parseDirect('Andy, build pack1/hall clearing facing west search=true at 1 64 -2'),
            parseDirect('build pack1/hall clearing facing west search=true at 1 64 -2'));
        assert.equal(parseDirect('Alex, build pack1/hall').kind, 'other-bot');
        assert.deepEqual(parseDirect('Unknown, build pack1/hall'), { kind: 'no-match' });
    });

    test('direct parsing retains named-command grammar and ignores unrelated conversation', () => {
        assert.deepEqual(parseDirect('build #02 from pack1 rotated south at x=-4 y=70 z=9'), {
            kind: 'request', commandName: '!buildSchematic',
            params: { pack: 'pack1', prefix: '02', orientation: 'south', x: -4, y: 70, z: 9 },
        });
        assert.deepEqual(parseDirect('Could you build pack1/hall?'), { kind: 'no-match' });
        assert.deepEqual(parseDirect('hello, how are you?'), { kind: 'no-match' });
        assert.deepEqual(parse('!buildSchematic pack1 hall'), {
            kind: 'request', commandName: '!buildSchematic', params: { pack: 'pack1', name: 'hall' },
        });
    });

    test('every English and Ukrainian elevation phrase parses for builds and addressed finders', () => {
        for (const phrase of [...english, ...ukrainian]) {
            for (const render of [phrase, (number) => phrase(number).toLocaleUpperCase()]) {
                const text = render(17);
                assert.deepEqual(parse(`Andy, build pack1/hall ${text}`), {
                    kind: 'request', commandName: '!buildSchematic', params: { pack: 'pack1', name: 'hall', elevation: 17 },
                }, `build: ${text}`);
                assert.deepEqual(parse(`Andy, find pack1/hall ${text}`), {
                    kind: 'request', commandName: '!findSchematicSite', params: { pack: 'pack1', name: 'hall', elevation: 17 },
                }, `finder: ${text}`);
            }
        }
    });

    test('elevation and lift assignments canonicalize equal aliases and enforce inclusive bounds', () => {
        for (const elevation of [0, 128]) {
            for (const command of ['build', 'find']) {
                const parsed = parse(`Andy, ${command} pack1/hall elevation=${elevation} lift=${elevation}`);
                assert.equal(parsed.kind, 'request');
                assert.equal(parsed.params.elevation, elevation);
                assert.equal(Object.hasOwn(parsed.params, 'lift'), false);
            }
        }
        assert.deepEqual(parse('!buildSchematic pack1 hall elevation=7 lift=7'), {
            kind: 'request', commandName: '!buildSchematic', params: { pack: 'pack1', name: 'hall', elevation: 7 },
        });
    });

    test('conflicting elevation aliases and mixed natural-language phrases fail closed', () => {
        for (const message of [
            'Andy, build pack1/hall elevation=4 lift=5',
            'Andy, find pack1/hall lift=4 elevation=5',
            'Andy, build pack1/hall lift 4 elevation 5',
            'Andy, find pack1/hall на висоті 4 lift 5',
        ]) {
            assert.equal(parse(message).kind, 'error', message);
        }
    });

    test('malformed, missing, fractional, unsafe, and out-of-range elevation numbers are rejected', () => {
        for (const number of ['-1', '+1', '1.5', '1e2', 'NaN', '9007199254740992', '129']) {
            for (const command of ['build', 'find']) {
                const parsed = parse(`Andy, ${command} pack1/hall lift ${number}`);
                assert.equal(parsed.kind, 'error', `${command} lift ${number}`);
            }
        }
        for (const message of [
            'Andy, build pack1/hall at height',
            'Andy, find pack1/hall у повітрі на',
            'Andy, build pack1/hall на висоті 129',
            'Andy, find pack1/hall altitude 1.25',
            'Andy, build pack1/hall на 1.5 блоків вгору',
        ]) assert.equal(parse(message).kind, 'error', message);
    });

    test('phrase matching has token boundaries and preserves selectors, coordinates, raise, and unrelated chat', () => {
        assert.deepEqual(parse('Andy, build pack1/at-height raise at 1 64 -2'), {
            kind: 'request', commandName: '!buildSchematic',
            params: { pack: 'pack1', name: 'at-height', mode: 'raise', x: 1, y: 64, z: -2 },
        });
        assert.deepEqual(parse('Andy, build pack1/lift at 1 64 -2 elevation 3 raise'), {
            kind: 'request', commandName: '!buildSchematic',
            params: { pack: 'pack1', name: 'lift', x: 1, y: 64, z: -2, elevation: 3, mode: 'raise' },
        });
        for (const text of [
            'Andy, build pack1/hall lifted 4',
            'Andy, build pack1/hall altitude4',
            'Andy, build pack1/hall 5blocks high',
            'Andy, build pack1/hall in the airborne 4',
        ]) assert.equal(parse(text).kind, 'error', text);
        assert.equal(parse('Alex, build pack1/hall lift 4').kind, 'other-bot');
        assert.deepEqual(parse('Andy, can you lift this box?'), { kind: 'no-match' });
        assert.deepEqual(parse('Someone, build pack1/hall lift 4'), { kind: 'no-match' });
    });
})();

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

// Original source: catalog.test.mjs; local scope preserves suite-level fixture isolation.
await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const { Buffer } = await import('node:buffer');
    const fs = (await import('node:fs/promises')).default;
    const path = (await import('node:path')).default;
    const test = (await import('node:test')).default;
    const { discoverSchematics, selectSchematic, selectSchematicByPrefix } = await import('../../src/agent/library/schematic/catalog.js');
    const { RUNTIME_ROOT } = await import('../../src/agent/library/schematic/config.js');

    const byte = (value) => Buffer.from([value & 0xff]);
    const int = (value) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
    const short = (value) => { const out = Buffer.alloc(2); out.writeInt16BE(value); return out; };
    const string = (value) => {
        const data = Buffer.from(value);
        const length = Buffer.alloc(2);
        length.writeUInt16BE(data.length);
        return Buffer.concat([length, data]);
    };
    const tag = (type, name, payload) => Buffer.concat([byte(type), string(name), payload]);
    const compound = (name, children) => tag(10, name, Buffer.concat([...children, byte(0)]));
    const byteArray = (name, values) => tag(7, name, Buffer.concat([int(values.length), Buffer.from(values)]));

    async function createFixture(t) {
        const tempParent = path.join(RUNTIME_ROOT, 'tmp');
        await fs.mkdir(tempParent, { recursive: true });
        const root = await fs.mkdtemp(path.join(tempParent, 'schematic-catalog-test-'));
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        return root;
    }

    async function addSchematic(root, pack, name, release, extension = '.schem') {
        const file = path.join(root, pack, name, `${release}${extension}`);
        await fs.mkdir(path.dirname(file), { recursive: true });
        const document = extension === '.schematic'
            ? compound('', [tag(3, 'DataVersion', int(1234)), tag(2, 'Width', short(1)),
                tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
                byteArray('Blocks', [1]), byteArray('Data', [0])])
            : compound('', [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(1234)),
                tag(2, 'Width', short(1)), tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
                tag(3, 'PaletteMax', int(1)), compound('Palette', [tag(3, 'minecraft:stone', int(0))]),
                byteArray('BlockData', [0])]);
        await fs.writeFile(file, document);
        return file;
    }

    test('environment SCHEMATICS_DIR takes precedence and catalogs synthetic packs and exact releases', async (t) => {
        const root = await createFixture(t);
        const environmentDirectory = path.join(root, 'environment');
        const configuredDirectory = path.join(root, 'configured');
        await addSchematic(environmentDirectory, 'pack-alpha', 'house', '1.20.4');
        await addSchematic(environmentDirectory, 'pack-alpha', 'house', '1.21.6');
        await addSchematic(environmentDirectory, 'pack-beta', 'tower', '1.21');
        await addSchematic(configuredDirectory, 'ignored-pack', 'wrong-source', '1.21.6');

        const catalog = await discoverSchematics({
            env: { SCHEMATICS_DIR: environmentDirectory },
            config: { schematics_dir: configuredDirectory },
            projectRoot: RUNTIME_ROOT,
        });

        assert.equal(catalog.directory, await fs.realpath(environmentDirectory));
        assert.deepEqual(catalog.entries.map(({ pack, name, version }) => `${pack}/${name}@${version}`), [
            'pack-alpha/house@1.20.4',
            'pack-alpha/house@1.21.6',
            'pack-beta/tower@1.21',
        ]);
        assert.deepEqual(catalog.warnings, []);
        assert.equal(selectSchematic(catalog, { pack: 'pack-alpha', name: 'house', version: '1.21.6' }).version, '1.21.6');
    });

    test('configured relative paths resolve through the shared directory configuration', async (t) => {
        const root = await createFixture(t);
        await addSchematic(root, 'pack-three', 'bridge', '1.20');
        const relative = path.relative(RUNTIME_ROOT, root);

        const catalog = await discoverSchematics({
            env: {},
            config: { schematics_dir: relative },
            projectRoot: RUNTIME_ROOT,
        });

        assert.equal(catalog.directory, await fs.realpath(root));
        assert.equal(catalog.entries[0].pack, 'pack-three');
    });

    test('missing and empty optional directories return distinct structured warnings', async (t) => {
        const root = await createFixture(t);
        const missing = await discoverSchematics({ env: { SCHEMATICS_DIR: path.join(root, 'missing') }, config: {}, projectRoot: RUNTIME_ROOT });
        const empty = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        assert.deepEqual(missing.entries, []);
        assert.equal(missing.warnings[0].code, 'missing-directory');
        assert.deepEqual(empty.entries, []);
        assert.equal(empty.warnings[0].code, 'empty-directory');
    });

    test('selection honors pack, exact release and format without fallback', async (t) => {
        const root = await createFixture(t);
        await addSchematic(root, 'pack-one', 'hall', '1.20.4', '.schem');
        await addSchematic(root, 'pack-one', 'hall', '1.20.4', '.schematic');
        const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: 'hall', version: '1.20.4' }), /ambiguous/);
        assert.equal(selectSchematic(catalog, {
            pack: 'pack-one', name: 'hall', version: '1.20.4', format: 'mcedit',
        }).format, 'mcedit');
        assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: 'hall', version: '1.20' }), /unavailable/);
        assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: 'hall', version: 'latest' }), /exact Java release required/);
        assert.throws(() => selectSchematic(catalog, { pack: '../pack-one', name: 'hall', version: '1.20.4' }), /safe pack name required/);
        assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: '../hall', version: '1.20.4' }), /safe schematic name required/);
    });

    test('catalog ingress rejects symlink roots, pack paths and schematic files', async (t) => {
        const root = await createFixture(t);
        const outside = path.join(root, 'outside');
        await addSchematic(outside, 'pack-outside', 'house', '1.21.6');
        const content = path.join(root, 'content');
        await fs.mkdir(content);
        const linkedRoot = path.join(root, 'linked-root');
        await fs.symlink(content, linkedRoot, 'dir');
        await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: linkedRoot }, config: {}, projectRoot: RUNTIME_ROOT }), /symbolic link/);

        const linkedPack = path.join(content, 'pack-link');
        await fs.symlink(outside, linkedPack, 'dir');
        await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: content }, config: {}, projectRoot: RUNTIME_ROOT }), /symbolic link/);
        await fs.unlink(linkedPack);

        const packPath = path.join(content, 'pack-file');
        const assetPath = path.join(packPath, 'house');
        await fs.mkdir(assetPath, { recursive: true });
        await fs.symlink(path.join(outside, 'pack-outside', 'house', '1.21.6.schem'), path.join(assetPath, '1.21.6.schem'));
        await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: content }, config: {}, projectRoot: RUNTIME_ROOT }), /symbolic link/);
    });

    test('catalog ingress rejects version aliases instead of treating them as variants', async (t) => {
        const root = await createFixture(t);
        const alias = path.join(root, 'pack-one', 'house', 'latest.schem');
        await fs.mkdir(path.dirname(alias), { recursive: true });
        await fs.writeFile(alias, 'not a release variant');

        await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT }), /exact Java release required/);
    });


    test('catalog validates each configured root and child path once', async (t) => {
        const root = await createFixture(t);
        const file = await addSchematic(root, 'pack-two', 'tower', '1.20.4');
        const asset = path.dirname(file);
        const pack = path.dirname(asset);
        const ignored = path.join(asset, 'notes.txt');
        await fs.writeFile(ignored, 'not a schematic');
        const calls = new Map();
        const lstat = fs.lstat.bind(fs);
        t.mock.method(fs, 'lstat', (candidate, ...args) => {
            calls.set(candidate, (calls.get(candidate) ?? 0) + 1);
            return lstat(candidate, ...args);
        });

        const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        assert.equal(catalog.entries.length, 1);
        for (const candidate of [root, pack, asset, file, ignored]) {
            assert.equal(calls.get(candidate), 1, `expected one lstat for ${candidate}`);
        }
    });

    test('catalog rejects symlink ancestors, asset directories and ignored or dangling entries', async (t) => {
        const root = await createFixture(t);
        const content = path.join(root, 'content');
        const pack = path.join(content, 'pack-two');
        const asset = path.join(pack, 'tower');
        await fs.mkdir(asset, { recursive: true });
        const options = (directory) => ({ env: { SCHEMATICS_DIR: directory }, config: {}, projectRoot: RUNTIME_ROOT });
        const linkedAncestor = path.join(root, 'linked-ancestor');
        await fs.symlink(content, linkedAncestor, 'dir');
        await assert.rejects(discoverSchematics(options(path.join(linkedAncestor, 'pack-two'))), /symbolic link/);

        const linkedAsset = path.join(pack, 'linked-asset');
        await fs.symlink(asset, linkedAsset, 'dir');
        await assert.rejects(discoverSchematics(options(content)), /symbolic link/);
        await fs.unlink(linkedAsset);

        const ignoredLink = path.join(asset, 'notes.txt');
        await fs.symlink(path.join(root, 'missing'), ignoredLink);
        await assert.rejects(discoverSchematics(options(content)), /symbolic link/);
    });

    test('numeric filename prefixes are pack-scoped strings with leading zeros preserved', async (t) => {
        const root = await createFixture(t);
        await addSchematic(root, 'pack1', '02_bee_hot_air_balloon', '1.21.6');
        await addSchematic(root, 'pack1', '020_wrong_prefix', '1.21.6');
        await addSchematic(root, 'pack1', '2_without_zero', '1.21.6');
        await addSchematic(root, 'pack2', '02_other_pack', '1.21.6');
        const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        const selected = selectSchematicByPrefix(catalog, { pack: 'pack1', prefix: '02' });
        assert.equal(selected.pack, 'pack1');
        assert.equal(selected.name, '02_bee_hot_air_balloon');
        assert.equal(selected.version, '1.21.6');
        assert.equal(selected.format, 'sponge');
        assert.equal(selectSchematic(catalog, {
            pack: 'pack1', name: '02_bee_hot_air_balloon', version: '1.21.6',
        }).name, '02_bee_hot_air_balloon');
        assert.equal(selectSchematicByPrefix(catalog, { pack: 'pack1', prefix: '2' }).name, '2_without_zero');
        assert.throws(() => selectSchematicByPrefix(catalog, { pack: 'pack1', prefix: '03' }), /no schematic filename/);
        assert.throws(() => selectSchematicByPrefix(catalog, { pack: 'missing-pack', prefix: '02' }), /in pack missing-pack/);
        assert.throws(() => selectSchematicByPrefix(catalog, { pack: 'pack1', prefix: 2 }), /prefix required as a string/);
        assert.throws(() => selectSchematicByPrefix(catalog, { pack: '../pack1', prefix: '02' }), /safe pack name required/);
    });

    test('numeric prefix resolution refuses filename collisions and lists actionable variants', async (t) => {
        const root = await createFixture(t);
        await addSchematic(root, 'pack-one', '04_pagoda', '1.20.4');
        await addSchematic(root, 'pack-one', '04_tower', '1.20.4');
        const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        assert.throws(() => selectSchematicByPrefix(catalog, { pack: 'pack-one', prefix: '04' }), (error) => {
            assert.match(error.message, /ambiguous/);
            assert.match(error.message, /specify a release and\/or format/);
            assert.match(error.message, /04_pagoda@1\.20\.4 \(sponge\)/);
            assert.match(error.message, /04_tower@1\.20\.4 \(sponge\)/);
            return true;
        });
        assert.throws(() => selectSchematicByPrefix(catalog, {
            pack: 'pack-one', prefix: '04', release: '1.20.4', format: 'sponge',
        }), /ambiguous/);
    });

    test('numeric prefix collisions across releases and formats require explicit filters', async (t) => {
        const root = await createFixture(t);
        await addSchematic(root, 'pack-one', '07_gazebo', '1.20.4', '.schem');
        await addSchematic(root, 'pack-one', '07_gazebo', '1.21.6', '.schem');
        await addSchematic(root, 'pack-one', '07_bridge', '1.21.6', '.schem');
        const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        assert.throws(() => selectSchematicByPrefix(catalog, { pack: 'pack-one', prefix: '07' }), /ambiguous.*specify a release and\/or format/);
        assert.throws(() => selectSchematicByPrefix(catalog, {
            pack: 'pack-one', prefix: '07', format: 'sponge',
        }), /ambiguous/);
        const releaseSelected = selectSchematicByPrefix(catalog, {
            pack: 'pack-one', prefix: '07', release: '1.20.4', format: 'sponge',
        });
        assert.equal(releaseSelected.name, '07_gazebo');
        assert.equal(releaseSelected.version, '1.20.4');
        assert.equal(releaseSelected.format, 'sponge');
        assert.throws(() => selectSchematicByPrefix(catalog, {
            pack: 'pack-one', prefix: '07', release: '1.19', format: 'sponge',
        }), /no schematic filename.*release 1\.19.*format sponge/);

        const formatRoot = await createFixture(t);
        await addSchematic(formatRoot, 'pack-two', '08_shed', '1.21.6', '.schem');
        await addSchematic(formatRoot, 'pack-two', '08_shed', '1.21.6', '.schematic');
        const formatCatalog = await discoverSchematics({ env: { SCHEMATICS_DIR: formatRoot }, config: {}, projectRoot: RUNTIME_ROOT });
        assert.throws(() => selectSchematicByPrefix(formatCatalog, {
            pack: 'pack-two', prefix: '08', release: '1.21.6',
        }), /ambiguous.*specify a release and\/or format/);
        assert.equal(selectSchematicByPrefix(formatCatalog, {
            pack: 'pack-two', prefix: '08', release: '1.21.6', format: 'mcedit',
        }).format, 'mcedit');
    });
})();

// Original source: registry.test.mjs; local scope preserves suite-level fixture isolation.
await (async () => {
    const { Buffer } = await import('node:buffer');
    const fs = (await import('node:fs/promises')).default;
    const os = (await import('node:os')).default;
    const path = (await import('node:path')).default;
    const test = (await import('node:test')).default;
    const assert = (await import('node:assert/strict')).default;
    const minecraftData = (await import('minecraft-data')).default;
    const { createActiveRegistryAdapter, previewSchematicMaterials, previewSchematicShoppingList, resolveCanonicalBlockStates } = await import('../../src/agent/library/schematic/registry.js');
    const { loadRememberedSchematic, reconstructSchematicGridMinimum } = await import('../../src/agent/library/schematic/continuation.js');
    const { transformSchematic } = await import('../../src/agent/library/schematic/transforms.js');

    const activeRegistry = minecraftData('1.21.6');
    const byte = (value) => Buffer.from([value & 0xff]);
    const short = (value) => { const out = Buffer.alloc(2); out.writeInt16BE(value); return out; };
    const int = (value) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
    const string = (value) => {
        const data = Buffer.from(value);
        const length = Buffer.alloc(2);
        length.writeUInt16BE(data.length);
        return Buffer.concat([length, data]);
    };
    const tag = (type, name, payload) => Buffer.concat([byte(type), string(name), payload]);
    const compound = (name, children) => tag(10, name, Buffer.concat([...children, byte(0)]));
    const byteArray = (name, values) => tag(7, name, Buffer.concat([int(values.length), Buffer.from(values)]));

    function stateTag(state, index) {
        return tag(3, state, int(index));
    }

    test('active minecraft-data registry derives the zero-property stone_bricks state', () => {
        const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry: activeRegistry });
        const stoneBricks = activeRegistry.blocksByName.stone_bricks;
        const cell = { name: 'stone_bricks', stateId: stoneBricks.defaultState, properties: {} };

        assert.deepEqual(stoneBricks.states, []);
        assert.deepEqual(previewSchematicMaterials({ cells: [cell] }, adapter, null), {
            items: [{ itemId: stoneBricks.drops[0], itemName: 'stone_bricks', required: 1, available: null, shortfall: null }],
            unresolved: [],
        });
        assert.deepEqual(previewSchematicShoppingList({ entries: [
            { state: 'minecraft:stone_bricks', count: 3 },
        ] }, adapter, null), {
            items: [{ itemId: stoneBricks.drops[0], itemName: 'stone_bricks', required: 3, available: null, shortfall: null }],
            unresolved: [],
        });
    });

    test('active minecraft-data registry decodes oak_door enum and bool properties in state ID order', () => {
        const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry: activeRegistry });
        const oakDoor = activeRegistry.blocksByName.oak_door;
        const cell = {
            name: 'oak_door',
            stateId: oakDoor.maxStateId,
            properties: { facing: 'east', half: 'lower', hinge: 'right', open: 'false', powered: 'false' },
        };
        const preview = previewSchematicMaterials({ cells: [cell] }, adapter, null);

        assert.deepEqual(oakDoor.states.map(({ type }) => type), ['enum', 'enum', 'enum', 'bool', 'bool']);
        assert.equal(preview.unresolved.length, 1);
        assert.equal(preview.unresolved[0].reason, 'variant or multipart consumption is not proven by the active registry');
        assert.equal(previewSchematicShoppingList({ entries: [
            { state: 'minecraft:oak_door[facing=east,half=lower,hinge=right,open=false,powered=false]', count: 1 },
        ] }, adapter, null), null);
    });

    test('active registry rejects derived states when the metadata range disagrees with its properties', () => {
        const source = activeRegistry.blocksByName.stone_bricks;
        const definition = { ...source, maxStateId: source.maxStateId + 1 };
        const blocksByStateId = { ...activeRegistry.blocksByStateId };
        blocksByStateId[source.defaultState] = definition;
        const registry = {
            ...activeRegistry,
            blocksByName: { ...activeRegistry.blocksByName, stone_bricks: definition },
            blocksByStateId,
        };
        const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry });
        const result = previewSchematicMaterials({ cells: [
            { name: 'stone_bricks', stateId: source.defaultState, properties: {} },
        ] }, adapter, null);

        assert.equal(result.items.length, 0);
        assert.equal(result.unresolved[0].reason, 'active canonical block state is unavailable');
        assert.equal(previewSchematicShoppingList({ entries: [
            { state: 'minecraft:stone_bricks', count: 1 },
        ] }, adapter, null), null);
    });

    test('explicit schematicStates remain authoritative when registry metadata is also present', () => {
        const item = { id: 4, name: 'stone_bricks' };
        const definition = {
            name: 'stone_bricks', minStateId: 12, maxStateId: 13, states: [], drops: [item.id],
            schematicStates: [{ stateId: 12, properties: {} }],
        };
        const items = [];
        items[item.id] = item;
        const registry = {
            blocksByName: { stone_bricks: definition }, blocksByStateId: { 12: definition },
            items, itemsByName: { stone_bricks: item },
        };
        const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry });

        assert.deepEqual(previewSchematicMaterials({ cells: [
            { name: 'stone_bricks', stateId: 12, properties: {} },
        ] }, adapter, null).items, [
            { itemId: 4, itemName: 'stone_bricks', required: 1, available: null, shortfall: null },
        ]);
    });

    test('metadata-derived states work through remembered continuation and build transforms', async (t) => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-registry-continuation-'));
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        const release = '1.21.6';
        const stoneBricks = activeRegistry.blocksByName.stone_bricks;
        const oakDoor = activeRegistry.blocksByName.oak_door;
        const doorState = resolveCanonicalBlockStates(oakDoor).at(-1);
        const paletteState = `minecraft:oak_door[${Object.entries(doorState.properties)
            .map(([name, value]) => `${name}=${value}`).join(',')}]`;
        const document = compound('', [
            tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(activeRegistry.version.dataVersion)),
            tag(2, 'Width', short(2)), tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
            tag(3, 'PaletteMax', int(2)),
            compound('Palette', [stateTag('minecraft:stone_bricks', 0), stateTag(paletteState, 1)]),
            byteArray('BlockData', [0, 1]),
        ]);
        const filePath = path.join(root, 'registry-pack', 'mixed-blocks', `${release}.schem`);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, document);
        const record = { schemaVersion: 1, pack: 'registry-pack', name: 'mixed-blocks', release,
            format: 'sponge', origin: { x: 10, y: 64, z: 20 }, orientation: 'east', mode: 'delicate' };
        const bot = { version: release, registry: activeRegistry };
        const loaded = await loadRememberedSchematic(record, { bot, catalogOptions: {
            env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: root,
        } });
        const preview = previewSchematicMaterials(loaded.schematic, loaded.registry, null);

        assert.deepEqual(loaded.schematic.cells.map(({ name }) => name), ['stone_bricks', 'oak_door']);
        assert.equal(loaded.schematic.cells[0].stateId, stoneBricks.defaultState);
        assert.equal(loaded.schematic.cells[1].stateId, doorState.stateId);
        assert.equal(preview.items[0].itemName, 'stone_bricks');
        assert.equal(preview.unresolved[0].reason, 'variant or multipart consumption is not proven by the active registry');

        const stoneOnlySchematic = { ...loaded.schematic, size: { x: 1, y: 1, z: 1 },
            cells: [loaded.schematic.cells[0]] };
        const buildTransform = transformSchematic(stoneOnlySchematic, {
            operations: ['rotate90'], origin: { x: 0, y: 0, z: 0 }, registry: loaded.registry,
        });
        const continuation = reconstructSchematicGridMinimum(stoneOnlySchematic, record, loaded.registry);
        assert.deepEqual(buildTransform.cells.map(({ name }) => name), ['stone_bricks']);
        assert.deepEqual(continuation.cells.map(({ name }) => name), ['stone_bricks']);
    });
})();

// Original source: transforms.test.mjs; local scope preserves suite-level fixture isolation.
await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const test = (await import('node:test')).default;
    const minecraftData = (await import('minecraft-data')).default;
    const { createActiveRegistryAdapter, resolveCanonicalBlockStates } = await import('../../src/agent/library/schematic/registry.js');
    const { transformBlockState } = await import('../../src/agent/library/schematic/transforms.js');

    const release = '1.21.6';
    const activeRegistry = minecraftData(release);
    const adapter = createActiveRegistryAdapter({ version: release, registry: activeRegistry });

    test('rotation preserves standard invariant vanilla properties on real minecraft-data block states', () => {
        const cases = [
            ['stone_brick_stairs', { facing: 'north', half: 'bottom', shape: 'straight', waterlogged: 'true' },
                ['waterlogged', 'half', 'shape']],
            ['oak_trapdoor', { facing: 'north', half: 'bottom', open: 'false', powered: 'false', waterlogged: 'true' },
                ['waterlogged', 'half', 'open', 'powered']],
            ['oak_door', { facing: 'north', half: 'lower', hinge: 'left', open: 'false', powered: 'false' },
                ['half', 'hinge', 'open', 'powered']],
            ['lantern', { hanging: 'false', waterlogged: 'true' }, ['hanging', 'waterlogged']],
            ['bell', { attachment: 'single_wall', facing: 'north', powered: 'false' }, ['attachment', 'powered']],
            ['campfire', { facing: 'north', lit: 'true', signal_fire: 'false', waterlogged: 'false' },
                ['lit', 'signal_fire', 'waterlogged']],
            ['comparator', { facing: 'north', mode: 'subtract', powered: 'false' }, ['mode', 'powered']],
            ['cobblestone_wall', { north: 'low', east: 'none', south: 'none', west: 'none', up: 'true',
                waterlogged: 'false' }, ['up', 'waterlogged']],
        ];

        for (const [name, expectedSource, invariantNames] of cases) {
            const definition = activeRegistry.blocksByName[name];
            assert.ok(definition, `${name} exists in minecraft-data ${release}`);
            assert.equal(definition.schematicStates, undefined, `${name} uses the real metadata shape`);
            const source = resolveCanonicalBlockStates(definition).find((candidate) =>
                Object.entries(expectedSource).every(([key, value]) => candidate.properties[key] === value));
            assert.ok(source, `${name} source state resolves canonically`);

            const transformed = transformBlockState({ ...source, name }, {
                operations: ['rotate90'], version: release, registry: adapter,
            });
            assert.equal(transformed.properties.facing, expectedSource.facing === undefined ? undefined : 'east');
            for (const property of invariantNames) {
                assert.equal(transformed.properties[property], expectedSource[property],
                    `${name}.${property} remains rotation-invariant`);
            }
        }
    });
})();
