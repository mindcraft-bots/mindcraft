import * as skills from './library/skills.js';
import * as world from './library/world.js';
import * as mc from '../utils/mcdata.js';
import settings from './settings.js'

async function say(agent, message) {
    agent.bot.modes.behavior_log += message + '\n';
    agent.bot._last_say = message; // for the record of what came before a death
    if (agent.shut_up || !settings.narrate_behavior) return;
    agent.openChat(message);
}

// (z1) What to do about the enemies around the bot is one decision, and three modes act on it:
//   self_preservation  gets the bot away: when it is too hurt to fight on, has nothing to fight with, or is shot
//                      at by what it can not answer
//   self_defense       answers from where the bot stands: hits what is in reach, shoots what is in sight. (Its
//                      reflexes, in reflexes.js, raise the shield, bat a fireball back and hit a phantom.)
//   aggression         goes to an enemy that there is a walk to and fights it, or builds up out of a pack's reach
// It is worked out once for each round of the modes, by whichever of them asks first, and the one it falls to
// takes it. With a mode off, its part is not done: the bot with aggression off stays where it is and hits what
// comes to it, the bot with self_preservation off fights on however hurt. With self_defense off, aggression does
// the shooting too. A fight that has paused the modes (the skills pause self_defense and aggression together) is
// left alone by all three.
const COMBAT_MODES = ['self_preservation', 'self_defense', 'aggression'];
const combat = {
    cornered_until: 0,
    strike_at: 0,
    tower_at: 0,
    action: '', // the action that was running at the last round, and since when
    action_since: 0,
    seen_at: [], // where the bot was at the last few rounds, to tell whether it is getting anywhere
    round: -1,
    plan: null,
    by: null, // the mode that took the last plan: while it is at it, nothing new is decided

    async decide(agent) {
        const round = agent.bot.modes.round;
        if (this.round !== round) {
            this.round = round;
            this.plan = null;
            if (!this.by?.active) this.plan = await this.work(agent);
        }
        return this.plan;
    },

    /** For a mode's update: does what was decided if it is this mode's to do. True when it was. */
    async take(mode, agent) {
        const plan = await this.decide(agent);
        if (!plan || plan.owner !== mode.name) return false;
        this.plan = null;
        this.by = mode;
        if (plan.message) say(agent, plan.message);
        execute(mode, agent, async () => {
            agent.bot.in_combat = true; // for the action manager: this is a fight, whichever mode it runs as
            try { await plan.run(); } finally { agent.bot.in_combat = false; }
        });
        return true;
    },

    async work(agent) {
        const modes = agent.bot.modes;
        if (modes.isPaused('self_defense') || modes.isPaused('aggression')) return null;
        const defends = modes.isOn('self_defense'), goes = modes.isOn('aggression'), flees = modes.isOn('self_preservation');
        if (!defends && !goes) return null;
        const shooter = defends ? 'self_defense' : 'aggression';
        const bot = agent.bot;
        const now = Date.now();
        combat.seen_at = combat.seen_at.filter(seen => now - seen.time < 1500);
        const covered = combat.seen_at.length > 0 ? combat.seen_at[0].pos.distanceTo(bot.entity.position) : 0;
        const moving = covered > 1.5;
        combat.seen_at.push({ time: now, pos: bot.entity.position.clone() });

        // (from m5c) an archer need not be near or have a way to the bot to hurt it. with a bow, and nothing in
        // its face, an idle bot answers every archer that has it in sight
        if (agent.isIdle() && skills.canShoot(bot) && !world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), 5)
            && !world.getNearestEntityWhere(bot, entity => entity.name === 'creeper', 7)
            && skills.archersInSight(bot, 32).length > 0 && !skills.walkerArrives(bot) && !skills.creeperComing(bot)) { // (y2e) not with a walker about to arrive, and a creeper on its way is shot first
            return { owner: shooter, message: 'Archers! Shooting back.', run: async () => {
                await skills.fightArchers(agent.bot, !goes);
            } };
        }

        // a ghast or a blaze in sight is shot at: a sword does not reach it, and it needs no way to the bot.
        // an idle bot answers any within range, a busy one when it is hit or the thing is near
        // (y2e) and an idle bot with a bow does not wait for what walks at it to arrive: it shoots it on its way,
        // a creeper first, and has the sword out when it is a few steps off
        const flyers = skills.canShoot(bot) ? skills.flyersInSight(bot, 48) : [];
        const walkers = skills.canShoot(bot) && agent.isIdle() ? skills.walkersToShoot(bot) : [];
        if ((walkers.length || (flyers.length && (agent.isIdle() || now - bot.lastDamageTime < 5000 || flyers[0].position.distanceTo(bot.entity.position) < 24)))
            && !world.getNearestEntityWhere(bot, entity => mc.isHostile(entity) && !skills.isFlyer(entity), 5)
            && !world.getNearestEntityWhere(bot, entity => entity.name === 'creeper', 7)
            && !(agent.isIdle() && skills.canShoot(bot) && skills.walkerArrives(bot))) {
            const idle = agent.isIdle();
            return { owner: shooter, message: walkers.length ? `A ${walkers[0].name} coming! Shooting it on its way.` : `A ${flyers[0].name}! Shooting it down.`, run: async () => {
                await skills.shootFlyers(agent.bot, skills.RETREAT_HEALTH, idle);
            } };
        }

        // a pack of walkers, more than the bot should take on where it stands: three blocks up none of them
        // reaches it, and it reaches them. A busy bot is taken off its work for this: two piglins take an
        // unarmoured bot from full health to dead in under a second, and it used to work on until it was hit
        if (goes && now - (combat.tower_at ?? 0) > 4000 && skills.shouldTower(bot)) {
            combat.tower_at = now;
            return { owner: 'aggression', message: 'Too many to fight down here. Building up out of reach.', run: async () => {
                bot.towering = true; // (y2a) see self_preservation
                let how = 'failed';
                try { how = await skills.towerFight(agent.bot); } finally { bot.towering = false; }
                if (how === 'failed' || how === 'fell' || how === 'hurt') await skills.avoidEnemies(agent.bot, 24, 15);
                combat.tower_at = Date.now();
            } };
        }

        // (y1a) phantoms about and no bow: the sword is the answer, in the hand before one swoops. The reflex
        // that hits a phantom in reach hits with whatever is held
        if (agent.isIdle() && !skills.canShoot(bot) && skills.hasMeleeWeapon(bot) && !/sword|_axe/.test(bot.heldItem?.name ?? '')
            && world.getNearestEntityWhere(bot, entity => entity.name === 'phantom', 48)) {
            const items = bot.inventory.items();
            const weapon = skills.bestWeapon(bot, false);
            if (weapon) try { await bot.equip(weapon, 'hand'); } catch (err) { /* next time */ }
        }

        // check any creeper within 6 blocks first (even if another mob is nearer), then nearest hostile, then an archer in sight
        // a slime or a magma cube in reach is swiped at where the bot stands, whatever it is doing, and never
        // gone after (skills.farCube)
        const cube = world.getNearestEntityWhere(bot, entity => (entity.name === 'slime' || entity.name === 'magma_cube') && skills.farCube(bot, entity), 3.2);
        if (cube && now - combat.strike_at >= 600) {
            combat.strike_at = now;
            await strike(bot, cube);
        }

        const near_creeper = world.getNearestEntityWhere(bot, entity => entity.name === 'creeper', 6);
        // a blaze shoots from far further than 16, from a platform there is no way to. An idle bot that has just
        // been hit looks that far for what did it, and gets out of its sight (with a bow it was shot at above)
        const near_archer = skills.archerInSight(bot, 16);
        const far_shooter = !near_archer && agent.isIdle() && now - bot.lastDamageTime < 5000 ? skills.archerInSight(bot, 40) : null;
        const archer_vis = near_archer ?? far_shooter;
        // (y1a) not a ghast or a phantom in the air: with no bow there is nothing to do about it but go on, and
        // "getting away" from a ghast that shoots 64 blocks took the bot off its bridge and back again each time
        // what is within 8 blocks is answered, and no further: going out to an enemy that is no danger where the
        // bot stands is a decision, and the model's. (y2e had an idle, armed bot go to what was within 24: it left
        // a house by its open door, and dug out of a shelter, to fight what could not reach it.)
        const seek = 8;
        const enemy = near_creeper ?? world.getNearestEntityWhere(bot, entity => mc.isHostile(entity) && !skills.aloft(bot, entity) && !skills.farCube(bot, entity) && entity.name !== 'phantom'
            && (entity.name !== 'creeper' || entity.position.distanceTo(bot.entity.position) < 8), seek) ?? archer_vis;
        if (!enemy) return null;
        // (from m5c) walled in, nothing reaches the bot. without a weapon, or hurt, it does not break out to fight
        // what stands outside (an enemy against the wall counts as a clear path, being within a block)
        const sheltered = skills.isSheltered(bot);
        if (sheltered && (!skills.hasMeleeWeapon(bot) || bot.health < 14)) return null;
        // walled in, it stays in whatever its health: it comes out when it is told to do something
        const come_out = false;
        if (agent.actions.currentActionLabel !== combat.action) {
            combat.action = agent.actions.currentActionLabel;
            combat.action_since = now;
        }
        const hurt = now - bot.lastDamageTime < 3000;
        const under_fire = hurt && !!archer_vis;
        // with no sword or axe, an archer or a creeper is not fought: the bot gets out of its sight or away
        // a busy bot is only taken off its work for that once it is hit or the enemy is close
        // (being cornered changes nothing here: fists do not get a bot out of that corner)
        const outmatched = skills.outmatched(bot, enemy) &&
            (agent.isIdle() || hurt || bot.entity.position.distanceTo(enemy.position) < 6);
        const bow_answer = !near_creeper && skills.canShoot(bot) && skills.archersInSight(bot, 24).length > 0;
        // (y2a) not to a blaze that hangs over a drop: isClearPath calls a bridge built out to it a way, and the
        // bot left the bridge it was on to build one toward the blaze
        // (z1) and not by a way that is no walk: down a hole, down a ladder, over a gap, round by a long tunnel. The
        // pathfinder finds those, and a bot that took one to a pack was among them with no way back. What is at
        // the end of such a way comes to the bot or stays where it is (world.isEasyPath)
        const path_clear = outmatched ? true : enemy !== far_shooter && !skills.inMidAir(bot, enemy) && await world.isEasyPath(bot, enemy, enemy === archer_vis ? 3 : 1); // a far shooter is not walked to. (z1) an archer is dropped down to as before: it does not come to the bot
        const unreachable_archer = !outmatched && !bow_answer && !!archer_vis && enemy === archer_vis && !path_clear && (agent.isIdle() || hurt);
        const clear = outmatched || path_clear || (bow_answer && enemy === archer_vis) || unreachable_archer || come_out;
        // (y1a) A bot on its way somewhere goes on under fire, hitting what it passes, in two cases. At a run: it
        // is out of an archer's range in seconds and harder to hit than one that stops in the open to fight
        // three of them. And when there is no answer to the shooter (no bow, no way to it): "getting away"
        // then took the bot off its bridge and back on, again and again, in the shooter's sight all the while.
        // Not when it is badly hurt: then it gets away as before
        // (y2a) Badly hurt it goes on all the same when there is nowhere near to get out of their sight: the way
        // back is through the same fire, and a bot that turned round at 7 health died on it
        // (in an archer's sight, hit in the last seconds or not: the next arrow is on its way)
        // Going on is for a way that is a run. Where the next steps dig or build, the bot stands with its back
        // to an archer it could walk up to: that one is fought first, as base does. Hurt as well, with nowhere
        // to hide and no running on, the fight is all there is, as when cornered: going on, it died at the work
        const travelling = !!archer_vis && TRAVEL.includes(agent.actions.currentActionLabel);
        const slow_ahead = travelling && !unreachable_archer && !!bot.pathfinder.workAhead?.();
        const exposed = travelling && bot.health < skills.RETREAT_HEALTH && skills.nowhereToHide(bot);
        const stand = exposed && slow_ahead && !outmatched;
        if (stand) combat.cornered_until = Math.max(combat.cornered_until, now + 10000);
        const go_on = travelling && !slow_ahead && (bot.health >= skills.RETREAT_HEALTH ? under_fire && (covered > 3.5 || now - combat.action_since < 2500 || unreachable_archer) // (the walk may have only just begun)
            : exposed);
        const retreat = flees && clear && (outmatched || (unreachable_archer && !go_on) || (bot.health < skills.RETREAT_HEALTH && now > combat.cornered_until && !go_on));
        // with a shield, a creeper is never passed by: a hit in passing only lights it, and walking on leaves the
        // blast at the bot's back. without a shield, a close or lit creeper is also stopped for so the bot backs off
        const off_hand = bot.inventory.slots[45];
        const has_shield = !!off_hand && off_hand.name.includes('shield');
        const creeper = !!near_creeper && (has_shield || bot.entity.position.distanceTo(near_creeper.position) < 5 || (near_creeper.metadata?.[16] ?? -1) > 0);
        // a bot that is busy and getting somewhere keeps going for walkers, hitting in passing;
        // but under active arrow fire or near a creeper it responds immediately before dropping to critical health
        if (!creeper && (!under_fire || go_on) && !retreat && !stand && !agent.isIdle() && (go_on || moving || !hurt || now - combat.action_since < 2000)) {
            if (enemy.name !== 'creeper' && now - combat.strike_at >= 600 && bot.entity.position.distanceTo(enemy.position) < 3.2) {
                combat.strike_at = now;
                await strike(bot, enemy);
            }
            return null;
        }
        if (retreat) {
            // fighting on at low health is how most deaths happen, so get away and recover instead
            return { owner: 'self_preservation', message: outmatched ? `Nothing to fight a ${enemy.name} with, getting away!` : enemy === far_shooter ? `A ${enemy.name} is shooting at me from far off, getting out of its sight!` : `Too hurt to fight, getting away from the ${enemy.name}!`, run: async () => {
                const escaped = await skills.avoidEnemies(agent.bot, enemy === far_shooter ? 44 : 24, outmatched && agent.isIdle() ? 30 : 15);
                // with nowhere to run, fighting is all that is left. not for a bot with nothing to fight with:
                // it goes on keeping out of sight and out of reach
                if (!escaped && !outmatched && !unreachable_archer) combat.cornered_until = Date.now() + 30000;
            } };
        }
        if (!goes) {
            // (z1) the bot does not go to its enemies. A creeper about to blow up is got away from, and whatever
            // else has come within reach is hit from where the bot stands
            const distance = bot.entity.position.distanceTo(enemy.position);
            if (creeper && flees && !has_shield && (distance < 5 || (near_creeper.metadata?.[16] ?? -1) > 0))
                return { owner: 'self_preservation', message: 'A creeper! Getting away from it.', run: async () => {
                    await skills.avoidEnemies(agent.bot, 12, 8);
                } };
            if (enemy.name !== 'creeper' && distance < 3.4 && now - combat.strike_at >= 600) {
                combat.strike_at = now;
                await strike(bot, enemy);
            }
            return null;
        }
        if (clear || creeper) {
            const cornered = Date.now() <= combat.cornered_until;
            return { owner: 'aggression', message: `Fighting ${enemy.name}!`, run: async () => {
                // (y2e) as far as the one there is a way to, and no further: the next is looked at when this is done
                await skills.defendSelf(agent.bot, Math.max(8, Math.min(seek, Math.ceil(bot.entity.position.distanceTo(enemy.position)) + 1)), cornered ? 0 : skills.RETREAT_HEALTH);
                combat.action = null; // whatever runs next is new, even the same action given again
            } };
        }
        return null;
    },
};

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
        description: 'Respond to drowning, burning, and damage at low health, and get away from enemies the bot should not fight. Interrupts all actions.',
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
            // (z1) and under open water it depends on how deep the bot is. A bot hunting fish twenty blocks down, with
            // the surface straight above it, was pulled out at 8 as if it were one block under: it drowned on the
            // way up. The air must cover the climb, at 1.8 blocks a second with 2 seconds over
            if (above_wet && air !== undefined && air < 16 && low === 8) {
                const depth = skills.waterDepthAbove(bot);
                if (depth > 5) low = Math.min(16, Math.max(8, Math.ceil((depth / 1.8 + 2) / 0.75)));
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
                // (z1) nor during an attack: it is under water because what it is after is, and it has the keys itself
                if (!bot.pathfinder.goal && !bot.targetDigBlock && !bot._miningBlock && agent.actions.currentActionLabel !== 'action:attack') {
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
            else if (Date.now() - bot.lastDamageTime < 3000 && (bot.health < 5 || bot.lastDamageTaken >= bot.health) && !bot.in_duel && !bot.shielding_creeper && !skills.isSheltered(bot) && !bot.towering && !(bot.no_break && skills.archerInSight(bot, 8))
                && !(TRAVEL.includes(agent.actions.currentActionLabel) && skills.nowhereToHide(bot))) { // (y2a) nor off a pillar it is building to get out of reach: a bot hit on its last jump up walked off the top into the pack. Nor out of a rush at an archer that attackEntity has chosen to see through. Nor off its way somewhere when it is shot at and there is nowhere to hide: it stood on its bridge and burned
                // (from m5c) not out of a fight with archers behind a shield, mid-creeper-block, or already walled in
                say(agent, 'I\'m dying!');
                execute(this, agent, async () => {
                    await skills.moveAway(bot, 20);
                });
            }
            else if (skills.shouldEatToHeal(bot) && Date.now() - (this.ate_at ?? 0) > 6000 && !world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), 3.5)
                && !(skills.archerInSight(bot, 24) && !(agent.actions.currentActionLabel === 'action:attack' && bot.health < 6))) { // (y1a) not in an archer's sight: a meal is 1.6 s standing still, and bots died at it three blocks from where they were going. (y2a) but in an attack under 6 health it eats all the same: a bot fought on at 2 health for ten seconds and died with bread in its pack
                // hurt, and not full enough for health to come back: eat at once, whatever is wasted. The
                // auto-eat waits for hunger to fall to where no food is lost, which is too late in a fight
                this.ate_at = Date.now();
                say(agent, 'Hurt. Eating to heal.');
                execute(this, agent, async () => {
                    await skills.eatToHeal(bot);
                });
            }
            else if (await combat.take(this, agent)) {
                // (z1) getting away from an enemy: see `combat`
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
            // (y2a) nor when walled in with mobs about: after 20 s in its shelter the bot dug itself out into the arrows
            if (agent.isIdle() || (skills.isSheltered(agent.bot) && world.getNearestEntityWhere(agent.bot, entity => mc.isHostile(entity), 16))) { 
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
        // (z1) the defence that does not move the bot. See `combat` above, and reflexes.js
        name: 'self_defense',
        description: 'Defend against enemies from where the bot stands: hit what comes within reach, shoot what is in sight, block with a shield. Does not go after them. Interrupts all actions.',
        interrupts: ['all'],
        on: true,
        active: false,
        update: async function (agent) {
            await combat.take(this, agent);
        }
    },
    {
        name: 'aggression',
        description: 'Go after nearby enemies and attack them. Interrupts all actions.',
        interrupts: ['all'],
        on: true,
        active: false,
        update: async function (agent) {
            await combat.take(this, agent);
        }
    },
    {
        name: 'hunting',
        description: 'Hunt nearby animals when idle.',
        interrupts: [],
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
        interrupts: [],
        on: true,
        active: false,

        wait: 2, // number of seconds to wait after noticing an item to pick it up
        update: async function (agent) {
            // the rule is skills.itemToCollect, which following uses too
            if (await skills.itemToCollect(agent.bot, this, this.wait)) {
                say(agent, `Picking up item!`);
                execute(this, agent, async () => {
                    await skills.pickupNearbyItems(agent.bot);
                });
            }
        }
    },
    {
        name: 'torch_placing',
        description: 'Place torches when idle and there are no torches nearby.',
        interrupts: [],
        on: true,
        active: false,
        cooldown: 5,
        last_place: Date.now(),
        update: function (agent) {
            if (world.shouldPlaceTorch(agent.bot)) {
                if (Date.now() - this.last_place < this.cooldown * 1000) return;
                execute(this, agent, async () => {
                    await skills.placeTorchHere(agent.bot);
                });
                this.last_place = Date.now();
            }
        }
    },
    {
        name: 'elbow_room',
        description: 'Move away from nearby players when idle.',
        interrupts: [],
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
        name: 'door_closing',
        description: 'Shut doors, gates and trapdoors behind you after going through them, and go shut ones left open within 10 blocks when idle.',
        interrupts: ['all'], // it interrupts nothing: a door is shut in passing, with one packet, while the action goes on
        on: true,
        active: false,
        last: 0,
        last_look: 0,
        tried: new Map(),
        update: function (agent) {
            const bot = agent.bot;
            if (!skills.watchDoors(bot)) return;
            const now = Date.now();
            if (now - this.last < 200) return;
            this.last = now;
            const me = bot.entity.position;
            // how far something is from the middle of a doorway, on the level, and whether it is at its height
            const flat = (position, door) => Math.hypot(position.x - door.x - 0.5, position.z - door.z - 0.5);
            const level = (position, door) => Math.abs(position.y - door.y) < 2;
            const inCell = (position, door) => position.y < door.y + 0.9 && position.y + 1.8 > door.y + 0.1;
            const occupied = (door) => Object.values(bot.entities).some(entity => entity !== bot.entity && entity.position
                && ['player', 'mob', 'hostile', 'animal', 'passive'].includes(entity.type) && flat(entity.position, door) < 0.9 && level(entity.position, door));
            // what the bot opened is put back as it was, once the bot is through it
            for (const [key, door] of bot.doors_used) {
                const block = bot.blockAt(door.position);
                const open = block && skills.closable(block) ? block.getProperties().open : undefined;
                // as it was again, and done with: but not before it has been seen changed, since the server's word
                // that it opened comes a moment after the bot's use of it
                if (open !== undefined && open !== door.open) door.changed = true;
                const restored = open === door.open && (door.changed || now - door.at > 2000);
                if (open === undefined || restored || now - door.at > 60000 || door.tries >= 3) { bot.doors_used.delete(key); continue; }
                if (open === door.open) continue;
                // through it: seen in the doorway, or now on the other side of it from where it was opened. A bot at
                // a sprint is in a doorway for less time than passes between two looks
                // a trapdoor is gone through up or down: in it is the bot's body across its cell
                const trap = skills.isTrapdoor(block);
                const here = flat(me, door.position) < 0.8 && (trap ? inCell(me, door.position) : level(me, door.position));
                const side = trap ? (me.y + 0.9 - door.position.y - 0.5) * door.from.y
                    : (me.x - door.position.x - 0.5) * door.from.x + (me.z - door.position.z - 0.5) * door.from.z;
                // a bot on the ladder under a trapdoor has its head in the trapdoor's cell long before it is through
                if ((here && !trap) || side < 0) door.entered = true;
                if (here) continue;
                // not gone through yet: it is left open for the walk that opened it, for a while
                if (!door.entered && now - door.at < 8000) continue;
                if ((!trap && flat(me, door.position) < 1.1) || me.distanceTo(door.position.offset(0.5, 0.5, 0.5)) > 4.5 || now - door.sent < 600) continue;
                if (occupied(door.position)) continue;
                door.sent = now;
                door.tries++;
                bot._activateBlock(block).catch(() => {});
            }
            // and, with nothing else to do, a door, gate or trapdoor someone left standing open within reach is shut
            if (!agent.isIdle() || now - this.last_look < 2000) return;
            this.last_look = now;
            const doors = bot.findBlocks({ matching: skills.closable, maxDistance: 10, count: 32 });
            for (const position of doors) {
                const block = bot.blockAt(position);
                const key = position.toString();
                if (!block || bot.doors_used.has(key) || now - (this.tried.get(key) ?? 0) < 10000) continue;
                const properties = block.getProperties(), trap = skills.isTrapdoor(block), door = block.name.endsWith('_door');
                if (door && properties.half !== 'lower') continue;
                // a door's frame says whether it stands open (see skills.standsOpen): a gate's or a trapdoor's own word is taken
                if (door ? !skills.standsOpen(bot, block) : properties.open !== true) continue;
                if (trap ? flat(me, position) < 0.8 && inCell(me, position) : flat(me, position) < 1.1) continue;
                if (occupied(position)) continue;
                // within reach it is shut from where the bot stands: further off, the bot walks over to it first
                if (me.distanceTo(position.offset(0.5, 0.5, 0.5)) <= 4) {
                    this.tried.set(key, now);
                    bot._activateBlock(block).catch(() => {});
                    return;
                }
                this.tried.set(key, now + 50000); // a walk that fails is not tried again for a minute
                execute(this, agent, async () => {
                    await skills.goToPosition(bot, position.x, position.y, position.z, 3);
                    const there = bot.blockAt(position);
                    if (bot.interrupt_code || !there || !skills.closable(there) || there.getProperties().open !== true) return;
                    if (bot.entity.position.distanceTo(position.offset(0.5, 0.5, 0.5)) > 4.5 || occupied(position)) return;
                    await bot._activateBlock(there).catch(() => {});
                });
                return;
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

// (y1a) the actions that are a walk to somewhere
const TRAVEL = ['action:goTo', 'action:moveAway', 'action:goToSurface'];

/** One hit on a mob within reach, with the best weapon carried, without turning or stopping what the bot is doing. */
async function strike(bot, entity) {
    try {
        // the hand is left alone while the pathfinder digs or builds with it
        if (!bot.targetDigBlock && !bot.pathfinder.isBuilding()) {
            const items = bot.inventory.items();
            const weapon = skills.bestWeapon(bot, false);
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

    isPaused(mode_name) {
        return !!modes_map[mode_name].paused;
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
        this.round = (this.round ?? 0) + 1;
        for (let mode of modes_list) {
            let interruptible = mode.interrupts.some(i => i === 'all') || mode.interrupts.some(i => i === _agent.actions.currentActionLabel);
            if (mode.on && !mode.paused && !mode.active && (_agent.isIdle() || interruptible)) {
                // a mode that throws is passed over this time: the ones after it still run
                try {
                    await mode.update(_agent);
                } catch (err) {
                    console.error(`Error in mode ${mode.name}:`, err);
                }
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
