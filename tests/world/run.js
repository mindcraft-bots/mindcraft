// Runs the ability tests in a live Minecraft world. No model or API key is needed.
// Open a world to LAN with cheats on, at the host and port in settings.js, then run:
//
//   node tests/world/run.js [--filter text] [--at x,z] [--y 200] [--name skill_tester] [--port 55916]
//
// The bot builds a platform in the air, by default above where it joins, tests on it and removes it afterwards.

import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { connect, buildSite, removeSite, makeContext, sleep } from './harness.js';
import { tests } from './skills.tests.js';

const argv = yargs(hideBin(process.argv))
    .option('filter', { type: 'string', describe: 'Only run tests whose name contains this text' })
    .option('at', { type: 'string', describe: 'Build the test platform above x,z instead of above the bot' })
    .option('y', { type: 'number', describe: 'Height of the test platform, 200 by default' })
    .option('name', { type: 'string', default: 'skill_tester', describe: 'Username of the test bot' })
    .option('host', { type: 'string', describe: 'Overrides the host in settings.js' })
    .option('port', { type: 'number', describe: 'Overrides the port in settings.js' })
    .parse();

const TEST_TIMEOUT = 90000;

let bot;
let site;
let exit_code = 1;
try {
    bot = await connect(argv);
    site = await buildSite(bot, argv);
    const context = makeContext(bot, site);
    console.log(`Testing on a platform at (${site.x}, ${site.y}, ${site.z}).\n`);

    const selected = tests.filter(test => !argv.filter || test.name.toLowerCase().includes(argv.filter.toLowerCase()));
    const failures = [];
    for (const test of selected) {
        await context.reset();
        const start = Date.now();
        let timer;
        try {
            await Promise.race([
                test.run(context),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${TEST_TIMEOUT / 1000}s`)), TEST_TIMEOUT); }),
            ]);
            console.log(`  pass  ${test.name} (${((Date.now() - start) / 1000).toFixed(1)}s)`);
        } catch (err) {
            // stop whatever the skill was still doing before the next test starts
            bot.interrupt_code = true;
            bot.pathfinder.setGoal(null);
            await sleep(500);
            failures.push(test.name);
            console.log(`  FAIL  ${test.name}`);
            console.log(`        ${err.message.split('\n').join('\n        ')}`);
            if (bot.output.trim()) console.log(`        skill output: ${bot.output.trim().split('\n').join(' | ')}`);
        } finally {
            clearTimeout(timer);
        }
    }

    console.log(`\n${selected.length - failures.length} of ${selected.length} passed.`);
    exit_code = failures.length > 0 ? 1 : 0;
} catch (err) {
    console.error(err.message);
}
if (bot && site) await removeSite(bot, site).catch(() => {});
if (bot) bot.quit();
await sleep(500);
process.exit(exit_code);
