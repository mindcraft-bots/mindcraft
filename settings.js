const settings = {
    "minecraft_version": "auto", // detect the server release or specify a Java version
    "host": "127.0.0.1", // or "localhost", "your.ip.address.here"
    "port": 55916, // set to -1 to automatically scan for open ports
    "viaproxy_account": -1, // optional ViaProxy GUI account index for translated Microsoft logins
    "auth": "offline", // or "microsoft"

    // the mindserver manages all agents and hosts the UI
    "mindserver_port": 8080,
    "world_seed": "", // signed Java seed as a string, used only by the local reference server
    
    "base_profile": "assistant", // survival, assistant, creative, or god_mode
    "profiles": [
        // "./andy.json",
        // "./profiles/gpt.json",
        // "./profiles/claude.json",
        // "./profiles/claude_code.json",
        "./profiles/gemini.json",
        // "./profiles/llama.json",
        // "./profiles/qwen.json",
        // "./profiles/grok.json",
        // "./profiles/mistral.json",
        // "./profiles/deepseek.json",
        // "./profiles/mercury.json",
        // "./profiles/andy-4.json", // Supports up to 75 messages!

        // using more than 1 profile requires you to /msg each bot indivually
        // individual profiles override values from the base profile
    ],

    "load_memory": false, // load memory from previous session
    "init_message": "Respond with hello world and your name", // sends to all on spawn
    "only_chat_with": [], // users that the bots listen to and send general messages to. if empty it will chat publicly

    "speak": false,
    // allows all bots to speak through text-to-speech. 
    // specify speech model inside each profile with format: {provider}/{model}/{voice}.
    // if set to "system" it will use basic system text-to-speech. 
    // Works on windows and mac, but linux requires you to install the espeak package through your package manager eg: `apt install espeak` `pacman -S espeak`.

    "chat_ingame": true, // bot responses are shown in minecraft chat
    "language": "en", // translate to/from this language. Supports these language names: https://cloud.google.com/translate/docs/languages
    "max_ingame_chat_chars": 1000, // max number of characters allowed in a single in-game chat message (avoids being kicked for spam)
    "render_bot_view": false, // show what each bot sees on the mindserver page

    "allow_insecure_coding": false, // allows newAction command and model can write/run code on your computer. enable at own risk
    "allow_vision": false, // allows vision model to interpret screenshots as inputs
    "blocked_actions" : ["!newAction"], // commands to disable and remove from docs. Ex: ["!setMode"]
    "code_timeout_mins": -1, // minutes code is allowed to run. -1 for no timeout
    "relevant_docs_count": 5, // number of relevant code function docs to select for prompting. -1 for all

    "max_messages": 30, // max number of messages to keep in context
    "max_memory_chars": 4000, // length the agent is asked to keep its memory summary under. it is cut off at 1.5 times this
    "num_examples": 2, // number of examples to give to the model
    "max_commands": -1, // max number of commands that can be used in consecutive responses. -1 for no limit
    "task_only_ai": true, // only farm, build, mine, cut wood or trade with villagers
    "ai_requests_per_minute": 6, // per agent, rolling minute. 0 disables task AI
    "ai_requests_per_task": 3, // includes planning and schematic design
    "show_command_syntax": "full", // "full", "shortened", or "none"
    "narrate_behavior": true, // chat simple automatic actions ('Picking up item!')

    "listen_cooldown": 250, // ms to wait after a player's message before answering, so messages sent in a row are answered together. 0 to answer each at once
    "bot_view_distance": 4, // chunks around a bot that it asks the server for (the server's view-distance caps it). 0 for mineflayer's default, 12
    "spawn_timeout": 90, // num seconds allowed for the bot to spawn before throwing error. Increase when spawning takes a while.
    "block_place_delay": 0, // delay between placing blocks (ms) if using newAction. helps avoid bot being kicked by anti-cheat mechanisms on servers.
  
    "log_all_prompts": false, // log ALL prompts to file
};

export default settings;
