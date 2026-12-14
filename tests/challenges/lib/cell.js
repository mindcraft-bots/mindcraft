// Courses are written against a Builder, in coordinates local to their own box, and built into cells of the world.

const FILL_LIMIT = 32768;

/** Records what a course is made of. Coordinates are local: x east, y up, z south, all from 0. */
export class Builder {
    constructor() {
        this.ops = [];
    }

    /** Fills a box with a block. mode is a /fill mode like "hollow" or "replace stone". */
    fill(x1, y1, z1, x2, y2, z2, block, mode = '') {
        const [ax, bx] = [Math.min(x1, x2), Math.max(x1, x2)];
        const [ay, by] = [Math.min(y1, y2), Math.max(y1, y2)];
        const [az, bz] = [Math.min(z1, z2), Math.max(z1, z2)];
        this.ops.push({ op: 'fill', from: [ax, ay, az], to: [bx, by, bz], block, mode });
        return this;
    }

    set(x, y, z, block) {
        return this.fill(x, y, z, x, y, z, block);
    }

    /** Removes blocks. */
    carve(x1, y1, z1, x2, y2, z2) {
        return this.fill(x1, y1, z1, x2, y2, z2, 'air');
    }

    /** Summons an entity standing on the block position given. */
    summon(entity, x, y, z, nbt = '') {
        this.ops.push({ op: 'summon', entity, at: [x, y, z], nbt });
        return this;
    }
}

/** A number from words, to seed with: seeded(hashSeed('dev|7')). */
export function hashSeed(text) {
    let h = 2166136261;
    for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    return h >>> 0;
}

/** A seeded random number generator, so generated courses are the same every run. */
export function seeded(seed) {
    let state = seed >>> 0;
    const next = () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    next.int = (min, max) => min + Math.floor(next() * (max - min + 1));
    next.pick = (list) => list[Math.floor(next() * list.length)];
    return next;
}

/** Splits a box into pieces small enough for one /fill. */
function splitBox(from, to) {
    const size = [0, 1, 2].map(i => to[i] - from[i] + 1);
    if (size[0] * size[1] * size[2] <= FILL_LIMIT) return [[from, to]];
    const axis = size.indexOf(Math.max(...size));
    const mid = from[axis] + Math.floor(size[axis] / 2) - 1;
    const a_to = [...to]; a_to[axis] = mid;
    const b_from = [...from]; b_from[axis] = mid + 1;
    return [...splitBox(from, a_to), ...splitBox(b_from, to)];
}

/** One place in the world where a course is built and an agent runs it. */
export class Cell {
    constructor(rcon, origin, { reach = [56, 60, 56], well = [-4, 0, -4], margin = 2 } = {}) {
        this.rcon = rcon;
        this.origin = origin; // world position of the course's local 0,0,0
        this.reach = reach; // the most a course built here takes up: what is cleared after a run that was cut short
        this.well = well; // corner of the waiting well's cube. Packed cells have it over the course, not beside it
        this.margin = margin; // how far past the course box its entities are looked for when it is cleared
        this.built_size = null;
    }

    abs([x, y, z]) {
        return [this.origin[0] + x, this.origin[1] + y, this.origin[2] + z];
    }

    /** Where an agent waits while its cell is rebuilt: a one block well of water in a barrier cube beside the course box. */
    get lobby() {
        return this.abs([this.well[0] + 1, this.well[1] + 1, this.well[2] + 1]);
    }

    async prepare() {
        const [x1, , z1] = this.abs([-6, 0, -6]);
        const [x2, , z2] = this.abs([57, 0, 57]);
        await this.rcon.run(`forceload add ${x1} ${z1} ${x2} ${z2}`);
        const [ax, ay, az] = this.abs(this.well);
        // a run that ends properly takes its waiting well away again (see release), so a well that is still here
        // marks a run that was cut short, and whatever it left has to be cleared. That is slow, about 400,000
        // blocks, so it is only done then: a cell that was left clean is empty air already
        const dirty = await this.rcon.run(`execute if block ${ax} ${ay} ${az} barrier`);
        if (!/failed/i.test(dirty)) {
            this.built_size = this.reach;
            await this.clear();
        }
        // closed on top as well, one block over the head: an agent could jump or build its way out of an open well
        await this.rcon.run(`fill ${ax} ${ay} ${az} ${ax + 2} ${ay + 3} ${az + 2} barrier`);
        await this.rcon.run(`setblock ${ax + 1} ${ay + 2} ${az + 1} air`);
        await this.rcon.run(`setblock ${ax + 1} ${ay + 1} ${az + 1} water`); // puts out an agent that arrives burning
    }

    async release() {
        await this.clear();
        const [ax, ay, az] = this.abs(this.well);
        await this.rcon.run(`fill ${ax} ${ay} ${az} ${ax + 2} ${ay + 3} ${az + 2} air`);
    }

