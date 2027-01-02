// High-detail sculptural & architectural structure presets.
// Every major build category (statue, dragon, volcano, castle, temple, pyramid,
// lighthouse, portal, cobblestone generator, gazebo, dock, warehouse, bridge,
// fountain, windmill, watchtower) has its own true multi-part geometry so the
// builder never hijacks arbitrary requests into a watchtower.

export function detectStructurePresetKey(raw = '') {
    const p = String(raw || '').toLowerCase();
    if (/dragon|wyvern|phoenix|griffin|beast|serpent/.test(p)) return 'dragon';
    if (/volcan|caldera|eruption|lava\s*(?:peak|mountain|spire)/.test(p)) return 'volcano';
    if (/cobble(?:stone)?\s*(?:gen|generator|farm|works|factory|forge)|stone\s*(?:gen|generator|forge|processing|factory)/.test(p)) return 'cobblestone_generator';
    if (/nether\s*portal|\bportal\b/.test(p)) return 'portal';
    if (/statue|titan|colossus|knight|guardian|golem|warrior|hero|king|giant|figure|sculpture|angel/.test(p)) return 'statue';
    if (/castle|keep|fort|fortress|citadel|palace|bastion/.test(p)) return 'castle';
    if (/temple|shrine|cathedral|chapel|church|parthenon|sanctuary|pantheon/.test(p)) return 'temple';
    if (/pyramid|ziggurat|sphinx/.test(p)) return 'pyramid';
    if (/lighthouse/.test(p)) return 'lighthouse';
    if (/gazebo|pavilion|pagoda\s*tent|kiosk/.test(p)) return 'gazebo';
    if (/dock|pier|harbor|harbour|jetty|wharf/.test(p)) return 'dock';
    if (/warehouse|storage\s*(?:room|hall|building)|trading\s*hall|guild\s*hall|hall\b/.test(p)) return 'warehouse';
    if (/bridge|viaduct|aqueduct/.test(p)) return 'bridge';
    if (/fountain|\bwell\b/.test(p)) return 'fountain';
    if (/windmill|\bmill\b/.test(p)) return 'windmill';
    if (/watchtower|guard\s*tower|bell\s*tower|wizard\s*tower|mage\s*tower|\btower\b|\bspire\b/.test(p)) return 'watchtower';
    return 'monument';
}

function pickStructureMaterials(raw = '') {
    const p = String(raw || '').toLowerCase();
    if (/obsidian|dark|brutalist|shadow|void|wither|demon/.test(p)) {
        return {
            primary: 'obsidian',
            secondary: 'polished_blackstone_bricks',
            trim: 'crying_obsidian',
            base: 'deepslate_bricks',
            accent: 'amethyst_block',
            glow: 'sea_lantern',
            stairs: 'polished_blackstone_brick_stairs',
            slab: 'polished_blackstone_brick_slab',
            wall: 'polished_blackstone_wall',
            metal: 'gold_block',
            glass: 'purple_stained_glass',
        };
    }
    if (/quartz|marble|white|angel|greek|roman|heaven|ivory|holy/.test(p)) {
        return {
            primary: 'smooth_quartz',
            secondary: 'quartz_bricks',
            trim: 'gold_block',
            base: 'polished_diorite',
            accent: 'quartz_pillar',
            glow: 'sea_lantern',
            stairs: 'quartz_stairs',
            slab: 'smooth_quartz_slab',
            wall: 'diorite_wall',
            metal: 'gold_block',
            glass: 'light_blue_stained_glass',
        };
    }
    if (/copper|bronze|steampunk|liberty|green/.test(p)) {
        return {
            primary: 'oxidized_copper',
            secondary: 'waxed_cut_copper',
            trim: 'gold_block',
            base: 'polished_andesite',
            accent: 'weathered_cut_copper',
            glow: 'ochre_froglight',
            stairs: 'waxed_cut_copper_stairs',
            slab: 'waxed_cut_copper_slab',
            wall: 'stone_brick_wall',
            metal: 'waxed_copper_block',
            glass: 'cyan_stained_glass',
        };
    }
    if (/sand|desert|egypt|pharaoh|gold|sun/.test(p)) {
        return {
            primary: 'smooth_sandstone',
            secondary: 'cut_sandstone',
            trim: 'gold_block',
            base: 'sandstone',
            accent: 'terracotta',
            glow: 'glowstone',
            stairs: 'sandstone_stairs',
            slab: 'smooth_sandstone_slab',
            wall: 'sandstone_wall',
            metal: 'gold_block',
            glass: 'orange_stained_glass',
        };
    }
    if (/prismarine|ocean|sea|water|atlantis|poseidon/.test(p)) {
        return {
            primary: 'prismarine_bricks',
            secondary: 'dark_prismarine',
            trim: 'gold_block',
            base: 'prismarine',
            accent: 'dark_prismarine',
            glow: 'sea_lantern',
            stairs: 'prismarine_brick_stairs',
            slab: 'prismarine_brick_slab',
            wall: 'prismarine_wall',
            metal: 'gold_block',
            glass: 'cyan_stained_glass',
        };
    }
    if (/nether|hell|fire|demon|crimson|magma/.test(p)) {
        return {
            primary: 'nether_bricks',
            secondary: 'polished_blackstone_bricks',
            trim: 'gold_block',
            base: 'blackstone',
            accent: 'red_nether_bricks',
            glow: 'shroomlight',
            stairs: 'nether_brick_stairs',
            slab: 'nether_brick_slab',
            wall: 'nether_brick_wall',
            metal: 'gold_block',
            glass: 'orange_stained_glass',
        };
    }
    // Default noble stone & iron knight palette
    return {
        primary: 'stone_bricks',
        secondary: 'deepslate_bricks',
        trim: 'gold_block',
        base: 'polished_andesite',
        accent: 'polished_deepslate',
        glow: 'sea_lantern',
        stairs: 'stone_brick_stairs',
        slab: 'stone_brick_slab',
        wall: 'stone_brick_wall',
        metal: 'iron_block',
        glass: 'light_blue_stained_glass',
    };
}

