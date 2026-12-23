import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverScript = path.resolve(__dirname, '../challenges/server.js');
const localConfigPath = path.resolve(__dirname, '../challenges/config.local.json');

function withTempLocalConfig(initialConfig, fn) {
    const hadExisting = existsSync(localConfigPath);
    const previous = hadExisting ? readFileSync(localConfigPath, 'utf8') : null;
    try {
        writeFileSync(localConfigPath, JSON.stringify(initialConfig, null, 4) + '\n');
        return fn();
    } finally {
        if (hadExisting) {
            writeFileSync(localConfigPath, previous);
        } else if (existsSync(localConfigPath)) {
            unlinkSync(localConfigPath);
        }
    }
}

describe('tests/challenges/server.js forget', () => {
    it('forgets a server whose folder or server.properties no longer exists', () => {
        const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'mindcraft-forget-missing-'));
        const missingDir = path.join(tmpRoot, 'deleted-server');
        const keptDir = path.join(tmpRoot, 'kept-server');
        try {
            withTempLocalConfig({ servers: { courses: missingDir, world: keptDir } }, () => {
                const stdout = execFileSync(process.execPath, [serverScript, 'forget', 'courses'], {
                    encoding: 'utf8',
                });
                assert.match(stdout, /"courses" is no longer a server of this machine/);
                const updated = JSON.parse(readFileSync(localConfigPath, 'utf8'));
                assert.equal('courses' in updated.servers, false);
                assert.equal(updated.servers.world, keptDir);
            });
        } finally {
            rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it('forgets a broken server whose server.properties disables RCON without touching its folder', () => {
        const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'mindcraft-forget-norcon-'));
        const brokenDir = path.join(tmpRoot, 'broken-server');
        mkdirSync(brokenDir, { recursive: true });
        writeFileSync(path.join(brokenDir, 'server.properties'), 'enable-rcon=false\nserver-port=25566\n');
        try {
            withTempLocalConfig({ servers: { courses: brokenDir } }, () => {
                const stdout = execFileSync(process.execPath, [serverScript, 'forget', 'courses'], {
                    encoding: 'utf8',
                });
                assert.match(stdout, /"courses" is no longer a server of this machine/);
                const updated = JSON.parse(readFileSync(localConfigPath, 'utf8'));
                assert.equal('courses' in updated.servers, false);
                assert.equal(existsSync(path.join(brokenDir, 'server.properties')), true);
            });
        } finally {
            rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    it('still errors when asked to forget an unknown server name', () => {
        withTempLocalConfig({ servers: { world: '/tmp/nonexistent-world' } }, () => {
            assert.throws(
                () => execFileSync(process.execPath, [serverScript, 'forget', 'missing'], {
                    encoding: 'utf8',
                    stdio: 'pipe',
                }),
                (err) => {
                    assert.equal(err.status, 1);
                    assert.match(err.stderr, /This machine has no server named "missing"\./);
                    return true;
                }
            );
        });
    });
});
