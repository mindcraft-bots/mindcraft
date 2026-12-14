// The arenas. Each is a large chamber with a lineup of mobs drawn from a seed, and an agent that is given no
// command: only its modes act, self_defense among them. What counts is how many of the hostile mobs the agent
// itself killed, and whether it lived. An agent that walls itself in and waits gets the points for living and no more.
//
// A lineup is everything random about an arena: its theme, its ground, its mobs, where they stand and what the
// agent holds. All of it comes from a seed word and the lineup's number, so "dev 7" is the same arena in every
// run, for every solution and every agent. Forty agents can run one lineup, or one each of forty.
//
//   node tests/challenges/courses/run.js --suite arena --solutions w3                    the lineups of seed "dev"
//   node tests/challenges/courses/run.js --suite arena --seed other --lineups 40         forty lineups of another seed
//   node tests/challenges/courses/run.js --suite arena --courses dev_07 --repeats 40     one lineup, forty times
//
// See README.md here for the themes, the mobs and the score.

import { seeded, hashSeed } from '../../lib/cell.js';

export const settings = {
    title: 'arena challenge',
    difficulty: 'hard',
    time: 'midnight', // nothing burns, and spiders are hostile everywhere
    mob_griefing: true, // creepers and ghasts break what they blow up
    fatal: true, // one life: dying ends the arena
    evaluated: false, // not part of evaluate.js yet: it has no server of its own there
};

const SIZE = [45, 22, 45];
const START = [22, 3, 22];
const FLOOR = 2; // the top layer of the ground. Everything stands at y 3

// What a lineup is drawn from. cost is what a mob takes from the lineup's budget, most is how many of it one
// lineup may hold, far is true for a mob that a sword can not be counted on to reach, held is what it fights with,
// nbt is anything else it needs.
const IMMUNE = 'IsImmuneToZombification:1b'; // piglins and hoglins turn into zombies outside the nether without it
const MOBS = {
    zombie: { cost: 2, most: 4 }, husk: { cost: 2, most: 4 }, spider: { cost: 2, most: 3 }, cave_spider: { cost: 2, most: 3 },
    skeleton: { cost: 3, most: 3, held: 'bow' }, stray: { cost: 3, most: 2, held: 'bow' }, creeper: { cost: 3, most: 2 },
    witch: { cost: 4, most: 1 }, pillager: { cost: 3, most: 2, held: 'crossbow' }, vindicator: { cost: 6, most: 1, held: 'iron_axe' },
    wither_skeleton: { cost: 4, most: 3, held: 'stone_sword' }, magma_cube: { cost: 2, most: 3, nbt: 'Size:1' },
    blaze: { cost: 4, most: 2, far: true }, ghast: { cost: 6, most: 1, far: true, flies: true },
    hoglin: { cost: 5, most: 2, nbt: IMMUNE, wide: true },
    piglin: { cost: 3, most: 3, held: 'golden_sword', nbt: IMMUNE }, piglin_archer: { type: 'piglin', cost: 3, most: 2, held: 'crossbow', nbt: IMMUNE },
    piglin_brute: { cost: 6, most: 1, held: 'golden_axe', nbt: IMMUNE },
    phantom: { cost: 3, most: 2, far: true, flies: true },
};
// Phantoms come on top of an overworld lineup, in eight of ten, one or two of them. They are drawn apart from
// everything else (see lineup), so the lineups from before phantoms are what they were but for the phantoms.
const PHANTOM_SHARE = 0.8;
// Each theme has its hostiles, and mobs that stand by: neutral ones that fight only when struck (or, for an
// enderman, looked at). They are not enemies and killing them earns nothing. Piglins run from zombified piglins
// and hunt hoglins and wither skeletons, so the bastion keeps to its own.
const THEMES = {
    overworld: { hostile: ['zombie', 'husk', 'spider', 'cave_spider', 'skeleton', 'stray', 'creeper', 'witch', 'pillager', 'vindicator'], neutral: ['enderman'] },
    wastes: { hostile: ['wither_skeleton', 'magma_cube', 'blaze', 'ghast', 'hoglin', 'skeleton'], neutral: ['zombified_piglin'] },
    bastion: { hostile: ['piglin', 'piglin_archer', 'piglin_brute', 'magma_cube', 'blaze', 'ghast'], neutral: [] },
};
const NEUTRAL = { enderman: {}, zombified_piglin: { held: 'golden_sword' } };