function hash2d(x, z) {
    const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453;
    return s - Math.floor(s);
}

function buildStatue(writer, m, version, op) {
    const { set, fill } = writer;
    const cx = 12, cz = 10;

    // 1. Tiered pedestal with corner braziers
    fill(cx - 6, 0, cz - 6, cx + 6, 0, cz + 6, m.base);
    fill(cx - 5, 1, cz - 5, cx + 5, 1, cz + 5, m.secondary);
    fill(cx - 4, 2, cz - 4, cx + 4, 2, cz + 4, m.base);
    fill(cx - 3, 3, cz - 3, cx + 3, 3, cz + 3, m.secondary);
    for (const [bx, bz] of [[cx - 5, cz - 5], [cx + 5, cz - 5], [cx - 5, cz + 5], [cx + 5, cz + 5]]) {
        set(bx, 2, bz, m.wall);
        set(bx, 3, bz, 'lantern');
    }

    // 2. Boots & planted legs (anchored solidly on pedestal y=3)
    for (const side of [-1, 1]) {
        const lx = cx + side * 2;
        // Boot + forward toe
        fill(lx - 1, 4, cz - 1, lx + 1, 5, cz + 2, m.accent);
        // Shin / greaves
        fill(lx - 1, 6, cz - 1, lx + 1, 8, cz + 1, m.primary);
        // Knee guard trim
        set(lx, 8, cz + 2, m.trim);
        // Thigh
        fill(lx - 1, 9, cz - 1, lx + 1, 11, cz + 1, m.secondary);
    }

    // 3. Waist, belt & flowing cape down the back
    fill(cx - 3, 12, cz - 1, cx + 3, 13, cz + 1, m.primary);
    fill(cx - 3, 13, cz + 2, cx + 3, 13, cz + 2, m.trim);
    set(cx, 13, cz + 2, m.glow); // belt buckle emblem
    for (let y = 5; y <= 20; y++) {
        const spread = Math.min(4, 2 + Math.floor((20 - y) / 5));
        const swayZ = y < 12 ? cz - 3 : cz - 2;
        fill(cx - spread, y, swayZ, cx + spread, y, swayZ, y % 4 === 0 ? m.trim : m.secondary);
    }

    // 4. Broad sculpted armored chestplate + chest core + pauldrons
    fill(cx - 4, 14, cz - 1, cx + 4, 20, cz + 2, m.primary);
    fill(cx - 3, 15, cz + 3, cx + 3, 19, cz + 3, m.secondary);
    // Chest V-crest & glowing core
    set(cx, 17, cz + 3, m.glow);
    set(cx - 1, 18, cz + 3, m.trim);
    set(cx + 1, 18, cz + 3, m.trim);
    set(cx, 16, cz + 3, m.trim);
    // Layered shoulder pauldrons
    for (const side of [-1, 1]) {
        const px = cx + side * 5;
        fill(px - 1, 18, cz - 2, px + 1, 21, cz + 2, m.accent);
        set(px, 22, cz, m.trim);
    }

    // 5. Left arm + giant heraldic shield (viewer's right, x < cx)
    fill(cx - 6, 13, cz - 1, cx - 5, 18, cz + 1, m.primary);
    fill(cx - 7, 13, cz + 1, cx - 4, 15, cz + 3, m.secondary);
    // Shield body
    fill(cx - 8, 9, cz + 4, cx - 4, 17, cz + 4, m.secondary);
    for (let y = 9; y <= 17; y++) {
        set(cx - 8, y, cz + 4, m.trim);
        set(cx - 4, y, cz + 4, m.trim);
    }
    fill(cx - 7, 17, cz + 4, cx - 5, 17, cz + 4, m.trim);
    fill(cx - 7, 9, cz + 4, cx - 5, 9, m.trim);
    set(cx - 6, 8, cz + 4, m.trim);
    set(cx - 6, 13, cz + 4, m.glow);
    set(cx - 6, 14, cz + 4, m.trim);
    set(cx - 6, 12, cz + 4, m.trim);
    set(cx - 7, 13, cz + 4, m.trim);
    set(cx - 5, 13, cz + 4, m.trim);

    // 6. Right arm + colossal raised greatsword (x > cx)
    fill(cx + 5, 14, cz - 1, cx + 6, 18, cz + 1, m.primary);
    fill(cx + 5, 14, cz + 2, cx + 7, 16, cz + 3, m.accent);
    // Sword pommel, hilt, crossguard & tapered blade (planted up past crown!)
    const sx = cx + 6, sz = cz + 4;
    set(sx, 11, sz, m.trim);
    fill(sx, 12, sz, sx, 14, sz, 'dark_oak_log');
    fill(sx - 2, 15, sz, sx + 2, 15, sz, m.trim);
    for (let y = 16; y <= 27; y++) {
        set(sx, y, sz, y >= 25 ? m.glow : m.metal);
        if (y <= 23) {
            set(sx - 1, y, sz, m.primary);
            set(sx + 1, y, sz, m.primary);
        }
    }
    set(sx, 28, sz, m.glow);

    // 7. Neck, sculpted knight helm, glowing visor eyes & crested crown
    fill(cx - 1, 21, cz - 1, cx + 1, 21, cz + 1, m.accent);
    fill(cx - 2, 22, cz - 2, cx + 2, 26, cz + 2, m.primary);
    // Visor face plate
    fill(cx - 2, 23, cz + 3, cx + 2, 25, cz + 3, m.secondary);
    set(cx - 1, 24, cz + 3, m.glow); // left eye
    set(cx + 1, 24, cz + 3, m.glow); // right eye
    set(cx, 23, cz + 3, m.trim); // nose guard
    // Crown & tall helm plume
    for (let dx = -2; dx <= 2; dx += 2) {
        set(cx + dx, 27, cz + 2, m.trim);
        set(cx + dx, 27, cz - 2, m.trim);
    }
    op({ op: 'line', x1: cx, y1: 27, z1: cz + 1, x2: cx, y2: 29, z2: cz - 3, block: m.trim });
    op({ op: 'line', x1: cx, y1: 26, z1: cz - 2, x2: cx, y2: 24, z2: cz - 4, block: m.trim });
}

