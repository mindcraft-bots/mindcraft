const name = /^[a-zA-Z0-9_]{1,16}$/;

// Keep player chat, whispers and commands separate. Never feed this input
// into the agent's prompt, action parser or conversation history.
export function gameLine({ kind, text, player } = {}) {
    if (typeof text !== 'string' || !text.trim() || /[\p{Cc}\u00a7]/u.test(text))
        throw new Error('Send one non-empty line without control or formatting characters.');
    let line = text.trim();
    if (kind === 'command') {
        if (!line.startsWith('/') || !/^\/[^\s/]/.test(line)) throw new Error('Start the Minecraft command with /.');
    } else if (kind === 'whisper') {
        if (!name.test(player ?? '')) throw new Error('Choose a Minecraft player name.');
        line = '/msg ' + player + ' ' + line;
    } else if (kind !== 'chat' || line.startsWith('/')) {
        throw new Error('Use Game command for slash commands.');
    }
    if (line.length > 256) throw new Error('Minecraft messages must fit in 256 characters including the command and recipient.');
    return line;
}

export function sendGameLine(bot, payload) {
    const line = gameLine(payload);
    if (!bot?.entity || bot._client?.state !== 'play') throw new Error('Wait for the agent to spawn.');
    if (Date.now() - (bot.lastControllerChat ?? 0) < 750) throw new Error('Wait a moment before sending again.');
    bot.lastControllerChat = Date.now();
    bot.chat(line);
    return { result: 'Sent to Minecraft. Check Game chat for server replies.' };
}

export function listenToGame(bot, emit) {
    bot.on('messagestr', (line, position) => {
        if (position === 'game_info' || typeof line !== 'string' || !line.trim()) return;
        emit(line.slice(0, 1800));
    });
}
