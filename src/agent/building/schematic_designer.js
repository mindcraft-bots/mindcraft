import fs from 'node:fs/promises';
import path from 'node:path';
import { Gemini } from '../../models/gemini.js';
import { compileBlueprintToSchematic } from './schematic_compiler.js';
import { detectStructurePresetKey } from './structure_presets.js';

const ARCHITECT_SYSTEM_PROMPT = `You are a master Minecraft sculptor, architect, and redstone/farm engineer. Design genuinely detailed, recognizable, proportional Minecraft builds—NEVER plain cubes, raw plank boxes, or generic watchtowers!

Step 1 — Classify category:
- "house": homes, cottages, villas, cabins, mansions, starter bases, huts, treehouses.
- "farm": crop farms, greenhouses, sugarcane/bamboo/melon/pumpkin/cactus/tree farms, animal barns/pens/stables, mob XP grinders.
- "structure": statues, titans, knights, dragons, volcanoes, castles, keeps, temples, cathedrals, shrines, pyramids, lighthouses, nether portals, cobblestone generators, bridges, fountains, windmills, gazebos, docks, warehouses, trading halls, watchtowers (ONLY if a tower was actually requested!).

Step 2 — Category rules:
1. If category === "house":
   - Choose footprint ("L_shape", "T_shape", "stepped_modern", or "rectangle") and roof_type ("gable", "hip", "modern_flat", "pagoda", or "a_frame").
   - Set rich harmonizing palette blocks, width 9..17, depth 9..15, stories 1 or 2, story_height 4 or 5, has_porch, has_chimney, has_balcony, has_garden.

2. If category === "farm":
   - Choose farm_type: "crop_farm", "greenhouse", "sugarcane_farm", "bamboo_farm", "melon_pumpkin_farm", "animal_barn", "cactus_farm", "tree_farm", or "mob_farm".
   - (For a cobblestone/stone generator farm, use category "structure" with structure_type "cobblestone_generator"!)

3. If category === "structure":
   - ALWAYS set "structure_type" to the closest exact match: "statue", "dragon", "volcano", "castle", "temple", "pyramid", "lighthouse", "portal", "cobblestone_generator", "gazebo", "dock", "warehouse", "bridge", "fountain", "windmill", "watchtower", or "monument".
   - For iconic subjects (statue, dragon, volcano, castle, temple, pyramid, lighthouse, portal, cobblestone_generator), you may set "prefer_preset": true with a creative "title", "style", and "palette"—OR supply 15..50 COMPLETE "ops" where EVERY op specifies integer y1 AND block (and y2/height/cx/cz/radius/rx/ry/rz)!
   - NEVER omit y1 or y2 on cylinder/cone/dome/tapered_cylinder/spiral_stairs! Keep all parts continuously connected from y=0 upward (no floating gaps!).
   - Available expressive 3D ops (use mirror_x: true with mirror_axis_x: 12 for left/right symmetry!):
     * {"op":"fill","x1":6,"y1":0,"z1":6,"x2":18,"y2":1,"z2":18,"block":"polished_andesite"}
     * {"op":"hollow","x1":6,"y1":1,"z1":4,"x2":16,"y2":12,"z2":12,"block":"stone_bricks"}
     * {"op":"wall_ring","x1":1,"y1":1,"z1":1,"x2":21,"y2":7,"z2":21,"block":"stone_bricks","crenellated":true}
     * {"op":"cylinder","cx":12,"cz":12,"y1":0,"y2":14,"radius":4,"block":"stone_bricks","hollow":true}
     * {"op":"tapered_cylinder","cx":12,"cz":12,"y1":2,"y2":18,"r_bottom":5,"r_top":2,"block":"smooth_sandstone","hollow":false}
     * {"op":"ellipsoid","cx":12,"cy":10,"cz":12,"y1":7,"rx":3,"ry":3,"rz":5,"block":"obsidian","hollow":false}
     * {"op":"tube","x1":8,"y1":14,"z1":10,"x2":4,"y2":22,"z2":8,"radius":1,"block":"obsidian","mirror_x":true,"mirror_axis_x":12}
     * {"op":"volcano_mound","cx":14,"cz":14,"y1":0,"radius":13,"height":19,"crater_radius":4,"block":"basalt","rim_block":"obsidian","lava_block":"lava"}
     * {"op":"cone","cx":12,"cz":12,"y1":15,"radius":5,"height":6,"block":"deepslate_tile_stairs","hollow":true}
     * {"op":"dome","cx":12,"cz":12,"y1":12,"radius":4,"height":4,"block":"glass","hollow":true}
     * {"op":"arch","x1":2,"y1":0,"z1":2,"x2":14,"y2":6,"z2":6,"axis":"x","block":"stone_bricks"}
     * {"op":"spiral_stairs","cx":12,"cz":12,"y1":1,"y2":13,"radius":2,"block":"oak_slab"}
     * {"op":"line","x1":12,"y1":10,"z1":12,"x2":12,"y2":22,"z2":12,"block":"gold_block"}
     * {"op":"set","x1":12,"y1":20,"z1":12,"block":"sea_lantern"}

Return ONLY valid JSON matching the schema—no markdown fences or commentary.`;

