function formatDetails(details) {
    if (!details || Object.keys(details).length === 0) return '';
    return ` ${JSON.stringify(details).slice(0, 1200)}`;
}

function logChorley(area, event, details = {}) {
    console.log(`[Chorley][${area}] ${event}${formatDetails(details)}`);
}

function warnChorley(area, event, details = {}) {
    console.warn(`[Chorley][${area}] ${event}${formatDetails(details)}`);
}

function errorChorley(area, event, error, details = {}) {
    console.error(`[Chorley][${area}] ${event}${formatDetails({
        ...details,
        error: error?.message || String(error),
    })}`);
}

function safeUrl(url) {
    try {
        const parsed = new URL(url);
        for (const key of [...parsed.searchParams.keys()]) {
            if (/token|secret|password|key|signature/i.test(key)) {
                parsed.searchParams.set(key, '[redacted]');
            }
        }
        return parsed.toString();
    } catch {
        return String(url).split('?')[0];
    }
}

async function timedChorley(area, event, work, details = {}) {
    const startedAt = Date.now();
    logChorley(area, `${event} started`, details);
    try {
        const result = await work();
        logChorley(area, `${event} completed`, { ...details, durationMs: Date.now() - startedAt });
        return result;
    } catch (error) {
        errorChorley(area, `${event} failed`, error, { ...details, durationMs: Date.now() - startedAt });
        throw error;
    }
}

async function fetchLogged(area, url, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const target = safeUrl(url);
    const startedAt = Date.now();
    logChorley(area, 'HTTP request', { method, url: target });
    try {
        const response = await fetch(url, options);
        logChorley(area, 'HTTP response', {
            method,
            url: target,
            status: response.status,
            ok: response.ok,
            durationMs: Date.now() - startedAt,
        });
        return response;
    } catch (error) {
        errorChorley(area, 'HTTP request failed', error, {
            method,
            url: target,
            durationMs: Date.now() - startedAt,
        });
        throw error;
    }
}

function payloadSize(value) {
    try {
        return Buffer.byteLength(JSON.stringify(value), 'utf8');
    } catch {
        return null;
    }
}

module.exports = {
    errorChorley,
    fetchLogged,
    logChorley,
    payloadSize,
    timedChorley,
    warnChorley,
};
