// Lightweight Minecraft wording normalization & intent hints.
// Keeps player chat readable while grounding casual slang, typos, and build
// requests into canonical Minecraft item IDs and Mindcraft commands.

const ITEM_ALIASES = {
    cobble: 'cobblestone',
    cobble_deepslate: 'cobbled_deepslate',
    cobbled_slate: 'cobbled_deepslate',
    obby: 'obsidian',
    obsi: 'obsidian',
    lapis: 'lapis_lazuli',
    redst: 'redstone',
    glow: 'glowstone',
    sugarcane: 'sugar_cane',
    enderpearl: 'ender_pearl',
    e_pearl: 'ender_pearl',
    gapple: 'golden_apple',
    egap: 'enchanted_golden_apple',
    god_apple: 'enchanted_golden_apple',
    notch_apple: 'enchanted_golden_apple',
    steak: 'cooked_beef',
    cooked_steak: 'cooked_beef',
    pork: 'cooked_porkchop',
    porkchop: 'cooked_porkchop',
    crafting_bench: 'crafting_table',
    craft_table: 'crafting_table',
    workbench: 'crafting_table',
    work_bench: 'crafting_table',
    c_table: 'crafting_table',
    flint_steel: 'flint_and_steel',
    f_and_s: 'flint_and_steel',
    wbucket: 'water_bucket',
    water_buck: 'water_bucket',
    lbucket: 'lava_bucket',
    lava_buck: 'lava_bucket',
    wood_pick: 'wooden_pickaxe',
    wood_pickaxe: 'wooden_pickaxe',
    wooden_pick: 'wooden_pickaxe',
    wooden_pickax: 'wooden_pickaxe',
    stone_pick: 'stone_pickaxe',
    stone_pickax: 'stone_pickaxe',
    iron_pick: 'iron_pickaxe',
    iron_pickax: 'iron_pickaxe',
    gold_pick: 'golden_pickaxe',
    golden_pick: 'golden_pickaxe',
    golden_pickax: 'golden_pickaxe',
    dia_pick: 'diamond_pickaxe',
    diamond_pick: 'diamond_pickaxe',
    diamond_pickax: 'diamond_pickaxe',
    neth_pick: 'netherite_pickaxe',
    netherite_pick: 'netherite_pickaxe',
    netherite_pickax: 'netherite_pickaxe',
    wood_sword: 'wooden_sword',
    wood_swd: 'wooden_sword',
    iron_swd: 'iron_sword',
    dia_sword: 'diamond_sword',
    diamond_swd: 'diamond_sword',
    xp_bottle: 'experience_bottle',
    totem: 'totem_of_undying',
    ely: 'elytra',
    bookshelfs: 'bookshelf',
    bookshelves: 'bookshelf',
    torches: 'torch',
    furnaces: 'furnace',
    chests: 'chest',
};

const SLANG_TERM_HINTS = [
    [/\bcobble\b/i, 'cobble=cobblestone'],
    [/\b(?:obby|obsi)\b/i, 'obby=obsidian'],
    [/\bdias?\b/i, 'dia=diamond'],
    [/\b(?:emmy|emms)\b/i, 'emmy=emerald'],
    [/\bneth\b/i, 'neth=netherite'],
    [/\blapis\b/i, 'lapis=lapis_lazuli'],
    [/\bredst\b/i, 'redst=redstone'],
    [/\bglow\b/i, 'glow=glowstone'],
    [/\bsugarcane\b/i, 'sugarcane=sugar_cane'],
    [/\b(?:enderpearl|e[- ]?pearl)\b/i, 'enderpearl=ender_pearl'],
    [/\bgapple\b/i, 'gapple=golden_apple'],
    [/\b(?:egap|god apple|notch apple)\b/i, 'egap=enchanted_golden_apple'],
    [/\bsteak\b/i, 'steak=cooked_beef'],
    [/\b(?:crafting bench|craft bench|craft table|workbench|work bench)\b/i, 'bench=crafting_table'],
    [/\b(?:pickax|pick)\b/i, 'pick=pickaxe'],
    [/\bshov\b/i, 'shov=shovel'],
    [/\bf\s*&\s*s\b/i, 'f&s=flint_and_steel'],
    [/\btotem\b/i, 'totem=totem_of_undying'],
    [/\bmats\b/i, 'mats=materials'],
    [/\bpots\b/i, 'pots=potions'],
    [/\bxp\b/i, 'xp=experience'],
];

