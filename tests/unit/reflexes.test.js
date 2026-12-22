import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { startTickPhase } from '../../src/utils/tick.js';
import { fireballBoxDistance, installReflexes, isFireballInReach } from '../../src/agent/reflexes.js';

function makeMockBot(gameMode = 'survival') {
    const bot = new EventEmitter();
    bot.entity = {
        position: new Vec3(0, 64, 0),
        velocity: new Vec3(0, 0, 0),
        onGround: true,
    };
    bot.health = 20;
    bot.game = { gameMode };
    bot.entities = {};
    bot.inventory = { slots: [] };
    bot.getEquipmentDestSlot = () => 45;
    bot.modes = { isOn: () => true };
    bot.pathfinder = { holdUntil: 0 };
    bot.controls = {};
    bot.looks = [];
    bot.attacks = [];
    bot.setControlState = (key, val) => { bot.controls[key] = val; };
    bot.lookAt = async (target) => { bot.looks.push(target.clone()); };
    bot.attack = (entity) => { bot.attacks.push(entity); };
    bot.activateItem = () => {};
    bot.deactivateItem = () => {};
    bot.consume = async () => {};
    startTickPhase(bot, 'early');
    startTickPhase(bot, 'late');
    installReflexes(bot);
    return bot;
}

test('fireballBoxDistance and isFireballInReach enforce vanilla 3-block interaction range against 3x3x3 fireball box', () => {
    const eye = new Vec3(0, 65.62, 0);

    // Head-on along X (eye y lies within [at.y - 1, at.y + 2]): 1.5 box half-width + 3.0 reach = 4.5 blocks max
    assert.equal(fireballBoxDistance(eye, new Vec3(4.5, 65.12, 0)), 3.0);
    assert.equal(isFireballInReach(eye, new Vec3(4.5, 65.12, 0), 'survival'), true);
    assert.equal(isFireballInReach(eye, new Vec3(4.55, 65.12, 0), 'survival'), false);

    // Planar top-edge diagonal from issue #885: sqrt(1.5^2 + 2^2) = 2.5 to box edge + 3.0 reach = 5.5 blocks max
    const atOrigin = new Vec3(0, 0, 0);
    assert.equal(isFireballInReach(new Vec3(3.3, 4.4, 0), atOrigin, 'survival'), true);
    assert.equal(isFireballInReach(new Vec3(3.33, 4.44, 0), atOrigin, 'survival'), false);

    // Former 8.5-block SWING threshold is out of survival and creative reach
    assert.equal(isFireballInReach(eye, new Vec3(8.5, 65.12, 0), 'survival'), false);
    assert.equal(isFireballInReach(eye, new Vec3(8.5, 65.12, 0), 'creative'), false);

    // Creative allows 5-block reach to the 3x3x3 box (1.5 + 5.0 = 6.5 head-on); spectator never attacks
    assert.equal(isFireballInReach(eye, new Vec3(6.5, 65.12, 0), 'creative'), true);
    assert.equal(isFireballInReach(eye, new Vec3(6.55, 65.12, 0), 'creative'), false);
    assert.equal(isFireballInReach(eye, new Vec3(2.0, 65.12, 0), 'spectator'), false);
});

test('watchFireballs turns early inside REACT (9.5) but does not attack until fireball enters vanilla survival reach', () => {
    const bot = makeMockBot('survival');
    const ghast = { id: 10, name: 'ghast', position: new Vec3(14, 65, 0), height: 4, isValid: true };
    const fireball = { id: 11, name: 'fireball', position: new Vec3(9.0, 65.12, 0), isValid: true };
    bot.entities[ghast.id] = ghast;
    bot.entities[fireball.id] = fireball;
    bot.emit('entitySpawn', fireball);

    // Tick 1 at ~8.8 blocks and Tick 2 at ~8.5 blocks: bot aims back at ghast, but must NOT swing at 8.5 blocks
    bot.emit('physicsTick');
    fireball.position = new Vec3(8.4, 65.12, 0);
    bot.emit('physicsTick');
    assert.ok(bot.looks.length >= 2, 'bot should already look toward the ghast inside REACT');
    assert.equal(bot.attacks.length, 0, 'bot must not attack fireball at 8.4 blocks');

    // Server update still outside reach (6.0 blocks head-on > 4.5 max head-on reach): still 0 swings
    fireball.position = new Vec3(6.0, 65.12, 0);
    bot.emit('physicsTick');
    assert.equal(bot.attacks.length, 0, 'bot must not attack fireball at 6.0 blocks head-on');

    // Server update inside legal survival reach (4.4 blocks head-on <= 1.5 + 3.0 = 4.5): deflects immediately
    fireball.position = new Vec3(4.4, 65.12, 0);
    bot.emit('physicsTick');
    assert.equal(bot.attacks.length, 1, 'bot should attack fireball once within legal survival reach');
    assert.equal(bot.attacks[0], fireball);
});
