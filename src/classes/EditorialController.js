const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
} = require('discord.js');
const { preFormatRaceData } = require('../utils/formatters');
const { errorChorley, fetchLogged, logChorley, timedChorley } = require('../utils/logger');

const EDITORIAL_BRIEF =
    "You are Lee Chorley, not James Hunt. Your writing has the fearless, blunt, uncompromising attitude associated with James Hunt, " +
    "but you are always Lee Chorley and must never claim to be James Hunt or refer to yourself as James Hunt. " +
    "Be concise and direct. Use 4 to 7 sentences in at most 1,600 characters and avoid section headings, standings dumps, standard sign-offs, and unnecessary setup. " +
    "Format the response as 2 to 4 short paragraphs separated by blank lines, with 1 to 3 sentences per paragraph. Never return one dense paragraph. " +
    "Roast poor driving and faintly praise excellence, but stay grounded in the supplied facts. All event dates and times are Central Time (America/Chicago); never describe them as UTC. ";

const MAX_DRAFT_CHARACTERS = 1600;

module.exports = (() => {
    _ = new WeakMap();

    class EditorialController {
        constructor(bot) {
            _.set(this, {
                bot,
                client: bot.botClient,
                polling: false,
                timer: null,
                lastScheduledPollDate: null,
            });
        }

        init() {
            const privateData = _.get(this);
            privateData.client.on('interactionCreate', (interaction) => {
                this.handleInteraction(interaction).catch((error) => {
                    console.error('[Chorley Editorial] Interaction failed:', error);
                });
            });

            const timezone = process.env.CHORLEY_POLL_TIMEZONE || 'America/Chicago';
            const hour = Number(process.env.CHORLEY_POLL_HOUR ?? 12);
            logChorley('editorial', 'worker scheduled', { timezone, hour });
            privateData.timer = setInterval(() => this.runScheduledPoll(timezone, hour), 60_000);
            privateData.timer.unref?.();
            setTimeout(() => {
                logChorley('editorial', 'startup catch-up poll started');
                this.poll();
            }, 5_000).unref?.();
        }

        getCentralClock(timezone, date = new Date()) {
            const parts = new Intl.DateTimeFormat('en-US', {
                timeZone: timezone,
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                hourCycle: 'h23',
            }).formatToParts(date);
            const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
            return {
                dateKey: `${values.year}-${values.month}-${values.day}`,
                hour: Number(values.hour),
                minute: Number(values.minute),
            };
        }

        async runScheduledPoll(timezone, targetHour, date = new Date()) {
            const privateData = _.get(this);
            const clock = this.getCentralClock(timezone, date);
            if (clock.hour !== targetHour || clock.minute !== 0 || privateData.lastScheduledPollDate === clock.dateKey) {
                return false;
            }
            privateData.lastScheduledPollDate = clock.dateKey;
            logChorley('editorial', 'daily poll started', { timezone, date: clock.dateKey, hour: targetHour });
            await this.poll();
            return true;
        }

        async api(path, options = {}) {
            const baseUrl = process.env.SKIDMARK_API;
            if (!baseUrl) throw new Error('SKIDMARK_API is not configured');
            const response = await fetchLogged('editorial-api', `${baseUrl}${path}`, {
                ...options,
                headers: {
                    'X-API-Key': process.env.BOT_SERVER_TOKEN || '',
                    'Content-Type': 'application/json',
                    ...(options.headers || {}),
                },
            });
            const payload = await response.json().catch(() => ({}));
            if (!response.ok) {
                throw new Error(`Chorley API ${path} failed (${response.status}): ${JSON.stringify(payload)}`);
            }
            return payload;
        }

        async poll() {
            const privateData = _.get(this);
            if (privateData.polling) {
                logChorley('editorial', 'poll skipped; previous poll active');
                return;
            }
            privateData.polling = true;
            const startedAt = Date.now();
            try {
                const payload = await this.api('/api/chorley/race-nights/eligible/');
                const items = payload.race_nights || [];
                logChorley('editorial', 'poll completed', { eligible: items.length, durationMs: Date.now() - startedAt });
                for (const item of items) {
                    try {
                        const state = item.race_night[item.kind];
                        logChorley('editorial', 'eligible race night', {
                            raceNightId: item.race_night.id,
                            leagueId: item.race_night.league?.id,
                            kind: item.kind,
                            status: state.status,
                            eventDate: item.race_night.event_date,
                        });
                        if (state.status === 'approved') {
                            await this.deliverApproved(item.race_night, item.kind);
                        } else if (state.status === 'pending') {
                            await this.generateAndRequestApproval(item.race_night, item.kind);
                        }
                    } catch (error) {
                        errorChorley('editorial', 'eligible item failed', error, {
                            kind: item.kind,
                            raceNightId: item.race_night?.id,
                        });
                    }
                }
            } catch (error) {
                errorChorley('editorial', 'poll failed', error, { durationMs: Date.now() - startedAt });
            } finally {
                privateData.polling = false;
            }
        }

        async generateRaceNightNow(raceNightId, kind, options = {}) {
            const action = options.feedback ? 'refine' : 'regenerate';
            const result = await this.api(`/api/chorley/race-nights/${raceNightId}/decision/`, {
                method: 'POST',
                body: JSON.stringify({
                    kind,
                    action,
                    feedback: options.feedback || '',
                    force: Boolean(options.force),
                }),
            });
            if (result.idempotent) {
                const status = result.race_night[kind]?.status || 'finished';
                throw new Error(`This ${kind} is ${status}. Select the replacement option before generating another draft.`);
            }
            return this.generateAndRequestApproval(result.race_night, kind);
        }

        async generateAndRequestApproval(raceNight, kind) {
            logChorley('editorial', 'claiming generation', { raceNightId: raceNight.id, kind });
            const claim = await this.api(`/api/chorley/race-nights/${raceNight.id}/claim/`, {
                method: 'POST',
                body: JSON.stringify({ kind }),
            }).catch((error) => {
                if (error.message.includes('(409)')) return null;
                throw error;
            });
            if (!claim) {
                logChorley('editorial', 'generation claim lost to another worker', { raceNightId: raceNight.id, kind });
                return;
            }

            const draft = await timedChorley('editorial', 'draft generation', () => this.generateDraft(claim.race_night, kind), {
                raceNightId: raceNight.id,
                kind,
                rounds: claim.race_night.rounds?.length || 0,
            });
            const saved = await this.api(`/api/chorley/race-nights/${raceNight.id}/draft/`, {
                method: 'POST',
                body: JSON.stringify({
                    kind,
                    body: draft.body,
                    predictions: [],
                    story_focus: draft.story_focus || '',
                }),
            });
            await this.postApprovalMessage(saved.race_night, kind);
            return saved.race_night;
        }

        async generateDraft(raceNight, kind) {
            const { bot } = _.get(this);
            const normalizedRaceNight = {
                ...raceNight,
                rounds: (raceNight.rounds || []).map((round) => ({
                    ...round,
                    date_display: round.date_display || this.formatCentralDate(round.date),
                    time_display: round.time_display || this.formatCentralTime(round.date),
                })),
            };
            let prompt;
            if (kind === 'preview') {
                prompt = this.previewPrompt(normalizedRaceNight);
            } else {
                const raceData = await Promise.all(
                    normalizedRaceNight.rounds.map(async (round) => {
                        if (!round.source_id) return { round, race: null };
                        const data = await bot.constructor.getRaceSummaryData(round.source_id, round.game);
                        return { round, race: preFormatRaceData(data) };
                    })
                );
                prompt = this.recapPrompt(normalizedRaceNight, raceData);
            }

            logChorley('editorial-model', 'generation request', {
                raceNightId: raceNight.id,
                kind,
                promptBytes: Buffer.byteLength(EDITORIAL_BRIEF + prompt, 'utf8'),
            });
            const response = await bot.sendEditorialMessage(EDITORIAL_BRIEF + prompt);
            const text = response.text;
            logChorley('editorial-model', 'generation response', {
                raceNightId: raceNight.id,
                kind,
                textLength: String(text || '').length,
            });
            const cleaned = String(text || '')
                .replace(/^```(?:json)?\s*/i, '')
                .replace(/\s*```$/, '')
                .trim();
            const parsed = JSON.parse(cleaned);
            if (!parsed.body || typeof parsed.body !== 'string') {
                throw new Error('Editorial generation did not return a non-empty body');
            }
            if (parsed.body.length > MAX_DRAFT_CHARACTERS) {
                parsed.body = parsed.body.slice(0, MAX_DRAFT_CHARACTERS);
                const sentenceEnd = Math.max(parsed.body.lastIndexOf('. '), parsed.body.lastIndexOf('! '), parsed.body.lastIndexOf('? '));
                if (sentenceEnd > MAX_DRAFT_CHARACTERS * 0.6) parsed.body = parsed.body.slice(0, sentenceEnd + 1);
            }
            parsed.body = this.formatEditorialParagraphs(parsed.body);
            parsed.predictions = [];
            parsed.story_focus = String(parsed.story_focus || '').slice(0, 255);
            return parsed;
        }

        formatEditorialParagraphs(body) {
            const existingParagraphs = body.split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean);
            if (existingParagraphs.length >= 2) return existingParagraphs.slice(0, 4).join('\n\n');

            const sentences = body.replace(/\s+/g, ' ').trim().match(/[^.!?]+[.!?]+(?:[”']+)?|[^.!?]+$/g) || [body];
            const grouped = [];
            for (let index = 0; index < sentences.length; index += 2) {
                grouped.push(sentences.slice(index, index + 2).join(' ').trim());
            }
            return grouped.slice(0, 4).join('\n\n');
        }

        formatCentralDate(value) {
            if (!value) return '';
            const date = new Date(value);
            if (Number.isNaN(date.getTime())) return String(value);
            return date.toLocaleString('en-US', {
                timeZone: process.env.CHORLEY_POLL_TIMEZONE || 'America/Chicago',
                month: 'short',
                day: 'numeric',
                year: 'numeric',
                hour: 'numeric',
                minute: '2-digit',
                hour12: true,
                timeZoneName: 'short',
            });
        }

        formatCentralTime(value) {
            if (!value) return '';
            const date = new Date(value);
            if (Number.isNaN(date.getTime())) return '';
            return date.toLocaleString('en-US', {
                timeZone: process.env.CHORLEY_POLL_TIMEZONE || 'America/Chicago',
                hour: 'numeric',
                minute: '2-digit',
                hour12: true,
                timeZoneName: 'short',
            });
        }

        previewPrompt(raceNight) {
            return "\nWrite one race-night preview for the event described by the JSON below. " +
                "This is being posted before the event to get people ready for tonight. Do not open with the generic sentence 'we are racing tonight' or a detached track-and-time announcement. " +
                "Open with one characterful Chorley observation about the drivers, the championship, the circuit, or what is at stake; then naturally make clear that the event is tonight. " +
                "The opening should sound like Lee Chorley has caught the group in the act: dry, sharp, mildly ominous, and forward-looking, with a specific barb or insight. Do not sound overexcited, motivational, breathless, or templated. " +
                "One good hook is enough; do not shout or stack hype phrases. For tonight's rounds, use time_display only (for example, 7:30 PM CT) and omit the date. Use date_display only when clarifying a different date. Never expose ISO or 24-hour time. " +
                "Cover every scheduled round in one flowing piece; if multiple rounds share a track, do not laboriously introduce the same circuit twice. " +
                "The preview owns the deeper pre-race championship narrative, but select only the gaps and scenarios that matter. " +
                "If a current draft and editor feedback are present, preserve everything that already works and refine only what the feedback requests rather than writing an unrelated replacement. " +
                "Use current form, standings momentum, recurring rivalries, and track history only when the supplied data supports it. " +
                "Across-season callbacks are welcome but never force one. Do not make formal predictions, upset picks, or segment-style calls. " +
                "Resolve racing-game names and Discord aliases through the supplied driver identities; use canonical/display names in prose. " +
                "Return strict JSON only: {\"body\": string, \"predictions\": [], \"story_focus\": string}. " +
                JSON.stringify(raceNight);
        }

        recapPrompt(raceNight, races) {
            return "\nWrite one combined race-night recap from the JSON below. Treat every round uploaded for the night as one event. " +
                "Lead with what actually happened, then explain the consequences without restating the full standings. " +
                "Continuity with the preview is optional and should only be a brief callback when it genuinely matters. Do not grade predictions or invent formal prediction segments. " +
                "If standings barely changed, do not manufacture a championship essay. If they changed meaningfully, explain the few movements that matter. " +
                "Use canonical driver identities where aliases overlap across games. Be specific about performance and consequences. " +
                "Return strict JSON only: {\"body\": string, \"predictions\": [], \"story_focus\": string}. " +
                JSON.stringify({ raceNight, races });
        }

        async postApprovalMessage(raceNight, kind) {
            const isLocal = process.env.NODE_ENV === 'local' || process.env.NODE_ENV === 'dev';
            const approvalChannelId = process.env.CHORLEY_APPROVAL_CHANNEL || (isLocal ? process.env.DEV_GENERAL_CHANNEL : null);
            if (!approvalChannelId) throw new Error('CHORLEY_APPROVAL_CHANNEL is not configured');
            const channel = await _.get(this).client.channels.fetch(approvalChannelId);
            const draft = raceNight[kind];
            const label = kind === 'preview' ? 'Race preview' : 'Race recap';
            const embed = new EmbedBuilder()
                .setTitle(`${label}: ${raceNight.league.name}`)
                .setDescription(draft.body.slice(0, 4096))
                .setFooter({ text: `${raceNight.event_date} · Draft ${raceNight.id}` })
                .setColor(kind === 'preview' ? 0xf7a800 : 0x2fbf71);
            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(`chorley:${kind}:${raceNight.id}:approve`)
                    .setLabel('Approve and send')
                    .setStyle(ButtonStyle.Success),
                new ButtonBuilder()
                    .setCustomId(`chorley:${kind}:${raceNight.id}:refine`)
                    .setLabel('Refine')
                    .setStyle(ButtonStyle.Secondary),
                new ButtonBuilder()
                    .setCustomId(`chorley:${kind}:${raceNight.id}:regenerate`)
                    .setLabel('Start over')
                    .setStyle(ButtonStyle.Secondary),
                new ButtonBuilder()
                    .setCustomId(`chorley:${kind}:${raceNight.id}:skip`)
                    .setLabel('Skip')
                    .setStyle(ButtonStyle.Danger)
            );
            logChorley('discord', 'posting approval draft', { raceNightId: raceNight.id, kind, channelId: approvalChannelId });
            const message = await channel.send({ embeds: [embed], components: [row] });
            logChorley('discord', 'approval draft posted', { raceNightId: raceNight.id, kind, messageId: message.id });
            await this.api(`/api/chorley/race-nights/${raceNight.id}/approval-message/`, {
                method: 'POST',
                body: JSON.stringify({ kind, message_id: message.id }),
            });
        }

        async handleInteraction(interaction) {
            const allowedUsers = (process.env.CHORLEY_APPROVAL_USER_IDS || '')
                .split(',').map((id) => id.trim()).filter(Boolean);
            if (interaction.isModalSubmit() && interaction.customId.startsWith('chorley-refine:')) {
                if (allowedUsers.length && !allowedUsers.includes(interaction.user.id)) {
                    await interaction.reply({ content: 'You are not allowed to refine Chorley drafts.', ephemeral: true });
                    return;
                }
                const [, kind, raceNightId] = interaction.customId.split(':');
                const feedback = interaction.fields.getTextInputValue('chorley-feedback').trim();
                await interaction.deferReply({ ephemeral: true });
                await this.generateRaceNightNow(raceNightId, kind, { feedback });
                await interaction.editReply('Feedback applied. A fresh draft is waiting for approval.');
                return;
            }
            if (!interaction.isButton() || !interaction.customId.startsWith('chorley:')) return;
            if (allowedUsers.length && !allowedUsers.includes(interaction.user.id)) {
                await interaction.reply({ content: 'You are not allowed to approve Chorley drafts.', ephemeral: true });
                return;
            }

            const [, kind, raceNightId, action] = interaction.customId.split(':');
            if (!['preview', 'recap'].includes(kind) || !['approve', 'refine', 'regenerate', 'skip'].includes(action)) return;
            if (action === 'refine') {
                const modal = new ModalBuilder()
                    .setCustomId(`chorley-refine:${kind}:${raceNightId}`)
                    .setTitle(`Refine ${kind}`)
                    .addComponents(new ActionRowBuilder().addComponents(
                        new TextInputBuilder()
                            .setCustomId('chorley-feedback')
                            .setLabel('What should Chorley change?')
                            .setStyle(TextInputStyle.Paragraph)
                            .setPlaceholder('e.g. Make the opening more direct and focus on the title fight')
                            .setRequired(true)
                            .setMaxLength(1200)
                    ));
                await interaction.showModal(modal);
                return;
            }
            logChorley('discord', 'approval interaction', {
                userId: interaction.user.id,
                raceNightId,
                kind,
                action,
            });
            await interaction.deferUpdate();
            const result = await this.api(`/api/chorley/race-nights/${raceNightId}/decision/`, {
                method: 'POST',
                body: JSON.stringify({ kind, action }),
            });
            await interaction.message.edit({ components: [] });

            if (action === 'approve') {
                if (result.race_night[kind].status !== 'sent') {
                    await this.deliverApproved(result.race_night, kind);
                }
                await interaction.followUp({ content: `${kind} approved.`, ephemeral: true });
            } else if (action === 'regenerate') {
                await interaction.followUp({ content: `${kind} queued for regeneration.`, ephemeral: true });
                await this.generateAndRequestApproval(result.race_night, kind);
            } else {
                await interaction.followUp({ content: `${kind} skipped.`, ephemeral: true });
            }
        }

        splitDiscordMessage(body) {
            const chunks = [];
            let remaining = body.trim();
            while (remaining.length > 1900) {
                let splitAt = remaining.lastIndexOf('\n', 1900);
                if (splitAt < 800) splitAt = remaining.lastIndexOf(' ', 1900);
                if (splitAt < 800) splitAt = 1900;
                chunks.push(remaining.slice(0, splitAt).trim());
                remaining = remaining.slice(splitAt).trim();
            }
            if (remaining) chunks.push(remaining);
            return chunks;
        }

        async deliverApproved(raceNight, kind) {
            const { bot } = _.get(this);
            const channel = bot.leagueChat || bot.generalChat;
            if (!channel) throw new Error('No Discord delivery channel is available');
            const body = raceNight[kind].body;
            if (!body) throw new Error(`${kind} was approved without a draft body`);
            let claim;
            try {
                claim = await this.api(`/api/chorley/race-nights/${raceNight.id}/delivery-claim/`, {
                    method: 'POST',
                    body: JSON.stringify({ kind }),
                });
            } catch (error) {
                if (error.message.includes('(409)')) return;
                throw error;
            }
            if (!claim.claimed) return;
            const chunks = this.splitDiscordMessage(body);
            logChorley('discord', 'delivering approved content', {
                raceNightId: raceNight.id,
                kind,
                channelId: channel.id,
                chunks: chunks.length,
            });
            let firstMessage;
            for (const chunk of chunks) {
                const sent = await channel.send(chunk);
                firstMessage ||= sent;
            }
            await this.api(`/api/chorley/race-nights/${raceNight.id}/sent/`, {
                method: 'POST',
                body: JSON.stringify({ kind, delivery_message_id: firstMessage.id }),
            });
            logChorley('discord', 'approved content delivered', {
                raceNightId: raceNight.id,
                kind,
                firstMessageId: firstMessage.id,
            });
        }
    }

    return EditorialController;
})();
