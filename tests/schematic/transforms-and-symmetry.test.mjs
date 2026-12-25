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
