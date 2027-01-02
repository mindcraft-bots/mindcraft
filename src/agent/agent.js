import { prepareConnection } from '../mindcraft/versions.js';
import { installPull } from './modules/pearl.js';
import { History } from './history.js';
import { Coder } from './coder.js';
import { VisionInterpreter } from './vision/vision_interpreter.js';
import { Prompter } from '../models/prompter.js';
import { initModes } from './modes.js';
import { initBot } from '../utils/mcdata.js';
import { watchAggro, isHostile } from './library/mobs.js';
import { installReflexes } from './reflexes.js';
import { containsLegacyCommand, parseLegacyCommand, parseCommandBlock, formatCommand, commandExists, executeCommand, isAction, blacklistCommands, buildCommand } from './commands/index.js';
import { ActionManager } from './action_manager.js';
import { routeTask, TaskPolicy, TaskLimit } from './task_policy.js';
import { parseModuleMessage } from './modules/spec.js';
import { SelfPrompter } from './self_prompter.js';
import { handleTranslation, handleEnglishTranslation } from '../utils/translator.js';
import { applyMinecraftHint } from './minecraft_lingo.js';
import { serverProxy, sendOutputToServer } from './mindserver_proxy.js';
import settings from './settings.js';
import { speak } from './speak.js';
import { log, validateNameFormat, handleDisconnection } from './connection_handler.js';

export class Agent {
    /**
     * @param {boolean} load_mem - take up the memory and history saved on disk.
     * @param {string} init_message - a system message the agent is prompted with once it is in the game.
     * @param {string} note - something the agent should know without being prompted for it: it is put in the
     *     recent behaviors log, and reaches the agent with its next prompt, whenever that comes.
     */
    async start(load_mem=false, init_message=null, note=null) {
        // messages from other bots (!messageBot) that wait for this agent's next prompt, and the ones that wake it
        this.bot_messages = [];
        this.bot_interrupts = [];
        this.bot_interrupt_timer = null;
        this.prompting = 0;
        // limits on interrupts, by the bot that sent them: {at, after}. prompts are numbered as they start, and a
        // turn has been taken since an interrupt once a prompt that started after it was handed over has finished
        this.bot_interrupted_by = {};
        this.prompts_started = 0;
        this.prompts_finished = 0;
        // what players said within settings.listen_cooldown of each other, waiting to be answered together
        this.player_messages = [];
        this.player_message_timer = null;
        // timers the agent set for itself with !setTimer: {seconds, message, at, handle}. Saved with the memory
        this.timers = [];
        this._disconnectHandled = false;

        // Initialize components
        this.taskPolicy = settings.task_only_ai === false ? null : new TaskPolicy(settings);
        this.actions = new ActionManager(this);
        this.prompter = new Prompter(this, settings.profile);
        this.name = (this.prompter.getName() || '').trim();
        console.log(`Initializing agent ${this.name}...`);
        
        // Validate Name Format
        // connection_handler now ensures the message has [LoginGuard] prefix
        const nameCheck = validateNameFormat(this.name);
        if (!nameCheck.success) {
            log(this.name, nameCheck.msg);
            process.exit(1);
            return;
        }
        
        this.history = new History(this);
        this.coder = new Coder(this);
        this.self_prompter = new SelfPrompter(this);
        await this.prompter.initExamples();

        let save_data = null;
        if (load_mem) {
            save_data = this.history.load();
        }
        this.blocked_actions = settings.blocked_actions;
        blacklistCommands(this.blocked_actions);

        console.log(this.name, 'logging into minecraft...');
        try {
            const connection = await prepareConnection(settings, this.name);
            log(this.name, 'Java ' + connection.targetVersion + (connection.close ? ' through local ViaProxy with ' + connection.version : ' direct'));
            this.bot = initBot(this.name, connection);
        } catch (err) {
            log(this.name, 'Connection setup failed. ' + err.message);
            process.exit(0);
            return;
        }
        watchAggro(this.bot);
        installReflexes(this.bot);
        
        // Connection Handler
        const onDisconnect = (event, reason) => {
            if (this._disconnectHandled) return;
            this._disconnectHandled = true;

            // Log and Analyze
            // handleDisconnection handles logging to console and server
            const { isFatal } = handleDisconnection(this.name, reason);
     
            process.exit(this.bot.entity && !isFatal ? 1 : 0);
        };
        
        // Bind events
        this.bot.once('kicked', (reason) => onDisconnect('Kicked', reason));
        this.bot.once('end', (reason) => onDisconnect('Disconnected', reason));
        this.bot.on('error', (err) => {
            if (String(err).includes('Duplicate') || String(err).includes('ECONNREFUSED')) {
                 onDisconnect('Error', err);
            } else {
                 log(this.name, `[LoginGuard] Connection Error: ${String(err)}`);
            }
        });

        initModes(this);

        this.bot.on('login', () => {
            console.log(this.name, 'logged in!');
            serverProxy.login();
            
            // Set skin for profile, requires Fabric Tailor. (https://modrinth.com/mod/fabrictailor)
            if (this.prompter.profile.skin)
                this.bot.chat(`/skin set URL ${this.prompter.profile.skin.model} ${this.prompter.profile.skin.path}`);
            else
                this.bot.chat(`/skin clear`);
        });
		const spawnTimeoutDuration = settings.spawn_timeout;
        const spawnTimeout = setTimeout(() => {
            const msg = `Bot has not spawned after ${spawnTimeoutDuration} seconds. Exiting.`;
            log(this.name, msg);
            process.exit(0);
        }, spawnTimeoutDuration * 1000);
        this.bot.once('spawn', async () => {
            try {
                clearTimeout(spawnTimeout);
                console.log('Initializing vision intepreter...');
                this.vision_interpreter = new VisionInterpreter(this, settings.allow_vision);

                // wait for a bit so stats are not undefined
                await new Promise((resolve) => setTimeout(resolve, 1000));
                
                console.log(`${this.name} spawned.`);
                this.clearBotLogs();
              
                this._setupEventHandlers(save_data, init_message, note);
                this.startEvents();
              
                await new Promise((resolve) => setTimeout(resolve, 10000));

            } catch (error) {
                console.error('Error in spawn event:', error);
                process.exit(0);
            }
        });
    }

