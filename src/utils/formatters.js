/**
 * Utility functions for formatting racing data
 */

/**
 * Convert milliseconds to a human-readable lap time format
 * @param {number} milliseconds - Time in milliseconds
 * @returns {string} Formatted time string (e.g., "1:23.456" or "23.456")
 */
function formatLapTime(milliseconds) {
    if (!milliseconds || milliseconds <= 0) {
        return "N/A";
    }
    
    const totalSeconds = milliseconds / 1000;
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    
    if (minutes > 0) {
        // Format: "1:23.456"
        return `${minutes}:${seconds.toFixed(3).padStart(6, '0')}`;
    } else {
        // Format: "23.456" (no minutes)
        return `${seconds.toFixed(3)}`;
    }
}

/**
 * Convert epoch timestamp to human-readable date/time
 * @param {number} epochSeconds - Unix timestamp in seconds
 * @param {string} timezone - Timezone (default: 'America/Chicago' for Central)
 * @returns {string} Formatted date/time string
 */
function formatRaceDate(epochSeconds, timezone = 'America/Chicago') {
    if (!epochSeconds) {
        return "Unknown date";
    }
    
    const date = new Date(epochSeconds * 1000);
    return date.toLocaleString('en-US', { 
        timeZone: timezone,
        dateStyle: 'medium',
        timeStyle: 'short'
    });
}

/**
 * Format a time difference (gap) between drivers
 * @param {number} milliseconds - Time difference in milliseconds
 * @returns {string} Formatted gap (e.g., "+2.456s" or "+1:23.456")
 */
function formatGap(milliseconds) {
    if (!milliseconds || milliseconds === 0) {
        return "0.000s";
    }
    
    const sign = milliseconds > 0 ? "+" : "-";
    const abs = Math.abs(milliseconds);
    const time = formatLapTime(abs);
    
    return `${sign}${time}s`;
}

/**
 * Field names that contain millisecond lap/race times and should be pre-formatted
 */
const MS_TIME_FIELDS = [
    'FastestLapTime',
    'TotalTime', 
    'time',
    'Gap',
    'gap',
    'BestLapTime',
    'LastLapTime',
    'AverageLapTime',
    'fastest_lap_time',
    'best_lap_ms',
    'total_time_ms',
    'lap_time_ms',
    'sector1_ms',
    'sector2_ms',
    'sector3_ms'
];

/**
 * Recursively walk through an object and pre-format all millisecond time fields
 * This prevents Gemini from needing to call formatLapTime for every time value
 * @param {any} data - The data to format (object, array, or primitive)
 * @returns {any} The data with all time fields pre-formatted
 */
function preFormatRaceData(data) {
    if (data === null || data === undefined) {
        return data;
    }
    
    // Handle arrays - recursively format each element
    if (Array.isArray(data)) {
        return data.map(item => preFormatRaceData(item));
    }
    
    // Handle objects
    if (typeof data === 'object') {
        const formatted = {};
        for (const [key, value] of Object.entries(data)) {
            // Check if this field should be formatted as a lap time
            if (MS_TIME_FIELDS.includes(key) && typeof value === 'number' && value > 0) {
                // Keep original value and add formatted version
                formatted[key] = value;
                formatted[`${key}_formatted`] = formatLapTime(value);
            } else {
                // Recursively format nested objects/arrays
                formatted[key] = preFormatRaceData(value);
            }
        }
        return formatted;
    }
    
    // Return primitives as-is
    return data;
}

module.exports = {
    formatLapTime,
    formatRaceDate,
    formatGap,
    preFormatRaceData
};