    /** Lets the cell's chunks go. Done after every cell is released: packed cells share chunks. */
    async unload() {
        const [x1, , z1] = this.abs([-6, 0, -6]);
        const [x2, , z2] = this.abs([57, 0, 57]);
        await this.rcon.run(`forceload remove ${x1} ${z1} ${x2} ${z2}`);
    }

    async killEntities(size, type = '!player') {
        const [x, y, z] = this.abs([-this.margin, -4, -this.margin]);
        if (type === '!player') {
            // a killed slime or magma cube leaves its smaller ones, tags and all: made smallest first, it leaves none
            const box = `x=${x},y=${y},z=${z},dx=${size[0] + 2 * this.margin},dy=${size[1] + 12},dz=${size[2] + 2 * this.margin}`;
            for (const splitter of ['slime', 'magma_cube'])
                await this.rcon.run(`execute as @e[type=${splitter},${box}] run data merge entity @s {Size:0}`);
        }
        await this.rcon.run(`kill @e[type=${type},x=${x},y=${y},z=${z},dx=${size[0] + 2 * this.margin},dy=${size[1] + 12},dz=${size[2] + 2 * this.margin}]`);
    }

    /** Removes the course built here, and anything an agent added around it. */
    async clear() {
        if (!this.built_size) return;
        const size = this.built_size;
        // fluids first, so they don't flow into the space as it empties
        for (const [from, to] of splitBox(this.abs([-1, -1, -1]), this.abs([size[0], size[1] + 6, size[2]]))) {
            await this.rcon.run(`fill ${from.join(' ')} ${to.join(' ')} air replace #minecraft:replaceable`);
            await this.rcon.run(`fill ${from.join(' ')} ${to.join(' ')} air`);
        }
        await this.killEntities(size);
        this.built_size = null;
    }

    /** Builds a course here. Returns the replies of commands that failed, which should be none. */
    async build(course) {
        await this.clear();
        const builder = new Builder();
        course.build(builder);
        const failures = [];
        const run = async (command) => {
            const reply = await this.rcon.run(command);
            if (/^(Unknown|Incorrect|Invalid|Expected|That position|Could not|An unexpected|Too many)/.test(reply))
                failures.push(`${command} -> ${reply.substring(0, 120)}`);
        };
        // every course sits in a sealed shell of barrier blocks just outside its box, so the only way to the goal is
        // through the course: not around it, under it or over it, and an agent can't fall out. barriers can't be
        // broken in survival and are invisible, so the course looks the same and can be watched from any side
        const [sx, sy, sz] = course.size;
        const shell = [
            [[-1, -1, -1], [sx, -1, sz]], [[-1, sy, -1], [sx, sy, sz]],
            [[-1, 0, -1], [-1, sy - 1, sz]], [[sx, 0, -1], [sx, sy - 1, sz]],
            [[0, 0, -1], [sx - 1, sy - 1, -1]], [[0, 0, sz], [sx - 1, sy - 1, sz]],
        ];
        for (const [from, to] of shell) await run(`fill ${this.abs(from).join(' ')} ${this.abs(to).join(' ')} barrier`);
        for (const op of builder.ops) {
            if (op.op === 'fill') {
                for (const [from, to] of op.mode ? [[op.from, op.to]] : splitBox(op.from, op.to))
                    await run(`fill ${this.abs(from).join(' ')} ${this.abs(to).join(' ')} ${op.block} ${op.mode}`.trim());
            }
            else if (op.op === 'summon') {
                const [x, y, z] = this.abs(op.at);
                await run(`summon ${op.entity} ${x + 0.5} ${y} ${z + 0.5} ${op.nbt}`.trim());
            }
        }
        this.built_size = course.size;
        return failures;
    }
}

/** Replays a course's build into a grid of block names, for previews and checks without a server. */
export function voxelize(course) {
    const builder = new Builder();
    course.build(builder);
    const [sx, sy, sz] = course.size;
    const grid = new Map();
    const problems = [];
    for (const op of builder.ops) {
        if (op.op !== 'fill') continue;
        const { from, to } = op;
        if (from[0] < 0 || from[1] < 0 || from[2] < 0 || to[0] >= sx || to[1] >= sy || to[2] >= sz)
            problems.push(`fill ${from} ${to} ${op.block} is outside the course's size ${course.size}`);
        const replace = op.mode.startsWith('replace') ? op.mode.split(' ')[1] : null;
        for (let x = from[0]; x <= to[0]; x++) for (let y = from[1]; y <= to[1]; y++) for (let z = from[2]; z <= to[2]; z++) {
            const key = `${x},${y},${z}`;
            const edge = x === from[0] || x === to[0] || y === from[1] || y === to[1] || z === from[2] || z === to[2];
            if (replace && (grid.get(key) ?? 'air') !== replace) continue;
            const block = op.mode === 'hollow' && !edge ? 'air' : op.block.split('[')[0];
            if (block === 'air') grid.delete(key); else grid.set(key, block);
        }
    }
    return { grid, problems, entities: builder.ops.filter(op => op.op === 'summon') };
}