    async _setupEventHandlers(save_data, init_message, note=null) {
        const ignore_messages = [
            "Set own game mode to",
            "Set the time to",
            "Set the difficulty to",
            "Teleported ",
            "Set the weather to",
            "Gamerule "
        ];
        
        const respondFunc = async (username, message) => {
            if (message === "") return;
            if (username === this.name) return;
            // bots talk to each other with !messageBot only: what another bot says in chat is not for this one
            if (serverProxy.isOtherAgent(username)) return;
            if (settings.only_chat_with.length > 0 && !settings.only_chat_with.includes(username)) return;
            try {
                if (ignore_messages.some((m) => message.startsWith(m))) return;

                this.shut_up = false;

                console.log(this.name, 'received message from', username, ':', message);

                let translation = /^[!/]/.test(message) ? message : await handleEnglishTranslation(message);
                await this.gatherMessage(username, translation);
            } catch (error) {
                console.error('Error handling message:', error);
            }
        }

		this.respondFunc = respondFunc;

        installPull(this, settings.only_chat_with);
        this.bot.on('whisper', (user, text) => {
            if (/^[!/]?(pull|pearl)(?:\s|$)/i.test(text.trim())) return;
            return respondFunc(user, text);
        });
        
        this.bot.on('chat', (username, message, translate) => {
            // the output of another player's command, like "[steve: Set the time to 1000]", looks like chat from them
            if (translate === 'chat.type.admin') return;
            // open chat is answered only by a bot that is the one agent in the game: with more, every one of them
            // would answer, so they are whispered to. An agent that is not in the game does not count
            if (serverProxy.getNumOtherAgents() > 0) return;
            respondFunc(username, message);
        });

        // Set up auto-eat
        this.bot.autoEat.options = {
            priority: 'foodPoints',
            startAt: 14,
            bannedFood: ["rotten_flesh", "spider_eye", "poisonous_potato", "pufferfish", "chicken"]
        };

        // (z1) not in a fight. A meal takes the sword out of the hand and stands the bot still for 1.6 s, and the
        // auto-eat started one at 14 food with a zombie in its face. It waits until nothing hostile is in reach
        // and no fight is on; a bot that is starving eats all the same
        const eat = this.bot.autoEat.eat;
        this.bot.autoEat.eat = async (...args) => {
            const bot = this.bot;
            if (bot.food > 6 && bot.entity) {
                if (bot.in_combat || this.actions.currentActionLabel === 'action:attack') return false;
                for (const id in bot.entities) {
                    const entity = bot.entities[id];
                    if (entity !== bot.entity && isHostile(entity) && entity.position.distanceTo(bot.entity.position) < 6) return false;
                }
            }
            return eat(...args);
        };

        if (!this.taskPolicy && save_data?.self_prompt) {
            if (init_message) {
                this.history.add('system', init_message);
            }
            await this.self_prompter.handleLoad(save_data.self_prompt, save_data.self_prompting_state);
        }
        if (!this.taskPolicy && save_data?.timers?.length) this.restoreTimers(save_data.timers);
        if (note) this.bot.modes.behavior_log += note + '\n';
        if (init_message) {
            await this.handleMessage('system', init_message, 2);
        }
        // with no message it says nothing, and waits to be spoken to
    }

