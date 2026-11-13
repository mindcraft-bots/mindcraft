// Send a message to a running agent through the MindServer and print what it says back.
// A message that contains a command, like !stats or !goToCoordinates(0, 64, 0, 1), is executed directly without the model.
//
// Usage: node tests/talk.js <agent> "<message>" [--port 8080] [--from tester] [--quiet 20] [--timeout 600]

import { io } from 'socket.io-client';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';

const argv = yargs(hideBin(process.argv))
    .usage('node tests/talk.js <agent> "<message>"')
    .option('port', { type: 'number', default: 8080, describe: 'MindServer port' })
    .option('from', { type: 'string', default: 'tester', describe: 'Name the message is sent as' })
    .option('quiet', { type: 'number', default: 20, describe: 'Seconds of inactivity before the agent is considered done' })
    .option('timeout', { type: 'number', default: 600, describe: 'Max seconds to wait' })
    .demandCommand(2)
    .parserConfiguration({ 'unknown-options-as-args': true })
    .parse();

const [agent_name, ...message_parts] = argv._.map(String);
const message = message_parts.join(' ');

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const timestamp = () => new Date().toLocaleTimeString('en-US', { hour12: false });

const socket = io(`http://localhost:${argv.port}`, { reconnection: false });
let state = null;
let last_activity = Date.now();

socket.on('connect_error', (err) => {
    console.error(`Could not reach a MindServer on port ${argv.port}: ${err.message}`);
    process.exit(1);
});
socket.on('bot-output', (name, output) => {
    last_activity = Date.now();
    console.log(`[${timestamp()}] ${name}: ${output}`);
});
socket.on('state-update', (states) => {
    state = states[agent_name] || null;
    if (state?.action && !state.action.isIdle)
        last_activity = Date.now();
});

await new Promise(resolve => socket.on('connect', resolve));
socket.emit('listen-to-agents');

for (let i = 0; i < 100 && !state; i++) await sleep(100);
if (!state) {
    console.error(`Agent ${agent_name} is not in game on the MindServer at port ${argv.port}.`);
    process.exit(1);
}

console.log(`[${timestamp()}] ${argv.from} -> ${agent_name}: ${message}`);
socket.emit('send-message', agent_name, { from: argv.from, message });

const start = Date.now();
last_activity = Date.now();
let last_action = '';
while (Date.now() - start < argv.timeout * 1000) {
    await sleep(500);
    const action = state?.action?.isIdle === false ? state.action.current : '';
    if (action && action !== last_action)
        console.log(`[${timestamp()}] (${agent_name} started ${action})`);
    last_action = action;
    if (!action && Date.now() - last_activity > argv.quiet * 1000) break;
}
if (Date.now() - start >= argv.timeout * 1000)
    console.log(`[${timestamp()}] (timed out after ${argv.timeout}s, ${agent_name} is still busy with ${last_action || 'something'})`);

if (state?.gameplay) {
    const p = state.gameplay.position;
    console.log(`[${timestamp()}] (${agent_name} is at ${p.x}, ${p.y}, ${p.z}, ${state.gameplay.gamemode} mode)`);
}
process.exit(0);
