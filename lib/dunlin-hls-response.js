'use strict';

const {
    fetchDunlinHlsFile,
} = require('./dunlin-hls-proxy');

const {
    protectHlsPlaylist,
} = require('./hls-token-auth');

/**
 * Bereitet eine Dunlin-HLS-Datei für den bestehenden
 * token-geschützten ioBroker-HLS-Server auf.
 *
 * Die HTTP-Authentifizierung muss bereits vor
 * dem Aufruf dieser Funktion erfolgt sein.
 *
 * Keine eigenen Blink-API-Aufrufe.
 * Keine Ausgabe vertraulicher Sitzungsdaten.
 */
async function prepareDunlinHlsResponse(
    controller,
    filename,
    streamToken
) {
    if (
        typeof streamToken !== 'string' ||
        !streamToken
    ) {
        throw new Error(
            'Dunlin HLS stream token required'
        );
    }

    const isPlaylist = filename === 'index.m3u8';

    const isSegment =
        typeof filename === 'string' &&
        /^seg_[0-9]{5,}\.ts$/.test(filename);

    if (!isPlaylist && !isSegment) {
        throw new Error(
            'Invalid public Dunlin HLS filename'
        );
    }

    // Die IMMI-Bridge verwendet live.m3u8,
    // der bestehende ioBroker-Server index.m3u8.
    const upstreamFilename = isPlaylist
        ? 'live.m3u8'
        : filename;

    const upstream = await fetchDunlinHlsFile(
        controller,
        upstreamFilename
    );

    let body;

    if (isPlaylist) {
        const playlist = upstream.body.toString('utf8');

        // Videosegmente erhalten denselben Zugriffstoken
        // wie die öffentliche Playlist.
        const protectedPlaylist = protectHlsPlaylist(
            playlist,
            streamToken
        );

        body = Buffer.from(
            protectedPlaylist,
            'utf8'
        );
    } else {
        body = upstream.body;
    }

    return {
        body,
        statusCode: 200,
        headers: {
            'Content-Type': isPlaylist
                ? 'application/vnd.apple.mpegurl'
                : 'video/mp2t',
            'Content-Length': body.length,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
        },
    };
}

module.exports = {
    prepareDunlinHlsResponse,
};
