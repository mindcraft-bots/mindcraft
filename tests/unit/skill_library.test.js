import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SkillLibrary } from '../../src/agent/library/skill_library.js';
import { getSkillDocs, getSkillSignatures } from '../../src/agent/library/index.js';

test('every documented skill has a signature and a summary', () => {
    const signatures = getSkillSignatures();
    for (const doc of getSkillDocs()) {
        const name = doc.split('\n')[0];
        assert.match(signatures[name] ?? '', new RegExp(`^${name.replace('.', '\\.')}\\(.*\\): \\S`), `bad signature for ${name}`);
    }
});

test('relevant docs are still picked without an embedding model', async () => {
    const library = new SkillLibrary({}, null);
    await library.initSkillLibrary();
    const docs = await library.getRelevantSkillDocs('Navigate to the given position', 3);
    const full_docs = docs.split('### Other available functions')[0];
    assert.match(full_docs, /skills\.goToPosition\n/);
    // these are always shown
    assert.match(full_docs, /skills\.placeBlock\n/);
    assert.match(full_docs, /skills\.breakBlockAt\n/);
});

test('functions without full docs are still listed', async () => {
    const library = new SkillLibrary({}, null);
    await library.initSkillLibrary();
    const docs = await library.getRelevantSkillDocs('Navigate to the given position', 3);
    const listed = docs.split('### Other available functions')[1];
    assert.match(listed, /skills\.collectBlock\(bot, blockType, num=1, exclude=null\): /);
    assert.match(listed, /world\.getNearestBlock\(/);
    assert.ok(!listed.includes('skills.placeBlock('), 'placeBlock has full docs, so it should not be listed again');
});

test('asking for all docs returns all of them', async () => {
    const library = new SkillLibrary({}, null);
    await library.initSkillLibrary();
    const docs = await library.getRelevantSkillDocs('anything', -1);
    for (const doc of getSkillDocs())
        assert.ok(docs.includes(doc), `${doc.split('\n')[0]} is missing`);
    assert.ok(!docs.includes('### Other available functions'));
});
