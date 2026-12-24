import assert from 'node:assert/strict';
import test from 'node:test';
import { Agent } from '../../src/agent/agent.js';
import { buildCommand, parseCommandBlock } from '../../src/agent/commands/index.js';
import { parseSchematicRequest } from '../../src/agent/commands/schematic-request.js';
import { serverProxy } from '../../src/agent/mindserver_proxy.js';

const parse = (message, options = { botName: 'Andy', knownBotNames: ['Alex'] }) => parseSchematicRequest(message, options);

test('addressed and bang build ingress normalize to the shared named command', () => {
    const addressed = parse('Andy, build pack1/hall clearing facing east search=true at 1 64 -2');
    const bang = parse('!buildSchematic pack1 hall mode=clearing orientation=east search=true x=1 y=64 z=-2');
    const expected = {
        kind: 'request', commandName: '!buildSchematic',
        params: { pack: 'pack1', name: 'hall', mode: 'clearing', orientation: 'east', search: true, x: 1, y: 64, z: -2 },
    };
    assert.deepEqual(addressed, expected);
    assert.deepEqual(bang, expected);
    assert.deepEqual(buildCommand(addressed.commandName, addressed.params).params, expected.params);
});

test('natural-language defaults keep coordinates omitted and do not manufacture search consent', () => {
    const defaulted = parse('Andy, build pack1/hall');
    assert.deepEqual(defaulted, { kind: 'request', commandName: '!buildSchematic',
        params: { pack: 'pack1', name: 'hall' } });
    assert.equal(buildCommand(defaulted.commandName, defaulted.params).error, undefined);

    const nearby = parse('Andy, build pack1/hall nearby');
    assert.deepEqual(nearby, { kind: 'request', commandName: '!buildSchematic',
        params: { pack: 'pack1', name: 'hall', search: true } });
    assert.equal(buildCommand(nearby.commandName, nearby.params).error, undefined);
    for (const partial of ['at 1 2', 'x=1 y=2', 'at x=1 y=2']) {
        assert.equal(parse(`Andy, build pack1/hall ${partial}`).kind, 'error', partial);
    }
});

test('documented continuation bang command is recognized case-insensitively', () => {
    for (const message of ['!continueSchematic', '!continueschematic', '!CONTINUESCHEMATIC']) {
        assert.deepEqual(parse(message), { kind: 'request', commandName: '!continueSchematic', params: {} }, message);
    }
});

test('prefix selection, coordinates, and cardinal orientation are supported without option selection', () => {
    assert.deepEqual(parse('Andy, build #02 from pack1 rotated south at x=-4 y=70 z=9'), {
        kind: 'request', commandName: '!buildSchematic',
        params: { pack: 'pack1', prefix: '02', orientation: 'south', x: -4, y: 70, z: 9 },
    });
    assert.equal(parse('Andy, build pack1/hall option=1').kind, 'error');
    assert.equal(parse('!buildSchematic pack1 hall maxTier=raise').kind, 'error');
    for (const coordinates of [
        'at x=1 y=2', 'at x=1 y=2 z=NaN', 'at x=1 y=2 z=3=4',
        'at y=2 x=1 z=3', 'at x=1 2 z=3', 'x=1 at x=1 y=2 z=3',
    ]) assert.equal(parse(`Andy, build pack1/hall ${coordinates}`).kind, 'error', coordinates);
});

test('finder, option/tier, grading, and destructive requests are terminal refusals', () => {
    for (const message of [
        'Andy, where can you build pack1/hall',
        '!findSchematicSite pack1 hall',
        'Andy, build pack1/hall option 2',
        'Andy, build pack1/hall tier=raise',
        'Andy, build pack1/hall grading',
        '!buildSchematic pack1 hall mode=destructive',
        'Andy, build pack1/hall demolish and rebuild',
    ]) assert.equal(parse(message).kind, 'error', message);
});

test('local addressed ingress dispatches only normalized core requests and rejects before world work', async (t) => {
    const previousAgents = serverProxy.agents;
    serverProxy.agents = [{ name: 'Alex', in_game: true }];
    t.after(() => { serverProxy.agents = previousAgents; });
    const dispatches = [];
    const responses = [];
    const agent = Object.create(Agent.prototype, Object.getOwnPropertyDescriptors({
        name: 'Andy', shut_up: false,
        routeResponse: (...args) => responses.push(args),
        runUserCommand: (...args) => dispatches.push(args),
        get bot() { assert.fail('rejected requests must not access world state'); return undefined; },
    }));

    assert.equal(await agent.handleMessage('player', 'Andy, build pack1/hall east'), true);
    assert.equal(dispatches.length, 1);
    assert.deepEqual(dispatches[0][1].params, { pack: 'pack1', name: 'hall', orientation: 'east' });

    for (const message of [
        'Andy, find a spot for pack1/hall',
        'Andy, build pack1/hall option=2',
        'Andy, build pack1/hall grading',
        '!findSchematicSite pack1 hall',
    ]) assert.equal(await agent.handleMessage('player', message), false, message);
    assert.equal(dispatches.length, 1);
    assert.equal(responses.length, 4);
    assert.ok(responses.every(([, text]) => /Schematic request refused/.test(text)));

    assert.equal(await agent.handleMessage('player', 'Alex, build pack1/hall'), false);
    assert.equal(dispatches.length, 1, 'another bot address is not handled locally');
});

test('model command blocks remain on the existing named-parameter validation path', () => {
    const parsed = parseCommandBlock('```command\n{"name":"buildSchematic","params":{"pack":"pack1","name":"hall","orientation":"west","search":true}}\n```');
    assert.equal(parsed.commandName, '!buildSchematic');
    assert.equal(parsed.error, undefined);
    assert.deepEqual(parsed.params, { pack: 'pack1', name: 'hall', orientation: 'west', search: true });
    assert.match(buildCommand(parsed.commandName, { ...parsed.params, maxTier: 'destructive' }).error, /no param/);
});
