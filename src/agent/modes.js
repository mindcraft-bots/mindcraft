import * as skills from './library/skills.js';
import * as world from './library/world.js';
import * as mc from '../utils/mcdata.js';
import settings from './settings.js'

async function say(agent, message) {
    agent.bot.modes.behavior_log += message + '\n';
    agent.bot._last_say = message; // (w5) for the record of what came before a death
    if (agent.shut_up || !settings.narrate_behavior) return;
    agent.openChat(message);
}

// a mode is a function that is called every tick to respond immediately to the world
// it has the following fields:
// on: whether 'update' is called every tick
// active: whether an action has been triggered by the mode and hasn't yet finished
// paused: whether the mode is paused by another action that overrides the behavior (eg followplayer implements its own self defense)
// update: the function that is called every tick (if on is true)
// when a mode is active, it will trigger an action to be performed but won't wait for it to return output

// the order of this list matters! first modes will be prioritized
// while update functions are async, they should *not* be awaited longer than ~100ms as it will block the update loop
// to perform longer actions, use the execute function which won't block the update loop
const modes_list = [
    {
        name: 'self_preservation',
        description: 'Respond to drowning, burning, and damage at low health. Interrupts all actions.',
        interrupts: ['all'],
        on: true,
        active: false,
        fall_blocks: ['sand', 'gravel', 'concrete_powder'], // includes matching substrings like 'sandstone' and 'red_sand'
        update: async function (agent) {
            const bot = agent.bot;
            skills.ownAir(bot);
            skills.rememberDeaths(bot);
            let block = bot.blockAt(bot.entity.position);
            let blockAbove = bot.blockAt(bot.entity.position.offset(0, 1, 0));
            if (!block) block = {name: 'air'}; // hacky fix when blocks are not loaded
            if (!blockAbove) blockAbove = {name: 'air'};
            // water is also every waterlogged block: a flooded cave is full of glow lichen, and a bot with its head in
            // one was taken to be in the air, by this mode and by swimToSurface, and drowned with nothing done about it
            const head_wet = skills.isWaterBlock(bot.blockAt(bot.entity.position.offset(0, 1.62, 0)));
            const above_wet = head_wet || skills.isWaterBlock(blockAbove);
            const air = bot.oxygenLevel;
            const idle = agent.isIdle();
            // the way back, for swimToSurface, when no air can be found from under water
            if (!above_wet && (bot.entity.onGround || bot.entity.isInWater)) bot.lastAirPlace = bot.entity.position.floored();
            if (process.env.WATER_DEBUG && (above_wet || air < 20) && Date.now() - (this.dbg || 0) > 1000) {
                this.dbg = Date.now();
                const p = bot.entity.position;
                const eye = bot.blockAt(p.offset(0, 1.62, 0));
                const cs = ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint'].filter(c => bot.getControlState(c)).join('+');
                console.log(`[water ${agent.name}] ${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)} air ${air} hp ${bot.health?.toFixed(0)} feet ${block.name} above ${blockAbove.name} eye ${eye?.name} head_wet ${head_wet} up2 ${bot.blockAt(p.offset(0, 2, 0))?.name} action ${agent.actions.currentActionLabel || '-'} idle ${idle} goal ${!!bot.pathfinder.goal} dig ${!!bot.targetDigBlock} surfacing ${bot.surfacing ? Date.now() - bot.surfacing : 0} keys ${cs} ground ${bot.entity.onGround}`);
            }
            // how little air is too little depends on the way back. under a roof, a bot that swam twelve blocks in
            // on 13 of its 20 has 5 left for the twelve blocks out (seen: drowned four blocks short of the air it
            // was making for). so the air must cover the distance to where the head was last out, at 1.5 blocks a
            // second with 2 seconds over. at least 8 as before, at most 16
            let low = 8;
            if (above_wet && !idle && air !== undefined && air < 16 && bot.lastAirPlace) {
                const back = bot.lastAirPlace.distanceTo(bot.entity.position);
                if (back > 6 && !skills.waterOpensAbove(bot)) low = Math.min(16, Math.max(8, Math.ceil((back / 1.5 + 2) / 0.75)));
            }
            if (above_wet && air !== undefined && air < low && bot.surfacing && Date.now() - bot.surfacing < 6000) {
                // the action is swimming to air itself. cutting in would only end it, and whoever gave the command
                // gives it again, which ends this mode's swim in turn: the two took turns and the bot drowned
            }
            else if (above_wet && air !== undefined && air >= 5 && bot.targetDigBlock && bot._digEndTime && bot._digEndTime - Date.now() <= 2000) {
                // a dig within 2s of finishing: let it finish before pulling out to breathe, as long as air >= 5
            }
            else if (above_wet && air !== undefined && (air < low || (idle && head_wet && air < 14))) {
                // whatever the current action is doing under water, it is about to drown the bot.
                // with no action running there is nothing to lose by going sooner: floating up has not got the head
                // out in five seconds, so there is a roof over it and the air has to be looked for
                say(agent, 'I\'m running out of air!');
                if (!idle && air < low) skills.nearlyDrowned(bot);
                execute(this, agent, async () => {
                    const surfaced = await skills.swimToSurface(bot);
                    // nothing else to do: get out of the water, so the next thing does not start from in it
                    if (surfaced && idle && bot.entity.isInWater && !bot.interrupt_code) await skills.swimToShore(bot);
                });
            }
            else if (above_wet) {
                // does not call execute so does not interrupt other actions
                // not during a dig or landing: it would lift the bot off the bottom, and off the ground a dig takes five times as long
                if (!bot.pathfinder.goal && !bot.targetDigBlock && !bot._miningBlock) {
                    bot.setControlState('jump', true);
                }
            }
            else if (this.fall_blocks.some(name => blockAbove.name.includes(name))) {
                execute(this, agent, async () => {
                    await skills.moveAway(bot, 2);
                });
            }
            else if (block.name === 'lava' || block.name === 'fire' ||
                blockAbove.name === 'lava' || blockAbove.name === 'fire') {
                say(agent, 'I\'m on fire!');
                // if you have a water bucket, use it
                let waterBucket = bot.inventory.findInventoryItem('water_bucket');
                if (waterBucket) {
                    execute(this, agent, async () => {
                        let success = await skills.placeBlock(bot, 'water_bucket', block.position.x, block.position.y, block.position.z);
                        if (success) say(agent, 'Placed some water, ahhhh that\'s better!');
                    });
                }
                else {
                    execute(this, agent, async () => {
                        // out of the lava first, by the controls: a path to water twenty blocks off takes longer
                        // to find than lava leaves, and the nearest water may be lying on the lava
                        if (block.name === 'lava' || blockAbove.name === 'lava') await skills.escapeLava(bot);
                        let waterBucket = bot.inventory.findInventoryItem('water_bucket');
                        if (waterBucket) {
                            let success = await skills.placeBlock(bot, 'water_bucket', block.position.x, block.position.y, block.position.z);
                            if (success) say(agent, 'Placed some water, ahhhh that\'s better!');
                            return;
                        }
                        // water to put the fire out in, but not water that lies on lava or beside it: a pool where
                        // the two meet is where the bot caught fire, and going back into it killed it
                        const lavaNear = (position) => {
                            for (let dx = -2; dx <= 2; dx++) for (let dy = -3; dy <= 1; dy++) for (let dz = -2; dz <= 2; dz++)
                                if (bot.blockAt(position.offset(dx, dy, dz))?.name === 'lava') return true;
                            return false;
                        };
                        let nearestWater = world.getNearestBlocks(bot, ['water'], 20, 400).find(water => !lavaNear(water.position));
                        if (nearestWater) {
                            const pos = nearestWater.position;
                            let success = await skills.goToPosition(bot, pos.x, pos.y, pos.z, 0.2);
                            if (success) say(agent, 'Found some water, ahhhh that\'s better!');
                            return;
                        }
                        await skills.moveAway(bot, 5);
                    });
                }
            }
            else if (Date.now() - bot.lastDamageTime < 3000 && (bot.health < 5 || bot.lastDamageTaken >= bot.health) && !bot.in_duel && !bot.shielding_creeper && !skills.isSheltered(bot)) {
                // (from m5c) not out of a fight with archers behind a shield, mid-creeper-block, or already walled in
                say(agent, 'I\'m dying!');
                execute(this, agent, async () => {
                    await skills.moveAway(bot, 20);
                });
            }
            else if (skills.shouldEatToHeal(bot) && Date.now() - (this.ate_at ?? 0) > 6000 && !world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), 3.5)) {
                // (w4) hurt, and not full enough for health to come back: eat at once, whatever is wasted. The
                // auto-eat waits for hunger to fall to where no food is lost, which is too late in a fight
                this.ate_at = Date.now();
                say(agent, 'Hurt. Eating to heal.');
                execute(this, agent, async () => {
                    await skills.eatToHeal(bot);
                });
            }
            else if (agent.isIdle()) {
                bot.clearControlStates(); // clear jump if not in danger or doing anything else
            }
        }
    },
    {
        name: 'unstuck',
        description: 'Attempt to get unstuck when in the same place for a while. Interrupts some actions.',
        interrupts: ['all'],
        on: true,
        active: false,
        prev_location: null,
        distance: 2,
        stuck_time: 0,
        last_time: Date.now(),
        max_stuck_time: 20,
        prev_dig_block: null,
        dig_time: 0, // seconds the dig in progress was going to take, at its slowest
        update: async function (agent) {
            if (agent.isIdle()) { 
                this.prev_location = null;
                this.stuck_time = 0;
                this.last_time = Date.now();
                return; // don't get stuck when idle
            }
            const bot = agent.bot;
            const cur_dig_block = bot.targetDigBlock;
            if (cur_dig_block && !this.prev_dig_block) {
                this.prev_dig_block = cur_dig_block;
            }
            if (this.prev_location && this.prev_location.distanceTo(bot.entity.position) < this.distance && cur_dig_block == this.prev_dig_block) {
                this.stuck_time += (Date.now() - this.last_time) / 1000;
            }
            else {
                this.prev_location = bot.entity.position.clone();
                this.stuck_time = 0;
                this.prev_dig_block = null;
            }
            // standing still to mine is not being stuck, for as long as the block takes. that time is fixed when the
            // dig starts, so what counts is the longest digTime gave while it lasted, not what it says now
            let max_stuck_time = this.max_stuck_time;
            if (!cur_dig_block || this.stuck_time === 0) this.dig_time = 0;
            if (cur_dig_block) {
                try {
                    this.dig_time = Math.max(this.dig_time, bot.digTime(cur_dig_block) / 1000);
                    max_stuck_time = Math.max(max_stuck_time, Math.min(this.dig_time * 1.5 + 5, 120));
                } catch (err) { /* keep the usual time */ }
            }
            if (this.stuck_time > max_stuck_time) {
                say(agent, 'I\'m stuck!');
                this.stuck_time = 0;
                this.prev_location = null;
                this.last_time = Date.now();
                execute(this, agent, async () => {
                    // the kill is for a moveAway that does not end. one that throws, interrupted or with no path, has ended
                    const crashTimeout = setTimeout(() => { agent.cleanKill("Got stuck and couldn't get unstuck") }, 10000);
                    try {
                        await skills.moveAway(bot, 5);
                    } finally {
                        clearTimeout(crashTimeout);
                    }
                    say(agent, 'I\'m free.');
                });
            }
            this.last_time = Date.now();
        },
        unpause: function () {
            this.prev_location = null;
            this.stuck_time = 0;
            this.prev_dig_block = null;
            this.last_time = Date.now();
        }
    },
    {
        name: 'cowardice',
        description: 'Run away from enemies. Interrupts all actions.',
        interrupts: ['all'],
        on: true,
        active: false,
        update: async function (agent) {
            const enemy = world.getNearestEntityWhere(agent.bot, entity => mc.isHostile(entity), 16);
            if (enemy && (agent.bot.entity.position.distanceTo(enemy.position) < 6 || Date.now() - agent.bot.lastDamageTime < 3000 || await world.isClearPath(agent.bot, enemy))) { // close or just hurt counts without a clear way: an archer behind a low wall, a spider coming over one
                say(agent, `Aaa! A ${enemy.name.replace("_", " ")}!`);
                execute(this, agent, async () => {
                    await skills.avoidEnemies(agent.bot, 24);
                });
            }
        }
    },
    {
        name: 'self_defense',
        description: 'Attack nearby enemies, or get away from them when health is low. Interrupts all actions.',
        interrupts: ['all'],
        on: true,
        active: false,
        cornered_until: 0,
        strike_at: 0,
        action: '', // the action that was running at the last update, and since when
        action_since: 0,
        seen_at: [], // where the bot was at the last few updates, to tell whether it is getting anywhere
        update: async function (agent) {
            const bot = agent.bot;
            const now = Date.now();
            this.seen_at = this.seen_at.filter(seen => now - seen.time < 1500);
            const moving = this.seen_at.length > 0 && this.seen_at[0].pos.distanceTo(bot.entity.position) > 1.5;
            this.seen_at.push({ time: now, pos: bot.entity.position.clone() });

            // (from m5c) an archer need not be near or have a way to the bot to hurt it. with a bow, and nothing in
            // its face, an idle bot answers every archer that has it in sight
            if (agent.isIdle() && skills.canShoot(bot) && !world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), 5)
                && !world.getNearestEntityWhere(bot, entity => entity.name === 'creeper', 7)
                && skills.archersInSight(bot, 32).length > 0) {
                say(agent, 'Archers! Shooting back.');
                execute(this, agent, async () => {
                    await skills.fightArchers(agent.bot);
                });
                return;
            }

            // (w4) a ghast or a blaze in sight is shot at: a sword does not reach it, and it needs no way to the bot.
            // an idle bot answers any within range, a busy one when it is hit or the thing is near
            const flyers = skills.canShoot(bot) ? skills.flyersInSight(bot, 48) : [];
            if (flyers.length && (agent.isIdle() || now - bot.lastDamageTime < 5000 || flyers[0].position.distanceTo(bot.entity.position) < 24)
                && !world.getNearestEntityWhere(bot, entity => mc.isHostile(entity) && !skills.isFlyer(entity), 5)
                && !world.getNearestEntityWhere(bot, entity => entity.name === 'creeper', 7)) {
                say(agent, `A ${flyers[0].name}! Shooting it down.`);
                execute(this, agent, async () => {
                    await skills.shootFlyers(agent.bot, skills.RETREAT_HEALTH);
                });
                return;
            }

            // (w6) a pack of walkers, more than the bot should take on where it stands: three blocks up none of them
            // reaches it, and it reaches them. A busy bot is taken off its work for this: two piglins take an
            // unarmoured bot from full health to dead in under a second, and it used to work on until it was hit
            if (now - (this.tower_at ?? 0) > 4000 && skills.shouldTower(bot)) {
                this.tower_at = now;
                say(agent, 'Too many to fight down here. Building up out of reach.');
                execute(this, agent, async () => {
                    const how = await skills.towerFight(agent.bot);
                    if (how === 'failed' || how === 'fell' || how === 'hurt') await skills.avoidEnemies(agent.bot, 24, 15);
                    this.tower_at = Date.now();
                });
                return;
            }

            // check any creeper within 6 blocks first (even if another mob is nearer), then nearest hostile, then an archer in sight
            const near_creeper = world.getNearestEntityWhere(bot, entity => entity.name === 'creeper', 6);
            const archer_vis = skills.archerInSight(bot, 16);
            const enemy = near_creeper ?? world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), 8) ?? archer_vis;
            if (!enemy) return;
            // (from m5c) walled in, nothing reaches the bot. without a weapon, or hurt, it does not break out to fight
            // what stands outside (an enemy against the wall counts as a clear path, being within a block)
            if (skills.isSheltered(bot) && (!skills.hasMeleeWeapon(bot) || bot.health < 14)) return;
            if (agent.actions.currentActionLabel !== this.action) {
                this.action = agent.actions.currentActionLabel;
                this.action_since = now;
            }
            const hurt = now - bot.lastDamageTime < 3000;
            const under_fire = hurt && !!archer_vis;
            // with no sword or axe, an archer or a creeper is not fought: the bot gets out of its sight or away
            // a busy bot is only taken off its work for that once it is hit or the enemy is close
            // (being cornered changes nothing here: fists do not get a bot out of that corner)
            const outmatched = skills.outmatched(bot, enemy) &&
                (agent.isIdle() || hurt || bot.entity.position.distanceTo(enemy.position) < 6);
            const bow_answer = !near_creeper && skills.canShoot(bot) && skills.archersInSight(bot, 24).length > 0;
            const path_clear = outmatched ? true : await world.isClearPath(bot, enemy);
            const unreachable_archer = !outmatched && !bow_answer && !!archer_vis && enemy === archer_vis && !path_clear && (agent.isIdle() || hurt);
            const clear = outmatched || path_clear || (bow_answer && enemy === archer_vis) || unreachable_archer;
            const retreat = clear && (outmatched || unreachable_archer || (bot.health < skills.RETREAT_HEALTH && now > this.cornered_until));
            // with a shield, a creeper is never passed by: a hit in passing only lights it, and walking on leaves the
            // blast at the bot's back. without a shield, a close or lit creeper is also stopped for so the bot backs off
            const off_hand = bot.inventory.slots[45];
            const has_shield = !!off_hand && off_hand.name.includes('shield');
            const creeper = !!near_creeper && (has_shield || bot.entity.position.distanceTo(near_creeper.position) < 5 || (near_creeper.metadata?.[16] ?? -1) > 0);
            // a bot that is busy and getting somewhere keeps going for walkers, hitting in passing;
            // but under active arrow fire or near a creeper it responds immediately before dropping to critical health
            if (!creeper && !under_fire && !retreat && !agent.isIdle() && (moving || !hurt || now - this.action_since < 2000)) {
                if (enemy.name !== 'creeper' && now - this.strike_at >= 600 && bot.entity.position.distanceTo(enemy.position) < 3.2) {
                    this.strike_at = now;
                    await strike(bot, enemy);
                }
                return;
            }
            if (clear || creeper) {
                if (retreat) {
                    // fighting on at low health is how most deaths happen, so get away and recover instead
                    say(agent, outmatched ? `Nothing to fight a ${enemy.name} with, getting away!` : `Too hurt to fight, getting away from the ${enemy.name}!`);
                    execute(this, agent, async () => {
                        const escaped = await skills.avoidEnemies(agent.bot, 24, outmatched && agent.isIdle() ? 30 : 15);
                        // with nowhere to run, fighting is all that is left. not for a bot with nothing to fight with:
                        // it goes on keeping out of sight and out of reach
                        if (!escaped && !outmatched && !unreachable_archer) this.cornered_until = Date.now() + 30000;
                    });
                    return;
                }
                say(agent, `Fighting ${enemy.name}!`);
                const cornered = Date.now() <= this.cornered_until;
                execute(this, agent, async () => {
                    await skills.defendSelf(agent.bot, 8, cornered ? 0 : skills.RETREAT_HEALTH);
                    this.action = null; // whatever runs next is new, even the same action given again
                });
            }
        }
    },
    {
        name: 'hunting',
        description: 'Hunt nearby animals when idle.',
        interrupts: ['action:followPlayer'],
        on: true,
        active: false,
        update: async function (agent) {
            const huntable = world.getNearestEntityWhere(agent.bot, entity => mc.isHuntable(entity), 8);
            if (huntable && await world.isClearPath(agent.bot, huntable)) {
                execute(this, agent, async () => {
                    say(agent, `Hunting ${huntable.name}!`);
                    await skills.attackEntity(agent.bot, huntable);
                });
            }
        }
    },
    {
        name: 'item_collecting',
        description: 'Collect nearby items when idle.',
        interrupts: ['action:followPlayer'],
        on: true,
        active: false,

        wait: 2, // number of seconds to wait after noticing an item to pick it up
        prev_item: null,
        noticed_at: -1,
        update: async function (agent) {
            let item = world.getNearestEntityWhere(agent.bot, entity => entity.name === 'item', 8);
            let empty_inv_slots = agent.bot.inventory.emptySlotCount();
            if (item && item !== this.prev_item && await world.isClearPath(agent.bot, item) && empty_inv_slots > 1) {
                if (this.noticed_at === -1) {
                    this.noticed_at = Date.now();
                }
                if (Date.now() - this.noticed_at > this.wait * 1000) {
                    say(agent, `Picking up item!`);
                    this.prev_item = item;
                    execute(this, agent, async () => {
                        await skills.pickupNearbyItems(agent.bot);
                    });
                    this.noticed_at = -1;
                }
            }
            else {
                this.noticed_at = -1;
            }
        }
    },
    {
        name: 'torch_placing',
        description: 'Place torches when idle and there are no torches nearby.',
        interrupts: ['action:followPlayer'],
        on: true,
        active: false,
        cooldown: 5,
        last_place: Date.now(),
        update: function (agent) {
            if (world.shouldPlaceTorch(agent.bot)) {
                if (Date.now() - this.last_place < this.cooldown * 1000) return;
                execute(this, agent, async () => {
                    const pos = agent.bot.entity.position;
                    await skills.placeBlock(agent.bot, 'torch', pos.x, pos.y, pos.z, 'bottom', true);
                });
                this.last_place = Date.now();
            }
        }
    },
    {
        name: 'elbow_room',
        description: 'Move away from nearby players when idle.',
        interrupts: ['action:followPlayer'],
        on: true,
        active: false,
        distance: 0.5,
        update: async function (agent) {
            const player = world.getNearestEntityWhere(agent.bot, entity => entity.type === 'player', this.distance);
            if (player) {
                execute(this, agent, async () => {
                    // wait a random amount of time to avoid identical movements with other bots
                    const wait_time = Math.random() * 1000;
                    await new Promise(resolve => setTimeout(resolve, wait_time));
                    if (player.position.distanceTo(agent.bot.entity.position) < this.distance) {
                        await skills.moveAwayFromEntity(agent.bot, player, this.distance);
                    }
                });
            }
        }
    },
    {
        name: 'idle_staring',
        description: 'Animation to look around at entities when idle.',
        interrupts: [],
        on: true,
        active: false,

        staring: false,
        last_entity: null,
        next_change: 0,
        update: function (agent) {
            const entity = agent.bot.nearestEntity();
            let entity_in_view = entity && entity.position.distanceTo(agent.bot.entity.position) < 10 && entity.name !== 'enderman';
            if (entity_in_view && entity !== this.last_entity) {
                this.staring = true;
                this.last_entity = entity;
                this.next_change = Date.now() + Math.random() * 1000 + 4000;
            }
            if (entity_in_view && this.staring) {
                let isbaby = entity.type !== 'player' && entity.metadata[16];
                let height = isbaby ? entity.height/2 : entity.height;
                agent.bot.lookAt(entity.position.offset(0, height, 0));
            }
            if (!entity_in_view)
                this.last_entity = null;
            if (Date.now() > this.next_change) {
                // look in random direction
                this.staring = Math.random() < 0.3;
                if (!this.staring) {
                    const yaw = Math.random() * Math.PI * 2;
                    const pitch = (Math.random() * Math.PI/2) - Math.PI/4;
                    agent.bot.look(yaw, pitch, false);
                }
                this.next_change = Date.now() + Math.random() * 10000 + 2000;
            }
        }
    },
    {
        name: 'cheat',
        description: 'Use cheats to instantly place blocks and teleport.',
        interrupts: [],
        on: false,
        active: false,
        update: function (agent) { /* do nothing */ }
    }
];