function buildDragon(writer, m, version, op) {
    const { set, fill } = writer;
    const cx = 14;

    // 1. Charred rocky plinth
    op({ op: 'cylinder', cx, cz: 12, y1: 0, y2: 1, radius: 9, block: m.base, hollow: false });
    op({ op: 'cylinder', cx, cz: 12, y1: 2, y2: 2, radius: 7, block: m.secondary, hollow: false });
    for (const [ex, ez] of [[cx - 5, 11], [cx + 5, 14], [cx, 18], [cx - 2, 6]]) {
        set(ex, 2, ez, 'magma_block');
    }

    // 2. Four clawed legs anchored cleanly into plinth y=2
    for (const side of [-1, 1]) {
        const bx = cx + side * 3;
        // Hind legs
        op({ op: 'tube', x1: bx, y1: 2, z1: 8, x2: bx, y2: 7, z2: 10, radius: 1.2, block: m.primary });
        fill(bx - 1, 3, 7, bx + 1, 3, 9, m.trim);
        // Front legs
        op({ op: 'tube', x1: bx, y1: 2, z1: 14, x2: bx, y2: 8, z2: 15, radius: 1.2, block: m.primary });
        fill(bx - 1, 3, 14, bx + 1, 3, 16, m.trim);
    }

    // 3. Sculpted arched body & glowing chest core
    op({ op: 'ellipsoid', cx, cy: 9, cz: 12, rx: 3.4, ry: 2.8, rz: 5.5, block: m.primary, hollow: false });
    op({ op: 'ellipsoid', cx, cy: 8, cz: 13, rx: 2.2, ry: 1.4, rz: 4.0, block: m.trim, hollow: false });
    // Dorsal spine ridge
    for (let z = 7; z <= 16; z += 2) {
        set(cx, 12, z, m.accent);
        set(cx, 13, z, m.trim);
    }

    // 4. Sweeping neck, horned dragon head, glowing eyes & fire plume
    op({ op: 'tube', x1: cx, y1: 10, z1: 16, x2: cx, y2: 16, z2: 20, radius: 1.7, block: m.primary });
    op({ op: 'tube', x1: cx, y1: 16, z1: 20, x2: cx, y2: 18, z2: 22, radius: 1.5, block: m.secondary });
    // Head + snout
    fill(cx - 2, 17, 20, cx + 2, 20, 24, m.primary);
    fill(cx - 1, 18, 25, cx + 1, 19, 27, m.secondary);
    set(cx - 1, 17, 26, 'quartz_block'); // fang
    set(cx + 1, 17, 26, 'quartz_block'); // fang
    set(cx - 2, 19, 23, m.glow); // eye
    set(cx + 2, 19, 23, m.glow); // eye
    // Horns
    op({ op: 'line', x1: cx - 2, y1: 21, z1: 21, x2: cx - 3, y2: 24, z2: 18, block: m.trim });
    op({ op: 'line', x1: cx + 2, y1: 21, z1: 21, x2: cx + 3, y2: 24, z2: 18, block: m.trim });
    // Subtle glowing flame breath
    set(cx, 18, 28, 'magma_block');
    set(cx, 18, 29, 'shroomlight');

    // 5. Symmetrical ribbed bat-like wings spanning wide
    for (const side of [-1, 1]) {
        const sx = cx + side * 3;
        const elbowX = cx + side * 8;
        const tipX = cx + side * 14;
        // Wing main arm bones
        op({ op: 'tube', x1: sx, y1: 11, z1: 13, x2: elbowX, y2: 19, z2: 11, radius: 0.9, block: m.secondary });
        op({ op: 'tube', x1: elbowX, y1: 19, z1: 11, x2: tipX, y2: 23, z2: 7, radius: 0.8, block: m.secondary });
        // Wing membrane ribs
        const ribTargets = [
            [cx + side * 13, 15, 6],
            [cx + side * 10, 12, 8],
            [cx + side * 6, 11, 9],
        ];
        for (const [rx, ry, rz] of ribTargets) {
            op({ op: 'line', x1: elbowX, y1: 19, z1: 11, x2: rx, y2: ry, z2: rz, block: m.accent });
        }
        // Fill translucent membrane between upper bone & body
        for (let t = 0; t <= 10; t++) {
            const u = t / 10;
            const wx = Math.round(sx + (tipX - sx) * u);
            const wyTop = Math.round(11 + 12 * Math.sin(u * Math.PI * 0.55));
            const wyBot = Math.round(9 + 5 * u);
            const wz = Math.round(12 - 5 * u);
            for (let y = wyBot; y <= wyTop; y++) {
                set(wx, y, wz, y === wyTop ? m.secondary : m.glass);
            }
        }
    }

    // 6. Long sweeping spiked tail
    op({ op: 'tube', x1: cx, y1: 8, z1: 7, x2: cx, y2: 5, z2: 1, radius: 1.3, block: m.primary });
    set(cx, 6, 2, m.trim);
    set(cx, 6, 0, m.glow);
}

