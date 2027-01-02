<h1 align="center">🧠mindcraft⛏️</h1>
<h1 align="center">
  <a href="https://trendshift.io/repositories/14816" target="_blank"><img src="https://trendshift.io/api/badge/repositories/14816" alt="mindcraft-bots%2Fmindcraft | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</h1>

<p align="center">Crafting minds for Minecraft with LLMs and <a href="https://prismarinejs.github.io/mineflayer/#/">Mineflayer!</a></p>

<p align="center">
  <a href="https://github.com/mindcraft-bots/mindcraft/blob/main/FAQ.md">FAQ</a> | 
  <a href="https://discord.gg/mp73p35dzC">Discord Support</a> | 
  <a href="https://www.youtube.com/watch?v=gRotoL8P8D8">Video Tutorial</a> | 
  <a href="https://kolbynottingham.com/mindcraft/">Blog Post</a> | 
  <a href="https://mindcraft-minecollab.github.io/index.html">Paper Website</a> | 
  <a href="#minecollab">MineCollab</a>
</p>

> [!Caution]
Do not connect this bot to public servers with coding enabled. This project allows an LLM to write/execute code on your computer. The code is sandboxed, but still vulnerable to injection attacks. Code writing is disabled by default, you can enable it by setting `allow_insecure_coding` to `true` in `settings.js`. Ye be warned.

## Discord controller

The optional Discord process connects to the running dashboard on localhost. It shares the dashboard's agents, commands, settings, modes, sessions and records. Keep MindServer on localhost. No inbound Discord webhook or public dashboard is needed.