/** One hit on a mob within reach, with the best weapon carried, without turning or stopping what the bot is doing. */
async function strike(bot, entity) {
    try {
        // the hand is left alone while the pathfinder digs or builds with it
        if (!bot.targetDigBlock && !bot.pathfinder.isBuilding()) {
            const items = bot.inventory.items();
            const weapon = items.find(item => item.name.includes('sword')) ?? items.find(item => item.name.endsWith('_axe') && !item.name.includes('pickaxe'));
            if (weapon && bot.heldItem?.type !== weapon.type) await bot.equip(weapon, 'hand');
        }
        bot.attack(entity);
    } catch (err) { /* the mob died or the hand was busy: there will be another chance */ }
}

async function execute(mode, agent, func, timeout=-1) {
    if (agent.self_prompter.isActive())
        agent.self_prompter.stopLoop();
    let interrupted_action = agent.actions.currentActionLabel;
    mode.active = true;
    let code_return = await agent.actions.runAction(`mode:${mode.name}`, async () => {
        await func();
    }, { timeout });
    mode.active = false;
    console.log(`Mode ${mode.name} finished executing, code_return: ${code_return.message}`);

    let should_reprompt = 
        interrupted_action && // it interrupted a previous action
        !agent.actions.resume_func && // there is no resume function
        !agent.self_prompter.isActive() && // self prompting is not on
        !code_return.interrupted; // this mode action was not interrupted by something else

    if (should_reprompt) {
        // auto prompt to respond to the interruption
        let logs = agent.bot.modes.flushBehaviorLog();
        agent.handleMessage('system', `(AUTO MESSAGE)Your previous action '${interrupted_action}' was interrupted by ${mode.name}.
        Your behavior log: ${logs}\nRespond accordingly.`);
    }
}