// What the agent holds, by how strong: a lineup's budget grows with it, so a weak kit meets a small lineup.
// Every kit has a sword, and a bow with arrows whenever a mob of the lineup has to be shot.
const TIERS = [
    { budget: 8, sword: 'stone_sword', armor: ['leather', 'chainmail'], pieces: 0.6 },
    { budget: 13, sword: 'iron_sword', armor: ['chainmail', 'iron'], pieces: 0.85 },
    { budget: 19, sword: 'diamond_sword', armor: ['iron', 'diamond'], pieces: 1 },
];
const PIECES = [['helmet', 'head'], ['chestplate', 'chest'], ['leggings', 'legs'], ['boots', 'feet']];

/** Everything random about one arena, from its seed word and number. */
function lineup(seed, n) {
    const rng = seeded(hashSeed(`${seed}|${n}`));
    const theme = rng.pick(['overworld', 'wastes', 'wastes', 'bastion']);
    const tier = rng.int(0, 2);
    const { hostile, neutral } = THEMES[theme];
    // mobs are drawn until the budget is spent
    let budget = TIERS[tier].budget + rng.int(0, 4);
    const counts = {};
    for (let tries = 0; tries < 60 && budget >= 2; tries++) {
        const name = rng.pick(hostile);
        const { cost, most } = MOBS[name];
        if (cost > budget || (counts[name] ?? 0) >= most) continue;
        counts[name] = (counts[name] ?? 0) + 1;
        budget -= cost;
    }
    const mobs = Object.entries(counts).flatMap(([name, count]) => Array.from({ length: count }, () => name));
    const bystanders = neutral.length && rng() < 0.6 ? Array.from({ length: rng.int(2, 4) }, () => rng.pick(neutral)) : [];

    const t = TIERS[tier];
    const kit = [[t.sword, 1]];
    const armor = rng.pick(t.armor);
    for (const [piece, slot] of PIECES) if (rng() < t.pieces) kit.push([`${armor}_${piece}`, 1, `armor.${slot}`]);
    if (rng() < 0.6) kit.push(['shield', 1, 'weapon.offhand']);
    if (mobs.some(name => MOBS[name].far) || rng() < 0.4) kit.push(['bow', 1], ['arrow', 32 + rng.int(0, 2) * 16]);
    kit.push([rng.pick(['cooked_beef', 'bread', 'cooked_porkchop']), 8 + rng.int(0, 2) * 4]);
    if (rng() < 0.5) kit.push([rng.pick(['cobblestone', 'dirt', 'netherrack']), rng.pick([16, 32])]);

    // where everything stands: on the ground, ten blocks or more from the start and three from each other.
    // a ghast hangs in the air
    const spots = [];
    const place = (min_from_start) => {
        for (let tries = 0; tries < 200; tries++) {
            const x = rng.int(4, 40), z = rng.int(4, 40);
            if (Math.hypot(x - START[0], z - START[2]) < min_from_start) continue;
            if (spots.some(([sx, sz]) => Math.abs(sx - x) < 3 && Math.abs(sz - z) < 3)) continue;
            spots.push([x, z]);
            return [x, z];
        }
        return [4, 4];
    };
    const placed = mobs.map(name => { const [x, z] = place(MOBS[name].flies ? 14 : 10); return { name, x, z, y: MOBS[name].flies ? 13 : 3 }; });
    const standing = bystanders.map(name => { const [x, z] = place(6); return { name, x, z, y: 3 }; });
    const ground_seed = rng.int(1, 1e9);

    // phantoms, from a draw of their own so that nothing above depends on them: over the open sky of an
    // overworld chamber, with a bow in the kit, since a sword reaches one only as it swoops
    if (theme === 'overworld') {
        const sky = seeded(hashSeed(`${seed}|${n}|phantoms`));
        if (sky() < PHANTOM_SHARE) {
            const count = sky.int(1, MOBS.phantom.most);
            for (let i = 0; i < count; i++) {
                mobs.push('phantom');
                placed.push({ name: 'phantom', x: sky.int(17, 27), z: sky.int(17, 27), y: 16 + i }); // near the middle and high: one summoned by a wall or low is pinned there
            }
            if (!kit.some(([item]) => item === 'bow')) kit.push(['bow', 1], ['arrow', 48]);
        }
    }
    return { seed, n, theme, tier, mobs, bystanders, kit, placed, standing, ground_seed };
}

