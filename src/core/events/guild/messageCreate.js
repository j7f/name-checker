module.exports = {
    name: 'messageCreate',
    execute(msg, client) {
        if (!msg.content.startsWith(client.config.prefix) || msg.author.bot) return;

        const args = msg.content.slice(client.config.prefix.length).trim().split(/ +/);
        const name = args.shift().toLowerCase();
        
        const cmd = client.commands.get(name) || client.commands.find(c => c.aliases?.includes(name));
        if (!cmd) return;

        try {
            cmd.execute(msg, args, client);
        } catch (err) {
            console.error(`Cmd err [${name}]:`, err.message);
            msg.reply('Command execution failed.').catch(() => {});
        }
    }
};