let _agent = null;
const modes_map = {};
for (let mode of modes_list) {
    modes_map[mode.name] = mode;
}

class ModeController {
    /*
    SECURITY WARNING:
    ModesController must be reference isolated. Do not store references to external objects like `agent`.
    This object is accessible by LLM generated code, so any stored references are also accessible.
    This can be used to expose sensitive information by malicious prompters.
    */
    constructor() {
        this.behavior_log = '';
    }

    exists(mode_name) {
        return modes_map[mode_name] != null;
    }

    setOn(mode_name, on) {
        modes_map[mode_name].on = on;
    }

    isOn(mode_name) {
        return modes_map[mode_name].on;
    }

    pause(mode_name) {
        modes_map[mode_name].paused = true;
    }

    unpause(mode_name) {
        const mode = modes_map[mode_name];
        //if  unpause func is defined and mode is currently paused
        if (mode.unpause && mode.paused) {
            mode.unpause();
        }
        mode.paused = false;
    }

    unPauseAll() {
        for (let mode of modes_list) {
            if (mode.paused) console.log(`Unpausing mode ${mode.name}`);
            this.unpause(mode.name);
        }
    }

    getMiniDocs() { // no descriptions
        let res = 'Agent Modes:';
        for (let mode of modes_list) {
            let on = mode.on ? 'ON' : 'OFF';
            res += `\n- ${mode.name}(${on})`;
        }
        return res;
    }

