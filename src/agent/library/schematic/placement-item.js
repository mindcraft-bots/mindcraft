const EXPLICIT_PLACEMENT_ITEMS = new Map([
    ['cocoa', 'cocoa_beans'],
    ['redstone_wire', 'redstone'],
    ['tripwire', 'string'],
    ['wheat', 'wheat_seeds'],
    ['carrots', 'carrot'],
    ['potatoes', 'potato'],
    ['beetroots', 'beetroot_seeds'],
    ['melon_stem', 'melon_seeds'],
    ['attached_melon_stem', 'melon_seeds'],
    ['pumpkin_stem', 'pumpkin_seeds'],
    ['attached_pumpkin_stem', 'pumpkin_seeds'],
    ['torchflower_crop', 'torchflower_seeds'],
    ['pitcher_crop', 'pitcher_pod'],
    ['sweet_berry_bush', 'sweet_berries'],
    ['cave_vines', 'glow_berries'],
    ['cave_vines_plant', 'glow_berries'],
    ['bamboo_sapling', 'bamboo'],
    ['big_dripleaf_stem', 'big_dripleaf'],
]);

function mappedPlacementItemName(blockName) {
    const explicit = EXPLICIT_PLACEMENT_ITEMS.get(blockName);
    if (explicit) return explicit;
    if (blockName.startsWith('potted_')) return 'flower_pot';

    const wallForms = [
        [/^wall_(torch|sign|hanging_sign|banner|head|skull|fan)$/, '$1'],
        [/_wall_(torch|sign|hanging_sign|banner|head|skull|fan)$/, '_$1'],
    ];
    for (const [pattern, replacement] of wallForms) {
        if (pattern.test(blockName)) return blockName.replace(pattern, replacement);
    }
    return null;
}

/** Resolve a schematic block to an item that the active server registry can equip. */
export function resolveSchematicPlacementItemName(blockName, registry) {
    if (typeof blockName !== 'string' || !blockName) return null;
    const itemsByName = registry?.itemsByName;
    if (!itemsByName || Object.keys(itemsByName).length === 0) return blockName;
    if (itemsByName[blockName]) return blockName;
    const mappedName = mappedPlacementItemName(blockName);
    return mappedName && itemsByName[mappedName] ? mappedName : null;
}
