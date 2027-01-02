const string = (description, fallback) => ({ type: 'string', description,
    ...(fallback !== undefined && { optional: true, default: fallback }) });
const integer = (description, min, max, fallback) => ({
    type: 'int', description, domain: [min, max, '[]'], optional: true, default: fallback,
});

export const modules = {
    pearl: {
        description: 'Pull a named stasis chamber, or register its switch with all three coordinates.',
        params: {
            name: string('Chamber name'),
            x: integer('Switch X, only for registration', -30000000, 30000000),
            y: integer('Switch Y, only for registration', -64, 319),
            z: integer('Switch Z, only for registration', -30000000, 30000000),
        },
    },
    setPearl: {
        description: 'Register a button or trapdoor. Optionally approve an online player for private pull messages.',
        params: {
            name: string('Chamber name'),
            x: { ...integer('Switch X', -30000000, 30000000), optional: false },
            y: { ...integer('Switch Y', -64, 319), optional: false },
            z: { ...integer('Switch Z', -30000000, 30000000), optional: false },
            author: string('Online Minecraft username for /msg agent pull. Blank disables whispers.', ''),
        },
    },
    pull: {
        description: 'Walk to and trigger the named switch or the most recently registered one.',
        params: { name: string('Chamber name, blank for the most recent', '') },
    },
    recover: {
        description: 'Find an exit, clearing up to two safe terrain blocks when boxed in.',
        params: {},
    },
    trade: {
        description: 'Buy an exact item from nearby villagers, with a cap per offer and optional chaining.',
        params: {
            item: string('Output ID, e.g. minecraft:bread or enchanted_book[mending=1]'),
            amount: { ...integer('Number of offer uses (1 to 256) or all for every affordable use', 1, 256, 1), allowAll: true },
            pay: string('First input item ID. Book offers may also consume one ordinary book.', 'emerald'),
            limit: integer('Maximum payment per offer use', 1, 64, 64),
            continuous: { type: 'boolean', description: 'Move to the next villager until the requested count is met', optional: true, default: true },
        },
    },
    farm: {
        description: 'Harvest ripe plants and replant each plot in one pass.',
        params: {
            crop: string('carrots, potatoes, wheat, beetroots or nether_wart'),
            amount: integer('Maximum number of ripe plants', 1, 512, 64),
            radius: integer('Search radius in blocks from the starting point', 2, 48, 16),
        },
    },
    mine: {
        description: 'Collect nearby ores, locate predicted veins or mine a confirmed seed target.',
        params: {
            ore: string('Ore ID, e.g. diamond, iron, gold or ancient_debris'),
            amount: integer('Drops to collect or coordinates to show (up to 50 in locate mode)', 1, 256, 1),
            mode: string('nearby, seed or locate', 'nearby'),
        },
    },
    locateStructure: {
        description: 'Find a structure using a private Java reference world and the configured seed.',
        params: { structure: string('Structure ID, e.g. village, stronghold or ancient_city') },
    },
};

export function parseModuleMessage(message) {
    const match = /^[!/]([a-z]+)(?:\s+(.+))?$/i.exec(message.trim());
    if (!match) return null;
    const alias = match[1].toLowerCase();
    const name = alias === 'locate' ? 'locateStructure' : Object.keys(modules).find(k => k.toLowerCase() === alias);
    if (!name) return null;
    const values = match[2]?.trim().split(/\s+/) ?? [];
    const keys = Object.keys(modules[name].params);
    if (values.length > keys.length) return { error: 'Usage: !' + alias + ' ' + keys.join(' ') };
    return { name, params: Object.fromEntries(values.map((v, n) => [keys[n], v])) };
}

export function seedValue(input) {
    if (typeof input === 'number' && !Number.isSafeInteger(input)) throw new Error('Enter the full world seed as text.');
    const value = String(input ?? '').trim();
    if (!/^-?\d{1,19}$/.test(value) || BigInt.asIntN(64, BigInt(value)) !== BigInt(value))
        throw new Error('Set world_seed in Settings to the signed 64-bit Java seed as text.');
    return BigInt(value).toString();
}
