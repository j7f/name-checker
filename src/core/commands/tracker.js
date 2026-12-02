const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags } = require('discord.js');
const axios = require('axios');
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const dataDir = path.join(process.cwd(), 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(path.join(dataDir, 'tracker.db'));
db.pragma('journal_mode = WAL');

db.prepare(`
    CREATE TABLE IF NOT EXISTS tracked_chars (
        character_id TEXT PRIMARY KEY,
        current_name TEXT,
        last_seen TEXT,
        reason TEXT,
        tracked_by TEXT
    )
`).run();

db.prepare(`
    CREATE TABLE IF NOT EXISTS name_history (
        character_id TEXT,
        old_name TEXT,
        new_name TEXT,
        changed_at TEXT,
        added_by TEXT,
        is_manual INTEGER DEFAULT 0
    )
`).run();

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let scanning = false;

const postWebhook = async (content, embed = null) => {
    const url = process.env.TRACKER_WEBHOOK_URL;
    if (!url) return;
    try {
        const payload = {};
        if (content) payload.content = content;
        if (embed) payload.embeds = [embed];
        await axios.post(url, payload, { timeout: 5000 });
    } catch (err) {
        console.error('Webhook fail:', err.message);
    }
};

const scanTracker = async (client) => {
    if (scanning) return;
    scanning = true;

    const svc = process.env.CENSUS_SERVICE_ID;
    if (!svc) {
        scanning = false;
        return;
    }

    try {
        const rows = db.prepare('SELECT character_id, current_name FROM tracked_chars').all();
        
        if (!rows.length) {
            scanning = false;
            return;
        }

        for (const r of rows) {
            const api = `https://census.daybreakgames.com/s:${svc}/json/get/dcuo:v1/character?character_id=${r.character_id}`;
            
            try {
                const res = await axios.get(api, { timeout: 15000, headers: { 'User-Agent': 'DiscordBotStats/1.0' } });
                const char = res.data?.character_list?.[0];
                
                if (!char || !char.name) continue;

                const liveName = char.name;
                const dbName = r.current_name;

                if (dbName && dbName !== liveName) {
                    db.prepare('INSERT INTO name_history (character_id, old_name, new_name, changed_at, is_manual) VALUES (?, ?, ?, ?, 0)').run(
                        r.character_id, dbName, liveName, new Date().toISOString()
                    );

                    db.prepare('UPDATE tracked_chars SET current_name = ?, last_seen = ? WHERE character_id = ?').run(
                        liveName, new Date().toISOString(), r.character_id
                    );

                    const embed = new EmbedBuilder()
                        .setTitle('Character Name Change Detected')
                        .setDescription(`ID: ${r.character_id}\nOld Name: ${dbName}\nNew Name: ${liveName}\nChanged At: ${new Date().toISOString()}`)
                        .setColor(0x2b2d31);

                    const chnId = process.env.TRACKER_CHANNEL_ID;
                    
                    if (chnId) {
                        const chn = await client.channels.fetch(chnId).catch(() => null);
                        if (chn) await chn.send({ content: '@everyone Character Name Change Detected', embeds: [embed] });
                    } else {
                        await postWebhook('@everyone Character Name Change Detected', embed);
                    }
                } else {
                    db.prepare('UPDATE tracked_chars SET last_seen = ? WHERE character_id = ?').run(
                        new Date().toISOString(), r.character_id
                    );
                }
            } catch (err) {
                console.error(`Scan poll error for ID ${r.character_id}: ${err.message}`);
            }

            await new Promise(res => setTimeout(res, 1000));
        }
    } catch (err) {
        console.error('Scan batch error:', err.message);
    } finally {
        scanning = false;
    }
};

const resolveCharId = async (query, svc) => {
    if (!isNaN(query)) return query;

    try {
        let url = `https://census.daybreakgames.com/s:${svc}/json/get/dcuo:v1/character?name=${encodeURIComponent(query)}&c:case=false`;
        let res = await axios.get(url, { timeout: 15000, headers: { 'User-Agent': 'DiscordBotStats/1.0' } });
        let data = res.data;

        if (!data?.character_list?.length) {
            const alt = `https://census.daybreakgames.com/s:${svc}/json/get/dcuo:v1/character?name=^${encodeURIComponent(escapeRegex(query))}&c:case=false`;
            res = await axios.get(alt, { timeout: 15000, headers: { 'User-Agent': 'DiscordBotStats/1.0' } });
            data = res.data;
        }

        if (data?.character_list?.length) return data.character_list[0].character_id;

        const localMatch = db.prepare('SELECT character_id FROM tracked_chars WHERE current_name LIKE ?').get(`%${query}%`);
        return localMatch ? localMatch.character_id : null;
    } catch (err) {
        console.error('Char resolution error:', err.message);
        return null;
    }
};

const checkAuth = (userId) => {
    if (userId === process.env.DEV_ID) return true;
    const allowed = (process.env.ALLOWED_IDS || '').split(',').map(id => id.trim()).filter(Boolean);
    return allowed.includes(userId);
};

module.exports = {
    name: 'c',
    description: 'Manage character tracking, history, lists, and settings',
    usage: '[track/untrack/history/wipe] [name_or_id]',

    init(client) {
        setInterval(() => scanTracker(client), 1000);
    },

    async execute(msg, args) {
        if (!checkAuth(msg.author.id)) return msg.reply('Missing permissions.');

        const subCmd = args[0]?.toLowerCase();
        const query = args.slice(1).join(' ').trim();
        const svc = process.env.CENSUS_SERVICE_ID;

        if (!subCmd || ['help', 'menu'].includes(subCmd)) {
            const embed = new EmbedBuilder()
                .setTitle('DCUO Character Tracker')
               .setColor(0x2b2d31);

            const row1 = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('tracker_list_btn').setLabel('Tracked List').setStyle(ButtonStyle.Primary),
                new ButtonBuilder().setCustomId('tracker_track_modal_btn').setLabel('Track Character').setStyle(ButtonStyle.Success),
                new ButtonBuilder().setCustomId('tracker_history_modal_btn').setLabel('View History').setStyle(ButtonStyle.Secondary)
            );

            const row2 = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('tracker_addname_modal_btn').setLabel('Add Past Name').setStyle(ButtonStyle.Secondary),
                new ButtonBuilder().setCustomId('tracker_wipe_btn').setLabel('Wipe DB / Record').setStyle(ButtonStyle.Danger)
            );

            const reply = await msg.reply({ embeds: [embed], components: [row1, row2] });
            const collector = reply.createMessageComponentCollector({ filter: i => i.user.id === msg.author.id && i.customId.startsWith('tracker_'), time: 60000 });

            collector.on('collect', async i => {
                if (!checkAuth(i.user.id)) return i.reply({ content: 'Missing permissions.', flags: MessageFlags.Ephemeral });

                if (i.customId === 'tracker_list_btn') {
                    const rows = db.prepare('SELECT character_id, current_name, last_seen, reason, tracked_by FROM tracked_chars ORDER BY last_seen DESC').all();
                    if (!rows.length) return i.reply({ content: 'No characters tracked.', flags: MessageFlags.Ephemeral });

                    const txt = rows.map(r => `ID: ${r.character_id} | Name: ${r.current_name || 'Unknown'} | Reason: ${r.reason || 'None'}`).join('\n');
                    const listEmbed = new EmbedBuilder().setTitle('Tracked Characters').setDescription(txt.slice(0, 4096)).setColor(0x2b2d31);
                    return i.reply({ embeds: [listEmbed], flags: MessageFlags.Ephemeral });
                }

                if (i.customId === 'tracker_track_modal_btn') {
                    const modal = new ModalBuilder().setCustomId(`modal_track_${i.id}`).setTitle('Track Character');
                    modal.addComponents(
                        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('query').setLabel('Character Name or ID').setStyle(TextInputStyle.Short).setRequired(true)),
                        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('reason').setLabel('Reason').setStyle(TextInputStyle.Paragraph).setRequired(false))
                    );
                    return i.showModal(modal);
                }

                if (i.customId === 'tracker_history_modal_btn') {
                    const modal = new ModalBuilder().setCustomId(`modal_history_${i.id}`).setTitle('View Character History');
                    modal.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('query').setLabel('Character Name or ID').setStyle(TextInputStyle.Short).setRequired(true)));
                    return i.showModal(modal);
                }

                if (i.customId === 'tracker_addname_modal_btn') {
                    const modal = new ModalBuilder().setCustomId(`modal_add_${i.id}`).setTitle('Add Past Name');
                    modal.addComponents(
                        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('cid').setLabel('Character ID or Current Name').setStyle(TextInputStyle.Short).setRequired(true)),
                        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('old').setLabel('Past Name').setStyle(TextInputStyle.Short).setRequired(true)),
                        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('new').setLabel('Resulting Name').setStyle(TextInputStyle.Short).setRequired(true))
                    );
                    return i.showModal(modal);
                }

                if (i.customId === 'tracker_wipe_btn') {
                    const modal = new ModalBuilder().setCustomId(`modal_wipe_${i.id}`).setTitle('Wipe Database or Record');
                    modal.addComponents(
                        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('query').setLabel('Leave blank for ALL, or enter Name/ID').setStyle(TextInputStyle.Short).setRequired(false))
                    );
                    return i.showModal(modal);
                }
            });

            if (!msg.client._modalTrackerInitialized) {
                msg.client._modalTrackerInitialized = true;
                msg.client.on('interactionCreate', async interaction => {
                    if (!interaction.isModalSubmit() || !checkAuth(interaction.user.id)) return;

                    if (interaction.customId.startsWith('modal_track_')) {
                        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                        try {
                            const q = interaction.fields.getTextInputValue('query').trim();
                            const rsn = interaction.fields.getTextInputValue('reason').trim() || 'None';
                            const charId = await resolveCharId(q, svc);
                            if (!charId) return interaction.editReply({ content: `Character not found: ${q}` });

                            const res = await axios.get(`https://census.daybreakgames.com/s:${svc}/json/get/dcuo:v1/character?character_id=${charId}`, { timeout: 15000, headers: { 'User-Agent': 'DiscordBotStats/1.0' } });
                            const char = res.data?.character_list?.[0];
                            if (!char) return interaction.editReply({ content: 'Census fetch failed.' });

                            db.prepare('INSERT OR REPLACE INTO tracked_chars (character_id, current_name, last_seen, reason, tracked_by) VALUES (?, ?, ?, ?, ?)').run(
                                charId, char.name, new Date().toISOString(), rsn, interaction.user.id
                            );

                            await interaction.editReply({ content: `Tracking **${char.name}** (${charId}).` });
                        } catch (err) {
                            await interaction.editReply({ content: `Error: ${err.message}` }).catch(() => {});
                        }
                    }

                    if (interaction.customId.startsWith('modal_history_')) {
                        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                        try {
                            const q = interaction.fields.getTextInputValue('query').trim();
                            const charId = await resolveCharId(q, svc);
                            if (!charId) return interaction.editReply({ content: `Could not resolve: ${q}` });

                            const rec = db.prepare('SELECT current_name FROM tracked_chars WHERE character_id = ?').get(charId);
                            const history = db.prepare('SELECT old_name, new_name, changed_at FROM name_history WHERE character_id = ? ORDER BY changed_at DESC').all(charId);
                            const historyText = history.length ? history.map(h => `${h.changed_at?.split('T')[0] || 'Unknown'}: ${h.old_name} -> ${h.new_name}`).join('\n') : 'No changes recorded.';

                            const embed = new EmbedBuilder()
                                .setTitle('Character History')
                                .setDescription(`ID: ${charId}\nCurrent Name: ${rec?.current_name || 'Unknown'}\n\n${historyText}`)
                                .setColor(0x2b2d31);

                            await interaction.editReply({ embeds: [embed] });
                        } catch (err) {
                            await interaction.editReply({ content: `Error: ${err.message}` }).catch(() => {});
                        }
                    }

                    if (interaction.customId.startsWith('modal_add_')) {
                        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                        try {
                            const q = interaction.fields.getTextInputValue('cid').trim();
                            const oldName = interaction.fields.getTextInputValue('old').trim();
                            const newName = interaction.fields.getTextInputValue('new').trim();
                            const charId = await resolveCharId(q, svc);
                            if (!charId) return interaction.editReply({ content: `Could not resolve: ${q}` });

                            db.prepare('INSERT INTO name_history (character_id, old_name, new_name, changed_at, added_by, is_manual) VALUES (?, ?, ?, ?, ?, 1)').run(
                                charId, oldName, newName, new Date().toISOString(), interaction.user.id
                            );

                            await interaction.editReply({ content: `Added history for ID ${charId}: ${oldName} -> ${newName}` });
                        } catch (err) {
                            await interaction.editReply({ content: `Error: ${err.message}` }).catch(() => {});
                        }
                    }

                    if (interaction.customId.startsWith('modal_wipe_')) {
                        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                        try {
                            const q = interaction.fields.getTextInputValue('query')?.trim();
                            
                            if (!q) {
                                db.prepare('DELETE FROM tracked_chars').run();
                                db.prepare('DELETE FROM name_history').run();
                                return interaction.editReply({ content: 'Full database wiped.' });
                            }

                            const charId = await resolveCharId(q, svc);
                            if (!charId) return interaction.editReply({ content: `Could not resolve: ${q}` });

                            db.prepare('DELETE FROM tracked_chars WHERE character_id = ?').run(charId);
                            db.prepare('DELETE FROM name_history WHERE character_id = ?').run(charId);
                            return interaction.editReply({ content: `Wiped records for character ID ${charId}.` });
                        } catch (err) {
                            await interaction.editReply({ content: `Error: ${err.message}` }).catch(() => {});
                        }
                    }
                });
            }
            return;
        }

        if (subCmd === 'list') {
            const rows = db.prepare('SELECT character_id, current_name, last_seen, reason, tracked_by FROM tracked_chars ORDER BY last_seen DESC').all();
            if (!rows.length) return msg.reply('No characters tracked.');

            const txt = rows.map(r => `ID: ${r.character_id} | Name: ${r.current_name || 'Unknown'} | Reason: ${r.reason || 'None'}`).join('\n');
            const embed = new EmbedBuilder().setTitle('Tracked Characters').setDescription(txt.slice(0, 4096)).setColor(0x2b2d31);
            return msg.reply({ embeds: [embed] });
        }

        if (subCmd === 'wipe') {
            if (!query) {
                db.prepare('DELETE FROM tracked_chars').run();
                db.prepare('DELETE FROM name_history').run();
                return msg.reply('Full database wiped.');
            }

            const charId = await resolveCharId(query, svc);
            if (!charId) return msg.reply(`Could not resolve: ${query}`);

            db.prepare('DELETE FROM tracked_chars WHERE character_id = ?').run(charId);
            db.prepare('DELETE FROM name_history WHERE character_id = ?').run(charId);
            return msg.reply(`Wiped records for character ID ${charId}.`);
        }

        if (!query) return msg.reply('Provide a character ID or name.');

        if (subCmd === 'track') {
            const charId = await resolveCharId(query, svc);
            if (!charId) return msg.reply(`Character not found: ${query}`);

            const res = await axios.get(`https://census.daybreakgames.com/s:${svc}/json/get/dcuo:v1/character?character_id=${charId}`, { timeout: 15000, headers: { 'User-Agent': 'DiscordBotStats/1.0' } });
            const char = res.data?.character_list?.[0];
            if (!char) return msg.reply('Census data not found.');

            let existing = db.prepare('SELECT reason, tracked_by FROM tracked_chars WHERE character_id = ?').get(charId);
            if (!existing) {
                db.prepare('INSERT INTO tracked_chars (character_id, current_name, last_seen, reason, tracked_by) VALUES (?, ?, ?, ?, ?)').run(
                    charId, char.name, new Date().toISOString(), 'None', msg.author.id
                );
                existing = { reason: 'None', tracked_by: msg.author.id };
            }

            const history = db.prepare('SELECT old_name, new_name FROM name_history WHERE character_id = ? ORDER BY changed_at DESC').all(charId);
            const historyText = history.length ? history.map(h => `${h.old_name} -> ${h.new_name}`).join('\n') : 'None';

            const embed = new EmbedBuilder()
                .setTitle('Character Tracker')
                .setDescription(`ID: ${charId}\nCurrent Name: ${char.name}\nLevel: ${char.level || '0'}\nCR: ${char.combat_rating || '0'}\nReason: ${existing.reason}\nTracked By: <@${existing.tracked_by}>\n\nName History:\n${historyText}`)
                .setColor(0x2b2d31);

            return msg.reply({ embeds: [embed] });
        }

        if (subCmd === 'history') {
            const charId = await resolveCharId(query, svc);
            if (!charId) return msg.reply(`Could not resolve: ${query}`);

            const rec = db.prepare('SELECT current_name FROM tracked_chars WHERE character_id = ?').get(charId);
            const history = db.prepare('SELECT old_name, new_name, changed_at FROM name_history WHERE character_id = ? ORDER BY changed_at DESC').all(charId);
            const historyText = history.length ? history.map(h => `${h.changed_at?.split('T')[0] || 'Unknown'}: ${h.old_name} -> ${h.new_name}`).join('\n') : 'No changes recorded.';

            const embed = new EmbedBuilder()
                .setTitle('Character Name History')
                .setDescription(`ID: ${charId}\nCurrent Name: ${rec?.current_name || 'Unknown'}\n\n${historyText}`)
                .setColor(0x2b2d31);

            return msg.reply({ embeds: [embed] });
        }

        if (subCmd === 'untrack') {
            const charId = await resolveCharId(query, svc);
            if (!charId) return msg.reply(`Could not resolve: ${query}`);

            db.prepare('DELETE FROM tracked_chars WHERE character_id = ?').run(charId);
            db.prepare('DELETE FROM name_history WHERE character_id = ?').run(charId);
            return msg.reply(`Untracked character ID ${charId}.`);
        }
    }
};