1. Use Node 22 or 24 for the Discord process. Run `npm install` in this folder. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications). Follow [Discord's installation guide](https://docs.discord.com/developers/quick-start/getting-started) for **Guild Install** with the `bot` and `applications.commands` scopes. Give the bot Manage Channels, View Channel, Read Message History, Send Messages, Embed Links and Attach Files. It uses the Guilds intent only.
2. If you don't have a local `.env` file, copy `.env.example` to `.env` beside `settings.js`. Set `DISCORD_TOKEN` to the bot token, `DISCORD_GUILD_ID` to the server ID, and `DISCORD_USER_IDS` to a comma-separated list of trusted operator IDs. Keep channel IDs blank for automatic setup. Never paste the token in chat or commit the file. The controller reads the file at startup. Environment variables take precedence.
3. Run `npm start` with Minecraft running, or `npm start -- --stopped` to register the agents without joining a game. In another terminal run `npm run discord`. If you use a custom port, set the same `MINDSERVER_PORT` for both processes.
4. Run **/setup** in the configured server as a listed operator with Manage Server. It creates a private Mindcraft category with **#mindcraft-control**, **#mindcraft-logs** and **#minecraft-chat**. The controller stores generated IDs in `discord-state.json`. Keep this local file so another setup can reuse the channels and refresh the button message. Repeating setup can replace a deleted channel or button message. For a manually configured server, set `DISCORD_CHANNEL_ID` and optionally `DISCORD_LOG_CHANNEL_ID` instead of running setup.
5. Click **Open dashboard** or run **/mindcraft** in the control channel. Only listed users can operate the panel. They have dashboard-level control, including changing the server, model, AI restrictions and code settings. Give access only to people you trust to administer the host.

The logs channel mirrors live agent output and connection changes. Server administrators can still see private channels. Logs may contain sensitive information. The mirror batches messages, disables mentions and can shorten or skip lines during bursts.

Choose an agent and **Refresh** for health, food, location and current action. **Stop action** interrupts work. **Disconnect** stops that agent's process. **Commands** reads the agent's current command list and opens parameter forms. For targets, try `player:Alex` or `12,64,-3`. **Camera** requests a single frame using the dashboard renderer without asking an AI model. It requires the optional rendering dependencies. **Schematics** builds designs already saved or uploaded through the dashboard.

**Game chat** shows the ten most recent Minecraft messages for the selected agent. **Ask agent** sends text through the dashboard chat path. Set the sender to your in-game username for requests like `follow me`. **Settings** edits one field at a time. Changes restart connected agents and apply to disconnected agents on their next start. Values that exceed the Discord form limit or look like credentials must be edited locally. Use **Sessions** to save changes across MindServer restarts. Loading a save replaces the working session for all agents. **Logs** browses agent output, all-agent output, history, bot conversations and the local console log. Long entries are shortened in Discord. Original logs stay under `bots/`.

## Java connections

Use Settings to set the Minecraft host and port. Leave `minecraft_version` on `auto` for a server that answers status pings. Mindcraft checks the protocol when each agent connects. You can also enter a release such as `1.16.5` or `26.3`.

Java releases from 1.16 through 26.1.x use Mineflayer directly. Versions 26.2 through 26.4.1 use a local [ViaProxy 3.5.1](https://github.com/ViaVersion/ViaProxy/releases/tag/v3.5.1) process with a 1.21.11 client. Install Java 21 or newer on PATH. First use downloads the pinned jar from GitHub and checks its SHA-256 before starting it. Each agent gets a separate loopback port. The proxy detects the backend version using its status response. Firewalls, required mods and server rules can still prevent login. Newer blocks can appear as substitutes. Seed lookups still require a matching vanilla 1.21.11 world.

For a Microsoft-authenticated server, use an account with Java Edition access that is available to this agent. Keep sign-in codes, passwords and account files out of Discord and logs.

- For a direct connection, set `auth` to `microsoft` and follow Mineflayer's local sign-in prompt.
- For a translated connection, disconnect the agent and run `npm run minecraft:login -- gemini` in the project folder. Substitute the agent's name if different. In ViaProxy, open **Accounts**, add the Microsoft account, finish sign-in and close the window without starting the proxy. In the agent's **Settings**, set `auth` to `microsoft` and `viaproxy_account` to `0` for the first account. Then choose **Connect**. Keep the ignored `tmp/viaproxy/<agent>/` directory private. It stores the local account data. Deleting it requires another sign-in.
- Use `offline` only when the server accepts offline accounts. Save a dashboard session to retain your settings after a restart.

## Minecraft controls

In **#minecraft-chat**, listed operators can read player chat, whispers and server replies. The channel also accepts the same controls as **#mindcraft-control**. Discord administrators may see all mirrored messages. Ordinary Discord messages stay in Discord. Send one line at a time using the buttons or slash commands. The agent needs the relevant server permissions. These sends skip AI and are limited to one line per 750 ms per agent.

| Button | Discord example | Effect |
| --- | --- | --- |
| Say | `/chat text:Hello everyone` | Public chat as the agent |
| Whisper | `/msg player:Alex text:Meet at base` | Minecraft private message |
| Game command | `/gamecmd command:/list` | Submit a server command |
| Game chat | `/dashboard page:game` | Review recent messages |
| Modules | `/modules` | Open direct controls, edit presets and stop actions |

In the private Discord controls channel, use the launcher buttons or the commands below. Set `agent` when multiple agents are online. These commands use local Minecraft actions. Requesting a new design with `/build design` uses the model and counts against the AI budget.

| Task | Discord | In-game chat |
| --- | --- | --- |
| Register a chamber switch | `/setpearl name:base x:12 y:64 z:-5 author:Alex` | Join as Alex before registration |
| Trigger the switch | `/pull name:base` | `/msg gemini pull` or `/msg gemini pull base` |
| Upload a design | `/upload file:` and attach the file | Use the dashboard to preview it |
| Build a design | `/build file:` and attach the file | `!buildSchematic("cabin", "cabin.json")` for a saved design |
| Buy from multiple villagers | `/trade item:minecraft:bread amount:10 pay:emerald limit:1 continuous:true` | `!trade minecraft:bread 10 emerald 1 true` |
| Buy every affordable Mending book | `/trade item:enchanted_book[mending=1] amount:all limit:20 continuous:true` | `!trade mending all emerald 20 true` |
| Harvest and replant | `/farm crop:carrots amount:32 radius:16` | `!farm carrots 32 16` |
| Mine loaded ore | `/mine ore:diamond amount:3` | `!mine diamond 3` |
| Predict nearby ore positions | `/mine ore:diamond amount:10 mode:locate` | `!mine diamond 10 locate` |
| Prioritize a verified prediction | `/mine ore:iron amount:4 mode:seed` | `!mine iron 4 seed` |
| Predict a structure | `/locate structure:village` | `!locate village` |
| Stop | `/basic action:stop` | `!stop` |

`/dashboard` opens the agent panel. Choose a page such as `settings`, `logs`, `modes` or `commands`. Use `/control action:status` to check a connection. Other control actions include `connect`, `disconnect`, `restart` and `stop`. Use `/command name:goTo` to open a command form by name. Commands without parameters run immediately.

`/basic` includes inventory, stats, nearby entities and blocks, chest inspection, sleep, stay, follow, travel, equip, consume, crafting, smelting, giving and collecting. Use `target:player:Alex` for follow and `target:12,64,-3` for travel. You can also use the **Commands** forms.

**Minecraft chat.** Set `only_chat_with` to your trusted Minecraft usernames. An empty list accepts commands from everyone. With vanilla Java, use `!farm carrots` or whisper `/msg gemini /farm carrots`. Replace `gemini` with the agent's username. A whisper targets one agent when several are connected. Vanilla servers intercept bare slash commands. To type `/farm carrots` directly on a Paper or Spigot server, install the optional plugin below.

**Chambers.** Select **Set Pearl** while the approved player is online. Use the exact coordinates of the button or hand-operated trapdoor. The agent saves the server, dimension, switch type and approved player name and UUID. Leaving the author blank disables whisper access for that chamber. The old `/pearl` controller command still works for controller-only bindings. Re-register after changing worlds or LAN ports.

The approved player can whisper `/msg gemini pull` for their most recent binding. Add the chamber name to select another. With a nonempty `only_chat_with` list, include that player too. Public messages cannot trigger this action. The server must supply player identity in vanilla whisper metadata. Offline servers can allow impersonation, so use authenticated servers for identity assurance. The controller can also use **Pull**. The agent uses Mineflayer's A* planner, checks line of sight and verifies the switch changed. Teleportation requires a working chamber with a loaded pearl.

**Building.** Attach a file to `/build` for immediate construction. **Upload schematic** and `/upload` save a file up to 8 MiB for later review under **Schematics**. The agent walks, equips items, clicks reachable faces and verifies requested states. Choose a clear site and provide access to upper layers. Unsupported blocks, special interactions and complex redstone may leave a partial build. Check reported coordinates. A failed design request leaves a fallback for review.

By default missing materials pause construction. With `/mode name:cheat enabled:true`, a survival bot missing materials requests creative mode, takes needed block types in empty inventory slots, and requests survival again after the build. The server must grant game-mode permission. A bot already in creative stays in creative. Check its game mode if disconnected during a build. Cheat mode affects other skills too, so turn it off after use.

**Trading and farming.** Trade amounts count offer uses. A two-bread offer used ten times gives twenty bread. The price cap applies per use to the first item. Enchanted books can also cost one ordinary book each. Use `amount:all` for current stock. With `continuous:true` the agent moves to the next merchant and tries up to 32 villagers within 48 blocks. It stops for exhausted supplies, full inventory or unconfirmed results. It does not wait for restocks. Farming sweeps ripe plots row by row, reversing direction after each row. Carry spare planting items and leave inventory space.

**Recovery.** Use **Clear exit** or `/recover` to try moving out. If boxed in, the bot can remove up to two adjacent terrain blocks above a stable floor. Automatic recovery ignores seed searches and trading windows and avoids digging during farming, trading, pearl operation or building. Switch it off with `/mode name:unstuck enabled:false`.

### Local seed predictions

Set `world_seed` under **Settings** to the signed numeric Java seed, keeping every digit. Leave it blank to disable lookups. Save the session to persist changes. Changing worlds requires changing this field. This feature assumes default vanilla Java 1.21.11 generation. Modified generation, older chunks, mined ores and different seeds can give different results.

The agent starts a separate local JVM, waits for vanilla generation and shuts it down after each request. It uses an isolated reference world, the agent's dimension and its current position. Ore prediction reads nine chunks. Mining first checks the predicted block in the connected world and applies the existing mining safety checks. Structure results give X and Z. No server operator rights are needed in your game. The first lookup can take a few minutes. Local caches under `tmp/vanilla-1.21.11/runtime` and session settings contain seed data.

On a fresh install, use Java 21 and put the [official Java 1.21.11 server jar](https://piston-data.mojang.com/v1/objects/64bb6d763bed0a9f1d632ec347938594144943ed/server.jar) in `tmp/vanilla-1.21.11/server.jar`. Read the [Minecraft EULA](https://www.minecraft.net/eula). Only if you agree, create `tmp/vanilla-1.21.11/eula.txt` containing `eula=true`. See [Mojang's server page](https://www.minecraft.net/en-us/download/server). Use a dedicated folder for this disposable server.

Run `node tests/agent/run-modules.js` to test the modules on loopback port 25641. The test harness changes terrain and spawns fixtures in its own test world. It uses a separate directory from the reference world.

### Optional in-game slash commands

With a Java 21 JDK and a Spigot 1.21.11 API jar, run `./services/minecraft-commands/build.ps1 -ApiJar ./tmp/spigot-api.jar` in PowerShell. Copy `tmp/MindcraftCommands.jar` into your Paper or Spigot server's `plugins` directory and restart that server. Set `agent` in `plugins/MindcraftCommands/config.yml` to the bot's username and restart after changing it. The plugin forwards `/farm`, `/trade`, `/mine`, `/pearl name` and `/findstructure` as player whispers. Permission `mindcraft.control` defaults to operators. The agent's chat allowlist and chamber approval also apply.

## Task-only AI

Task-only mode is on by default, including for older sessions without this setting. The five AI buttons are **Farm**, **Build**, **Mine**, **Cut wood** and **Trade**. Minecraft chat and the dashboard recognize English requests such as `harvest wheat`, `build a barn`, `mine 12 iron ore`, `chop 16 oak logs` and `trade with a villager`. Building goes directly to schematic design. Use a specific task button if your wording is missed.

Simple requests such as `stop`, `follow me`, `go to 10 64 -5`, `inventory`, `stay`, `sleep` and `equip iron_sword` run locally. Unrecognized chat is ignored. Direct commands like `!collectBlocks("oak_log", 8)` and saved schematics run without reasoning. A direct `!buildSchematic` without a file uses the design model. Set `only_chat_with` to trusted Minecraft usernames to limit who can request tasks in game.

| Setting | Default | Effect |
| --- | --- | --- |
| `task_only_ai` | `true` | Turning it off restores the original unrestricted conversation and background AI behavior and bypasses these task limits. |
| `ai_requests_per_minute` | `6` | Rolling 60-second allowance per running agent. |
| `ai_requests_per_task` | `3` | Maximum model calls per task, also subject to `max_commands` for planning turns. |

Set either numeric limit to zero to disable AI tasks. One AI task runs at a time per agent. Failed calls count. Limits reset when the agent process restarts and count Mindcraft model calls, not provider SDK transport retries. During task-only operation greetings, timers, automatic events, embedding selection and memory compaction make no model calls. Memory keeps recent text locally. Speech uses the system voice. Self-prompting goals, generated code and AI vision commands are disabled. Optional language translation still uses the configured translation service.

# Getting Started
## Requirements

- [Minecraft Java Edition](https://www.minecraft.net/en-us/store/minecraft-java-bedrock-edition-pc) (see [Java connections](#java-connections))
- [Node.js Installed](https://nodejs.org/) (Node v18 or v20 LTS recommended. Node v24+ may cause issues with native dependencies)
- At least one API key from a supported API provider. See [supported APIs](#model-customization). OpenAI is the default.

> [!Important]
> If installing node on windows, ensure you check `Automatically install the necessary tools`
>
> If you encounter `npm install` errors on macOS, see the [FAQ](FAQ.md#common-issues) for troubleshooting native module build issues

## Install and Run

1. Make sure you have the requirements above.

2. Download the [latest release](https://github.com/mindcraft-bots/mindcraft/releases/latest) and unzip it, or clone the repository.

3. Rename `keys.example.json` to `keys.json` and fill in your API keys (you only need one). The desired model is set in `andy.json` or other profiles. For other models refer to the table below.

4. In terminal/command prompt, run `npm install` from the installed directory

5. Start a minecraft world and open it to LAN on localhost port `55916`

6. Run `node main.js` from the installed directory

If you encounter issues, check the [FAQ](https://github.com/mindcraft-bots/mindcraft/blob/main/FAQ.md) or find support on [discord](https://discord.gg/mp73p35dzC). We are currently not very responsive to github issues. To run tasks please refer to [Minecollab Instructions](minecollab.md#installation)


# Configuration
## Model Customization

You can configure project details in `settings.js`. [See file.](settings.js)

You can configure the agent's name, model, and prompts in their profile like `andy.json`. The model can be specified with the `model` field, with values like `model: "gemini-2.5-pro"`. You will need the correct API key for the API provider you choose. See all supported APIs below.

<details>
<summary><strong>⭐ VIEW SUPPORTED APIs ⭐</strong></summary>

| API Name | Config Variable| Docs |
|------|------|------|
| `openai` | `OPENAI_API_KEY` | [docs](https://platform.openai.com/docs/models) |
| `google` | `GEMINI_API_KEY` | [docs](https://ai.google.dev/gemini-api/docs/models/gemini) |
| `anthropic` | `ANTHROPIC_API_KEY` | [docs](https://docs.anthropic.com/claude/docs/models-overview) |
| `claude-code` (your Claude plan, through a signed in [Claude Code](https://claude.com/claude-code) CLI) | n/a | `claude-code/sonnet`, `opus`, `haiku` |
| `xai` | `XAI_API_KEY` | [docs](https://docs.x.ai/docs) |
| `deepseek` | `DEEPSEEK_API_KEY` | [docs](https://api-docs.deepseek.com/) |
| `ollama` (local) | n/a | [docs](https://ollama.com/library) |
| `qwen` | `QWEN_API_KEY` | [Intl.](https://www.alibabacloud.com/help/en/model-studio/developer-reference/use-qwen-by-calling-api)/[cn](https://help.aliyun.com/zh/model-studio/getting-started/models) |
| `mistral` | `MISTRAL_API_KEY` | [docs](https://docs.mistral.ai/getting-started/models/models_overview/) |
| `replicate` | `REPLICATE_API_KEY` | [docs](https://replicate.com/collections/language-models) |
| `groq` (not grok) | `GROQCLOUD_API_KEY` | [docs](https://console.groq.com/docs/models) |
| `huggingface` | `HUGGINGFACE_API_KEY` | [docs](https://huggingface.co/models) |
| `novita` | `NOVITA_API_KEY` | [docs](https://novita.ai/model-api/product/llm-api?utm_source=github_mindcraft&utm_medium=github_readme&utm_campaign=link) |
| `openrouter` | `OPENROUTER_API_KEY` | [docs](https://openrouter.ai/models) |
| `hyperbolic` | `HYPERBOLIC_API_KEY` | [docs](https://docs.hyperbolic.xyz/docs/getting-started) |
| `vllm` | n/a | n/a |
| `cerebras` | `CEREBRAS_API_KEY` | [docs](https://inference-docs.cerebras.ai/introduction) |
| `mercury` | `MERCURY_API_KEY` | [docs](https://www.inceptionlabs.ai/) |

</details>

For more comprehensive model configuration and syntax, see [Model Specifications](#model-specifications).

For local models we support [ollama](https://ollama.com/) and we provide our own finetuned models for you to use. 
To install our models, install ollama and run the following terminal command:
```bash
ollama pull sweaterdog/andy-4:micro-q8_0 && ollama pull embeddinggemma
```

## Online Servers
To connect to online servers your bot will need an official Microsoft/Minecraft account. You can use your own personal one, but will need another account if you want to connect too and play with it. To connect, change these lines in `settings.js`:
```javascript
"host": "111.222.333.444",
"port": 55920,
"auth": "microsoft",

// rest is same...
```
> [!Important]
> The bot's name in the profile.json must exactly match the Minecraft profile name! Otherwise the bot will spam talk to itself.

To use different accounts, Mindcraft will connect with the account that the Minecraft launcher is currently using. You can switch accounts in the launcher, then run `node main.js`, then switch to your main account after the bot has connected.

## MineCollab

MineCollab, the benchmark of collaborative tasks from the [paper](https://mindcraft-minecollab.github.io/index.html), is no longer part of Mindcraft. Its tasks, evaluation scripts and the `--task_path` and `--task_id` options were removed after release v0.1.4, together with the bot-to-bot conversation commands they were built on.

To run MineCollab, use [release v0.1.4](https://github.com/mindcraft-bots/mindcraft/tree/v0.1.4), which is the last one that contains it, and follow the [instructions in that release](https://github.com/mindcraft-bots/mindcraft/blob/v0.1.4/minecollab.md).

## Docker Container

If you intend to `allow_insecure_coding`, it is a good idea to run the app in a docker container to reduce risks of running unknown code. This is strongly recommended before connecting to remote servers, although still does not guarantee complete safety.

```bash
docker build -t mindcraft . && docker run --rm --add-host=host.docker.internal:host-gateway -p 8080:8080 -e SETTINGS_JSON='{"profiles":["./profiles/gemini.json"],"host":"host.docker.internal"}' --volume ./keys.json:/app/keys.json --name mindcraft mindcraft
```
or simply
```bash
docker-compose up --build
```

When running in docker, if you want the bot to join your local minecraft server, you have to use a special host address `host.docker.internal` to call your localhost from inside your docker container. Put this into your [settings.js](settings.js):

```javascript
"host": "host.docker.internal", // instead of "localhost", to join your local minecraft from inside the docker container
```

See [Java connections](#java-connections) for the built-in ViaProxy setup.

# Bot Profiles

Bot profiles are json files (such as `andy.json`) that define:

1. Bot backend LLMs to use for talking, coding, and embedding.
2. Prompts used to influence the bot's behavior.
3. Examples help the bot perform tasks.

## Model Specifications

LLM models can be specified simply as `"model": "gpt-5.4"`, or more specifically with `"{api}/{model}"`, like `"openrouter/google/gemini-2.5-pro"`. See all supported APIs [here](#model-customization).

The `model` field can be a string or an object. A model object must specify an `api`, and optionally a `model`, `url`, and additional `params`. You can also use different models/providers for chatting, coding, vision, embedding, and voice synthesis. See the example below.

```json
"model": {
  "api": "openai",
  "model": "gpt-5.4",
  "url": "https://api.openai.com/v1/",
  "params": {
    "max_tokens": 1000,
    "temperature": 1
  }
},
"code_model": {
  "api": "openai",
  "model": "gpt-5.4-mini",
  "url": "https://api.openai.com/v1/"
},
"vision_model": {
  "api": "openai",
  "model": "gpt-5.4",
  "url": "https://api.openai.com/v1/"
},
"embedding": {
  "api": "openai",
  "url": "https://api.openai.com/v1/",
  "model": "text-embedding-3-small"
},
"speak_model": "openai/tts-1/echo"
```

`model` is used for chat, `code_model` is used for newAction coding, `vision_model` is used for image interpretation, `embedding` is used to embed text for example selection, and `speak_model` is used for voice synthesis. `model` will be used by default for all other models if not specified. Not all APIs support embeddings, vision, or voice synthesis.

All apis have default models and urls, so those fields are optional. The `params` field is optional and can be used to specify additional parameters for the model. It accepts any key-value pairs supported by the api. Is not supported for embedding models.

## Embedding Models

Embedding models are used to embed and efficiently select relevant examples for conversation and coding.

Supported Embedding APIs: `openai`, `google`, `replicate`, `huggingface`, `novita`

If you try to use an unsupported model, then it will default to a simple word-overlap method. Expect reduced performance. We recommend using supported embedding APIs.

## Voice Synthesis Models

Voice synthesis models are used to narrate bot responses and specified with `speak_model`. This field is parsed differently than other models and only supports strings formatted as `"{api}/{model}/{voice}"`, like `"openai/tts-1/echo"`. We only support `openai` and `google` for voice synthesis.

## Specifying Profiles via Command Line

By default, the program will use the profiles specified in `settings.js`. You can specify one or more agent profiles using the `--profiles` argument: `node main.js --profiles ./profiles/andy.json ./profiles/jill.json`


# Contributing

We welcome contributions to the project! We are generally less responsive to github issues, and more responsive to pull requests. Join the [discord](https://discord.gg/mp73p35dzC) for more active support and direction.

While AI generated code is allowed, please vet it carefully. Submitting tons of sloppy code and documentation actively harms development.

## Patches

Some of the node modules that we depend on have bugs in them. To add a patch, change your local node module file and run `npx patch-package [package-name]`

## Testing

None of the testing needs a model or an API key. There are two test suites, which say whether something is broken, and the challenges, which measure how well the bots get around, collect and fight.

- `npm test` runs the unit tests in `tests/unit`. They cover logic that does not need a Minecraft world, like command parsing and how generated code is prepared for execution.
- `npm run test:agent` runs the in-world tests in `tests/agent`, in two parts. The skill tests have a bot named `skill_tester` call skills like `placeBlock` and `collectBlock` directly, then check the blocks and its inventory. The agent tests start a real agent process through `main.js`, with the scripted `mock` model in place of a language model, and talk to it through the MindServer. That covers what the others can't: commands, the conversation loop, and writing and running code.
- `npm run test:all` runs both suites.
- The challenges in `tests/challenges` score the agent code with no model: courses built for one difficulty each (pathfinding, combat, and more), and a world suite that puts 40 bots in a real survival world and counts what they collect and how often they die. They need a dedicated server with RCON, not a LAN world. `npm run challenge` runs the pathfinder courses once a server is set up. See [tests/challenges/README.md](tests/challenges/README.md).

The in-world tests need a world open to LAN with cheats enabled, on the host and port in `settings.js`. They work on a platform that the test bot builds high in the air and removes afterwards, so the terrain is left alone. By default the platform is at y=200 above where the test bot joins, and the bot says in chat where that is. Use `--at x,z` or `--y` to move it, `--filter text` to run some of the tests, and `--only skills` or `--only agent` to run one part.

To add a test, add an entry to `tests/agent/skills.tests.js` or `tests/agent/agent.tests.js`. Each test gets an empty site and helpers that use coordinates relative to its corner. An agent test can also give rules for what the mock model answers, see `src/models/mock.js`.

To message a running agent from the terminal, use `node tests/talk.js <agent> "<message>"`. A message that contains a command, like `!stats`, runs that command directly without the model, which is handy for trying out commands.

Bots use commands by ending a response with a code block labeled `command` that holds JSON, like `{"name": "collectBlocks", "params": {"type": "oak_log", "num": 10}}`. Only these blocks run, so a bot can mention a command in its message without using it. Players type commands the short way, `!collectBlocks("oak_log", 10)`, with the arguments in the order the params are listed in `src/agent/commands`.

## Development Team
Thanks to all who contributed to the project, especially the official development team: [@MaxRobinsonTheGreat](https://github.com/MaxRobinsonTheGreat), [@kolbytn](https://github.com/kolbytn), [@icwhite](https://github.com/icwhite), [@Sweaterdog](https://github.com/Sweaterdog), [@Ninot1Quyi](https://github.com/Ninot1Quyi), [@riqvip](https://github.com/riqvip), [@uukelele](https://github.com/uukelele), [@mrelmida](https://github.com/mrelmida)


## Citation:
This work is published in the paper [Collaborating Action by Action: A Multi-agent LLM Framework for Embodied Reasoning](https://arxiv.org/abs/2504.17950). Please use this citation if you use this project in your research:
```
@article{mindcraft2025,
  title = {Collaborating Action by Action: A Multi-agent LLM Framework for Embodied Reasoning},
  author = {White*, Isadora and Nottingham*, Kolby and Maniar, Ayush and Robinson, Max and Lillemark, Hansen and Maheshwari, Mehul and Qin, Lianhui and Ammanabrolu, Prithviraj},
  journal = {arXiv preprint arXiv:2504.17950},
  year = {2025},
  url = {https://arxiv.org/abs/2504.17950},
}
```

## Contributors

Thanks to everyone who has submitted issues on and off Github, made suggestions, and generally helped make this a better project.

![Contributors](https://contrib.rocks/image?repo=mindcraft-bots/mindcraft)