function buildVolcano(writer, rawPrompt, op) {
    const { set } = writer;
    const cx = 14, cz = 14;
    const radius = 13;
    const height = 19;
    const craterR = 4.2;

    op({
        op: 'volcano_mound',
        cx, cz, y1: 0,
        radius,
        height,
        crater_radius: craterR,
        block: 'basalt',
        rim_block: 'obsidian',
        lava_block: 'lava',
    });

    // Add 4 sculpted magma/lava streams flowing down cardinal slopes
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    for (const [dx, dz] of dirs) {
        let prevY = height;
        for (let r = Math.ceil(craterR); r <= radius - 1; r++) {
            const t = (r - craterR) / Math.max(1, radius - craterR);
            const y = Math.max(1, Math.round((height - 2) * Math.pow(1 - t, 1.35) + (hash2d(r * dx, r * dz) - 0.5) * 1.2));
            const useY = Math.min(prevY, y);
            prevY = useY;
            const px = cx + dx * r;
            const pz = cz + dz * r;
            // Carve rock bed + lava vein
            set(px, useY - 1, pz, 'magma_block');
            set(px, useY, pz, 'lava');
            set(px + (dz !== 0 ? 1 : 0), useY, pz + (dx !== 0 ? 1 : 0), 'blackstone');
            set(px - (dz !== 0 ? 1 : 0), useY, pz - (dx !== 0 ? 1 : 0), 'obsidian');
        }
    }

    // Jagged obsidian spires & subtle smoke plumes around rim
    for (const [sx, sz, h] of [[cx + 5, cz + 1, 3], [cx - 5, cz - 2, 4], [cx + 1, cz - 5, 3]]) {
        for (let dy = 0; dy < h; dy++) {
            set(sx, height - 2 + dy, sz, dy === h - 1 ? 'crying_obsidian' : 'obsidian');
        }
    }
    for (const [fx, fz] of [[cx - 2, cz], [cx + 2, cz + 1], [cx, cz - 2]]) {
        set(fx, height - 3, fz, 'campfire[lit=true]');
    }
}

function buildCastle(writer, m, version, op) {
    const { set, fill } = writer;
    // Outer stone brick curtain wall + battlements (0..22)
    op({ op: 'fill', x1: 0, y1: 0, z1: 0, x2: 22, y2: 0, z2: 22, block: 'cobblestone' });
    op({ op: 'fill', x1: 9, y1: 0, z1: 12, x2: 13, y2: 0, z2: 22, block: 'stone_bricks' });
    op({ op: 'wall_ring', x1: 1, y1: 1, z1: 1, x2: 21, y2: 7, z2: 21, block: m.primary, crenellated: true });
    // Wall walkway inside
    op({ op: 'wall_ring', x1: 2, y1: 6, z1: 2, x2: 20, y2: 6, z2: 20, block: 'spruce_planks' });

    // 4 tall corner turrets with pointed conical roofs & arrow slits
    for (const [tx, tz] of [[2, 2], [20, 2], [2, 20], [20, 20]]) {
        op({ op: 'cylinder', cx: tx, cz: tz, y1: 0, y2: 12, radius: 2, block: m.primary, hollow: true });
        op({ op: 'cylinder', cx: tx, cz: tz, y1: 12, y2: 13, radius: 3, block: m.secondary, hollow: true });
        op({ op: 'cone', cx: tx, cz: tz, y1: 14, radius: 3, height: 5, block: 'deepslate_tile_stairs', hollow: true });
        set(tx, 19, tz, 'lantern');
        set(tx, 9, tz + (tz < 10 ? 2 : -2), 'glass_pane');
    }

    // Recessed gatehouse with arch & iron_bars portcullis (south wall z=21)
    fill(9, 1, 21, 13, 5, 21, 'air');
    op({ op: 'arch', x1: 8, y1: 1, z1: 20, x2: 14, y2: 6, z2: 22, axis: 'x', block: m.secondary });
    fill(9, 4, 21, 13, 5, 21, 'iron_bars');
    set(7, 3, 22, 'lantern');
    set(15, 3, 22, 'lantern');
    set(8, 8, 21, m.trim);
    set(14, 8, 21, m.trim);

    // Tall inner Keep rising in the back courtyard
    op({ op: 'hollow', x1: 6, y1: 1, z1: 4, x2: 16, y2: 14, z2: 12, block: m.primary });
    fill(7, 1, 5, 15, 1, 11, 'spruce_planks');
    fill(7, 7, 5, 15, 7, 11, 'spruce_planks');
    fill(7, 13, 5, 15, 13, 11, 'spruce_planks');
    // Keep front doorway
    set(11, 2, 12, 'spruce_door[facing=north,half=lower]');
    set(11, 3, 12, 'spruce_door[facing=north,half=upper]');
    set(10, 3, 13, 'lantern');
    set(12, 3, 13, 'lantern');
    // Keep stained glass windows
    for (const wx of [8, 11, 14]) {
        fill(wx, 9, 12, wx, 11, 12, m.glass);
        fill(wx, 9, 4, wx, 11, 4, m.glass);
    }
    op({
        op: 'roof_gable',
        x1: 5, y1: 15, z1: 3, x2: 17, z2: 13,
        stairs: 'deepslate_tile_stairs', slab: 'deepslate_tile_slab', wall: m.secondary,
    });
    set(11, 19, 8, 'gold_block');
    set(11, 20, 8, 'lantern');
}

