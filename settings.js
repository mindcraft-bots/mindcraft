const settings = {
    "minecraft_version": "auto", // or specific version like "1.21.6"
    "host": "127.0.0.1", // or "localhost", "your.ip.address.here"
    "port": 55916, // set to -1 to automatically scan for open ports
    "auth": "offline", // or "microsoft"

    // the mindserver manages all agents and hosts the UI
    "mindserver_port": 8080,
    
    "base_profile": "assistant", // survival, assistant, creative, or god_mode
    "profiles": [
        "./andy.json",
        // "./profiles/gpt.json",
        // "./profiles/claude.json",
        // "./profiles/claude_code.json",
        // "./profiles/gemini.json",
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
    "render_bot_view": true, // show what each bot sees on the mindserver page

    "allow_insecure_coding": false, // allows newAction command and model can write/run code on your computer. enable at own risk
    "allow_vision": true, // allows vision model to interpret screenshots as inputs
    "blocked_actions" : [], // commands to disable and remove from docs. Ex: ["!setMode"]
    "code_timeout_mins": -1, // minutes code is allowed to run. -1 for no timeout
    "relevant_docs_count": 5, // number of relevant code function docs to select for prompting. -1 for all

    "max_messages": 30, // max number of messages to keep in context
    "max_memory_chars": 4000, // length the agent is asked to keep its memory summary under. it is cut off at 1.5 times this
    "num_examples": 2, // number of examples to give to the model
    "max_commands": -1, // max number of commands that can be used in consecutive responses. -1 for no limit
    "show_command_syntax": "full", // "full", "shortened", or "none"
    "narrate_behavior": true, // chat simple automatic actions ('Picking up item!')

    "listen_cooldown": 1000, // ms to wait after a player's message before answering, so messages sent in a row are answered together. 0 to answer each at once
    "bot_view_distance": 8, // chunks around a bot that it asks the server for (the server's view-distance caps it). 0 for mineflayer's default, 12
    "spawn_timeout": 30, // num seconds allowed for the bot to spawn before throwing error. Increase when spawning takes a while.
    "block_place_delay": 0, // delay between placing blocks (ms) if using newAction. helps avoid bot being kicked by anti-cheat mechanisms on servers.
  
    "log_all_prompts": false, // log ALL prompts to file

    // "schematics_dir": "schematics/packs", // compiled schematic content directory; note: SCHEMATICS_DIR takes precedence over schematics_dir, then 'schematics/packs'.
    // "schematic_placement_mode": "delicate", // delicate, clearing, raise, grading, or destructive
    // "schematic_continuation_policy": "ask", // ask, allow, deny, or off
    // "schematic_search_radius": 4, // integer from 0 to 16 blocks
    // "schematic_search_threshold": 9, // strict full-grid mismatch threshold, integer from 1 to 4097
    // "schematic_search_strategy": "stepped", // all, stepped, or bisect
    // "schematic_search_step": 2, // integer from 1 to 16 blocks
    // "schematic_search_policy": "first_valid", // first_valid or exhaustive
    // "schematic_search_bisect_depth": 2, // integer from 0 to 3
    // "schematic_search_options": 1, // number of site options, integer from 1 to 5
    // "schematic_search_max_tier": "grading", // delicate, clearing, raise, grading, or destructive
    // "schematic_search_min_spacing": 6, // integer from 2 to 32 blocks
    // "schematic_grading_max_cut": 2, // nonnegative safe integer; 0 disables cutting
    // "schematic_grading_max_fill": 2, // nonnegative safe integer; 0 disables filling
    // "schematic_grading_max_reads": 16384, // positive safe integer
    // "schematic_grading_max_edits": 128, // positive safe integer
};

export default settings;
