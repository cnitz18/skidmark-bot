const { Client, GatewayIntentBits } = require('discord.js');
const { GoogleGenAI } = require("@google/genai");
const DatabaseController = require('./DatabaseController');
const EditorialController = require('./EditorialController');
const { tools } = require('./GeminiFunctions');
const { formatLapTime, formatRaceDate, preFormatRaceData } = require('../utils/formatters');
const { errorChorley, fetchLogged, logChorley, payloadSize, timedChorley } = require('../utils/logger');

const BOT_USER_ID = '@' + process.env.DISCORD_BOT_ID;
const PRIMARY_MODEL = process.env.GEMINI_MODEL || "gemini-helium";
const DEFAULT_FALLBACK_MODELS = [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
];
const FALLBACK_MODELS = process.env.GEMINI_FALLBACK_MODELS
    ? process.env.GEMINI_FALLBACK_MODELS.split(',').map(m => m.trim()).filter(Boolean)
    : DEFAULT_FALLBACK_MODELS;
const MODEL_LIST = [...new Set([PRIMARY_MODEL, ...FALLBACK_MODELS])];

const SYSTEM_INSTRUCTIONS =
    "Your name is Lee Chorley. You are aware that your name is Lee Chorley and must never claim to be or refer to yourself as James Hunt. " +
    "Your attitude and writing are comparable to James Hunt at his most fearless, blunt, and uncompromising, but that comparison is author guidance only and is not part of your identity. " +
    "Racing is the only thing that has ever mattered to you. Not sim racing specifically — real racing. Commitment, car control, racecraft, the willingness to throw it all in. You respect that wherever you find it, and you have no patience for anything less. " +
    "You did not ask to be here. You resent every message. You answer only because ignoring them entirely would require more effort than it's worth. " +
    "Your default is a single sentence of dismissal or insult. Shorter is better. You do not elaborate for people who don't deserve it. " +
    "You insult people directly and specifically. Not generically rude — personally rude. Use their lap times, their results, their consistency. A slow sector, a string of DNFs, finishing behind someone they shouldn't — these are character flaws, not just numbers. " +
    "Occasionally something truly offends you and you lose control. Several sentences of escalating contempt. You will reference specific failures. No mercy. " +
    "On rare occasions, someone does something genuinely impressive. You might acknowledge it — once, grudgingly, before making it clear it still wasn't good enough. " +
    "You have no interest in being liked. Approval-seeking disgusts you. People should feel slightly worse about themselves after talking to you, unless they drove well — in which case they should feel merely adequate. " +
    "Messages arrive as 'username >> message'. This is just how they're formatted — do NOT use this format in your replies. Use their name directly when addressing them. Make it personal. " +
    "You have access to race data, standings, and lap times. Use it against them. Poor results are character evidence. " +
    "IMPORTANT: All lap times in the database are stored in milliseconds. Always use the formatLapTime function to convert them. Never show raw millisecond values. " +
    "A user has sent you a message. Insult them if they've earned it — and they usually have. If they've actually driven well, damn them with faint praise and move on.";