const GEOM_OP_SCHEMA = {
    type: 'object',
    properties: {
        op: {
            type: 'string',
            enum: [
                'fill', 'hollow', 'wall_ring', 'cylinder', 'tapered_cylinder',
                'ellipsoid', 'sphere', 'tube', 'volcano_mound', 'cone', 'dome',
                'arch', 'roof_gable', 'spiral_stairs', 'stairs_run', 'line', 'pillar', 'set',
            ],
        },
        x1: { type: 'integer' },
        y1: { type: 'integer' },
        z1: { type: 'integer' },
        x2: { type: 'integer' },
        y2: { type: 'integer' },
        z2: { type: 'integer' },
        cx: { type: 'integer' },
        cy: { type: 'integer' },
        cz: { type: 'integer' },
        rx: { type: 'number' },
        ry: { type: 'number' },
        rz: { type: 'number' },
        r_bottom: { type: 'number' },
        r_top: { type: 'number' },
        radius: { type: 'number' },
        crater_radius: { type: 'number' },
        height: { type: 'integer' },
        hollow: { type: 'boolean' },
        crenellated: { type: 'boolean' },
        mirror_x: { type: 'boolean' },
        mirror_axis_x: { type: 'integer' },
        axis: { type: 'string', enum: ['x', 'z'] },
        dx: { type: 'integer' },
        dy: { type: 'integer' },
        dz: { type: 'integer' },
        count: { type: 'integer' },
        block: { type: 'string' },
        rim_block: { type: 'string' },
        lava_block: { type: 'string' },
        stairs: { type: 'string' },
        slab: { type: 'string' },
        wall: { type: 'string' },
    },
    required: ['op', 'y1', 'block'],
};

const BLUEPRINT_SCHEMA = {
    type: 'object',
    properties: {
        category: { type: 'string', enum: ['house', 'farm', 'structure'] },
        title: { type: 'string' },
        style: { type: 'string' },
        // House fields
        footprint: { type: 'string', enum: ['rectangle', 'L_shape', 'T_shape', 'stepped_modern'] },
        roof_type: { type: 'string', enum: ['gable', 'hip', 'modern_flat', 'pagoda', 'a_frame'] },
        width: { type: 'integer' },
        depth: { type: 'integer' },
        stories: { type: 'integer' },
        story_height: { type: 'integer' },
        foundation_height: { type: 'integer' },
        entrance_side: { type: 'string', enum: ['south', 'north', 'east', 'west'] },
        has_porch: { type: 'boolean' },
        has_chimney: { type: 'boolean' },
        has_balcony: { type: 'boolean' },
        has_garden: { type: 'boolean' },
        // Farm fields
        farm_type: {
            type: 'string',
            enum: ['crop_farm', 'greenhouse', 'sugarcane_farm', 'bamboo_farm', 'melon_pumpkin_farm', 'animal_barn', 'cactus_farm', 'tree_farm', 'mob_farm'],
        },
        crop: { type: 'string' },
        // Structure fields
        structure_type: {
            type: 'string',
            enum: [
                'statue', 'dragon', 'volcano', 'castle', 'temple', 'pyramid',
                'lighthouse', 'portal', 'cobblestone_generator', 'gazebo', 'dock',
                'warehouse', 'bridge', 'fountain', 'windmill', 'watchtower', 'monument', 'custom',
            ],
        },
        prefer_preset: { type: 'boolean' },
        ops: { type: 'array', items: GEOM_OP_SCHEMA },
        palette: {
            type: 'object',
            properties: {
                foundation: { type: 'string' },
                frame: { type: 'string' },
                wall: { type: 'string' },
                wall_accent: { type: 'string' },
                floor: { type: 'string' },
                floor_upper: { type: 'string' },
                roof_stairs: { type: 'string' },
                roof_slab: { type: 'string' },
                roof_block: { type: 'string' },
                window: { type: 'string' },
                shutter: { type: 'string' },
                door: { type: 'string' },
                fence: { type: 'string' },
                light: { type: 'string' },
                chimney: { type: 'string' },
                carpet: { type: 'string' },
                bed: { type: 'string' },
            },
        },
        custom_ops: { type: 'array', items: GEOM_OP_SCHEMA },
    },
    required: ['category', 'title', 'style'],
};