    requestInterrupt() {
        this.bot.interrupt_code = true;
        this.bot.stopDigging();
        this.bot.collectBlock.cancelTask();
        this.bot.pathfinder.stop();
        this.bot.pvp.stop();
    }

    clearBotLogs() {
        this.bot.output = '';
        this.bot.interrupt_code = false;
    }

    shutUp() {
        this.shut_up = true;
        // a timer would wake it again
        for (const timer of this.timers) clearTimeout(timer.handle);
        this.timers = [];
        this.history.save();
        if (this.self_prompter.isActive()) {
            this.self_prompter.stop(false);
        }
    }

    async handleMessage(source, message, max_responses=null) {
        if (!source || !message) {
            console.warn('Received empty message from', source);
            return false;
        }

        const self_prompt = source === 'system' || source === this.name;
        const from_other_bot = serverProxy.isOtherAgent(source);

        if (!self_prompt && !from_other_bot) { // from a player, who can type commands the old way, like !stop
            const direct = parseModuleMessage(message);
            if (direct) {
                await this.runUserCommand(source, direct.error ? direct : buildCommand(direct.name, direct.params));
                return true;
            }
            const user_command_name = containsLegacyCommand(message);
            if (user_command_name) {
                if (!commandExists(user_command_name)) {
                    this.routeResponse(source, `Command '${user_command_name}' does not exist.`);
                    return false;
                }
                await this.runUserCommand(source, parseLegacyCommand(message), message);
                return true;
            }
        }

        if (this.taskPolicy) {
            if (self_prompt || from_other_bot) return false;
            const route = routeTask(message, source, this.name);
            if (!route) return false;
            if (route.name) {
                await this.runUserCommand(source, buildCommand(route.name, route.params));
                return true;
            }
            return this.runTask(source, route.task, message);
        }
        return this.answer(source, await handleEnglishTranslation(message), max_responses);
    }