    // every mode as data, for the MindServer page
    getList() {
        return modes_list.map(mode => ({ name: mode.name, description: mode.description, on: !!mode.on }));
    }

    getDocs() {
        let res = 'Agent Modes:';
        for (let mode of modes_list) {
            let on = mode.on ? 'ON' : 'OFF';
            res += `\n- ${mode.name}(${on}): ${mode.description}`;
        }
        return res;
    }

    async update() {
        // an action is about to take over. a mode that started now would stand in line behind it and interrupt it
        // the moment it began, before it has a name, so the model would not be told. it can interrupt it once it runs
        if (_agent.actions.waiting) return;
        if (_agent.isIdle()) {
            this.unPauseAll();
        }
        for (let mode of modes_list) {
            let interruptible = mode.interrupts.some(i => i === 'all') || mode.interrupts.some(i => i === _agent.actions.currentActionLabel);
            if (mode.on && !mode.paused && !mode.active && (_agent.isIdle() || interruptible)) {
                await mode.update(_agent);
            }
            if (mode.active) break;
        }
    }

    flushBehaviorLog() {
        const log = this.behavior_log;
        this.behavior_log = '';
        return log;
    }

    getJson() {
        let res = {};
        for (let mode of modes_list) {
            res[mode.name] = mode.on;
        }
        return res;
    }

    loadJson(json) {
        for (let mode of modes_list) {
            if (json[mode.name] != undefined) {
                mode.on = json[mode.name];
            }
        }
    }
}

export function initModes(agent) {
    _agent = agent;
    // the mode controller is added to the bot object so it is accessible from anywhere the bot is used
    agent.bot.modes = new ModeController();
    let modes_json = agent.prompter.getInitModes();
    if (modes_json) {
        agent.bot.modes.loadJson(modes_json);
    }
}
