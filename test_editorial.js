const assert = require('assert');
const EditorialController = require('./src/classes/EditorialController');
const SkidmarkBot = require('./src/classes/SkidmarkBot');

class FakeBot {
    constructor(text) {
        this.generatedPrompt = '';
        this.botClient = { channels: { fetch: async () => null } };
        this.responseText = text;
        this.leagueChat = null;
        this.generalChat = null;
    }

    async sendEditorialMessage(prompt) {
        this.generatedPrompt = prompt;
        return { prompt, text: this.responseText };
    }

    static async getRaceSummaryData(id, game) {
        return { game, race: { id }, stages: {} };
    }
}

(async () => {
    const bot = new FakeBot(JSON.stringify({
        body: 'Adam has enough pace to make the front uncomfortable.',
        predictions: [{ subject: 'Adam', prediction: 'Wins the feature round.' }],
        story_focus: 'Adam versus the championship leader',
    }));
    const controller = new EditorialController(bot);
    assert.match(
        controller.formatCentralDate('2026-12-30T01:30:00+00:00'),
        /7:30 PM (CST|CDT)/
    );
    assert.match(controller.formatCentralTime('2026-12-30T01:30:00+00:00'), /7:30 PM (CST|CDT)/);
    assert.deepEqual(
        controller.getCentralClock('America/Chicago', new Date('2026-12-29T18:00:00Z')),
        { dateKey: '2026-12-29', hour: 12, minute: 0 }
    );
    assert.deepEqual(
        controller.getCentralClock('America/Chicago', new Date('2026-07-15T17:00:00Z')),
        { dateKey: '2026-07-15', hour: 12, minute: 0 }
    );
    let pollCount = 0;
    controller.poll = async () => { pollCount += 1; };
    const noon = new Date('2026-12-29T18:00:30Z');
    assert.equal(await controller.runScheduledPoll('America/Chicago', 12, noon), true);
    assert.equal(await controller.runScheduledPoll('America/Chicago', 12, noon), false);
    assert.equal(pollCount, 1);

    const preview = await controller.generateDraft({
        id: 1,
        event_date: '2026-12-31',
        league: { id: 4, name: 'Thursday League', game: 'AC' },
        rounds: [{ id: 10, game: 'AC', track_name: 'monaco' }],
        standings: [],
        standings_history: [],
        driver_identities: [],
        recent_editorial_messages: [],
        preview: { predictions: [] },
    }, 'preview');

    assert.equal(preview.predictions.length, 0);
    assert.ok(preview.body.length <= 1600);
    assert.match(bot.generatedPrompt, /Lee Chorley/);
    assert.match(bot.generatedPrompt, /must never claim to be James Hunt or refer to yourself as James Hunt/);
    assert.match(bot.generatedPrompt, /4 to 7 sentences in at most 1,600 characters/);
    assert.match(bot.generatedPrompt, /2 to 4 short paragraphs separated by blank lines/);
    assert.match(bot.generatedPrompt, /Never return one dense paragraph/);
    assert.match(bot.generatedPrompt, /Do not make formal predictions, upset picks/);
    assert.match(bot.generatedPrompt, /every scheduled round in one flowing piece/);
    assert.match(bot.generatedPrompt, /get people ready for tonight/);
    assert.match(bot.generatedPrompt, /Do not open with the generic sentence 'we are racing tonight'/);
    assert.match(bot.generatedPrompt, /characterful Chorley observation/);
    assert.match(bot.generatedPrompt, /specific barb or insight/);
    assert.match(bot.generatedPrompt, /For tonight's rounds, use time_display only/);
    assert.match(bot.generatedPrompt, /Use date_display only when clarifying a different date/);
    assert.match(bot.generatedPrompt, /Never expose ISO or 24-hour time/);

    const refinementPrompt = controller.previewPrompt({
        preview: {
            body: 'The existing draft starts cleanly.',
            story_focus: 'Editor feedback: Make the opening more direct',
        },
        rounds: [],
    });
    assert.match(refinementPrompt, /preserve everything that already works/);
    assert.match(refinementPrompt, /Make the opening more direct/);
    assert.match(refinementPrompt, /The existing draft starts cleanly/);

    bot.responseText = JSON.stringify({ body: 'Both rounds changed the title fight.', predictions: [], story_focus: 'Title swing' });
    const recap = await controller.generateDraft({
        id: 2,
        preview: { story_focus: 'Adam pressure', predictions: [{ subject: 'Adam', prediction: 'Podium' }] },
        rounds: [
            { id: 10, game: 'AC', source_id: 18 },
            { id: 11, game: 'AC', source_id: 19 },
        ],
        recent_editorial_messages: [],
    }, 'recap');
    assert.match(bot.generatedPrompt, /both rounds|every round/i);
    assert.doesNotMatch(bot.generatedPrompt, /grade a bold pick|upset that failed or landed/);
    assert.ok(recap.body);

    bot.responseText = JSON.stringify({
        body: 'A sentence that is deliberately far too long. '.repeat(80),
        predictions: [],
        story_focus: 'focus '.repeat(100),
    });
    const capped = await controller.generateDraft({ id: 3, rounds: [], preview: {} }, 'preview');
    assert.ok(capped.body.length <= 1600);
    assert.ok(capped.story_focus.length <= 255);
    assert.equal(capped.predictions.length, 0);

    const dense = controller.formatEditorialParagraphs(
        'First sentence lands. Second sentence carries the point. Third sentence turns the knife. Fourth sentence sets the night up. Fifth sentence closes it.'
    );
    assert.equal(dense.split('\n\n').length, 3);
    const lapParagraphs = controller.formatEditorialParagraphs(
        'Adam set a 1:23.456 while the 0.250 gap kept shrinking. Ben still finished behind him.'
    );
    assert.equal(lapParagraphs, 'Adam set a 1:23.456 while the 0.250 gap kept shrinking. Ben still finished behind him.');

    const chunks = controller.splitDiscordMessage('word '.repeat(900));
    assert.ok(chunks.length > 1);
    assert.ok(chunks.every((chunk) => chunk.length <= 1900));

    const draftBot = new FakeBot('');
    let approvalPayload;
    draftBot.botClient.channels.fetch = async (channelId) => ({
        id: channelId,
        send: async (payload) => {
            approvalPayload = payload;
            return { id: 'message-1' };
        },
    });
    const draftController = new EditorialController(draftBot);
    draftController.api = async () => ({});
    const originalEnv = {
        NODE_ENV: process.env.NODE_ENV,
        ALLOWED_DEV_CHANNELS: process.env.ALLOWED_DEV_CHANNELS,
        CHORLEY_APPROVAL_CHANNEL: process.env.CHORLEY_APPROVAL_CHANNEL,
        DEV_GENERAL_CHANNEL: process.env.DEV_GENERAL_CHANNEL,
        CHORLEY_APPROVAL_USER_IDS: process.env.CHORLEY_APPROVAL_USER_IDS,
        CHORLEY_EDITORIAL_OWNER: process.env.CHORLEY_EDITORIAL_OWNER,
        LEAGUE_CHANNEL: process.env.LEAGUE_CHANNEL,
    };
    process.env.NODE_ENV = 'local';
    process.env.ALLOWED_DEV_CHANNELS = 'dev-channel';
process.env.LEAGUE_CHANNEL = 'dev-channel';
    process.env.CHORLEY_EDITORIAL_OWNER = 'local';
    process.env.CHORLEY_APPROVAL_CHANNEL = 'production-channel';
    await assert.rejects(
        () => draftController.postApprovalMessage({
            id: 8,
            league: { name: 'Test League' },
            event_date: '2026-12-29',
            preview: { body: 'Draft', draft_revision: 4 },
        }, 'preview'),
        /not in ALLOWED_DEV_CHANNELS/
    );
    process.env.CHORLEY_APPROVAL_CHANNEL = 'dev-channel';
    await draftController.postApprovalMessage({
        id: 8,
        league: { name: 'Test League' },
        event_date: '2026-12-29',
        preview: { body: 'Draft', revision: 4 },
    }, 'preview');
    const buttonIds = approvalPayload.components[0].toJSON().components.map((component) => component.custom_id);
    assert.ok(buttonIds.every((customId) => customId.startsWith('chorley:local:preview:8:4:')));

    let savedDraftPayload;
    draftController.api = async (path, options = {}) => {
        if (path.endsWith('/claim/')) return {
            generation_token: 'generation-token-1',
            race_night: { id: 8, rounds: [] },
        };
        if (path.endsWith('/draft/')) {
            savedDraftPayload = JSON.parse(options.body);
            return { race_night: { id: 8, preview: { body: 'Draft', revision: 5 } } };
        }
        throw new Error(`Unexpected API call: ${path}`);
    };
    draftController.generateDraft = async () => ({ body: 'Draft', story_focus: 'Focus' });
    draftController.postApprovalMessage = async () => {};
    await draftController.generateAndRequestApproval({ id: 8 }, 'preview');
    assert.equal(savedDraftPayload.generation_token, 'generation-token-1');

    const devDeliveryMessages = [];
    draftBot.leagueChat = { id: 'dev-channel' };
    draftBot.generalChat = { id: 'production-channel', send: async () => assert.fail('general channel selected') };
    draftBot.botClient.channels.fetch = async (channelId) => ({
        id: channelId,
        send: async (content) => {
            devDeliveryMessages.push(content);
            return { id: `sent-${devDeliveryMessages.length}` };
        },
    });
    let deliveryAttemptId;
    draftController.api = async (path, options = {}) => {
        if (path.endsWith('/delivery-claim/')) {
            deliveryAttemptId = JSON.parse(options.body).delivery_attempt_id;
            assert.match(deliveryAttemptId, /^[0-9a-f-]{36}$/i);
            return { claimed: true };
        }
        if (path.endsWith('/sent/')) {
            assert.equal(JSON.parse(options.body).delivery_attempt_id, deliveryAttemptId);
            return {};
        }
        throw new Error(`Unexpected API call: ${path}`);
    };
    await draftController.deliverApproved({ id: 8, preview: { body: 'Approved draft' } }, 'preview');
    assert.deepEqual(devDeliveryMessages, ['Approved draft']);

    let decisionPayload;
    const interactionController = new EditorialController(draftBot);
    interactionController.api = async (path, options = {}) => {
        if (path.endsWith('/race-nights/8/')) {
            return { race_night: { preview: { draft_revision: 4, approval_message_id: 'approval-message-1' } } };
        }
        decisionPayload = JSON.parse(options.body);
        return { race_night: { preview: { status: 'sent' } } };
    };
    process.env.CHORLEY_APPROVAL_USER_IDS = '';
    const interaction = {
        customId: 'chorley:local:preview:8:4:approve',
        channelId: 'dev-channel',
        user: { id: 'reviewer' },
        deferred: false,
        replied: false,
        message: { id: 'approval-message-1', edit: async () => {} },
        isModalSubmit: () => false,
        isButton: () => true,
        deferUpdate: async function () { this.deferred = true; },
        followUp: async () => {},
        reply: async function () { this.replied = true; },
    };
    await interactionController.handleInteraction(interaction);
    assert.equal(decisionPayload.draft_revision, 4);

    let foreignApiCalled = false;
    interactionController.api = async () => { foreignApiCalled = true; };
    await interactionController.handleInteraction({
        ...interaction,
        customId: 'chorley:prod:preview:8:4:approve',
    });
    assert.equal(foreignApiCalled, false);

    let buttonsCleared = false;
    draftBot.botClient.channels.fetch = async (channelId) => ({
        id: channelId,
        messages: {
            fetch: async () => ({ edit: async ({ components }) => { buttonsCleared = components.length === 0; } }),
        },
    });
    interactionController.api = async () => ({
        race_night: {
            id: 8,
            preview: { status: 'sent', approval_message_id: 'approval-message-1' },
        },
    });
    await interactionController.syncRaceNightApproval(8, 'preview');
    assert.equal(buttonsCleared, true);

    let failureResponse = null;
    const failedInteraction = {
        customId: 'chorley:local:preview:8:4:approve',
        channelId: 'dev-channel',
        user: { id: 'reviewer' },
        deferred: false,
        replied: false,
        message: { id: 'approval-message-1', edit: async () => {} },
        isModalSubmit: () => false,
        isButton: () => true,
        deferUpdate: async function () { this.deferred = true; },
        followUp: async (message) => { failureResponse = message; },
        reply: async (message) => { failureResponse = message; },
    };
    interactionController.api = async () => { throw new Error('revision conflict'); };
    await interactionController.handleInteraction(failedInteraction);
    assert.match(failureResponse.content, /revision conflict/);
    assert.equal(failureResponse.ephemeral, true);

    process.env.SKIDMARK_API = 'https://example.test';
    process.env.BOT_SERVER_TOKEN = 'token';
    const originalFetch = global.fetch;
    global.fetch = async () => { throw new Error('identity service unavailable'); };
    assert.equal(await SkidmarkBot.prototype.resolveDiscordIdentity.call({}, 'discord-1', 'Casey'), null);
    global.fetch = originalFetch;
    Object.entries(originalEnv).forEach(([key, value]) => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    });

    global.fetch = async () => ({
        ok: true,
        json: async () => ({ id: 99, game: 'AMS2', stages: [] }),
    });
    await assert.rejects(() => SkidmarkBot.getRaceSummaryData(18, 'AC'), /wrong session/);

    console.log('Editorial preview/recap prompt tests OK');
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
