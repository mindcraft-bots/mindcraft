import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const guideUrl = new URL('../../schematics/USER_GUIDE.md', import.meta.url);

test('user guide has a concise exact-token usage grammar reference', async () => {
    const guide = await readFile(guideUrl, 'utf8');
    const heading = '## CLI-style Usage & Keyword Grammar Reference';
    const start = guide.indexOf(`${heading}\n`);
    const nextHeading = guide.indexOf('\n## ', start + heading.length);
    const section = start < 0 ? '' : guide.slice(start, nextHeading < 0 ? guide.length : nextHeading);

    assert.ok(section, 'usage reference section exists');
    for (const token of [
        '!listSchematics', '!previewSchematicMaterials', '!buildSchematic', '!continueSchematic',
        '<pack>/<name>', '[#]<prefix> <of|from> <pack>', 'facing|rotated', 'at [x=]<x> [y=]<y> [z=]<z>',
        'nearby|search', 'find a flat spot', 'delicate', 'exact', 'clearing', 'clear grass', 'raise',
        'with a foundation', 'continue building', 'list schematics', 'preview materials', 'could you please',
        'please', 'a cozy cottage', 'a small house', 'around here', 'Any other unknown or trailing word fails closed.',
    ]) assert.ok(section.includes(token), `usage reference includes ${token}`);
});
