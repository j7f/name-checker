const { readdirSync } = require('node:fs');
const path = require('node:path');

module.exports = (client) => {
    const cmdPath = path.join(__dirname, '..', 'core', 'commands');
    
    const walk = (dir) => {
        for (const item of readdirSync(dir, { withFileTypes: true })) {
            const fullPath = path.join(dir, item.name);
            if (item.isDirectory()) {
                walk(fullPath);
            } else if (item.name.endsWith('.js')) {
                const cmd = require(fullPath);
                if (cmd.name) client.commands.set(cmd.name, cmd);
            }
        }
    };

    walk(cmdPath);
};
