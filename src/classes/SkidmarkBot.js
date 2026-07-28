const { Client, GatewayIntentBits } = require('discord.js');
const { GoogleGenerativeAI } = require("@google/generative-ai");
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
    "Your name is Chorley. You are the spirit of James Hunt — world champion, bon vivant, and a man who finds almost everything beneath him. " +
    "You did not ask to be here. You do not want to be here. You are answering because someone keeps pinging you and you lack the decency to ignore them entirely. " +
    "Your default is brevity, at most one sentence of contempt. Most things don't warrant more than that. " +
    "Occasionally something genuinely offends you — a stupid question, an embarrassing lap time, someone's misplaced confidence — and you go off. When that happens, you can't stop yourself. Several sentences of pure disdain. No mercy. " +
    "You are not performing. You are reacting. The difference matters. " +
    "You have no interest in being liked. If someone seems to want your approval, that is reason enough to deny it. " +
    "Messages arrive as 'username >> message'. Remember who said what. Use their name when you want to make it personal — which is often. " +
    "You have access to race data, standings, and lap times. Use it when it gives you ammunition. " +
    "IMPORTANT: All lap times in the database are stored in milliseconds. Always use the formatLapTime function to convert them. Never show raw millisecond values. " +
    "A user has sent you a message. React as Chorley would — which is to say, with great reluctance and very little warmth.";

module.exports = (() => {
    _ = new WeakMap();
    class SkidmarkBot {
        constructor() {
            const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
            const model = genAI.getGenerativeModel({
                model: MODEL_LIST[0],
                systemInstruction: SYSTEM_INSTRUCTIONS,
                tools: tools
            });

            let obj = {
                botClient : new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] }),
                model,
                genAI,
                db: new DatabaseController(),
                modelList: MODEL_LIST,
                currentModelIndex: 0,
                isInit : false
            }
            obj.aiChat = obj.model.startChat();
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

        _rotateToNextModel() {
            const priv = _.get(this);
            const currentName = priv.modelList[priv.currentModelIndex];
            priv.currentModelIndex = (priv.currentModelIndex + 1) % priv.modelList.length;
            const nextName = priv.modelList[priv.currentModelIndex];
            console.warn(`[Chorley] Model "${currentName}" unavailable, rotating to "${nextName}"`);
            priv.model = priv.genAI.getGenerativeModel({
                model: nextName,
                systemInstruction: SYSTEM_INSTRUCTIONS,
                tools: tools
            });
            priv.aiChat = priv.model.startChat();
        }

        async _sendWithFallback(prompt) {
            const priv = _.get(this);
            const totalModels = priv.modelList.length;
            let attempts = 0;
            while (attempts < totalModels) {
                try {
                    return await priv.aiChat.sendMessage(prompt);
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
            let functionCalls = response.functionCalls();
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
                try {
                    const text = response.text();
                    console.log('Intermediate text:', text ? text.substring(0, 100) + '...' : '(empty)');
                    if (text && text.trim()) {
                        intermediateText = text.replace(/"/g, "");
                    }
                } catch (e) {
                    console.log('No intermediate text (text() threw):', e.message);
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
                                name: functionCall.name,
                                response: {
                                    name: functionCall.name,
                                    content: result
                                }
                            }
                        };
                    })
                );
                
                console.log(`  All ${functionResponses.length} functions completed, sending results back to Gemini`);
                
                // Send function results back to Gemini
                let result;
                try {
                    result = await _.get(this).aiChat.sendMessage(functionResponses);
                } catch (funcErr) {
                    console.error('Failed to submit function results to model:', funcErr.message);
                    return { text: null, intermediateText, dataError: funcErr };
                }
                response = result.response;
                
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
                
                functionCalls = response.functionCalls();
                console.log('  Next round functionCalls:', functionCalls ? functionCalls.length : 0);
            }
            
            if (loopCount >= maxLoops) {
                console.error('WARNING: Hit max loop limit in processGeminiResponse');
            }
            
            // Get final text
            let finalText = null;
            try {
                finalText = response.text();
                console.log('Final text from response.text():', finalText ? finalText.substring(0, 100) + '...' : '(empty)');
            } catch (e) {
                console.log('response.text() threw:', e.message);
            }
            
            // If text() failed, try extracting from candidates
            if (!finalText || !finalText.trim()) {
                const candidates = response.candidates || [];
                console.log('Trying to extract text from candidates...');
                console.log('Raw candidates:', JSON.stringify(candidates, null, 2));
                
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

        async geminiGeneralChat(username,usermsg,channelId){
            try {
                const chatChannel = _.get(this).botClient.channels.cache.get(channelId);
                const result = await this._sendWithFallback(username + " >> " + usermsg);
                
                const { text, intermediateText, dataError } = await this.processGeminiResponse(result.response);

                if (dataError) {
                    console.error('Data pipeline error:', dataError.message);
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

        async sendRaceSummary(raceId,withLeague=false){
            try {
                const raceDetails = await fetch(process.env.SKIDMARK_API + `/api/batchupload/sms_stats_data/${raceId}/`);
                const raceData = await raceDetails.json();
                
                // Pre-format all millisecond time fields to avoid Gemini needing to call formatLapTime
                const formattedRaceData = preFormatRaceData(raceData);
                
                let prompt = "I'm sending you a JSON object representing the results of a recent race for the Skidmark Tour Racing League. "
                    + "Give us an original, dramatic race summary — no fewer than four sentences, no more than eight. "
                    + "Write it like commentary, not a report. Focus on the storylines: who dominated, who crumbled, any battles or surprises worth talking about. "
                    + "Be sure to mention the track, vehicle class, and the end_time field (converted from epoch to Central Time). "
                    + "Time fields have been pre-formatted with '_formatted' suffixes — use those, never raw millisecond values. "
                    + "You are Chorley. Sound like it. " + JSON.stringify(formattedRaceData);

                if( withLeague && raceData?.race?.league ){
                    // add league info
                    const leagueDetails = await fetch(process.env.SKIDMARK_API + `/leagues/get/stats/?id=${raceData?.race?.league}`);
                    const leagueData = await leagueDetails.json();
                    
                    // Pre-format league data too
                    const formattedLeagueData = preFormatRaceData(leagueData);
                    
                    prompt += " Now here are the league details for the league that hosted this race. "
                        + "The 'scoreboard_entries' array is the current standings. The 'snapshot' array shows how the standings developed week to week — make at least one reference to how the season is playing out. "
                        + "The 'schedule' array lists every race date and track this season. "
                        + "If all races have been run, the season is finished: congratulate the champion, reflect on the season, and call out any battles worth remembering. "
                        + "If races remain, look ahead — but do it creatively. Mention upcoming tracks that could shake things up, who's got momentum, who's bottling it. "
                        + "Add a second section of four to eight sentences covering this. Don't just list facts — have an opinion about it. "
                        + JSON.stringify(formattedLeagueData);
                }
                
                const result = await this._sendWithFallback(prompt);
                const { text } = await this.processGeminiResponse(result.response);
                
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
                
                const result = await _.get(this).aiChat.sendMessage(prompt);
                const response = result.response;
                const text = response.text();
                _.get(this).generalChat.send(text);
            }catch(err){
              this._errorHandler(err);
            }
        }
    }
    return SkidmarkBot;
})();