const ACTION_INTENT_HINTS = [
    [/\b(?:c'?mere|come here|over here|come to me|tpa?|to me)\b/i, 'goTo player'],
    [/\b(?:follow|tag along|walk with me|come with me)\b/i, 'follow'],
    [/\b(?:stay put|wait here|hold up|hold on|freeze|park here|wait there)\b/i, 'stay'],
    [/\b(?:stop|halt|cancel|abort|quit|nevermind|nvm)\b/i, 'stop'],
    [/\b(?:shush|hush|be quiet|quiet|mute|stfu)\b/i, 'stfu'],
    [/\b(?:gimme|give me|drop me|toss me|hand over|pass me)\b/i, 'givePlayer'],
    [/\b(?:stash|put away|store|deposit|dump)\b/i, 'putInChest'],
    [/\b(?:grab|pull|take|withdraw)\b.*\b(?:chest|barrel|storage)\b/i, 'takeFromChest'],
    [/\b(?:check|peek|open|what'?s in|whats in|look in)\b.*\b(?:chest|barrel)\b/i, 'viewChest'],
    [/\b(?:sleep|go to bed|nap|skip (?:the )?night|set spawn)\b/i, 'goToBed'],
    [/\b(?:smelt|cook|bake|roast|melt)\b/i, 'smeltItem'],
    [/\b(?:clobber|slay|kill|fight|smite|take out|clear mobs|murk)\b/i, 'attack'],
    [/\b(?:gear up|put on|wear|equip|wield)\b/i, 'equip'],
    [/\b(?:eat|nom|drink|consume|heal up)\b/i, 'consume'],
    [/\b(?:chop|cut down|lumber|get wood|grab wood)\b/i, 'collectBlocks (*_log)'],
    [/\b(?:mine|quarry|strip mine)\b/i, 'collectBlocks'],
    [/\bdig\s+(?:straight\s+)?down\b/i, 'digDown'],
    [/\b(?:coords?|cords?|where (?:u|you) at|where are you|ur pos|your pos|stats|hp|hunger)\b/i, 'stats'],
    [/\b(?:inv|bag|backpack|what (?:do )?(?:u|you) (?:have|got)|ur items|your items|ur stuff)\b/i, 'inventory'],
    [/\b(?:what can (?:u|you) (?:craft|make)|recipes?|craftable)\b/i, 'craftable'],
    [/\b(?:nearby mobs|what'?s around|scan mobs|any mobs|entities)\b/i, 'entities'],
];

const SCHEMATIC_FILE_RE = /([\w./\\-]+\.(?:schem|litematic|schematic|mcfunction|json))\b/i;
const UPLOADED_SCHEMATIC_RE = /\b(?:uploaded|saved|pasted)\s+(?:schematic|blueprint|file|build)\b/i;
const BUILD_VERB_RE = /\b(?:build|make|construct|create|put up|erect|place|spawn|do|design)\b/i;
const BUILD_NOUN_RE = /\b(?:house|home|base|starter|hut|shack|cabin|cottage|mansion|villa|manor|bunker|treehouse|farm|crop|wheat|carrot|potato|beet|beetroot|sugarcane|sugar\s*cane|cane|bamboo|melon|pumpkin|cactus|greenhouse|barn|stable|coop|pen|pasture|orchard|grinder|spawner|xp farm|iron farm|mob farm|tower|watchtower|wizard|lighthouse|castle|keep|fort|citadel|wall|gate|bridge|windmill|mill|fountain|well|temple|shrine|chapel|cathedral|pyramid|statue|obelisk|portal|warehouse|storage room|trading hall|dock|pier|harbor|gazebo|pavilion|arena|arch|archway|schematic)\b/i;

/**
 * Resolves unambiguous Minecraft item/block shorthand (and strips "minecraft:").
 * Preserves unknown names so validation still catches real typos.
 */
export function resolveMinecraftItemAlias(raw) {
    if (typeof raw !== 'string') return raw;
    let name = raw.trim().toLowerCase().replace(/^minecraft:/, '');
    if (ITEM_ALIASES[name]) return ITEM_ALIASES[name];
    if (name.endsWith('plank') || name.endsWith('seed')) return name + 's';
    return name;
}

/**
 * Builds a concise Minecraft terminology & command-intent hint for a player's chat message.
 * Returns "" when no Minecraft slang or special intent applies.
 */
export function buildMinecraftHint(message) {
    if (typeof message !== 'string') return '';
    const trimmed = message.trim();
    if (!trimmed || trimmed.startsWith('!') || trimmed.includes('[MC hints:')) return '';

    const hints = [];
    const seen = new Set();
    const push = (label) => {
        if (!seen.has(label)) {
            seen.add(label);
            hints.push(label);
        }
    };

    const fileMatch = trimmed.match(SCHEMATIC_FILE_RE);
    if (fileMatch) {
        push(`use buildSchematic schematic_file="${fileMatch[1]}"`);
    } else if (UPLOADED_SCHEMATIC_RE.test(trimmed)) {
        push('use buildSchematic (pass schematic_file if named)');
    } else if (BUILD_VERB_RE.test(trimmed) && BUILD_NOUN_RE.test(trimmed)) {
        push('use buildSchematic');
    }

    for (const [re, label] of ACTION_INTENT_HINTS) {
        if (re.test(trimmed)) {
            push(`cmd:${label}`);
            if (hints.length >= 4) break;
        }
    }

    for (const [re, label] of SLANG_TERM_HINTS) {
        if (re.test(trimmed)) {
            push(label);
            if (hints.length >= 6) break;
        }
    }

    const joined = hints.join(', ');
    return joined.length > 240 ? joined.slice(0, 237) + '...' : joined;
}

/**
 * Keeps the player's exact message intact while appending compact Minecraft grounding hints.
 */
export function applyMinecraftHint(message) {
    const hint = buildMinecraftHint(message);
    return hint ? `${message} [MC hints: ${hint}]` : message;
}