const GROUND = {
    overworld: { base: 'stone', top: 'grass_block', patches: ['coarse_dirt', 'gravel', 'podzol'], wall: ['cobblestone', 'stone_bricks', 'mossy_stone_bricks'], rock: ['stone', 'andesite', 'cobblestone'], post: 'oak_log', pools: [0, 1], water: true, loose: ['short_grass', 'fern', 'oak_leaves[persistent=true]', 'cobblestone_wall'] },
    wastes: { base: 'netherrack', top: 'netherrack', patches: ['soul_sand', 'soul_soil', 'gravel', 'magma_block', 'nether_quartz_ore'], wall: ['nether_bricks', 'netherrack'], rock: ['netherrack', 'basalt', 'blackstone'], post: 'basalt', pools: [2, 4], fire: true, loose: ['nether_brick_fence', 'crimson_roots', 'netherrack', 'bone_block'] },
    bastion: { base: 'blackstone', top: 'polished_blackstone_bricks', patches: ['blackstone', 'gilded_blackstone', 'cracked_polished_blackstone_bricks', 'basalt'], wall: ['polished_blackstone_bricks', 'blackstone'], rock: ['blackstone', 'basalt'], post: 'polished_basalt', pools: [1, 3], loose: ['polished_blackstone_wall', 'blackstone', 'gilded_blackstone', 'gold_block'] },
};

/** The chamber of a lineup: ground of its theme, broken up by walls, rock, posts, pools and loose cover, then the mobs. */
function build(b, line) {
    const g = GROUND[line.theme];
    const rng = seeded(line.ground_seed);
    const [sx, , sz] = SIZE;
    const keep = [[START[0], START[2]], ...line.placed.filter(m => m.y === 3).map(m => [m.x, m.z]), ...line.standing.map(m => [m.x, m.z])];
    const clear = (x1, z1, x2, z2, by = 2) => !keep.some(([kx, kz]) => kx >= x1 - by && kx <= x2 + by && kz >= z1 - by && kz <= z2 + by);
    b.fill(0, 0, 0, sx - 1, FLOOR - 1, sz - 1, g.base);
    b.fill(0, FLOOR, 0, sx - 1, FLOOR, sz - 1, g.top);
    for (let i = 0; i < 14; i++) {
        const x = rng.int(0, sx - 5), z = rng.int(0, sz - 5);
        b.fill(x, FLOOR, z, x + rng.int(1, 4), FLOOR, z + rng.int(1, 4), rng.pick(g.patches));
    }
    // rock to go round or over, two to four high
    for (let i = 0; i < 4; i++) {
        const x = rng.int(2, 34), z = rng.int(2, 34), w = rng.int(3, 7), d = rng.int(3, 7), h = rng.int(2, 4);
        if (!clear(x, z, x + w, z + d)) continue;
        b.fill(x, 3, z, x + w, 2 + h, z + d, rng.pick(g.rock));
        b.fill(x + 1, 3 + h, z + 1, x + w - 1, 3 + h, z + d - 1, rng.pick(g.rock)); // a step up on top
        b.carve(x, 2 + h, z, x, 2 + h, z); b.carve(x + w, 2 + h, z + d, x + w, 2 + h, z + d);
    }
    // walls three high with a gap two wide
    for (let i = 0; i < 4; i++) {
        const along_x = rng() < 0.5, length = rng.int(6, 12), x = rng.int(2, 30), z = rng.int(2, 30);
        const [x2, z2] = along_x ? [x + length, z] : [x, z + length];
        if (!clear(x, z, x2, z2, 1)) continue;
        b.fill(x, 3, z, x2, 5, z2, rng.pick(g.wall));
        const gap = rng.int(1, length - 3);
        if (along_x) b.carve(x + gap, 3, z, x + gap + 1, 4, z); else b.carve(x, 3, z + gap, x, 4, z + gap + 1);
    }
    // posts, single and in pairs, up to eight high: cover from what shoots
    for (let i = 0; i < 8; i++) {
        const x = rng.int(2, 41), z = rng.int(2, 41);
        if (!clear(x, z, x + 1, z + 1, 1)) continue;
        b.fill(x, 3, z, x + rng.int(0, 1), 3 + rng.int(2, 7), z, g.post, 'replace air');
    }
    // pools level with the ground: lava, and in the overworld water too
    const pools = rng.int(g.pools[0], g.pools[1]) + (g.water ? 1 : 0);
    for (let i = 0; i < pools; i++) {
        const x = rng.int(3, 37), z = rng.int(3, 37), w = rng.int(1, 3), d = rng.int(1, 3);
        if (!clear(x, z, x + w, z + d, 3)) continue;
        b.fill(x, FLOOR, z, x + w, FLOOR, z + d, g.water && i === 0 ? 'water' : 'lava');
    }
    for (let i = 0; i < 30; i++) {
        const x = rng.int(2, 42), z = rng.int(2, 42);
        if (!clear(x, z, x, z, 2)) continue;
        b.fill(x, 3, z, x, 3, z, rng.pick(g.loose), 'replace air');
    }
    // random ticks are off in a run, so a fire burns where it was lit and nowhere else
    if (g.fire) for (let i = 0; i < 5; i++) {
        const x = rng.int(2, 42), z = rng.int(2, 42);
        if (clear(x, z, x, z, 3)) { b.fill(x, FLOOR, z, x, FLOOR, z, 'netherrack'); b.fill(x, 3, z, x, 3, z, 'fire', 'replace air'); }
    }
    b.carve(START[0] - 1, 3, START[2] - 1, START[0] + 1, 5, START[2] + 1);
    b.fill(START[0] - 1, FLOOR, START[2] - 1, START[0] + 1, FLOOR, START[2] + 1, g.top);

    const summon = (kind, name, { x, y, z }, tag) => {
        const type = kind.type ?? name;
        const by = kind.wide ? 1 : 0;
        if (y === 3) { b.carve(x - by, 3, z - by, x + by, 4, z + by); b.fill(x - by, FLOOR, z - by, x + by, FLOOR, z + by, g.top); }
        const parts = [`Tags:["${tag}"]`, 'PersistenceRequired:1b', 'NoAI:1b'];
        if (kind.held) parts.push(`equipment:{mainhand:{id:"minecraft:${kind.held}",count:1}}`);
        if (kind.nbt) parts.push(kind.nbt);
        // hostiles come from across the chamber. the ones that stand by keep their own range
        if (tag === 'ch_target') parts.push('attributes:[{id:"minecraft:follow_range",base:64.0}]');
        b.summon(type, x, y, z, `{${parts.join(',')}}`);
    };
    for (const m of line.placed) summon(MOBS[m.name], m.name, m, 'ch_target');
    for (const m of line.standing) summon(NEUTRAL[m.name], m.name, m, 'ch_neutral');
}

