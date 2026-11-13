// Runs the agent tests: a real agent process in a live Minecraft world, with a scripted mock in place of the model.
// No API key is needed. Open a world to LAN with cheats on, at the host and port in settings.js, then run:
//
//   node tests/agent/run.js [--filter text] [--at x,z] [--y 200] [--port 55916] [--mindserver 8099]
//
// A second bot, skill_tester, builds a platform in the air for the agent to work on, checks the results
// and removes the platform afterwards.

import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { connect, buildSite, removeSite, makeContext, sleep, waitFor, SITE_SIZE } from '../world/harness.js';
import { startAgent } from './harness.js';
import { tests } from './agent.tests.js';

const argv = yargs(hideBin(process.argv))
    .option('filter', { type: 'string', describe: 'Only run tests whose name contains this text' })
    .option('at', { type: 'string', describe: 'Build the test platform above x,z instead of above where the bot joins' })
    .option('y', { type: 'number', describe: 'Height of the test platform, 200 by default' })
    .option('host', { type: 'string', describe: 'Overrides the host in settings.js' })
    .option('port', { type: 'number', describe: 'Overrides the port in settings.js' })
    .option('mindserver', { type: 'number', default: 8099, describe: 'Port for the test MindServer' })
    .option('logs', { type: 'boolean', default: false, describe: 'Print the agent process output of failed tests in full' })
    .parse();

const TEST_TIMEOUT = 120000;
const HOME = [2, 0, 2];

let observer;
let site;
let session;
let exit_code = 1;
try {
    observer = await connect(argv);
    site = await buildSite(observer, argv);
    const world = makeContext(observer, site);
    console.log(`Testing on a platform at (${site.x}, ${site.y}, ${site.z}).`);

    // every test's rules go to the one agent, tagged so that they only apply during that test
    const selected = tests.filter(test => !argv.filter || test.name.toLowerCase().includes(argv.filter.toLowerCase()));
    const rules = [];
    selected.forEach((test, i) => {
        test.tag = `[test:${i}]`;
        for (const rule of test.rules?.(world) ?? []) rules.push({ ...rule, tag: test.tag });
    });

    session = await startAgent({ rules, port: argv.mindserver, host: argv.host, mc_port: argv.port });
    const agent = session.agent;
    console.log(`Agent ${agent.name} joined, its output is logged to ${session.log_path}\n`);

    let modes_on = [];
    const resetAgent = async (gamemode, modes) => {
        agent.command('!stop');
        await sleep(300);
        for (const mode of modes_on) agent.command(`!setMode("${mode}", false)`);
        agent.outputs.length = 0;
        agent.command('!clearChat');
        await agent.expectOutput(/chat history was cleared/, 15000);
        await world.command(`/clear ${agent.name}`);
        await world.command(`/gamemode ${gamemode} ${agent.name}`);
        await world.command(`/effect give ${agent.name} instant_health 1 10 true`);
        await world.command(`/effect give ${agent.name} saturation 1 10 true`);
        for (const mode of modes) agent.command(`!setMode("${mode}", true)`);
        modes_on = modes;
        await world.teleport(...HOME, agent.name);
        const home = world.at(...HOME);
        await waitFor(() => {
            const state = agent.state;
            if (!state?.gameplay || !state.action.isIdle || state.gameplay.gamemode !== gamemode) return false;
            const p = state.gameplay.position;
            return Math.abs(p.x - home.x - 0.5) < 1.5 && Math.abs(p.z - home.z - 0.5) < 1.5 && Math.abs(p.y - home.y) < 1.5;
        }, 15000, 'the agent to be idle at its starting position');
        agent.outputs.length = 0;
    };

    const failures = [];
    for (const test of selected) {
        const log_start = session.readLog().length;
        const start = Date.now();
        let timer;
        try {
            await world.reset();
            await world.teleport(SITE_SIZE - 2, 0, SITE_SIZE - 2);
            await resetAgent(test.gamemode ?? 'creative', test.modes ?? []);
            agent.tag = test.tag;
            await Promise.race([
                test.run({ ...world, agent, readLog: () => session.readLog().substring(log_start) }),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${TEST_TIMEOUT / 1000}s`)), TEST_TIMEOUT); }),
            ]);
            console.log(`  pass  ${test.name} (${((Date.now() - start) / 1000).toFixed(1)}s)`);
        } catch (err) {
            failures.push(test.name);
            console.log(`  FAIL  ${test.name}`);
            console.log(`        ${err.message.split('\n').join('\n        ')}`);
            const log = session.readLog().substring(log_start).trim().split('\n');
            const shown = argv.logs ? log : log.slice(-15);
            console.log(`        agent process output${argv.logs ? '' : ' (last lines, --logs for all)'}:`);
            for (const line of shown) console.log(`          ${line.substring(0, 300)}`);
        } finally {
            clearTimeout(timer);
        }
    }

    console.log(`\n${selected.length - failures.length} of ${selected.length} passed.`);
    exit_code = failures.length > 0 ? 1 : 0;
} catch (err) {
    console.error(err.message);
}
if (session) await session.stop().catch(() => {});
if (observer && site) await removeSite(observer, site).catch(() => {});
if (observer) observer.quit();
await sleep(500);
process.exit(exit_code);
