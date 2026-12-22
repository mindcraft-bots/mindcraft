import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCommand, getCommand, getCommandSpec } from '../../src/agent/commands/index.js';
import { parseSchematicRequest } from '../../src/agent/commands/schematic-request.js';

test('shared registry exposes exactly the four schematic core commands', () => {
    const schematicNames = getCommandSpec().map(({ name }) => name)
        .filter((name) => /Schematic|Schematics/.test(name)).sort();
    assert.deepEqual(schematicNames, [
        'buildSchematic', 'continueSchematic', 'listSchematics', 'previewSchematicMaterials',
    ]);
    assert.equal(getCommand('!findSchematicSite'), undefined);
});

test('build metadata supports exact name or prefix, search, coordinates, and cardinal orientation', () => {
    const build = getCommand('buildSchematic');
    assert.ok(['pack', 'name', 'prefix', 'search', 'x', 'y', 'z', 'orientation']
        .every((key) => Object.hasOwn(build.params, key)));
    assert.ok(['option', 'options', 'maxTier', 'gradingMaxCut', 'clearSite']
        .every((key) => !Object.hasOwn(build.params, key)));
    const parsed = parseSchematicRequest('Andy, build #04 from pack1 clearing facing west search=true at -2 64 8', { botName: 'Andy' });
    assert.deepEqual(parsed, {
        kind: 'request', commandName: '!buildSchematic',
        params: { pack: 'pack1', prefix: '04', mode: 'clearing', orientation: 'west', search: true, x: -2, y: 64, z: 8 },
    });
    const validated = buildCommand(parsed.commandName, parsed.params);
    assert.equal(validated.error, undefined);
    assert.deepEqual(validated.params, parsed.params);
});

test('named validation rejects omitted finder, option/tier, and grading/destructive parameters', () => {
    for (const params of [
        { pack: 'p', name: 'n', option: 1 },
        { pack: 'p', name: 'n', options: 2 },
        { pack: 'p', name: 'n', maxTier: 'clearing' },
        { pack: 'p', name: 'n', gradingMaxCut: 1 },
        { pack: 'p', name: 'n', destructive: true },
    ]) assert.match(buildCommand('buildSchematic', params).error, /no param/);
    for (const mode of ['grading', 'destructive', 'finder']) {
        const request = parseSchematicRequest(`Andy, build pack1/hall mode=${mode}`, { botName: 'Andy' });
        assert.equal(request.kind, 'error', mode);
    }
});

test('unsupported direct build policy is rejected before catalog or block access', async () => {
    let reads = 0;
    const bot = { get version() { reads++; throw new Error('world access occurred'); },
        get entity() { reads++; throw new Error('world access occurred'); },
        output: '',
    };
    const agent = { bot, actions: { async runAction(_label, fn) { await fn(); return { message: bot.output }; } } };
    const result = await getCommand('buildSchematic').perform(agent, 'p', 'n', undefined, undefined, 'grading');
    assert.match(result, /Schematic build failed:.*delicate, raise, or clearing/);
    assert.equal(reads, 0);
});