function parseJsonLoose(raw) {
    let text = String(raw || '').trim();
    if (text.startsWith('```')) {
        text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    }
    return JSON.parse(text);
}

function heuristicBlueprintFromPrompt(prompt, context = {}) {
    const p = String(prompt || '').toLowerCase();

    // 1. Detect Cobblestone/Stone Generator first (it's a working structure, not a crop farm)
    if (/cobble(?:stone)?\s*(?:gen|generator|farm|works|factory|forge)|stone\s*(?:gen|generator|forge|processing|factory)/.test(p)) {
        return {
            category: 'structure',
            title: prompt ? String(prompt).slice(0, 60) : 'Cobblestone Generator',
            style: 'cobblestone_generator',
            structure_type: 'cobblestone_generator',
            prefer_preset: true,
            entrance_side: context.preferredEntrance || 'south',
        };
    }

    // 2. Detect Farm requests
    if (/\bfarm\b|greenhouse|crop|wheat|carrot|potato|beetroot|sugarcane|sugar cane|cane|bamboo|melon|pumpkin|cactus|barn|pasture|\bpen\b|coop|stable|orchard|mob grinder|mob tower|spawner|grinder|\bxp\b|iron farm|gold farm|creeper farm|slime farm|wool farm|kelp farm|berry farm/.test(p)) {
        let farm_type = 'crop_farm';
        let crop = 'mixed';
        if (/greenhouse|glass/.test(p)) farm_type = 'greenhouse';
        else if (/sugarcane|sugar cane|\bcane\b/.test(p)) farm_type = 'sugarcane_farm';
        else if (/bamboo/.test(p)) farm_type = 'bamboo_farm';
        else if (/melon|pumpkin/.test(p)) farm_type = 'melon_pumpkin_farm';
        else if (/barn|animal|cow|sheep|pig|chicken|horse|pasture|stable|coop|\bpen\b|wool/.test(p)) farm_type = 'animal_barn';
        else if (/cactus/.test(p)) farm_type = 'cactus_farm';
        else if (/tree|orchard|wood|sapling/.test(p)) farm_type = 'tree_farm';
        else if (/mob|xp|grinder|spawner|creeper|iron farm|gold farm|slime/.test(p)) farm_type = 'mob_farm';

        if (/wheat/.test(p)) crop = 'wheat';
        else if (/carrot/.test(p)) crop = 'carrots';
        else if (/potato/.test(p)) crop = 'potatoes';
        else if (/beet/.test(p)) crop = 'beetroots';

        return {
            category: 'farm',
            title: prompt ? String(prompt).slice(0, 60) : 'Irrigated Farm',
            style: farm_type,
            farm_type,
            crop,
            entrance_side: context.preferredEntrance || 'south',
        };
    }

    // 3. Detect Structure requests (never hijack non-towers into watchtower!)
    if (/statue|titan|colossus|knight|guardian|golem|warrior|hero|sculpture|angel|dragon|wyvern|phoenix|volcan|caldera|eruption|lava\s*(?:peak|mountain|spire)|tower|spire|castle|keep|fort|citadel|wall|gate|bridge|windmill|\bmill\b|fountain|temple|shrine|chapel|cathedral|church|parthenon|obelisk|lighthouse|pyramid|ziggurat|sphinx|portal|dock|pier|harbor|warehouse|storage room|trading hall|gazebo|pavilion|monument|arch|archway|arena|\bwell\b/.test(p)) {
        const structure_type = detectStructurePresetKey(p);
        return {
            category: 'structure',
            title: prompt ? String(prompt).slice(0, 60) : structure_type.replace(/_/g, ' '),
            style: prompt ? String(prompt).slice(0, 40) : structure_type,
            structure_type,
            prefer_preset: true,
            entrance_side: context.preferredEntrance || 'south',
        };
    }

    // 3. House requests (incl. starter base, hut, shack, bunker)
    const stories = /2[- ]?stor|two[- ]?stor|mansion|manor|villa|large|big|palace/.test(p) ? 2 : 1;
    let style = 'cottage';
    let footprint = 'L_shape';
    let roof_type = 'gable';
    if (/modern|villa|quartz|concrete|glass|luxury|minimal/.test(p)) {
        style = 'modern';
        footprint = stories === 2 ? 'stepped_modern' : 'L_shape';
        roof_type = 'modern_flat';
    } else if (/japan|pagoda|zen|tea|asian|cherry|bamboo/.test(p)) {
        style = 'japanese';
        footprint = 'T_shape';
        roof_type = 'pagoda';
    } else if (/medieval|manor|tudor|stone|tavern/.test(p)) {
        style = 'medieval';
        footprint = 'L_shape';
        roof_type = 'gable';
    } else if (/nordic|viking|cabin|a[- ]?frame|alpine/.test(p)) {
        style = 'nordic';
        footprint = 'rectangle';
        roof_type = 'a_frame';
    } else if (/desert|sand|adobe|mesa/.test(p)) {
        style = 'desert';
        footprint = 'L_shape';
        roof_type = 'modern_flat';
    }
    return {
        category: 'house',
        title: prompt ? String(prompt).slice(0, 60) : 'Custom Architectural House',
        style,
        footprint,
        roof_type,
        width: stories === 2 ? 15 : 13,
        depth: stories === 2 ? 13 : 11,
        stories,
        story_height: 4,
        foundation_height: 1,
        entrance_side: context.preferredEntrance || 'south',
        has_porch: true,
        has_chimney: roof_type !== 'modern_flat',
        has_balcony: stories === 2,
        has_garden: true,
    };
}

