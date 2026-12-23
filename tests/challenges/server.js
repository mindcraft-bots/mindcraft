// This machine's Minecraft servers for the challenges: making one, naming one there is, starting and stopping.
//
//   node tests/challenges/server.js new courses C:/servers/courses --jar C:/downloads/paper.jar --flat --eula
//   node tests/challenges/server.js new world C:/servers/world --jar C:/downloads/paper.jar --port 25569 --eula
//   node tests/challenges/server.js add courses C:/servers/one_i_have      (a server that exists, with RCON on)
//   node tests/challenges/server.js java C:/path/to/bin/java.exe           (the Java to start them with, if not the PATH's)
//   node tests/challenges/server.js start courses | stop courses | list | forget courses
//
// The names the runners look for: "courses" (run.js and evaluate.js; a suite's own name, like "combat", comes
// first when there is a server by it) and "world" (the world suite, which also keeps its templates there).
// Names and folders are kept in config.local.json, which is not in git. See "Servers" in README.md.

import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'fs';
import path from 'path';
import { changeLocalConfig, config, describeServer, javaPath, local_config_file, serverNamed, serverNames, serverRunning, startServer, stopServer, SETUP_HINT } from './lib/servers.js';

const argv = yargs(hideBin(process.argv))
    .command('new <name> <dir>', 'Make a server folder from a server jar, set up for the challenges, and name it')
    .command('add <name> <dir>', 'Name a server that exists. It needs RCON on in its server.properties')
    .command('java <path>', 'The Java to start servers with')
    .command('start <name>', 'Start a server, with no window')
    .command('stop <name>', 'Save and stop a server')
    .command('forget <name>', 'Take a name away. The server and its folder are left as they are')
    .command('list', 'The servers this machine has, and whether each is running')
    .option('jar', { type: 'string', describe: 'For new: the server jar (Paper is what the suites are run on), copied in as server.jar' })
    .option('port', { type: 'number', default: 25566, describe: 'For new: the Minecraft port' })
    .option('rcon-port', { type: 'number', describe: 'For new: the RCON port. The Minecraft port plus 10 if not given' })
    .option('rcon-password', { type: 'string', default: 'testpass', describe: 'For new. The server listens on 127.0.0.1 only' })
    .option('flat', { type: 'boolean', default: false, describe: 'For new: a flat world with no structures, which is all the courses need. Leave it out for the world suite' })
    .option('max-players', { type: 'number', default: 100, describe: 'For new' })
    .option('eula', { type: 'boolean', default: false, describe: 'For new: you agree to the Minecraft EULA (https://aka.ms/MinecraftEULA), and eula.txt is written saying so' })
    .demandCommand(1)
    .strict()
    .parse();

const command = argv._[0];
const named = (name) => {
    const server = serverNamed(name);
    if (!server) throw new Error(`This machine has no server named "${name}". It has: ${serverNames().join(', ') || 'none'}. ${SETUP_HINT}`);
    return server;
};
const register = (name, dir) => changeLocalConfig(local => { local.servers = { ...local.servers, [name]: path.resolve(dir).replace(/\\/g, '/') }; });

try {
    if (command === 'new') {
        const dir = path.resolve(argv.dir);
        if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} is not empty. For a server that exists: server.js add ${argv.name} ${argv.dir}`);
        if (!argv.jar || !existsSync(argv.jar)) throw new Error('new needs --jar: the server jar you downloaded (https://papermc.io/downloads/paper, for the Minecraft version the bots are set to).');
        mkdirSync(dir, { recursive: true });
        copyFileSync(argv.jar, path.join(dir, 'server.jar'));
        const rcon_port = argv['rcon-port'] ?? argv.port + 10;
        writeFileSync(path.join(dir, 'server.properties'), [
            '# written by tests/challenges/server.js',
            'server-ip=127.0.0.1', `server-port=${argv.port}`,
            'enable-rcon=true', `rcon.port=${rcon_port}`, `rcon.password=${argv['rcon-password']}`, 'broadcast-rcon-to-ops=false',
            // bots have no accounts, and are many, fast, and sometimes in the air
            'online-mode=false', 'enforce-secure-profile=false', `max-players=${argv['max-players']}`, 'allow-flight=true', 'spawn-protection=0',
            'pause-when-empty-seconds=-1', 'max-tick-time=60000', 'view-distance=10', 'simulation-distance=6',
            'gamemode=survival', 'difficulty=easy',
            ...(argv.flat ? ['level-type=minecraft\\:flat', 'generate-structures=false'] : []),
        ].join('\n') + '\n');
        // many bots join at once: Paper and Spigot would turn most of them away
        writeFileSync(path.join(dir, 'bukkit.yml'), 'settings:\n  connection-throttle: -1\n');
        if (argv.eula) writeFileSync(path.join(dir, 'eula.txt'), 'eula=true\n');
        register(argv.name, dir);
        console.log(`Made a server in ${dir} on port ${argv.port} (RCON ${rcon_port}), and named it "${argv.name}" in ${local_config_file}.`);
        console.log(argv.eula ? `Start it: node tests/challenges/server.js start ${argv.name}`
            : `It will not start until you agree to the Minecraft EULA: write eula=true to ${path.join(dir, 'eula.txt')}, or make it again with --eula.`);
    }
    else if (command === 'add') {
        const server = describeServer(argv.dir);
        register(argv.name, server.dir);
        console.log(`"${argv.name}" is the server in ${server.dir}, port ${server.port} (RCON ${server.rcon_port}).`);
    }
    else if (command === 'java') {
        if (!existsSync(argv.path)) throw new Error(`There is no file at ${argv.path}.`);
        changeLocalConfig(local => { local.java = path.resolve(argv.path).replace(/\\/g, '/'); });
        console.log(`Servers are started with ${argv.path}.`);
    }
    else if (command === 'start') {
        const server = named(argv.name);
        console.log(await startServer(server) ? `Started "${server.name}" on port ${server.port}.` : `"${server.name}" is already running on port ${server.port}.`);
    }
    else if (command === 'stop') {
        const server = named(argv.name);
        console.log(await stopServer(server) ? `Stopped "${server.name}".` : `"${server.name}" was not running.`);
    }
    else if (command === 'forget') {
        if (!serverNames().includes(argv.name)) {
            throw new Error(`This machine has no server named "${argv.name}". It has: ${serverNames().join(', ') || 'none'}. ${SETUP_HINT}`);
        }
        changeLocalConfig(local => { if (local.servers) delete local.servers[argv.name]; });
        console.log(`"${argv.name}" is no longer a server of this machine. Its folder is untouched.`);
    }
    else if (command === 'list') {
        if (!serverNames().length) console.log(`This machine has no servers by name. ${SETUP_HINT}`);
        for (const name of serverNames()) {
            const dir = config().servers[name];
            try {
                const server = describeServer(dir, name);
                console.log(`${name.padEnd(12)} ${await serverRunning(server) ? 'running' : 'stopped'}  port ${server.port}, RCON ${server.rcon_port}  ${server.dir}`);
            } catch (err) { console.log(`${name.padEnd(12)} BROKEN   ${err.message}`); }
        }
        console.log(`Java: ${javaPath()}`);
    }
} catch (err) {
    console.error(err.message);
    process.exit(1);
}
process.exit(0);
