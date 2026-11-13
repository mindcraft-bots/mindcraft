// Runs the ability tests in a live Minecraft world. No model or API key is needed.
// Open a world to LAN with cheats on, at the host and port in settings.js, then run:
//
//   node tests/world/run.js [--filter text] [--at x,y,z] [--name skill_tester] [--port 55916]
//
// The bot builds inside an empty patch of flat ground that it finds near itself, and clears it again afterwards.

import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { connect, findSite, makeContext, sleep, SITE_SIZE } from './harness.js';
import { tests } from './skills.tests.js';

const argv = yargs(hideBin(process.argv))
    .option('filter', { type: 'string', describe: 'Only run tests whose name contains this text' })
    .option('at', { type: 'string', describe: 'Teleport the bot to x,y,z before looking for a place to build' })
    .option('name', { type: 'string', default: 'skill_tester', describe: 'Username of the test bot' })
    .option('host', { type: 'string', describe: 'Overrides the host in settings.js' })
    .option('port', { type: 'number', describe: 'Overrides the port in settings.js' })
    .parse();

const TEST_TIMEOUT = 90000;

let bot;
try {
    bot = await connect(argv);
    if (argv.at) {
        bot.chat(`/tp @s ${argv.at.split(',').join(' ')}`);
        await sleep(1500);
    }
    const site = await findSite(bot);
    const context = makeContext(bot, site);
    console.log(`Testing at (${site.x}, ${site.y}, ${site.z}), in a ${SITE_SIZE}x${SITE_SIZE} area.\n`);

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
            bot.pathfinder.stop();
            await sleep(500);
            failures.push(test.name);
            console.log(`  FAIL  ${test.name}`);
            console.log(`        ${err.message.split('\n').join('\n        ')}`);
            if (bot.output.trim()) console.log(`        skill output: ${bot.output.trim().split('\n').join(' | ')}`);
        } finally {
            clearTimeout(timer);
        }
    }
    await context.reset();

    console.log(`\n${selected.length - failures.length} of ${selected.length} passed.`);
    bot.quit();
    await sleep(500);
    process.exit(failures.length > 0 ? 1 : 0);
} catch (err) {
    console.error(err.message);
    if (bot) bot.quit();
    process.exit(1);
}