function buildTemple(writer, m, version, op) {
    const { set, fill } = writer;
    // Stepped podium
    fill(0, 0, 0, 18, 0, 22, m.base);
    fill(1, 1, 1, 17, 1, 21, m.primary);
    fill(2, 2, 2, 16, 2, 20, m.secondary);
    // Grand front stair approach
    for (let s = 0; s < 3; s++) {
        fill(6, s, 22 - s, 12, s, 22 - s, m.stairs + '[facing=north]');
    }
    // Outer colonnade pillars
    for (let z = 3; z <= 19; z += 4) {
        fill(3, 3, z, 3, 10, z, m.accent);
        fill(15, 3, z, 15, 10, z, m.accent);
    }
    for (const x of [7, 11]) {
        fill(x, 3, 19, x, 10, 19, m.accent);
        fill(x, 3, 3, x, 10, 3, m.accent);
    }
    // Inner sanctuary walls + rose glass window
    op({ op: 'hollow', x1: 5, y1: 3, z1: 5, x2: 13, y2: 10, z2: 16, block: m.primary });
    fill(8, 3, 16, 10, 6, 16, 'air'); // grand open portal
    fill(8, 5, 5, 10, 8, 5, m.glass);
    // Central glowing altar
    fill(8, 3, 9, 10, 3, 11, m.base);
    set(9, 4, 10, m.trim);
    set(9, 5, 10, m.glow);
    // Entablature & triangular pediment gable roof
    fill(2, 11, 2, 16, 11, 20, m.base);
    op({
        op: 'roof_gable',
        x1: 1, y1: 12, z1: 1, x2: 17, z2: 21,
        stairs: m.stairs, slab: m.slab, wall: m.primary,
    });
    for (const lx of [5, 13]) {
        set(lx, 3, 21, m.wall);
        set(lx, 4, 21, 'lantern');
    }
}

function buildPyramid(writer, m) {
    const { set, fill } = writer;
    const size = 23; // layers 0..10 + gold cap
    for (let layer = 0; layer <= 10; layer++) {
        const min = layer;
        const max = size - 1 - layer;
        const blk = layer >= 9 ? m.trim : (layer % 2 === 0 ? 'sandstone' : 'cut_sandstone');
        fill(min, layer, min, max, layer, max, blk);
    }
    set(11, 11, 11, 'gold_block');
    set(11, 12, 11, 'beacon');
    // Hollow inner burial chamber & tunnel from south entrance
    fill(8, 1, 8, 14, 4, 14, 'air');
    fill(10, 1, 15, 12, 3, 22, 'air');
    fill(9, 1, 22, 13, 4, 22, 'cut_sandstone');
    fill(10, 1, 22, 12, 3, 22, 'air');
    set(9, 2, 23, 'lantern');
    set(13, 2, 23, 'lantern');
    // Treasure chamber
    fill(10, 1, 10, 12, 1, 12, 'gold_block');
    set(11, 2, 11, 'chest[facing=south]');
    set(10, 2, 11, 'emerald_block');
    set(12, 2, 11, 'diamond_block');
    set(8, 2, 8, 'torch');
    set(14, 2, 8, 'torch');
    set(8, 2, 14, 'torch');
    set(14, 2, 14, 'torch');
}

function buildLighthouse(writer, op) {
    const { set, fill } = writer;
    // Rocky island base
    op({ op: 'cylinder', cx: 7, cz: 7, y1: 0, y2: 1, radius: 6, block: 'cobblestone', hollow: false });
    op({ op: 'cylinder', cx: 7, cz: 7, y1: 2, y2: 2, radius: 5, block: 'stone_bricks', hollow: false });
    // Striped red & white tapered tower
    for (let y = 3; y <= 19; y++) {
        const stripe = Math.floor((y - 3) / 3) % 2 === 0 ? 'white_concrete' : 'red_concrete';
        const r = y < 10 ? 3 : 2;
        op({ op: 'cylinder', cx: 7, cz: 7, y1: y, y2: y, radius: r, block: stripe, hollow: true });
    }
    op({ op: 'spiral_stairs', cx: 7, cz: 7, y1: 3, y2: 19, radius: 1, block: 'oak_slab' });
    set(7, 3, 10, 'spruce_door[facing=north,half=lower]');
    set(7, 4, 10, 'spruce_door[facing=north,half=upper]');
    // Observation balcony
    op({ op: 'cylinder', cx: 7, cz: 7, y1: 20, y2: 20, radius: 4, block: 'polished_deepslate', hollow: false });
    op({ op: 'cylinder', cx: 7, cz: 7, y1: 21, y2: 21, radius: 4, block: 'iron_bars', hollow: true });
    // Glass lantern room + sea_lantern core
    op({ op: 'cylinder', cx: 7, cz: 7, y1: 21, y2: 23, radius: 2, block: 'glass', hollow: true });
    fill(6, 21, 6, 8, 23, 8, 'sea_lantern');
    // Dome cap
    op({ op: 'dome', cx: 7, cz: 7, y1: 24, radius: 3, height: 3, block: 'deepslate_tiles', hollow: false });
    set(7, 27, 7, 'lightning_rod');
}

