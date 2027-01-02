// Runs the in-world tests against a live Minecraft world. No model or API key is needed.
// Open a world to LAN with cheats on, at the host and port in settings.js, then run:
//
//   node tests/agent/run.js [--filter text] [--only skills|agent] [--at x,z] [--y 200] [--port 55916] [--mindserver 8099]
//
// A bot named skill_tester builds a platform in the air, by default above where it joins, and removes it afterwards.
// The skill tests call skills on that bot directly. The agent tests then start a real agent process, with a scripted
// mock in place of the model, and skill_tester sets up the platform for it and checks the results.

import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { connect, buildSite, removeSite, makeContext, sleep, waitFor, SITE_SIZE } from './site.js';
import { startAgent } from './harness.js';
import { tests as skill_tests } from './skills.tests.js';
import { tests as module_tests } from './modules.tests.js';
import { tests as sandbox_tests } from './sandbox.tests.js';
import { tests as agent_tests } from './agent.tests.js';

const argv = yargs(hideBin(process.argv))
    .option('filter', { type: 'string', describe: 'Only run tests whose name contains this text' })
    .option('only', { type: 'string', choices: ['skills', 'agent'], describe: 'Only run the skill tests or the agent tests' })
    .option('at', { type: 'string', describe: 'Build the test platform above x,z instead of above where the bot joins' })
    .option('y', { type: 'number', describe: 'Height of the test platform, 200 by default' })
    .option('host', { type: 'string', describe: 'Overrides the host in settings.js' })
    .option('port', { type: 'number', describe: 'Overrides the port in settings.js' })
    .option('mindserver', { type: 'number', default: 8099, describe: 'Port for the test MindServer' })
    .option('logs', { type: 'boolean', default: false, describe: 'Print the agent process output of failed tests in full' })
    .parse();

const SKILL_TEST_TIMEOUT = 90000;
const AGENT_TEST_TIMEOUT = 120000;
const HOME = [2, 0, 2];

const select = (tests, group) => tests.filter(test =>
    (!argv.only || argv.only === group) &&
    (!argv.filter || test.name.toLowerCase().includes(argv.filter.toLowerCase())));
const selected_skill_tests = select([...skill_tests, ...module_tests, ...sandbox_tests], 'skills');
const selected_agent_tests = select(agent_tests, 'agent');
const failures = [];
let passed = 0;

