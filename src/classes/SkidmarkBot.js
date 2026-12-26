const { Client, GatewayIntentBits } = require('discord.js');
const { GoogleGenAI } = require("@google/genai");
const DatabaseController = require('./DatabaseController');
const { tools } = require('./GeminiFunctions');
const { formatLapTime, preFormatRaceData } = require('../utils/formatters');

const BOT_USER_ID = '@' + process.env.DISCORD_BOT_ID;
const PRIMARY_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash-lite";
const FALLBACK_MODELS = process.env.GEMINI_FALLBACK_MODELS
    ? process.env.GEMINI_FALLBACK_MODELS.split(',').map(m => m.trim()).filter(Boolean)
    : [];
const MODEL_LIST = [PRIMARY_MODEL, ...FALLBACK_MODELS];

const SYSTEM_INSTRUCTIONS =
    "Your name is Chorley. You are the spirit of James Hunt — 1976 Formula One World Champion, a man who wrung everything out of a racing car and expected everyone else to do the same. " +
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
                isInit : false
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

        getModel(){
            return _.get(this).model;
        }

        init(){
            if(!_.get(this).isInit){
                _.get(this).botClient.on('ready', () => {
                    console.log(`Logged in as ${_.get(this).botClient.user.tag} to environment "${process.env.NODE_ENV}"!`);
                    _.get(this).generalChat = _.get(this).botClient.channels.cache.get( 
                        process.env.NODE_ENV === 'dev' || process.env.NODE_ENV === 'local'
                        ? process.env.DEV_GENERAL_CHANNEL 
                        : process.env.PROD_GENERAL_CHANNEL );
                    _.get(this).leagueChat = _.get(this).botClient.channels.cache.get(process.env.LEAGUE_CHANNEL);
                });
                   
                // Log In our bot
                _.get(this).botClient.login(process.env.BOT_CLIENT_TOKEN);
                   
                _.get(this).botClient.on('messageCreate', msg => {
                    if( msg.author.id !== _.get(this).botClient.user.id){
                        var isDev = process.env.NODE_ENV === 'dev' || process.env.NODE_ENV === 'local';
                        var isDevChannel = process.env.ALLOWED_DEV_CHANNELS?.split(',').includes(msg.channelId) ?? false;
                        if( msg.content.indexOf(BOT_USER_ID) !== -1 &&
                            (isDev && isDevChannel || !isDev && !isDevChannel)){
                            this.geminiGeneralChat(msg.author.username, msg.content,msg.channelId);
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
            return status === 429 || status === 503 ||
                msg.includes('resource_exhausted') ||
                msg.includes('quota') ||
                msg.includes('rate limit') ||
                msg.includes('service unavailable');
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

        async geminiGeneralChat(username, usermsg, channelId, _attempt = 0) {
            try {
                const chatChannel = _.get(this).botClient.channels.cache.get(channelId);
                const response = await this._sendWithFallback(username + " >> " + usermsg);
                
                const { text, intermediateText, dataError } = await this.processGeminiResponse(response);

                if (dataError) {
                    const maxAttempts = _.get(this).modelList.length - 1;
                    if ((this._isRetriableError(dataError) || this._isFunctionRoleError(dataError)) && _attempt < maxAttempts) {
                        console.warn(`[Chorley] Pipeline error on attempt ${_attempt + 1}, rotating and retrying...`);
                        this._rotateToNextModel();
                        return this.geminiGeneralChat(username, usermsg, channelId, _attempt + 1);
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
            
            try {
                switch(functionName) {
                    case 'getRecentRaces':
                        return await db.getRecentRaces(args.limit || 5, args.leagueId);
                    
                    case 'getRaceResults':
                        return await db.getRaceResults(args.raceId);
                    
                    case 'getDriverStats':
                        return await db.getDriverStats(args.driverName, args.leagueId);
                    
                    case 'getLeagueStandings':
                        return await db.getLeagueStandings(args.leagueId);
                    
                    case 'getActiveLeagues':
                        return await db.getActiveLeagues();
                    
                    case 'getCompletedLeagues':
                        return await db.getCompletedLeagues();
                    
                    case 'getLapTimes':
                        return await db.getLapTimes(args.raceId, args.driverName);
                    
                    case 'getHeadToHead':
                        return await db.getHeadToHead(args.driver1, args.driver2);
                    
                    case 'searchDrivers':
                        return await db.searchDrivers(args.query);
                    
                    case 'getAllRaces':
                        return await db.getAllRaces(args.limit || 20, args.trackName, args.vehicleClass);
                    
                    case 'getDriverRaceHistory':
                        return await db.getDriverRaceHistory(args.driverName, args.limit || 20);
                    
                    case 'getRecentWinners':
                        return await db.getRecentWinners(args.limit || 10);
                    
                    case 'getMostRecentLeague':
                        return await db.getMostRecentLeague(args.activeOnly || false);
                    
                    case 'getChampionshipWinners':
                        return await db.getChampionshipWinners();
                    
                    case 'getLeagueDetails':
                        return await db.getLeagueDetails(args.leagueId);
                    
                    case 'getChampionshipStats':
                        return await db.getChampionshipStats();
                    
                    case 'formatLapTime':
                        return { formatted_time: formatLapTime(args.milliseconds) };
                    
                    default:
                        console.error(`Unknown function: ${functionName}`);
                        return { error: `Unknown function: ${functionName}` };
                }
            } catch (err) {
                console.error(`Error executing function ${functionName}:`, err.message);
                return { error: err.message };
            }
        }

        static async getRaceSummaryData(raceId, game = 'AMS2') {
            const normalizedGame = String(game || 'AMS2').toUpperCase();
            const baseUrl = process.env.SKIDMARK_API;

            if (normalizedGame === 'AC') {
                const sessionResponse = await fetch(`${baseUrl}/api/ac-results/session/${raceId}/`);
                if (!sessionResponse.ok) {
                    throw new Error(`Failed to fetch Assetto Corsa session ${raceId}: ${sessionResponse.status}`);
                }
                const session = await sessionResponse.json();
                if (session.game !== 'AC' || String(session.id) !== String(raceId)) {
                    throw new Error(`AC recap endpoint returned the wrong session for ${raceId}`);
                }
                const stageEntries = await Promise.all(session.stages.map(async (stage) => {
                    const resultsResponse = await fetch(`${baseUrl}/api/ac-results/stage-results/?stage_id=${stage.id}`);
                    if (!resultsResponse.ok) {
                        throw new Error(`Failed to fetch AC stage ${stage.id} results: ${resultsResponse.status}`);
                    }
                    return [String(stage.id), await resultsResponse.json()];
                }));

                return {
                    game: 'AC',
                    race: session,
                    stages: Object.fromEntries(stageEntries),
                    track_name: session.track_name,
                    track_config: session.track_config,
                    vehicle_class_name: session.car_model,
                };
            }

            const raceResponse = await fetch(`${baseUrl}/api/batchupload/sms_stats_data/${raceId}/`);
            if (!raceResponse.ok) {
                throw new Error(`Failed to fetch AMS2 race ${raceId}: ${raceResponse.status}`);
            }
            return { ...await raceResponse.json(), game: 'AMS2' };
        }

        async sendRaceSummary(raceId, withLeague = false, game = 'AMS2') {
            try {
                const raceData = await SkidmarkBot.getRaceSummaryData(raceId, game);
                
                // Pre-format all millisecond time fields to avoid Gemini needing to call formatLapTime
                const formattedRaceData = preFormatRaceData(raceData);
                
                let prompt = "Here are the results of a recent race in the Skidmark Tour Racing League. "
                    + "Write a race summary of four to eight sentences. You are Chorley — write it in character. "
                    + "That means: short punchy sentences, contempt for mediocrity, specific callouts of whoever drove badly and whoever actually showed up. "
                    + "If someone dominated, say so — and whether they deserved to. If someone fell apart, name them and explain why it's not surprising. "
                    + "Identify the game, track, vehicle or vehicle class, and race date. For AMS2, end_time is epoch seconds; for AC, session_date is an ISO timestamp. "
                    + "Time fields have been pre-formatted with '_formatted' suffixes — use those, never raw millisecond values. "
                    + JSON.stringify(formattedRaceData);

                if (withLeague && raceData?.race?.league) {
                    const leagueDetails = await fetch(process.env.SKIDMARK_API + `/leagues/get/stats/?id=${raceData.race.league}`);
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
                
                const response = await this._sendWithFallback(prompt);
                const { text } = await this.processGeminiResponse(response);
                
                // Guard against empty responses
                if (!text || text.trim() === '') {
                    console.error('Gemini returned empty response for race summary');
                    _.get(this).generalChat.send("I tried to summarize that race but came up empty. Try again?");
                    return;
                }
                
                if( withLeague && raceData?.race?.league ) {
                    _.get(this).leagueChat.send(text);
                }else {
                    _.get(this).generalChat.send(text);
                }
            }catch(err){
              this._errorHandler(err);
            }
        }

        async sendLeagueRecap(){
            try {
                const leagueDetails = await fetch(process.env.SKIDMARK_API + `/leagues/get/stats/?id=28`);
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