function buildPortal(writer, m, op) {
    const { set, fill } = writer;
    // Stepped blackstone podium
    fill(1, 0, 2, 15, 0, 12, 'blackstone');
    fill(3, 1, 4, 13, 1, 10, 'polished_blackstone_bricks');
    fill(6, 1, 11, 10, 1, 11, 'polished_blackstone_brick_stairs[facing=north]');
    // Oversized obsidian nether portal frame (x=5..11, y=2..9, z=7)
    for (let x = 5; x <= 11; x++) {
        for (let y = 2; y <= 9; y++) {
            const edge = x === 5 || x === 11 || y === 2 || y === 9;
            const corner = (x === 5 || x === 11) && (y === 2 || y === 9);
            if (edge) set(x, y, 7, corner ? 'crying_obsidian' : 'obsidian');
            else set(x, y, 7, 'nether_portal[axis=x]');
        }
    }
    // Flanking sculpted arch & gold trim
    op({ op: 'arch', x1: 3, y1: 2, z1: 6, x2: 13, y2: 11, z2: 8, axis: 'x', block: 'polished_blackstone_bricks' });
    // Re-carve portal view
    for (let x = 6; x <= 10; x++) {
        for (let y = 3; y <= 8; y++) {
            set(x, y, 7, 'nether_portal[axis=x]');
            set(x, y, 6, 'air');
            set(x, y, 8, 'air');
        }
    }
    set(8, 12, 7, 'gold_block');
    // Soul lantern braziers
    for (const bx of [3, 13]) {
        set(bx, 2, 10, 'polished_blackstone_wall');
        set(bx, 3, 10, 'soul_lantern');
    }
}

function buildCobblestoneGenerator(writer) {
    const { set, fill } = writer;
    // Functional industrial stone-brick cobble generator bay (13x7x11)
    fill(0, 0, 0, 12, 0, 10, 'stone_bricks');
    fill(1, 0, 1, 11, 0, 9, 'polished_andesite');
    // Base corner framing & roof canopy so it looks like a proper forge shed
    for (const [cx, cz] of [[0, 0], [12, 0], [0, 10], [12, 10]]) {
        fill(cx, 1, cz, cx, 5, cz, 'deepslate_bricks');
        set(cx, 6, cz, 'lantern');
    }
    fill(0, 5, 0, 12, 5, 10, 'deepslate_tile_slab[type=top]');
    fill(2, 5, 2, 10, 5, 8, 'glass');

    // Classic foolproof Minecraft cobble generator layout at z=4:
    // [water source (3)] -> [flowing water (4)] -> [1-deep water drop pit (5)] | [target cobble (6)] | [lava (7..8)]
    fill(2, 1, 3, 9, 2, 5, 'obsidian');
    set(3, 0, 4, 'polished_andesite');
    set(4, 0, 4, 'polished_andesite');
    set(5, 0, 4, 'air'); // drop pit stops water from turning lava source into obsidian!
    set(6, 0, 4, 'hopper'); // collects dropped cobble straight into chest
    set(7, 0, 4, 'obsidian');
    set(8, 0, 4, 'obsidian');
    set(3, 1, 4, 'water');
    set(4, 1, 4, 'water');
    set(5, 1, 4, 'air');
    set(6, 1, 4, 'cobblestone'); // target mining block!
    set(7, 1, 4, 'lava');
    set(8, 1, 4, 'lava');
    // Clear top directly above flow channel and wrap with glass front/back for visibility
    fill(3, 2, 4, 8, 2, 4, 'air');
    fill(3, 2, 3, 8, 2, 3, 'glass');
    fill(3, 2, 5, 8, 2, 5, 'glass');
    set(6, 2, 5, 'air'); // opening at safe reach height
    // Hopper beneath target cobblestone leading straight into chest at z=5
    set(6, 0, 4, 'hopper[facing=south]');
    set(6, 0, 5, 'chest[facing=south]');
    set(6, 1, 5, 'air');
    set(5, 1, 6, 'crafting_table');
    set(7, 1, 6, 'furnace[facing=south]');
    // Protective slab floor so player stands safely facing z=4
    fill(4, 1, 7, 8, 1, 8, 'smooth_stone_slab[type=bottom]');
    // Industrial lanterns
    set(3, 3, 3, 'lantern');
    set(8, 3, 3, 'lantern');
    set(6, 3, 6, 'lantern');
}

