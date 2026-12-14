// Saves the world a server holds as a template that runs start from, or puts a template back.
//
//   node tests/challenges/world/template.js save forest --center=-19,-93 --radius 384
//   (with = when a number is negative, or it is read as an option)
//   node tests/challenges/world/template.js new --seed 12345        (a fresh world on the server; no seed for a random one)
//   node tests/challenges/world/template.js save hills --center sumixam0   (around where a player stands)
//   node tests/challenges/world/template.js reset forest
//   node tests/challenges/world/template.js list
//   node tests/challenges/world/template.js build forest            (a world of worlds.json made again from its seed, on a machine that has no template of it)
//
// save makes the terrain around the centre first, so that no run pays for making chunks, then stops the server,
// copies its world, and starts it again. What the world holds at that moment is in every run from then on.

import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { WorldServer, pregenerate } from '../lib/world_server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const worlds_file = path.join(here, 'worlds.json');

const argv = yargs(hideBin(process.argv))
    .command('save <name>', 'Save the server\'s world as a template')
    .command('new', 'Throw the server\'s world away and make a new one. Save what is there first if it is wanted')
    .command('reset <name>', 'Put a template back as the server\'s world')
    .command('list', 'The templates there are')
    .command('build <name>', 'Make a template of a world in worlds.json from its seed: a new world, its terrain, then save. The server\'s present world is thrown away')
    .option('center', { type: 'string', describe: 'x,z the bots start around, or the name of a player standing there. For save' })
    .option('seed', { type: 'string', default: '', describe: 'The seed of the world new makes. Random if not given' })
    .option('area', { type: 'number', default: 128, describe: 'Side of the square the bots start in, in blocks' })
    .option('dimension', { type: 'string', choices: ['overworld', 'the_nether'], default: 'overworld', describe: 'The dimension the bots are in. For save: --center and --radius are in it' })
    .option('targets', { type: 'string', describe: 'What bots collect in this world by default, like quartz,gravel,debris. Every target if not given. For save' })
    .option('radius', { type: 'number', default: 384, describe: 'Blocks to each side of the centre to make terrain for' })
    .option('server-dir', { type: 'string', describe: 'The server\'s folder. By default the server this machine has under the name "world": see "Servers" in the challenges README' })
    .demandCommand(1)
    .strict()
    .parse();

const server = new WorldServer(argv['server-dir']);
const worlds = existsSync(worlds_file) ? JSON.parse(readFileSync(worlds_file, 'utf8')) : {};
let command = argv._[0];

// build is new and then save, with everything save needs taken from the world's entry in worlds.json
if (command === 'build') {
    const world = worlds[argv.name];
    if (!world?.seed) throw new Error(`worlds.json has no world "${argv.name}" with a seed. It has: ${Object.keys(worlds).join(', ') || 'none'}`);
    console.log(`A new world from the seed of "${argv.name}"...`);
    await server.newWorld(world.seed);
    Object.assign(argv, { center: world.center.join(','), radius: world.generated_radius ?? 384, area: world.area ?? 128, dimension: world.dimension ?? 'overworld',
        targets: world.targets?.join(',') });
    command = 'save';
}

if (command === 'list') {
    for (const name of server.templates()) console.log(name, worlds[name] ? JSON.stringify(worlds[name]) : '(not in worlds.json)');
}
else if (command === 'reset') {
    console.log(`Reset to "${argv.name}" in ${await server.reset(argv.name)} s.`);
}
else if (command === 'new') {
    await server.newWorld(argv.seed);
    const rcon = await server.rcon();
    console.log(`A new world is up on port ${server.port}. ${await rcon.run('seed')}`);
    console.log('Look round it, then save it: template.js save <name> --center <x,z or your player name>');
    rcon.close();
}
else if (command === 'save') {
    if (!argv.center) throw new Error('save needs --center: x,z or the name of a player standing there');
    await server.start();
    const rcon = await server.rcon();
    let center = argv.center.split(',').map(Number);
    if (center.some(Number.isNaN)) {
        // a player's name: where they stand
        const pos = (await rcon.run(`data get entity ${argv.center} Pos`)).match(/\[(-?[\d.]+)d, -?[\d.]+d, (-?[\d.]+)d\]/);
        if (!pos) throw new Error(`--center is neither x,z nor a player on the server: ${argv.center}`);
        center = [Math.round(Number(pos[1])), Math.round(Number(pos[2]))];
    }
    const seed = (await rcon.run('seed')).match(/-?\d+/)?.[0] ?? null;
    console.log(`Making terrain ${argv.radius} blocks to each side of ${center.join(', ')}...`);
    const began = Date.now();
    const dimension = argv.dimension === 'overworld' ? null : argv.dimension;
    await pregenerate(rcon, center, argv.radius, (done, of) => process.stdout.write(`\r${done}/${of} batches`), dimension);
    console.log(`\nMade in ${Math.round((Date.now() - began) / 1000)} s. Saving the template...`);
    rcon.close();
    await server.saveTemplate(argv.name);
    worlds[argv.name] = {
        seed, ...(dimension ? { dimension } : {}), center, area: argv.area, generated_radius: argv.radius, saved: new Date().toISOString().substring(0, 10),
        ...(argv.targets ? { targets: argv.targets.split(',').map(s => s.trim()).filter(Boolean) } : {}),
        ...(worlds[argv.name]?.par ? { par: worlds[argv.name].par } : {}), ...(worlds[argv.name]?.kit_extras ? { kit_extras: worlds[argv.name].kit_extras } : {}),
    };
    writeFileSync(worlds_file, JSON.stringify(worlds, null, 4) + '\n');
    console.log(`Saved "${argv.name}" and wrote it to worlds.json.`);
}
process.exit(0);
