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
        '<pack>/<name>', '[#]<digits> <of|from> <pack>', 'prefix=<digits>', 'facing|rotated',
        'at <x> <y> <z>', 'nearby|search', 'delicate', 'clearing', 'raise',
        'continue building', 'list schematics', 'preview materials', 'mode=<delicate|raise|clearing>',
        'Unknown or trailing words',
    ]) assert.ok(section.includes(token), `usage reference includes ${token}`);

    assert.doesNotMatch(guide, /Verification limitation|task 3\.3/i);
    assert.match(guide, /\| Policy \| Accepted token or phrase \|/);
    assert.match(guide, /\| Setting \| Built-in default \| Accepted values \|/);
    assert.ok(guide.includes('Supported placement policies in this runtime are `delicate`, `raise`, and `clearing`.'));
    assert.ok(guide.includes('Each placement policy has a distinct safety boundary:'));
    assert.ok(guide.includes('The offline runtime checks are `npm test`, `npm run test:schematic`, and `npm run test:ownership`.'));
});
