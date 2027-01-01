import { once } from 'node:events';
import { spawn } from 'node:child_process';
import process from 'node:process';
import { startReference } from '../../src/agent/modules/seed.js';

// The fixture commands modify terrain and summon entities. Only start the
// harness after the isolated JVM has successfully bound its loopback port.
async function run() {
    const server = await startReference('87654321', { test: true });
    try {
        await server.command('whitelist add skill_tester\nop skill_tester\nwhitelist add pulltester');
        const child = spawn(process.execPath, [
            'tests/agent/run.js', '--host', '127.0.0.1', '--port', String(server.port),
            '--only', 'skills', '--filter', 'modules', '--at', '0,0',
        ], { stdio: 'inherit', windowsHide: true, env: { ...process.env, MINDCRAFT_MODULE_FIXTURE: '1' } });
        const [status] = await once(child, 'exit');
        process.exitCode = status ?? 1;
    } finally {
        await server.close();
    }
}

run().catch(err => {
    console.error(err.message);
    process.exitCode = 1;
});