    async runTask(source, kind, message) {
        this.shut_up = false;
        const work = async () => {
            // The schematic designer already uses a model. Skip the extra planning turn.
            if (kind === 'building') {
                const command = buildCommand('buildSchematic', { prompt: message });
                if (command.error) throw new TaskLimit(command.error);
                return this.executeUserCommand(source, command);
            }
            return this.answer(source, message);
        };
        try {
            return await (this.taskPolicy ? this.taskPolicy.run(kind, work) : work());
        } catch (err) {
            if (!(err instanceof TaskLimit)) throw err;
            this.routeResponse(source, err.message);
            return err.message;
        }
    }

    async answer(source, message, max_responses=null) {
        let used_command = false;
        let lastResult;
        max_responses ??= settings.max_commands ?? -1;
        if (max_responses === -1) max_responses = Infinity;
        if (this.taskPolicy) max_responses = Math.min(max_responses, this.taskPolicy.perTask);
        const self_prompt = source === 'system' || source === this.name;
        const from_other_bot = serverProxy.isOtherAgent(source);
        console.log('received message from', source, ':', message);
        if (!self_prompt && !from_other_bot) {
            message = applyMinecraftHint(message);
        }

        const checkInterrupt = () => this.self_prompter.shouldInterrupt(self_prompt) || this.shut_up ||
            (this.taskPolicy && !this.taskPolicy.current());
        
        let behavior_log = this.bot.modes.flushBehaviorLog().trim();
        if (behavior_log.length > 0) {
            const MAX_LOG = 500;
            if (behavior_log.length > MAX_LOG) {
                behavior_log = '...' + behavior_log.substring(behavior_log.length - MAX_LOG);
            }
            behavior_log = 'Recent behaviors log: \n' + behavior_log;
            await this.history.add('system', behavior_log);
        }

        // Handle other user messages
        await this.history.add(source, message);
        this.history.save();

        if (!self_prompt && this.self_prompter.isActive()) // message is from user during self-prompting
            max_responses = 1; // force only respond to this message, then let self-prompting take over
        for (let i=0; i<max_responses; i++) {
            if (checkInterrupt()) break;
            this.flushBotMessages();
            let history = this.history.getHistory();
            let res;
            this.prompting++;
            const prompt_number = ++this.prompts_started;
            try {
                res = await this.prompter.promptConvo(history);
                this.prompts_finished = Math.max(this.prompts_finished, prompt_number);
            } finally {
                this.prompting--;
            }

            if (checkInterrupt()) break;
            console.log(`${this.name} full response to ${source}: ""${res}""`);

            if (res.trim().length === 0) {
                console.warn('no response')
                break; // empty response ends loop
            }

            const command = parseCommandBlock(res);

            if (command) { // ends with a command block
                res = res.substring(0, command.end); // everything after the command is ignored
                await this.history.add(this.name, res);
                const pre_message = res.substring(0, command.start).trim();

                if (command.error) {
                    lastResult = command.error;
                    // a hallucinated command, bad JSON or wrong params: the model gets the error and tries again
                    console.warn('Agent wrote a bad command:', command.error);
                    if (pre_message.length > 0)
                        this.routeResponse(source, pre_message);
                    await this.history.add('system', command.error);
                    continue;
                }

                if (checkInterrupt()) break;
                this.self_prompter.handleUserPromptedCmd(self_prompt, isAction(command.commandName));

                this.routeResponse(source, pre_message, command);

                let execute_res = await executeCommand(this, command);
                lastResult = execute_res;
                const command_name = command.commandName;

                console.log('Agent executed:', command_name, 'and got:', execute_res);
                used_command = true;

                if (execute_res)
                    await this.history.add('system', execute_res);
                else
                    break;
                if (this.taskPolicy && (i + 1 >= max_responses || command_name === '!buildSchematic')) {
                    this.routeResponse(source, execute_res);
                    break;
                }
            }
            else { // conversation response
                lastResult = res;
                this.routeResponse(source, res);
                await this.history.add(this.name, res);
                break;
            }
            
            this.history.save();
        }
        this.history.save();

        return this.taskPolicy ? lastResult : used_command;
    }

