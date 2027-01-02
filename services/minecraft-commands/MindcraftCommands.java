package mindcraft;

import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.entity.Player;
import org.bukkit.plugin.java.JavaPlugin;

public final class MindcraftCommands extends JavaPlugin {
    @Override public void onEnable() {
        saveDefaultConfig();
    }

    @Override public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (!(sender instanceof Player player) || args.length == 0) return false;
        String agent = getConfig().getString("agent", "gemini");
        if (!agent.matches("[a-zA-Z0-9_]{1,16}") || getServer().getPlayerExact(agent) == null) {
            player.sendMessage("The Mindcraft agent is offline.");
            return true;
        }
        String verb = command.getName().equals("findstructure") ? "locate" : command.getName();
        String message = "/" + verb + " " + String.join(" ", args);
        if (message.length() > 220 || !message.matches("[a-zA-Z0-9_:/ .\\[\\]=#-]+")) return false;
        // Delegate as the invoking player so the agent's own chat allowlist still applies.
        return player.performCommand("minecraft:msg " + agent + " " + message);
    }
}
