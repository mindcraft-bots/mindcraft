import assert from 'node:assert/strict';
import test from 'node:test';
import { Agent } from '../src/agent/agent.js';
import { cancelSchematicBuild } from '../src/agent/commands/actions.js';
import { serverProxy } from '../src/agent/mindserver_proxy.js';
import settings, { setSettings } from '../src/agent/settings.js';

function consentAgent(name) {
    const whispers = [];
    const history = { add: async () => {} };
    const agent = Object.assign(Object.create(Agent.prototype), {
        name,
        bot: { interrupt_code: false, whisper: (target, message) => whispers.push({ target, message }) },
        history,
        _schematicClearPrompt: null,
    });
    return { agent, history, whispers };
}

function flushConsentDelivery() {
    return new Promise((resolve) => setImmediate(resolve));
}

function isolateConsentGlobals(t) {
    const previousAgents = serverProxy.agents;
    const previousGetSocket = serverProxy.getSocket;
    const previousSettings = { ...settings };
    serverProxy.agents = [];
    serverProxy.getSocket = () => ({ connected: true, emit() {} });
    setSettings({ ...previousSettings, only_chat_with: [] });
    t.after(() => {
        serverProxy.agents = previousAgents;
        serverProxy.getSocket = previousGetSocket;
        setSettings(previousSettings);
    });
}

test('consent callbacks and pending data remain owned by the requesting bot', async (t) => {
    isolateConsentGlobals(t);
    const first = consentAgent('Alpha');
    const second = consentAgent('Beta');
    const firstDecision = first.agent.requestSchematicClearConsent({ source: 'alice', isCurrent: () => true });
    const secondDecision = second.agent.requestSchematicClearConsent({ source: 'bob', isCurrent: () => true });
    await flushConsentDelivery();

    assert.equal(first.whispers.length, 1);
    assert.equal(second.whispers.length, 1);
    assert.equal(first.whispers[0].target, 'alice');
    assert.equal(second.whispers[0].target, 'bob');
    assert.notStrictEqual(first.agent._schematicClearPrompt, second.agent._schematicClearPrompt);

    first.agent._schematicClearPrompt.finish(true);
    assert.equal(await firstDecision, true);
    assert.ok(second.agent._schematicClearPrompt, 'resolving Alpha must not clear Beta consent');
    second.agent._schematicClearPrompt.finish(false);
    assert.equal(await secondDecision, false);
});

test('continuation consent is fresh and transient without session-generation state', async (t) => {
    isolateConsentGlobals(t);
    const { agent, whispers } = consentAgent('Alpha');
    Object.defineProperty(agent, 'sessionGeneration', {
        configurable: true,
        get() { throw new Error('consent must not depend on session-generation state'); },
    });
    const record = { pack: 'local', name: 'house', release: '1.21.6', mode: 'clearing', orientation: 'north' };

    for (let attempt = 0; attempt < 2; attempt++) {
        const decision = agent.requestSchematicContinuationConsent({ source: 'alice', record, isCurrent: () => true });
        await flushConsentDelivery();
        assert.equal(whispers.length, attempt + 1);
        assert.match(whispers[attempt].message, /No previous clearing approval is reused/);
        const prompt = agent._schematicClearPrompt;
        prompt.finish(true);
        assert.equal(await decision, true);
        assert.equal(agent._schematicClearPrompt, null);
    }
});

test('a consent callback invalidated before approval fails closed', async (t) => {
    isolateConsentGlobals(t);
    const { agent } = consentAgent('Alpha');
    let current = true;
    const decision = agent.requestSchematicClearConsent({ source: 'alice', isCurrent: () => current });
    current = false;
    agent._schematicClearPrompt.finish(true);
    assert.equal(await decision, false);
});

test('explicit schematic cancellation invalidates only the requesting agent consent', async (t) => {
    isolateConsentGlobals(t);
    const first = consentAgent('Alpha');
    const second = consentAgent('Beta');
    const firstDecision = first.agent.requestSchematicClearConsent({ source: 'alice', isCurrent: () => true });
    const secondDecision = second.agent.requestSchematicClearConsent({ source: 'bob', isCurrent: () => true });

    cancelSchematicBuild(first.agent, 'explicit-stop');
    assert.equal(await firstDecision, false);
    assert.ok(second.agent._schematicClearPrompt, 'stopping Alpha must not cancel Beta consent');
    second.agent._schematicClearPrompt.finish(true);
    assert.equal(await secondDecision, true);
});