/** Runs one test with a time limit and prints how it went. Returns the error if it failed. */
async function runTest(test, timeout, run) {
    const start = Date.now();
    let timer;
    try {
        await Promise.race([
            run(),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${timeout / 1000}s`)), timeout); }),
        ]);
        console.log(`  pass  ${test.name} (${((Date.now() - start) / 1000).toFixed(1)}s)`);
        passed++;
        return null;
    } catch (err) {
        failures.push(test.name);
        console.log(`  FAIL  ${test.name}`);
        console.log(`        ${err.message.split('\n').join('\n        ')}`);
        return err;
    } finally {
        clearTimeout(timer);
    }
}

async function runSkillTests(bot, world) {
    console.log('\nSkills, called directly on the test bot:');
    for (const test of selected_skill_tests) {
        await world.reset();
        const err = await runTest(test, SKILL_TEST_TIMEOUT, () => test.run(world));
        if (err) {
            // stop whatever the skill was still doing before the next test starts
            bot.interrupt_code = true;
            bot.pathfinder.setGoal(null);
            await sleep(500);
            if (bot.output.trim()) console.log(`        skill output: ${bot.output.trim().split('\n').join(' | ')}`);
        }
    }
}

async function runAgentTests(world) {
    // every test's rules go to the one agent, tagged so that they only apply during that test
    const rules = [];
    selected_agent_tests.forEach((test, i) => {
        test.tag = `[test:${i}]`;
        for (const rule of test.rules?.(world) ?? []) rules.push({ ...rule, tag: test.tag });
    });

    await world.reset();
    const session = await startAgent({ rules, port: argv.mindserver, host: argv.host, mc_port: argv.port });
    const agent = session.agent;
    console.log(`\nAgent ${agent.name}, driven by the mock model. Its output is logged to ${session.log_path}`);

    let modes_on = [];
    const resetAgent = async (gamemode, modes) => {
        agent.command('!stop');
        await sleep(300);
        for (const mode of modes_on) agent.command(`!setMode("${mode}", false)`);
        agent.outputs.length = 0;
        agent.command('!clearChat');
        await agent.expectOutput(/chat history was cleared/, 15000);
        await world.command(`/clear ${agent.name}`);
        // brought home in creative: an agent that joined in survival has been falling since, and a teleport does
        // not take the fall away, so it would die of it on the platform
        await world.command(`/gamemode creative ${agent.name}`);
        await world.teleport(...HOME, agent.name);
        await sleep(500);
        await world.command(`/gamemode ${gamemode} ${agent.name}`);
        await world.command(`/effect give ${agent.name} instant_health 1 10 true`);
        await world.command(`/effect give ${agent.name} saturation 1 10 true`);
        for (const mode of modes) agent.command(`!setMode("${mode}", true)`);
        modes_on = modes;
        const home = world.at(...HOME);
        await waitFor(() => {
            const state = agent.state;
            if (!state?.gameplay || !state.action.isIdle || state.gameplay.gamemode !== gamemode) return false;
            const p = state.gameplay.position;
            return Math.abs(p.x - home.x - 0.5) < 1.5 && Math.abs(p.z - home.z - 0.5) < 1.5 && Math.abs(p.y - home.y) < 1.5;
        }, 15000, 'the agent to be idle at its starting position');
        agent.outputs.length = 0;
    };

    try {
        for (const test of selected_agent_tests) {
            const log_start = session.readLog().length;
            // a test that needs more than one agent says how many more with `extras`. Each is a process and a
            // MindServer of its own, with every mode off and no rules, started for this test and stopped after it:
            // left in the world it would be a player in the way of the other tests
            const extra_sessions = [];
            const err = await runTest(test, AGENT_TEST_TIMEOUT, async () => {
                await world.reset();
                await world.teleport(SITE_SIZE - 2, 0, SITE_SIZE - 2);
                await resetAgent(test.gamemode ?? 'creative', test.modes ?? []);
                for (let i = 0; i < (test.extras ?? 0); i++)
                    extra_sessions.push(await startAgent({ name: `test_agent_${i + 2}`, port: argv.mindserver + 1 + i, host: argv.host, mc_port: argv.port }));
                const extras = extra_sessions.map(extra => Object.assign(extra.agent, { readLog: extra.readLog }));
                agent.tag = test.tag;
                await test.run({ ...world, agent, extras, readLog: () => session.readLog().substring(log_start) });
            });
            for (const extra of extra_sessions) await extra.stop().catch(() => {});
            if (err) {
                const log = session.readLog().substring(log_start).trim().split('\n');
                const shown = argv.logs ? log : log.slice(-15);
                console.log(`        agent process output${argv.logs ? '' : ' (last lines, --logs for all)'}:`);
                for (const line of shown) console.log(`          ${line.substring(0, 300)}`);
            }
        }
    } finally {
        // left in creative, so that it does not fall when the platform goes, or join the next run falling
        await world.command(`/gamemode creative ${agent.name}`).catch(() => {});
        await session.stop().catch(() => {});
    }
}

let bot;
let site;
let exit_code = 1;
try {
    bot = await connect(argv);
    site = await buildSite(bot, argv);
    const world = makeContext(bot, site);
    const where = `a platform from (${site.x}, ${site.y}, ${site.z}) to (${site.x + SITE_SIZE - 1}, ${site.y}, ${site.z + SITE_SIZE - 1})`;
    console.log(`Testing on ${where}.`);
    bot.chat(`Running tests on ${where}.`);

    if (selected_skill_tests.length > 0) await runSkillTests(bot, world);
    if (selected_agent_tests.length > 0) {
        try {
            await runAgentTests(world);
        } catch (err) {
            // keep the results so far when the agent can't be started or dies
            failures.push('the agent tests did not finish');
            console.log(`  FAIL  the agent tests did not finish`);
            console.log(`        ${err.message.split('\n').join('\n        ')}`);
        }
    }

    const total = selected_skill_tests.length + selected_agent_tests.length;
    console.log(`\n${passed} of ${total} passed.`);
    if (failures.length > 0) console.log(`Failed:\n${failures.map(name => `  ${name}`).join('\n')}`);
    exit_code = failures.length > 0 || total === 0 ? 1 : 0;
} catch (err) {
    console.error(err.message);
}
if (bot && site) await removeSite(bot, site).catch(() => {});
if (bot) bot.quit();
await sleep(500);
process.exit(exit_code);