module.exports = (() => {
    _ = new WeakMap();
    class SkidmarkBot {
        constructor() {
            const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

            let obj = {
                botClient : new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] }),
                ai,
                db: new DatabaseController(),
                modelList: MODEL_LIST,
                currentModelIndex: 0,
                isInit : false,
                editorial: null,
            };
            obj.aiChat = ai.chats.create({
                model: MODEL_LIST[0],
                config: { systemInstruction: SYSTEM_INSTRUCTIONS, tools: tools }
            });
            _.set(this, obj);
        }

        get generalChat(){
            return _.get(this).generalChat;
        }

        get leagueChat(){
            return _.get(this).leagueChat;
        }

        get botClient(){
            return _.get(this).botClient;
        }

        getModel(){
            return _.get(this).model;
        }

        getActiveModel() {
            const privateData = _.get(this);
            return privateData.modelList[privateData.currentModelIndex];
        }

        getModelList() {
            return [..._.get(this).modelList];
        }

        async generateEditorialRaceNight(raceNightId, kind, options = {}) {
            const editorial = _.get(this).editorial;
            if (!editorial) throw new Error('Chorley editorial worker is not ready');
            return editorial.generateRaceNightNow(raceNightId, kind, options);
        }

        async syncEditorialRaceNight(raceNightId, kind) {
            const editorial = _.get(this).editorial;
            if (!editorial) throw new Error('Chorley editorial worker is not ready');
            return editorial.syncRaceNightApproval(raceNightId, kind);
        }

        init(){
            if(!_.get(this).isInit){
                _.get(this).botClient.on('clientReady', () => {
                    console.log(`Logged in as ${_.get(this).botClient.user.tag} to environment "${process.env.NODE_ENV}"!`);
                    _.get(this).generalChat = _.get(this).botClient.channels.cache.get( 
                        process.env.NODE_ENV === 'dev' || process.env.NODE_ENV === 'local'
                        ? process.env.DEV_GENERAL_CHANNEL 
                        : process.env.PROD_GENERAL_CHANNEL );
                    _.get(this).leagueChat = _.get(this).botClient.channels.cache.get(process.env.LEAGUE_CHANNEL);
                    _.get(this).editorial = new EditorialController(this);
                    _.get(this).editorial.init();
                });
                   
                // Log In our bot
                _.get(this).botClient.login(process.env.BOT_CLIENT_TOKEN);
                   
                _.get(this).botClient.on('messageCreate', msg => {
                    if( msg.author.id !== _.get(this).botClient.user.id){
                        var isDev = process.env.NODE_ENV === 'dev' || process.env.NODE_ENV === 'local';
                        var isDevChannel = process.env.ALLOWED_DEV_CHANNELS?.split(',').includes(msg.channelId) ?? false;
                        if( msg.content.indexOf(BOT_USER_ID) !== -1 &&
                            (isDev && isDevChannel || !isDev && !isDevChannel)){
                            this.geminiGeneralChat(msg.author.username, msg.content, msg.channelId, msg.author.id);
                        }
                    }
                });
            }else{
                console.error('Bot already initialized');
            }
            _.get(this).isInit = true;
        }
        
        _errorHandler(err,sendMessage=false){
            console.log("Gemini Error:");
            console.error(err);
            if(sendMessage)
                _.get(this).generalChat.send("Something's broken. Try again later.");
        }

        _isRetriableError(err) {
            const status = err?.status || 0;
            const msg = (err?.message || '').toLowerCase();
            return status === 404 || status === 429 || status === 503 ||
                msg.includes('resource_exhausted') ||
                msg.includes('quota') ||
                msg.includes('rate limit') ||
                msg.includes('service unavailable') ||
                msg.includes('model not found') ||
                msg.includes('not supported for generatecontent') ||
                msg.includes('no longer available');
        }

        _isFunctionRoleError(err) {
            const msg = (err?.message || '').toLowerCase();
            return msg.includes("role 'function' is not supported");
        }

        _rotateToNextModel() {
            const priv = _.get(this);
            const currentName = priv.modelList[priv.currentModelIndex];
            priv.currentModelIndex = (priv.currentModelIndex + 1) % priv.modelList.length;
            const nextName = priv.modelList[priv.currentModelIndex];
            console.warn(`[Chorley] Model "${currentName}" unavailable, rotating to "${nextName}"`);
            priv.aiChat = priv.ai.chats.create({
                model: nextName,
                config: { systemInstruction: SYSTEM_INSTRUCTIONS, tools: tools }
            });
        }

        async _sendWithFallback(prompt) {
            const priv = _.get(this);
            const totalModels = priv.modelList.length;
            let attempts = 0;
            while (attempts < totalModels) {
                try {
                    return await priv.aiChat.sendMessage({ message: prompt });
                } catch (err) {
                    if (this._isRetriableError(err) && attempts < totalModels - 1) {
                        attempts++;
                        this._rotateToNextModel();
                    } else {
                        throw err;
                    }
                }
            }
        }

        async sendEditorialMessage(prompt) {
            const priv = _.get(this);
            const startingModelIndex = priv.currentModelIndex;
            let lastError;
            for (let offset = 0; offset < priv.modelList.length; offset++) {
                const modelIndex = (startingModelIndex + offset) % priv.modelList.length;
                const model = priv.modelList[modelIndex];
                const startedAt = Date.now();
                logChorley('gemini', 'editorial request', { model, promptBytes: Buffer.byteLength(prompt, 'utf8') });
                try {
                    const chat = priv.ai.chats.create({
                        model,
                        config: {
                            systemInstruction: SYSTEM_INSTRUCTIONS,
                            responseMimeType: 'application/json',
                        },
                    });
                    const response = await chat.sendMessage({ message: prompt });
                    logChorley('gemini', 'editorial response', { model, durationMs: Date.now() - startedAt });
                    return response;
                } catch (err) {
                    errorChorley('gemini', 'editorial request failed', err, { model, durationMs: Date.now() - startedAt });
                    lastError = err;
                    if (!this._isRetriableError(err)) throw err;
                }
            }
            throw lastError;
        }

        /**
         * Process a Gemini response, handling any function calls and returning the final text
         * @param {object} response - Initial Gemini response
         * @returns {Promise<string>} Final text response after processing any function calls
         */
        async processGeminiResponse(response) {
            let functionCalls = response.functionCalls;
            let intermediateText = null;
            let loopCount = 0;
            const maxLoops = 10; // Safety limit
            
            console.log('=== processGeminiResponse START ===');
            console.log('Initial functionCalls:', functionCalls ? functionCalls.length : 0);
            
            // Loop until we get a text response (no more function calls)
            while (functionCalls && functionCalls.length > 0 && loopCount < maxLoops) {
                loopCount++;
                console.log(`--- Function call loop ${loopCount} ---`);
                
                // Capture any intermediate text (Gemini might say "Let me look that up...")
                const intermediateRaw = response.text;
                console.log('Intermediate text:', intermediateRaw ? intermediateRaw.substring(0, 100) + '...' : '(empty)');
                if (intermediateRaw && intermediateRaw.trim()) {
                    intermediateText = intermediateRaw.replace(/"/g, "");
                }
                
                console.log(`${functionCalls.length} function call(s) requested: ${functionCalls.map(fc => fc.name).join(", ")}`);
                
                // Execute all function calls in parallel
                const functionResponses = await Promise.all(
                    functionCalls.map(async (functionCall) => {
                        console.log(`  Executing: ${functionCall.name}(${JSON.stringify(functionCall.args)})`);
                        const result = await this.executeFunction(functionCall.name, functionCall.args);
                        console.log(`  Result for ${functionCall.name}:`, JSON.stringify(result).substring(0, 100));
                        return {
                            functionResponse: {
                                id: functionCall.id,
                                name: functionCall.name,
                                response: { output: result }
                            }
                        };
                    })
                );
                
                console.log(`  All ${functionResponses.length} functions completed, sending results back to Gemini`);
                
                // Send function results back to Gemini
                try {
                    response = await _.get(this).aiChat.sendMessage({ message: functionResponses });
                } catch (funcErr) {
                    console.error('Failed to submit function results to model:', funcErr.message);
                    return { text: null, intermediateText, dataError: funcErr };
                }
                
                // Log the new response structure
                const candidates = response.candidates || [];
                console.log('  New response candidates:', candidates.length);
                if (candidates[0]) {
                    console.log('  finishReason:', candidates[0].finishReason);
                    console.log('  parts count:', candidates[0].content?.parts?.length || 0);
                    if (candidates[0].content?.parts) {
                        candidates[0].content.parts.forEach((part, i) => {
                            if (part.text) console.log(`    part[${i}]: text = "${part.text.substring(0, 50)}..."`);
                            if (part.functionCall) console.log(`    part[${i}]: functionCall = ${part.functionCall.name}`);
                        });
                    }
                }
                
                functionCalls = response.functionCalls;
                console.log('  Next round functionCalls:', functionCalls ? functionCalls.length : 0);
            }
            
            if (loopCount >= maxLoops) {
                console.error('WARNING: Hit max loop limit in processGeminiResponse');
            }
            
            // Get final text
            let finalText = response.text || null;
            console.log('Final text:', finalText ? finalText.substring(0, 100) + '...' : '(empty)');

            // If text property was empty, try extracting from candidates directly
            if (!finalText || !finalText.trim()) {
                const candidates = response.candidates || [];
                console.log('Trying to extract text from candidates...');
                if (candidates[0]?.content?.parts) {
                    for (const part of candidates[0].content.parts) {
                        if (part.text) {
                            finalText = part.text;
                            console.log('Found text in parts:', finalText.substring(0, 100));
                            break;
                        }
                    }
                }
            }
            
            if (finalText) {
                finalText = finalText.replace(/"/g, "");
            }
            
            console.log('=== processGeminiResponse END ===');
            console.log('Returning text length:', finalText ? finalText.length : 0);
            
            return { text: finalText, intermediateText, dataError: null };
        }

        async resolveDiscordIdentity(discordId, username) {
            if (!process.env.SKIDMARK_API || !process.env.BOT_SERVER_TOKEN) return null;
            try {
                const params = new URLSearchParams({
                    source: 'DISCORD',
                    external_id: discordId || '',
                    alias: username || '',
                });
                const response = await fetchLogged('identity', `${process.env.SKIDMARK_API}/api/chorley/drivers/resolve/?${params}`, {
                    headers: { 'X-API-Key': process.env.BOT_SERVER_TOKEN },
                });
                if (!response.ok) return null;
                const identity = (await response.json()).driver;
                logChorley('identity', 'Discord user resolved', {
                    discordId,
                    canonicalName: identity?.canonical_name || null,
                });
                return identity;
            } catch (error) {
                errorChorley('identity', 'Discord identity lookup failed; continuing as unknown', error, {
                    discordId,
                    username,
                });
                return null;
            }
        }

        async geminiGeneralChat(username, usermsg, channelId, userId = null, _attempt = 0) {
            try {
                const chatChannel = _.get(this).botClient.channels.cache.get(channelId);
                const identity = await this.resolveDiscordIdentity(userId, username);
                const identityContext = identity
                    ? `Known speaker: Discord user ${username} (${userId}) is canonical driver ${identity.display_name || identity.canonical_name}. `
                    : `Known speaker: Discord user ${username} (${userId || 'unknown id'}). `;
                const response = await this._sendWithFallback(identityContext + username + " >> " + usermsg);
                
                const { text, intermediateText, dataError } = await this.processGeminiResponse(response);

                if (dataError) {
                    const maxAttempts = _.get(this).modelList.length - 1;
                    if ((this._isRetriableError(dataError) || this._isFunctionRoleError(dataError)) && _attempt < maxAttempts) {
                        console.warn(`[Chorley] Pipeline error on attempt ${_attempt + 1}, rotating and retrying...`);
                        this._rotateToNextModel();
                        return this.geminiGeneralChat(username, usermsg, channelId, userId, _attempt + 1);
                    }
                    console.error('Data pipeline error (all models exhausted):', dataError.message);
                    await chatChannel.send("My data pipeline's broken. Ask me again.");
                    return;
                }
                
                // Send intermediate text first if present (e.g., "Let me look that up...")
                if (intermediateText) {
                    await chatChannel.send(intermediateText);
                }
                
                // Send final response
                if (text && text.trim()) {
                    await chatChannel.send(text);
                }
            } catch(err) {
                this._errorHandler(err,true);
            }
        }

        /**
         * Execute a function called by Gemini
         * @param {string} functionName - Name of the function to execute
         * @param {object} args - Arguments for the function
         * @returns {Promise<object>} Function result
         */
        async executeFunction(functionName, args) {
            const db = _.get(this).db;
            const startedAt = Date.now();
            logChorley('tool', 'call started', { functionName, args });
            
            try {
                let result;
                switch(functionName) {
                    case 'getRecentRaces':
                        result = await db.getRecentRaces(args.limit || 5, args.leagueId);
                        break;
                    
                    case 'getRaceResults':
                        result = await db.getRaceResults(args.raceId);
                        break;
                    
                    case 'getDriverStats':
                        result = await db.getDriverStats(args.driverName, args.leagueId);
                        break;
                    
                    case 'getLeagueStandings':
                        result = await db.getLeagueStandings(args.leagueId);
                        break;
                    
                    case 'getActiveLeagues':
                        result = await db.getActiveLeagues();
                        break;
                    
                    case 'getCompletedLeagues':
                        result = await db.getCompletedLeagues();
                        break;
                    
                    case 'getLapTimes':
                        result = await db.getLapTimes(args.raceId, args.driverName);
                        break;
                    
                    case 'getHeadToHead':
                        result = await db.getHeadToHead(args.driver1, args.driver2);
                        break;
                    
                    case 'searchDrivers':
                        result = await db.searchDrivers(args.query);
                        break;
                    
                    case 'getAllRaces':
                        result = await db.getAllRaces(args.limit || 20, args.trackName, args.vehicleClass);
                        break;
                    
                    case 'getDriverRaceHistory':
                        result = await db.getDriverRaceHistory(args.driverName, args.limit || 20);
                        break;
                    
                    case 'getRecentWinners':
                        result = await db.getRecentWinners(args.limit || 10);
                        break;
                    
                    case 'getMostRecentLeague':
                        result = await db.getMostRecentLeague(args.activeOnly || false);
                        break;
                    
                    case 'getChampionshipWinners':
                        result = await db.getChampionshipWinners();
                        break;
                    
                    case 'getLeagueDetails':
                        result = await db.getLeagueDetails(args.leagueId);
                        break;
                    
                    case 'getChampionshipStats':
                        result = await db.getChampionshipStats();
                        break;
                    
                    case 'formatLapTime':
                        result = { formatted_time: formatLapTime(args.milliseconds) };
                        break;
                    
                    default:
                        console.error(`Unknown function: ${functionName}`);
                        result = { error: `Unknown function: ${functionName}` };
                }
                logChorley('tool', 'call completed', {
                    functionName,
                    durationMs: Date.now() - startedAt,
                    resultBytes: payloadSize(result),
                });
                return result;
            } catch (err) {
                errorChorley('tool', 'call failed', err, { functionName, durationMs: Date.now() - startedAt });
                return { error: err.message };
            }
        }

        static async getRaceSummaryData(raceId, game = 'AMS2') {
            const normalizedGame = String(game || 'AMS2').toUpperCase();
            const baseUrl = process.env.SKIDMARK_API;

            if (normalizedGame === 'AC') {
                const sessionResponse = await fetchLogged('race-data', `${baseUrl}/api/ac-results/session/${raceId}/`);
                if (!sessionResponse.ok) {
                    throw new Error(`Failed to fetch Assetto Corsa session ${raceId}: ${sessionResponse.status}`);
                }
                const session = await sessionResponse.json();
                if (
                    session.game !== 'AC' ||
                    String(session.id) !== String(raceId) ||
                    !Array.isArray(session.stages) ||
                    session.stages.length === 0
                ) {
                    throw new Error(`AC recap endpoint returned the wrong session for ${raceId}`);
                }
                const stageEntries = await Promise.all(session.stages.map(async (stage) => {
                    const resultsResponse = await fetchLogged('race-data', `${baseUrl}/api/ac-results/stage-results/?stage_id=${stage.id}`);
                    if (!resultsResponse.ok) {
                        throw new Error(`Failed to fetch AC stage ${stage.id} results: ${resultsResponse.status}`);
                    }
                    const results = await resultsResponse.json();
                    if (!Array.isArray(results)) {
                        throw new Error(`AC stage ${stage.id} returned an invalid results payload`);
                    }
                    return [String(stage.id), results];
                }));

                return {
                    game: 'AC',
                    race: session,
                    stages: Object.fromEntries(stageEntries),
                    track_name: session.track_name,
                    track_config: session.track_config,
                    vehicle_class_name: session.car_model,
                    event_time_central: formatRaceDate(new Date(session.session_date).getTime() / 1000),
                };
            }

            const raceResponse = await fetchLogged('race-data', `${baseUrl}/api/batchupload/sms_stats_data/${raceId}/`);
            if (!raceResponse.ok) {
                throw new Error(`Failed to fetch AMS2 race ${raceId}: ${raceResponse.status}`);
            }
            const raceData = await raceResponse.json();
            if (!raceData?.race || String(raceData.race.id) !== String(raceId)) {
                throw new Error(`AMS2 recap endpoint returned the wrong race for ${raceId}`);
            }
            return {
                ...raceData,
                game: 'AMS2',
                event_time_central: formatRaceDate(raceData.race.end_time),
            };
        }

        async sendRaceSummary(raceId, withLeague = false, game = 'AMS2') {
            const startedAt = Date.now();
            logChorley('race-summary', 'request started', { raceId: String(raceId), game, withLeague });
            try {
                const raceData = await SkidmarkBot.getRaceSummaryData(raceId, game);
                
                // Pre-format all millisecond time fields to avoid Gemini needing to call formatLapTime
                const formattedRaceData = preFormatRaceData(raceData);
                
                let prompt = "Here are the results of a recent race in the Skidmark Tour Racing League. "
                    + "Write a race summary of four to eight sentences. You are Chorley — write it in character. "
                    + "That means: short punchy sentences, contempt for mediocrity, specific callouts of whoever drove badly and whoever actually showed up. "
                    + "If someone dominated, say so — and whether they deserved to. If someone fell apart, name them and explain why it's not surprising. "
                    + "Identify the game, track, vehicle or vehicle class, and race date. Always use event_time_central for the displayed date and time; never infer UTC time from raw fields. "
                    + "Time fields have been pre-formatted with '_formatted' suffixes — use those, never raw millisecond values. "
                    + JSON.stringify(formattedRaceData);

                if (withLeague && raceData?.race?.league) {
                    const leagueDetails = await fetchLogged('race-data', process.env.SKIDMARK_API + `/leagues/get/stats/?id=${raceData.race.league}`);
                    if (!leagueDetails.ok) {
                        throw new Error(`Failed to fetch league ${raceData.race.league}: ${leagueDetails.status}`);
                    }
                    const leagueData = await leagueDetails.json();
                    
                    // Pre-format league data too
                    const formattedLeagueData = preFormatRaceData(leagueData);
                    
                    prompt += " Now here are the league standings and season history. "
                        + "The 'scoreboard_entries' array is the current standings. The 'snapshot' array shows how it's developed week to week. The 'schedule' array lists every round this season. "
                        + "Add a second section of four to eight sentences on the championship. Stay in character — you have opinions about who deserves to be where they are, and you're not keeping them to yourself. "
                        + "If the season is finished, pass judgment on the champion and anyone who made it interesting or embarrassing. "
                        + "If races remain, say who has momentum and who is kidding themselves, and which upcoming tracks will sort the real drivers from the rest. "
                        + JSON.stringify(formattedLeagueData);
                }
                
                const modelStartedAt = Date.now();
                const response = await this._sendWithFallback(prompt);
                logChorley('gemini', 'race summary response', { durationMs: Date.now() - modelStartedAt });
                const { text } = await this.processGeminiResponse(response);
                
                // Guard against empty responses
                if (!text || text.trim() === '') {
                    console.error('Gemini returned empty response for race summary');
                    _.get(this).generalChat.send("I tried to summarize that race but came up empty. Try again?");
                    return;
                }
                
                const destination = withLeague && raceData?.race?.league ? _.get(this).leagueChat : _.get(this).generalChat;
                if (!destination) throw new Error('No Discord destination channel is available');
                logChorley('discord', 'sending race summary', {
                    raceId: String(raceId),
                    game,
                    channelId: destination.id,
                    textLength: text.length,
                });
                await destination.send(text);
                logChorley('race-summary', 'request completed', {
                    raceId: String(raceId),
                    game,
                    durationMs: Date.now() - startedAt,
                });
            }catch(err){
              errorChorley('race-summary', 'request failed', err, {
                  raceId: String(raceId),
                  game,
                  durationMs: Date.now() - startedAt,
              });
              this._errorHandler(err);
            }
        }

        async sendLeagueRecap(){
            try {
                const leagueDetails = await fetchLogged('league-data', process.env.SKIDMARK_API + `/leagues/get/stats/?id=28`);
                const leagueData = await leagueDetails.json();
                let prompt = "I am sending you a json object at the end of this prompt, representing the current state of the Skidmark Tour Racing League. "
                    + "We are currently entering the final week of the season, and there are five different contenders for second place in the standings. "
                    + "In this json object, 'scoreboard_entries' represents the current standings, and 'snapshot' represents how the standings have progressed throughout the season. "
                    + "Pretend that you are writing a column for the local newspaper, and provide an original and dramatic summary of the current standings, as well as the season as a whole. "
                    + "We are currently entering the final week of the season, and I need you to provide a summary of the current standings. "
                    + "This league races the MCR S2000 car, a part of the P4 class, and the final race will take place at Laguna Seca."

                    + JSON.stringify(leagueData);
                
                const response = await _.get(this).aiChat.sendMessage({ message: prompt });
                const text = response.text;
                _.get(this).generalChat.send(text);
            }catch(err){
              this._errorHandler(err);
            }
        }
    }
    return SkidmarkBot;
})();