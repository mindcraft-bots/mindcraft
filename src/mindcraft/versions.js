import data from 'minecraft-data';
import mineflayer from 'mineflayer';
import { serverInfo, getServer } from './mcserver.js';
import { startBridge } from './viaproxy.js';

const release = /^\d+\.\d+(?:\.\d+)?$/;
const releases = new Map(data.versions.pc.filter(v => release.test(v.minecraftVersion))
    .map(v => [v.minecraftVersion, v.version]));
const native = new Map(mineflayer.testedVersions.map(v => [releases.get(v), v]));
const bridgeProtocols = new Map([[776, '26.2'], [777, '26.3'], [778, '26.4'], [779, '26.4.1']]);

export function chooseVersion(request, info) {
    const requested = String(request || 'auto').trim().toLowerCase();
    const auto = requested === 'auto';
    const protocol = auto ? info?.protocol : releases.get(requested);
    const version = auto ? bridgeProtocols.get(protocol) ?? native.get(protocol) ??
        [...releases].find(([, id]) => id === protocol)?.[0] ?? info?.version : requested;
    if (!version || !release.test(version)) throw new Error('Cannot detect Java version. Check host and port or select a release in Settings.');
    const number = releases.get(version) ?? [...bridgeProtocols].find(([, v]) => v === version)?.[0];
    const known = native.get(number);
    if (known) return { version, client: known, translate: false };
    if (number && number <= 775) {
        const client = [...releases].find(([, protocol]) => protocol === number)?.[0];
        if (client && data(client)?.version.version === number) return { version, client, translate: false };
    }
    const backend = bridgeProtocols.get(number);
    if (backend) return { version: backend, client: '1.21.11', translate: true };
    throw new Error('Unsupported Java version ' + version + '. Select a supported release or auto.');
}

// Resolve for each login, including Connect on a stopped dashboard and reconnects.
// Persist the requested server address, never the temporary loopback address.
export async function prepareConnection(settings, name) {
    const { host, auth, minecraft_version: request } = settings;
    let port = Number(settings.port);
    let info;
    if (port === -1) {
        info = await getServer(host, port);
        port = info.port;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid Minecraft port.');
    if (!info && (!request || String(request).trim().toLowerCase() === 'auto')) info = await serverInfo(host, port, 6500);
    const plan = chooseVersion(request, info);
    const endpoint = { host, port, auth, version: plan.client, targetVersion: plan.version };
    if (!plan.translate) return endpoint;
    const bridge = await startBridge({ host, port, name, auth, version: plan.version, account: settings.viaproxy_account });
    return { ...endpoint, host: '127.0.0.1', port: bridge.port, auth: 'offline', close: bridge.close,
        serverId: host + '/' + port };
}