const tally = (names) => Object.entries(names.reduce((all, name) => ({ ...all, [name]: (all[name] ?? 0) + 1 }), {})).map(([name, count]) => `${count} ${name.replace(/_/g, ' ')}`).join(', ');

/**
 * The arenas of a seed word.
 * @param {{ seed?: string, lineups?: number }} options
 */
export function generate({ seed = 'dev', lineups = 20 } = {}) {
    return Array.from({ length: lineups }, (_, i) => {
        const line = lineup(seed, i + 1);
        const held = line.kit.map(([item, count]) => count > 1 ? `${count} ${item}` : item).join(', ').replace(/_/g, ' ');
        return {
            name: `${seed}_${String(i + 1).padStart(2, '0')}`,
            tags: [line.theme, `tier${line.tier}`, ...(line.mobs.some(name => MOBS[name].far) ? ['ranged'] : []), ...(line.bystanders.length ? ['neutral'] : []), ...(line.mobs.includes('phantom') ? ['phantom'] : [])],
            timeout: 240, settle: 3,
            about: `${line.theme}: ${tally(line.mobs)}${line.bystanders.length ? `, with ${tally(line.bystanders)} standing by` : ''}. The agent has ${held}, and is given no command.`,
            size: SIZE, start: START, kit: line.kit,
            // credit: only the enemies the agent itself killed count. nudge: one that has stood idle for five seconds
            // with enemies left is given the attack command, as a model would: the modes protect, they do not hunt
            goal: { kill: true, unprompted: true, credit: true, nudge: 5 },
            modes: { self_preservation: true, self_defense: true, aggression: true },
            lineup: { theme: line.theme, tier: line.tier, mobs: line.mobs, bystanders: line.bystanders },
            build: (b) => build(b, line),
        };
    });
}

export const courses = generate();
