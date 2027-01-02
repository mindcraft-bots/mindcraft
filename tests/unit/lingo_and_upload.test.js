import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { io as connectClient } from 'socket.io-client';
import settings from '../../settings.js';
import * as mindserver from '../../src/mindcraft/mindserver.js';
import { buildCommand } from '../../src/agent/commands/index.js';
import { resolveMinecraftItemAlias, buildMinecraftHint, applyMinecraftHint } from '../../src/agent/minecraft_lingo.js';
import { useVersion } from '../../src/utils/mcdata.js';

useVersion('1.21.11');

test('insecure coding is disabled in settings and removed from default conversation examples', async () => {
    assert.equal(settings.allow_insecure_coding, false);
    assert.ok(Array.isArray(settings.blocked_actions) && settings.blocked_actions.includes('!newAction'));

    const defaultProfile = JSON.parse(await fs.readFile(path.resolve('profiles/defaults/_default.json'), 'utf8'));
    const serializedExamples = JSON.stringify(defaultProfile.conversation_examples);
    assert.equal(serializedExamples.includes('"name":"newAction"'), false);
    assert.equal(serializedExamples.includes('"name": "newAction"'), false);
});

test('resolves Minecraft item slang and namespaces while keeping validation strict', () => {
    assert.equal(resolveMinecraftItemAlias('cobble'), 'cobblestone');
    assert.equal(resolveMinecraftItemAlias('minecraft:oak_log'), 'oak_log');
    assert.equal(resolveMinecraftItemAlias('dia_pick'), 'diamond_pickaxe');
    assert.equal(resolveMinecraftItemAlias('crafting_bench'), 'crafting_table');
    assert.equal(resolveMinecraftItemAlias('gapple'), 'golden_apple');
    assert.equal(resolveMinecraftItemAlias('steak'), 'cooked_beef');
    assert.equal(resolveMinecraftItemAlias('not_a_real_item'), 'not_a_real_item');

    const cmd = buildCommand('givePlayer', { player_name: 'steve', items: { cobble: 10, gapple: 2, 'minecraft:oak_plank': 4 } });
    assert.deepEqual(cmd.args, ['steve', { cobblestone: 10, golden_apple: 2, oak_planks: 4 }]);
});

test('adds concise Minecraft wording and build/schematic hints without modifying legacy commands', () => {
    assert.equal(buildMinecraftHint('!stop'), '');
    assert.equal(buildMinecraftHint('hello there'), '');
    assert.match(buildMinecraftHint('gimme 10 cobble'), /cmd:givePlayer/);
    assert.match(buildMinecraftHint('gimme 10 cobble'), /cobble=cobblestone/);
    assert.match(buildMinecraftHint('stash my items in the chest'), /cmd:putInChest/);
    assert.match(buildMinecraftHint('build a house with oak door and chest'), /use buildSchematic/);
    assert.match(buildMinecraftHint('make an xp mob farm'), /use buildSchematic/);
    assert.match(buildMinecraftHint('build my uploaded schematic castle.schem'), /schematic_file="castle\.schem"/);
    assert.equal(applyMinecraftHint('coords?'), 'coords? [MC hints: cmd:stats]');
    assert.equal(applyMinecraftHint('gimme 5 cobble [MC hints: already]'), 'gimme 5 cobble [MC hints: already]');
});

test('MindServer upload-schematic saves schematics offline, lists them, and rejects traversal names', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mindcraft-upload-'));
    const TEST_PORT = 8153;
    mindserver.createMindServer(false, TEST_PORT, {
        bots_dir: path.join(tmpRoot, 'bots'),
        sessions_dir: path.join(tmpRoot, 'sessions'),
    });
    const socket = connectClient(`http://127.0.0.1:${TEST_PORT}`);
    await new Promise(resolve => socket.on('connect', resolve));
    try {
        const bad = await new Promise(resolve =>
            socket.emit('upload-schematic', '../evil', { content: '/setblock 0 0 0 stone', filename: 'x.mcfunction' }, resolve)
        );
        assert.match(bad.error, /Invalid agent name/);

        const uploaded = await new Promise(resolve =>
            socket.emit('upload-schematic', 'gemini', {
                content: '/fill 0 0 0 2 0 2 stone_bricks\n/setblock 1 1 1 lantern',
                filename: 'plaza.mcfunction',
            }, resolve)
        );
        assert.equal(uploaded.success, true);
        assert.ok(uploaded.fileName.endsWith('.json'));
        assert.equal(uploaded.totalPlacedBlocks, 10);

        const listed = await new Promise(resolve => socket.emit('list-schematics', 'gemini', resolve));
        assert.equal(listed.files.length, 1);
        assert.equal(listed.files[0].name, uploaded.fileName);

        const loaded = await new Promise(resolve => socket.emit('load-schematic-file', 'gemini', uploaded.fileName, resolve));
        assert.equal(loaded.name, uploaded.fileName);
        assert.ok(loaded.content.includes('lantern'));
    } finally {
        socket.close();
        await mindserver.closeMindServer();
        await fs.rm(tmpRoot, { recursive: true, force: true });
    }
});

test('dashboard HTML contains top-level schematic file uploader with valid inline JavaScript', async () => {
    const html = await fs.readFile(path.resolve('src/mindcraft/public/index.html'), 'utf8');
    assert.ok(html.includes('id="openSchematicBtn"'));
    assert.ok(html.includes('id="schematicDialog"'));
    assert.ok(html.includes('id="schemDlgFile"'));
    assert.ok(html.includes("socket.emit('upload-schematic'"));
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.ok(scriptMatches.length >= 1);
    for (const match of scriptMatches) {
        assert.doesNotThrow(() => new Function(match[1]), 'inline dashboard script must parse cleanly');
    }
});