    /**
     * Runs a command a player gave directly, typed in chat or picked in the MindServer page, without asking the model.
     * @param {string} source - who gave it.
     * @param {Object} command - from parseLegacyCommand or buildCommand.
     * @param {string} message - what they wrote, if they typed it. Defaults to a newAction's prompt.
     * @returns {Promise<string | undefined>} what the command reported.
     */
    async runUserCommand(source, command, message = null, controller = false) {
        if (!controller && ['!setPearl', '!pearl', '!pull', '!recover'].includes(command.commandName))
            return 'Use the private controller, or whisper pull from the registered player.';
        if (this.taskPolicy) {
            if (command.commandName === '!buildSchematic' && !command.params.schematic_file?.trim())
                return this.runTask(source, 'building', command.params.prompt);
            if (['!stop', '!stfu'].includes(command.commandName)) this.taskPolicy.cancel();
        }
        return this.executeUserCommand(source, command, message);
    }

    async executeUserCommand(source, command, message = null) {
        if (command.error) {
            this.routeResponse(source, command.error);
            return command.error;
        }
        this.routeResponse(source, `*${source} used ${command.commandName.substring(1)}*`);
        // the model does not see a command someone else runs on it. It is told with its next prompt, in the recent
        // behaviors log, or it would not know why it is standing still or has stopped talking
        this.bot.modes.behavior_log += `${source} ran the command ${formatCommand(command)} on you.\n`;
        if (command.commandName === '!newAction') {
            // the model only sees this one of the commands a player gives, since it writes the code from it
            await this.history.add(source, message ?? command.params.prompt);
        }
        const result = await executeCommand(this, command);
        if (result)
            this.routeResponse(source, result);
        return result;
    }

    /**
     * Says what the bot answered in the game chat.
     * @param {string} to_player - who it answers. Not used: every answer goes to open chat.
     * @param {string} message - what the bot said.
     * @param {Object} command - the command it used, if any, shown after the message as settings.show_command_syntax says.
     */
    async routeResponse(to_player, message, command=null) {
        if (this.shut_up) return;
        let command_text = '';
        if (command && settings.show_command_syntax === 'full')
            command_text = `*${formatCommand(command)}*`;
        else if (command && settings.show_command_syntax === 'shortened')
            command_text = `*used ${command.commandName.substring(1)}*`;

        if (message || command_text)
            this.openChat(message, command_text);
    }

    /**
     * Says something in the game chat.
     * @param {string} message - translated to the chat language.
     * @param {string} untranslated - added after the message as it is, like the command used.
     */
    async openChat(message, untranslated='') {
        let to_translate = message;
        message = [(await handleTranslation(to_translate)).trim(), untranslated].filter(s => s).join(' ');
        // newlines are interpreted as separate chats, which triggers spam filters. replace them with spaces
        message = message.replaceAll('\n', ' ');

        if (settings.only_chat_with.length > 0) {
            for (let username of settings.only_chat_with) {
                this.bot.whisper(username, message);
            }
            sendOutputToServer(this.name, message);
        }
        else {
            if (settings.speak) {
                speak(to_translate, this.taskPolicy ? 'system' : this.prompter.profile.speak_model);
            }
            if (settings.chat_ingame) {
                const limit = settings.max_ingame_chat_chars;
                this.bot.chat(message.length > limit && limit > 0 ? message.substring(0, limit - 3) + '...' : message);
            }
                sendOutputToServer(this.name, message);
        }
    }

