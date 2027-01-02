// Standalone Imagination-to-Schematic Builder script (houses, farms, structures, or schematic files).
// Usage:
//   node scripts/build_house.js "cozy medieval timber cottage with chimney and garden"
//   node scripts/build_house.js "irrigated wheat and carrot farm with greenhouse"
//   node scripts/build_house.js "tall stone watchtower with spiral stairs and beacon"
//   node scripts/build_house.js --dry-run "arched stone bridge over a river"
//   node scripts/build_house.js --file ./my_build.schem

import fs from 'node:fs/promises';
import path from 'node:path';
import { io } from 'socket.io-client';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { designHouseSchematic } from '../src/agent/building/schematic_designer.js';
import { compressPhaseToCommands } from '../src/agent/building/schematic_compiler.js';
import { parseAnySchematic } from '../src/agent/building/schematic_parser.js';

const argv = yargs(hideBin(process.argv))
    .version(false)
    .usage('node scripts/build_house.js "<house, farm, or structure description>"')
    .option('dry-run', { type: 'boolean', default: false, describe: 'Design, compile, and save schematic JSON without connecting to Minecraft' })
    .option('file', { type: 'string', default: '', describe: 'Load an existing schematic file (.json, .schem, .litematic, .schematic, .mcfunction)' })
    .option('agent', { type: 'string', default: 'gemini', describe: 'Agent name registered in MindServer' })
    .option('port', { type: 'number', default: 8080, describe: 'MindServer port' })
    .option('mc-version', { type: 'string', default: '1.21.11', describe: 'Minecraft version for block validation' })
    .help()
    .parse();

const prompt = argv._.map(String).join(' ');
if (!prompt && !argv.file) {
    console.error('Provide a description or --file <path>. Example: node scripts/build_house.js "irrigated wheat farm"');
    process.exit(1);
}

if (argv.dryRun) {
    const t0 = Date.now();
    let schematic, blueprint = null, filePath = argv.file, usedFallback = false;
    if (argv.file) {
        const buf = await fs.readFile(path.resolve(argv.file));
        schematic = await parseAnySchematic(buf, path.basename(argv.file), argv.mcVersion);
    } else {
        console.log(`Designing schematic for: "${prompt}"...`);
        const designed = await designHouseSchematic(prompt, {
            agentName: argv.agent,
            version: argv.mcVersion,
        });
        ({ blueprint, schematic, filePath, usedFallback } = designed);
    }
    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
    let fillCount = schematic.clearBox ? 1 : 0;
    let singleCount = 0;
    for (const phase of [0, 1, 2, 3]) {
        const { fills, singles } = compressPhaseToCommands(schematic.blocks, phase);
        fillCount += fills.length;
        singleCount += singles.length;
    }
    console.log(`\nTitle:      ${schematic.meta.title}${usedFallback ? ' (fallback)' : ''}`);
    console.log(`Category:   ${schematic.meta.category || 'house'} | Style: ${schematic.meta.style} | Footprint: ${schematic.meta.footprint} | Roof: ${schematic.meta.roof_type}`);
    console.log(`Bounds:     ${schematic.size.x} x ${schematic.size.y} x ${schematic.size.z}`);
    console.log(`Blocks:     ${schematic.totalPlacedBlocks} placed (${fillCount} /fill boxes + ${singleCount} /setblock = ${fillCount + singleCount} commands)`);
    if (blueprint?.palette || Object.keys(schematic.palette || {}).length) {
        console.log(`Palette:    ${JSON.stringify(blueprint?.palette || schematic.palette)}`);
    }
    console.log(`File:       ${filePath}`);
    console.log(`Completed in ${elapsed}s.`);
    process.exit(0);
}

const socket = io(`http://127.0.0.1:${argv.port}`, { reconnection: false });
socket.on('connect_error', (err) => {
    console.error(`Could not connect to MindServer at 127.0.0.1:${argv.port}: ${err.message}`);
    console.error('Tip: Run "node main.js" first, or pass --dry-run to generate and inspect the schematic JSON offline.');
    process.exit(1);
});

await new Promise(resolve => socket.on('connect', resolve));

if (argv.file) {
    const resolved = path.resolve(argv.file);
    const buf = await fs.readFile(resolved);
    const isBinary = /\.(schem|litematic|schematic)$/i.test(resolved);
    const content = isBinary ? `base64:${buf.toString('base64')}` : buf.toString('utf8');
    console.log(`Sending schematic file "${path.basename(resolved)}" to ${argv.agent}...`);
    socket.emit('build-schematic', argv.agent, { content, filename: path.basename(resolved) }, (res) => {
        if (res?.error) {
            console.error('Build error:', res.error);
            process.exit(1);
        }
        console.log(res?.summary || res);
        process.exit(0);
    });
} else {
    console.log(`Connected to MindServer. Sending buildSchematic("${prompt}") to ${argv.agent}...`);
    socket.emit('run-command', argv.agent, { name: 'buildSchematic', params: { prompt } }, (res) => {
        if (res?.error) {
            console.error('Command error:', res.error);
            process.exit(1);
        }
        console.log('Build result:', res?.message ?? res);
        process.exit(0);
    });
}