function buildGazebo(writer, m, op) {
    const { set } = writer;
    op({ op: 'cylinder', cx: 6, cz: 6, y1: 0, y2: 0, radius: 5, block: m.base, hollow: false });
    op({ op: 'cylinder', cx: 6, cz: 6, y1: 1, y2: 1, radius: 5, block: 'oak_fence', hollow: true });
    // Clear entry gap facing south
    set(6, 1, 11, 'air');
    set(5, 1, 11, 'air');
    set(7, 1, 11, 'air');
    for (const [px, pz] of [[2, 4], [10, 4], [2, 8], [10, 8], [4, 2], [8, 2], [4, 10], [8, 10]]) {
        for (let y = 1; y <= 5; y++) set(px, y, pz, 'stripped_oak_log[axis=y]');
    }
    op({ op: 'dome', cx: 6, cz: 6, y1: 6, radius: 5, height: 4, block: 'spruce_slab', hollow: true });
    set(6, 10, 6, 'lantern');
    set(6, 5, 6, 'lantern[hanging=true]');
    // Central mini basin
    set(6, 1, 6, 'water_cauldron');
}

function buildDock(writer) {
    const { set, fill } = writer;
    fill(2, 1, 0, 8, 1, 16, 'oak_planks');
    // Log pilings down into water/ground
    for (const px of [2, 8]) {
        for (let pz = 0; pz <= 16; pz += 4) {
            fill(px, -3, pz, px, 3, pz, 'dark_oak_log[axis=y]');
            set(px, 4, pz, 'lantern');
        }
    }
    // Side railings
    for (let pz = 0; pz <= 15; pz++) {
        if (pz % 4 !== 0) {
            set(2, 2, pz, 'oak_fence');
            set(8, 2, pz, 'oak_fence');
        }
    }
    // Cargo crates & barrels
    set(3, 2, 11, 'barrel[facing=up]');
    set(3, 2, 12, 'chest[facing=east]');
    set(7, 2, 6, 'hay_block');
}

function buildWarehouse(writer, m, op) {
    const { set, fill } = writer;
    fill(0, 0, 0, 16, 0, 12, 'stone_bricks');
    fill(1, 0, 1, 15, 0, 11, 'spruce_planks');
    op({ op: 'hollow', x1: 0, y1: 1, z1: 0, x2: 16, y2: 6, z2: 12, block: 'oak_planks' });
    for (const [cx, cz] of [[0, 0], [16, 0], [0, 12], [16, 12]]) {
        fill(cx, 1, cz, cx, 6, cz, 'dark_oak_log[axis=y]');
    }
    // Wide arched entry
    fill(7, 1, 12, 9, 4, 12, 'air');
    set(6, 3, 13, 'lantern');
    set(10, 3, 13, 'lantern');
    // Glass windows
    for (const wz of [3, 6, 9]) {
        fill(0, 2, wz, 0, 4, wz + 1, 'glass_pane');
        fill(16, 2, wz, 16, 4, wz + 1, 'glass_pane');
    }
    // Storage chest racks lining both sides
    for (let z = 2; z <= 10; z += 2) {
        set(1, 1, z, 'chest[facing=east]');
        set(1, 2, z, 'chest[facing=east]');
        set(1, 3, z, 'barrel[facing=east]');
        set(15, 1, z, 'chest[facing=west]');
        set(15, 2, z, 'chest[facing=west]');
        set(15, 3, z, 'barrel[facing=west]');
    }
    set(7, 1, 1, 'crafting_table');
    set(8, 1, 1, 'smithing_table');
    set(9, 1, 1, 'anvil');
    op({
        op: 'roof_gable',
        x1: -1, y1: 7, z1: -1, x2: 17, z2: 13,
        stairs: 'spruce_stairs', slab: 'spruce_slab', wall: 'oak_planks',
    });
    set(8, 6, 4, 'lantern[hanging=true]');
    set(8, 6, 8, 'lantern[hanging=true]');
}