    startEvents() {
        // Custom events
        this.bot.on('time', () => {
            if (this.bot.time.timeOfDay == 0)
            this.bot.emit('sunrise');
            else if (this.bot.time.timeOfDay == 6000)
            this.bot.emit('noon');
            else if (this.bot.time.timeOfDay == 12000)
            this.bot.emit('sunset');
            else if (this.bot.time.timeOfDay == 18000)
            this.bot.emit('midnight');
        });

        let prev_health = this.bot.health;
        this.bot.lastDamageTime = 0;
        this.bot.lastDamageTaken = 0;
        this.bot.on('health', () => {
            if (this.bot.health < prev_health) {
                this.bot.lastDamageTime = Date.now();
                this.bot.lastDamageTaken = prev_health - this.bot.health;
            }
            prev_health = this.bot.health;
        });
        // Logging callbacks
        this.bot.on('error' , (err) => {
            console.error('Error event!', err);
        });
        // Use connection handler for runtime disconnects
        this.bot.on('end', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('death', () => {
            this.actions.cancelResume();
            this.actions.stop();
        });
        // what the bot was doing in the seconds before it died, written to the log with its name: where it
        // was, what was running, what its controls were set to and what its modes last said. The log's other
        // lines carry no name, so a death could not be laid at any mode's door
        const box = [];
        const boxed = setInterval(() => {
            const bot = this.bot;
            if (!bot?.entity) return;
            const p = bot.entity.position, v = bot.entity.velocity;
            const keys = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'].filter(key => bot.controlState?.[key]).map(key => key[0] === 's' ? key.substring(0, 2) : key[0]).join('');
            const feet = bot.blockAt(p)?.name ?? '?', under = bot.blockAt(p.offset(0, -1, 0))?.name ?? '?';
            box.push(`${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)} v${v.x.toFixed(1)},${v.y.toFixed(1)},${v.z.toFixed(1)} ${bot.entity.onGround ? 'G' : 'a'} hp${Math.round(bot.health)} [${this.actions.currentActionLabel || 'idle'}] keys:${keys || '-'} ${bot.pathfinder?.isMoving?.() ? 'pf' : ''}${bot.targetDigBlock ? ' dig:' + bot.targetDigBlock.name : ''} on:${under} in:${feet} next:${bot.pathfinder?.nextStep?.() ?? ''}${bot._last_say ? ' say:' + bot._last_say : ''}`);
            bot._last_say = null;
            if (box.length > 40) box.shift();
        }, 250);
        this.bot.once('end', () => clearInterval(boxed));
        this.bot.on('death', () => {
            console.log(`DEATHBOX ${this.name}\n  ` + box.join('\n  '));
            box.length = 0;
        });
        this.bot.on('kicked', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('messagestr', async (message, _, jsonMsg) => {
            if (jsonMsg.translate && jsonMsg.translate.startsWith('death') && message.startsWith(this.name)) {
                console.log('Agent died: ', message);
                let death_pos = this.bot.entity.position;
                let death_pos_text = null;
                if (death_pos) {
                    death_pos_text = `x: ${death_pos.x.toFixed(2)}, y: ${death_pos.y.toFixed(2)}, z: ${death_pos.z.toFixed(2)}`;
                }
                let dimention = this.bot.game.dimension;
                this.handleMessage('system', `You died at position ${death_pos_text || "unknown"} in the ${dimention} dimension with the final message: '${message}'. Previous actions were stopped and you have respawned.`);
            }
        });
        this.bot.on('idle', () => {
            this.bot.clearControlStates();
            this.bot.pathfinder.stop(); // clear any lingering pathfinder
            this.bot.modes.unPauseAll();
            setTimeout(() => {
                if (this.isIdle()) {
                    this.actions.resumeAction();
                }
            }, 1000);
        });

        // This update loop ensures that each update() is called one at a time, even if it takes longer than the interval
        const INTERVAL = 300;
        let last = Date.now();
        setTimeout(async () => {
            while (true) {
                let start = Date.now();
                // one error in a mode or the self prompter ended this loop for good, and with it every mode
                try {
                    await this.update(start - last);
                } catch (err) {
                    console.error('Error in the agent update loop:', err);
                }
                let remaining = INTERVAL - (Date.now() - start);
                if (remaining > 0) {
                    await new Promise((resolve) => setTimeout(resolve, remaining));
                }
                last = start;
            }
        }, INTERVAL);

        this.bot.emit('idle');
    }

    async update(delta) {
        await this.bot.modes.update();
        this.self_prompter.update(delta);
    }

    /**
     * Takes what a player said. The model is asked settings.listen_cooldown milliseconds after the first message,
     * with everything said in that time before it as one prompt, so that several messages in a row cost one
     * answer and not one each. A command a player typed (like !stop) is not held back, and with a cooldown of 0
     * nothing is.
     */
    gatherMessage(source, message) {
        if (this.taskPolicy || parseModuleMessage(message)) return this.handleMessage(source, message);
        const cooldown = settings.listen_cooldown ?? 1000;
        if (!(cooldown > 0) || containsLegacyCommand(message)) return this.handleMessage(source, message);
        this.player_messages.push({ source, message });
        this.player_message_timer ??= setTimeout(async () => {
            this.player_message_timer = null;
            const messages = this.player_messages.splice(0);
            const last = messages.pop();
            if (!last) return;
            try {
                // the earlier ones go into the history as they were said, and the last one is what gets answered
                for (const m of messages) await this.history.add(m.source, m.message);
                await this.handleMessage(last.source, last.message);
            } catch (error) {
                console.error('Error handling message:', error);
            }
        }, cooldown);
    }

    /**
     * What this agent is doing, as other bots are told: 'acting' with the action's name, 'thinking' while the model
     * is writing its next turn, or 'idle', when nothing will prompt it again until something wakes it.
     * @returns {{status: string, action?: string}}
     */
    getStatus() {
        if (!this.isIdle()) return { status: 'acting', action: (this.actions.currentActionLabel || 'an action').replace(/^(action|mode):/, '') };
        if (this.prompting > 0) return { status: 'thinking' };
        if (this.self_prompter.isActive()) return { status: 'acting', action: 'its goal' };
        return { status: 'idle' };
    }

    /**
     * Takes a message another bot sent with !messageBot. Without interrupt it waits for this agent's next prompt and
     * wakes nothing. With interrupt the agent is prompted with it, after a short wait in which more of them are
     * gathered into the one prompt. Whatever the agent is doing goes on until it decides otherwise.
     *
     * One bot can not keep waking another: its interrupt is refused, and the message waits like any other, until
     * this agent has taken a turn since that bot's last interrupt, and until the cooldown since it has passed
     * (settings.bot_interrupt_cooldown_secs, 30 by default). The cooldown is what slows two bots that answer each
     * other's interrupts with interrupts.
     * An agent that was told to be quiet (stfu) takes no interrupt at all, until a player speaks to it again.
     * @returns {{status: string, action?: string, refused?: string, wait?: number}} what the agent was doing, for
     *   the sender, and for an interrupt that was refused why: 'quiet', 'turn' or 'cooldown', with the seconds
     *   left of the cooldown.
     */
    receiveBotMessage(from, message, interrupt) {
        const state = this.getStatus();
        if (interrupt && this.shut_up) {
            state.refused = 'quiet';
        } else if (interrupt) {
            const last = this.bot_interrupted_by[from];
            const cooldown = (settings.bot_interrupt_cooldown_secs ?? 30) * 1000;
            if (last && !(last.after !== null && this.prompts_finished > last.after)) {
                state.refused = 'turn';
            } else if (last && Date.now() - last.at < cooldown) {
                state.refused = 'cooldown';
                state.wait = Math.ceil((cooldown - (Date.now() - last.at)) / 1000);
            }
        }
        if (!interrupt || state.refused) {
            this.bot_messages.push({ from, message });
            return state;
        }
        this.bot_interrupted_by[from] = { at: Date.now(), after: null };
        this.bot_interrupts.push({ from, message });
        this.bot_interrupt_timer ??= setTimeout(() => {
            this.bot_interrupt_timer = null;
            const interrupts = this.bot_interrupts.splice(0);
            // from here on a prompt that starts has these in it
            for (const m of interrupts) if (this.bot_interrupted_by[m.from]) this.bot_interrupted_by[m.from].after = this.prompts_started;
            if (interrupts.length === 0) return;
            if (this.shut_up) {
                // told to be quiet while these were being gathered: they wait like any other message
                this.bot_messages.push(...interrupts);
                return;
            }
            // what was waiting for the next prompt came first, so it is given first, in the same message
            const waiting = this.waitingBotMessages();
            const lines = interrupts.map(m => `Interrupting message from bot ${m.from}: "${m.message}"`);
            if (waiting) lines.unshift(waiting);
            lines.push('Your reply text is not sent to a bot. To answer one, use the messageBot command.');
            this.handleMessage('system', lines.join('\n'));
        }, 2000);
        return state;
    }

    /**
     * Starts a timer that prompts the agent with its message when it runs out. At most three run at once.
     * @returns {{error?: string, running: {message: string, left: number}[]}} the timers that are running, with the
     *   seconds each has left, and why this one was not started if it was not.
     */
    setTimer(seconds, message) {
        const running = () => this.timers.map(t => ({ message: t.message, left: Math.max(0, Math.ceil((t.at + t.seconds * 1000 - Date.now()) / 1000)) }));
        if (this.timers.length >= 3) return { error: 'Three timers are running already, which is the most there can be.', running: running() };
        this.startTimer({ seconds, message, at: Date.now() });
        this.history.save();
        return { running: running() };
    }

    /**
     * Runs a timer from the time it was set at, which may be before a restart. One whose time ran out while the
     * agent was down goes off a few seconds after it is back, and says how late it is.
     * @param {{seconds: number, message: string, at: number}} timer
     */
    startTimer(timer) {
        const left = timer.at + timer.seconds * 1000 - Date.now();
        timer.handle = setTimeout(() => {
            this.timers = this.timers.filter(t => t !== timer);
            if (this.shut_up) {
                this.history.save();
                return;
            }
            const late = left < 0 ? ` (it ran out ${Math.round(-left / 1000)} seconds ago, while you were restarting)` : '';
            this.handleMessage('system', `Timer completed after ${timer.seconds} seconds${late} with message: "${timer.message}"`);
        }, left < 0 ? 5000 : left);
        this.timers.push(timer);
    }

    /** Starts the timers that were running when the agent's memory was last saved. */
    restoreTimers(saved) {
        for (const { seconds, message, at } of saved.slice(0, 3)) {
            if (Number.isFinite(seconds) && Number.isFinite(at) && typeof message === 'string')
                this.startTimer({ seconds, message, at });
        }
        console.log(`Restored ${this.timers.length} timer(s) from memory.`);
    }

    /** Takes the messages that waited for the next prompt, as one line of text. Empty if there are none. */
    waitingBotMessages() {
        if (this.bot_messages.length === 0) return '';
        // a long backlog is cut to its newest ten
        const all = this.bot_messages.splice(0);
        const messages = all.slice(-10);
        const earlier = all.length - messages.length;
        return 'Messages from other bots since your last turn' + (earlier ? ` (the newest ${messages.length}, ${earlier} earlier not shown)` : '') + ': '
            + messages.map(m => `${m.from}: "${m.message}"`).join(', ');
    }

    /** Puts the messages that waited for the next prompt into the history, as one system message. */
    flushBotMessages() {
        const waiting = this.waitingBotMessages();
        if (waiting) this.history.add('system', waiting);
    }

    isIdle() {
        // an action that is waiting for another to stop is about to run: the gap between the two is not idleness
        return !this.actions.executing && !this.actions.waiting;
    }
    

    cleanKill(msg='Killing agent process...', code=1) {
        this.history.add('system', msg);
        this.bot.chat(code > 1 ? 'Restarting.': 'Exiting.');
        this.history.save();
        process.exit(code);
    }
}
