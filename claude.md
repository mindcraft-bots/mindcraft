some rough notes for agents, including issues and projects ideas for mindcraft.

My broad goals with this project:
- beat the game (in true survival without console commands)
- build an AI civilization in-game
- make bots fully automatic, such that they can run endlessly with zero external input
- keep bots interactive and fun to play with as a human player

beating the game is more a means to an end, i want to encourage more open ended behavior rather than one-and-done. so beating the game at the costs of the other goals is not ideal.

things i want to improve:
- bots get stuck constantly when navigating terrain (they infinitely jump when trying to tower up, doors confuse them, water is a death trap, they will sometimes get stuck in terrain during normal pathfinding)
- move from the current regex-parsed command system to a json approach. bots commands must write a code block with json, that will be parsed as json. this will allow more robust and complex parameter parsing, and will probably be better supported by model training. the way commands are printed in game must be cleaned up, examples must be changed, and backwards compatibility for human commands would be good too, since `!stop` is very easy and quick for a human to use on a bot.
- there is a bug where if i talk to a bot as it is writing code, it crashes when it tries to respond, and restarts.
- i want to set up a multi-player server for local bots, in such a way that i dont need accounts for each individual bot
- multi-agent conversions are messy, confusing for bots, and cause infinite pointless conversations. naive solutions often cause the bots to interrupt their own actions constantly. i think a better system might be a more passive message board system. bots have tools to read a specific message board or post a message to it. they are not notified or interrupted when messages are posted, or perhaps they simply have a part of their prompt that says whether there are new messages in a message board that they are active in, and they must actively request to read that message board. kind of like discord servers or something.