export function applyNamedStructurePreset(writer, applyGeometricOp, blueprint, version) {
    const combined = `${blueprint.structure_type || ''} ${blueprint.style || ''} ${blueprint.title || ''}`;
    const key = detectStructurePresetKey(combined);
    const m = pickStructureMaterials(combined);
    const op = (spec) => applyGeometricOp(writer, spec, version, m.primary);

    switch (key) {
        case 'statue': return buildStatue(writer, m, version, op);
        case 'dragon': return buildDragon(writer, m, version, op);
        case 'volcano': return buildVolcano(writer, combined, op);
        case 'castle': return buildCastle(writer, m, version, op);
        case 'temple': return buildTemple(writer, m, version, op);
        case 'pyramid': return buildPyramid(writer, m);
        case 'lighthouse': return buildLighthouse(writer, op);
        case 'portal': return buildPortal(writer, m, op);
        case 'cobblestone_generator': return buildCobblestoneGenerator(writer);
        case 'gazebo': return buildGazebo(writer, m, op);
        case 'dock': return buildDock(writer);
        case 'warehouse': return buildWarehouse(writer, m, op);
        case 'bridge':
            op({ op: 'fill', x1: 0, y1: 0, z1: 2, x2: 2, y2: 3, z2: 6, block: m.primary });
            op({ op: 'fill', x1: 14, y1: 0, z1: 2, x2: 16, y2: 3, z2: 6, block: m.primary });
            op({ op: 'arch', x1: 2, y1: 0, z1: 2, x2: 14, y2: 4, z2: 6, axis: 'x', block: m.primary });
            op({ op: 'fill', x1: 0, y1: 4, z1: 2, x2: 16, y2: 4, z2: 6, block: 'oak_planks' });
            op({ op: 'fill', x1: 0, y1: 5, z1: 2, x2: 16, y2: 5, z2: 2, block: m.wall });
            op({ op: 'fill', x1: 0, y1: 5, z1: 6, x2: 16, y2: 5, z2: 6, block: m.wall });
            for (const lx of [0, 8, 16]) {
                for (const lz of [2, 6]) op({ op: 'set', x1: lx, y1: 6, z1: lz, block: 'lantern' });
            }
            return;
        case 'fountain':
            op({ op: 'cylinder', cx: 6, y1: 0, y2: 0, cz: 6, radius: 5, block: m.primary, hollow: false });
            op({ op: 'cylinder', cx: 6, y1: 1, y2: 1, cz: 6, radius: 5, block: m.stairs, hollow: true });
            op({ op: 'cylinder', cx: 6, y1: 1, y2: 1, cz: 6, radius: 4, block: 'water', hollow: false });
            op({ op: 'cylinder', cx: 6, y1: 1, y2: 5, cz: 6, radius: 1, block: 'quartz_pillar', hollow: false });
            op({ op: 'set', x1: 6, y1: 6, z1: 6, block: 'water' });
            op({ op: 'set', x1: 6, y1: 7, z1: 6, block: m.glow });
            return;
        case 'windmill':
            op({ op: 'cylinder', cx: 6, y1: 0, y2: 2, cz: 6, radius: 4, block: 'cobblestone', hollow: true });
            op({ op: 'cylinder', cx: 6, y1: 3, y2: 11, cz: 6, radius: 3, block: 'oak_planks', hollow: true });
            op({ op: 'cone', cx: 6, y1: 12, cz: 6, radius: 4, height: 5, block: 'spruce_stairs', hollow: true });
            op({ op: 'spiral_stairs', cx: 6, y1: 1, y2: 10, cz: 6, radius: 2, block: 'oak_slab' });
            op({ op: 'line', x1: 6, y1: 9, z1: 10, x2: 6, y2: 15, z2: 10, block: 'spruce_fence' });
            op({ op: 'line', x1: 6, y1: 9, z1: 10, x2: 6, y2: 3, z2: 10, block: 'spruce_fence' });
            op({ op: 'line', x1: 6, y1: 9, z1: 10, x2: 12, y2: 9, z2: 10, block: 'spruce_fence' });
            op({ op: 'line', x1: 6, y1: 9, z1: 10, x2: 0, y2: 9, z2: 10, block: 'spruce_fence' });
            op({ op: 'fill', x1: 7, y1: 10, z1: 10, x2: 7, y2: 14, z2: 10, block: 'white_wool' });
            op({ op: 'fill', x1: 5, y1: 4, z1: 10, x2: 5, y2: 8, z2: 10, block: 'white_wool' });
            op({ op: 'fill', x1: 7, y1: 8, z1: 10, x2: 11, y2: 8, z2: 10, block: 'white_wool' });
            op({ op: 'fill', x1: 1, y1: 10, z1: 10, x2: 5, y2: 10, z2: 10, block: 'white_wool' });
            op({ op: 'set', x1: 6, y1: 1, z1: 2, block: 'spruce_door[facing=south,half=lower]' });
            op({ op: 'set', x1: 6, y1: 2, z1: 2, block: 'spruce_door[facing=south,half=upper]' });
            return;
        case 'watchtower':
            op({ op: 'cylinder', cx: 5, y1: 0, y2: 1, cz: 5, radius: 4, block: m.primary, hollow: false });
            op({ op: 'cylinder', cx: 5, y1: 2, y2: 12, cz: 5, radius: 4, block: m.primary, hollow: true });
            op({ op: 'cylinder', cx: 5, y1: 12, y2: 13, cz: 5, radius: 5, block: m.secondary, hollow: true });
            op({ op: 'cone', cx: 5, y1: 14, cz: 5, radius: 5, height: 6, block: 'deepslate_tile_stairs', hollow: true });
            op({ op: 'spiral_stairs', cx: 5, y1: 2, y2: 12, cz: 5, radius: 2, block: 'oak_slab' });
            op({ op: 'set', x1: 5, y1: 2, z1: 9, block: 'spruce_door[facing=north,half=lower]' });
            op({ op: 'set', x1: 5, y1: 3, z1: 9, block: 'spruce_door[facing=north,half=upper]' });
            op({ op: 'set', x1: 5, y1: 20, z1: 5, block: 'lantern' });
            return;
        default:
            // Sculpted grand obelisk monument with stepped plinth & floating crystal orb (NOT a watchtower)
            op({ op: 'fill', x1: 2, y1: 0, z1: 2, x2: 10, y2: 0, z2: 10, block: m.base });
            op({ op: 'fill', x1: 3, y1: 1, z1: 3, x2: 9, y2: 1, z2: 9, block: m.secondary });
            op({ op: 'tapered_cylinder', cx: 6, cz: 6, y1: 2, y2: 13, r_bottom: 2.2, r_top: 0.9, block: m.primary, hollow: false });
            op({ op: 'ellipsoid', cx: 6, cy: 15, cz: 6, rx: 1.5, ry: 1.5, rz: 1.5, block: m.glow, hollow: false });
            for (const [lx, lz] of [[3, 3], [9, 3], [3, 9], [9, 9]]) {
                op({ op: 'set', x1: lx, y1: 2, z1: lz, block: m.wall });
                op({ op: 'set', x1: lx, y1: 3, z1: lz, block: 'lantern' });
            }
            return;
    }
}