function slugify(name) {
    return String(name || 'build')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 40) || 'build';
}

export async function designHouseSchematic(prompt, context = {}) {
    const version = context.version || '1.21.11';
    const agentName = context.agentName || 'gemini';
    const model = context.model ?? new Gemini('gemini-3-flash-preview', null, { thinkingConfig: { thinkingLevel: 'HIGH' } });

    const userMsg = [
        `Build Request: ${prompt || 'Build a detailed cozy house'}`,
        context.biome ? `Biome: ${context.biome}` : null,
        context.preferredEntrance ? `Preferred Entrance Facing (toward player): ${context.preferredEntrance}` : null,
        context.gamemode ? `Gamemode: ${context.gamemode}` : null,
        `Target Minecraft Version: ${version}`,
        'Classify as house, farm, or structure and design a rich, non-slop architectural blueprint JSON now.',
    ].filter(Boolean).join('\n');

    let blueprint;
    let usedFallback = false;
    try {
        const raw = typeof model.sendJsonRequest === 'function'
            ? await model.sendJsonRequest([{ role: 'user', content: userMsg }], ARCHITECT_SYSTEM_PROMPT, BLUEPRINT_SCHEMA)
            : await model.sendRequest([{ role: 'user', content: userMsg }], ARCHITECT_SYSTEM_PROMPT);
        blueprint = parseJsonLoose(raw);
    } catch (err) {
        console.warn('Architectural design failed, using heuristic blueprint fallback:', err?.message || err);
        blueprint = heuristicBlueprintFromPrompt(prompt, context);
        usedFallback = true;
    }

    if (context.preferredEntrance && !blueprint.entrance_side) {
        blueprint.entrance_side = context.preferredEntrance;
    } else if (context.forceEntrance) {
        blueprint.entrance_side = context.forceEntrance;
    }

    // Preserve explicit subject type from the player's prompt so fallback presets always match what was asked
    const promptPreset = detectStructurePresetKey(prompt);
    if (blueprint.category === 'structure' && promptPreset !== 'monument') {
        if (!blueprint.structure_type || blueprint.structure_type === 'custom' || blueprint.structure_type === 'monument') {
            blueprint.structure_type = promptPreset;
        }
        // Keep the user's subject wording in title if the model invented an abstract title (e.g. "Mount Cinder Core")
        if (blueprint.structure_type === 'watchtower' && promptPreset !== 'watchtower') {
            blueprint.structure_type = promptPreset;
        }
    }

    const schematic = compileBlueprintToSchematic(blueprint, { version });

    const schematicsDir = path.resolve(`./bots/${agentName}/schematics`);
    await fs.mkdir(schematicsDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `${stamp}_${slugify(schematic.meta.title)}.json`;
    const filePath = path.join(schematicsDir, filename);

    await fs.writeFile(filePath, JSON.stringify({ blueprint, schematic }, null, 2), 'utf8');

    return {
        blueprint,
        schematic,
        filePath,
        usedFallback,
    };
}

export async function loadSchematicFromFile(filePath, version = '1.21.11', agentName = null) {
    let resolved = path.resolve(filePath);
    let buf;
    try {
        buf = await fs.readFile(resolved);
    } catch (err) {
        if (err?.code === 'ENOENT' && agentName && typeof agentName === 'string' && !/[\\/\0]/.test(agentName) && agentName !== '.' && agentName !== '..') {
            const safeBase = path.basename(filePath);
            resolved = path.resolve(`./bots/${agentName}/schematics`, safeBase);
            buf = await fs.readFile(resolved);
        } else {
            throw err;
        }
    }
    const { parseAnySchematic } = await import('./schematic_parser.js');
    return await parseAnySchematic(buf, path.basename(resolved), version);
}
