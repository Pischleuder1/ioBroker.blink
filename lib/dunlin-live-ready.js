'use strict';

const {
    fetchDunlinHlsFile,
} = require('./dunlin-hls-proxy');

/**
 * Wartet auf eine HLS-Playlist mit mindestens
 * einem Videosegment.
 *
 * Keine Blink-API-Aufrufe.
 * Keine Ausgabe von IMMI-Zugangsdaten.
 */
async function waitForDunlinHlsReady(
    controller,
    options = {}
) {
    const {
        timeoutMs = 10000,
        intervalMs = 250,
    } = options;

    if (
        !Number.isInteger(timeoutMs) ||
        timeoutMs < 100 ||
        timeoutMs > 30000 ||
        !Number.isInteger(intervalMs) ||
        intervalMs < 10 ||
        intervalMs > 2000
    ) {
        throw new Error(
            'Invalid Dunlin readiness configuration'
        );
    }

    if (
        !controller ||
        typeof controller.isRunning !== 'function'
    ) {
        throw new Error(
            'Invalid Dunlin process controller'
        );
    }

    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        if (!controller.isRunning()) {
            throw new Error(
                'Dunlin IMMI process stopped before readiness'
            );
        }

        try {
            const result = await fetchDunlinHlsFile(
                controller,
                'live.m3u8'
            );

            const playlist = result.body.toString('utf8');

            const lines = playlist
                .split(/\r?\n/)
                .map(line => line.trim());

            const hasHeader = lines[0] === '#EXTM3U';

            const hasSegment = lines.some(
                line => /^seg_[0-9]{5,}\.ts$/.test(line)
            );

            if (
                hasHeader &&
                hasSegment &&
                controller.isRunning()
            ) {
                return true;
            }
        } catch {
            // HTTP-Server oder Playlist ist noch
            // nicht bereit. Bis zum Timeout erneut prüfen.
        }

        const remaining = deadline - Date.now();

        if (remaining <= 0) {
            break;
        }

        await new Promise(resolve => {
            setTimeout(
                resolve,
                Math.min(intervalMs, remaining)
            );
        });
    }

    if (!controller.isRunning()) {
        throw new Error(
            'Dunlin IMMI process stopped before readiness'
        );
    }

    throw new Error(
        'Dunlin HLS playlist not ready within timeout'
    );
}

module.exports = {
    waitForDunlinHlsReady,
};
