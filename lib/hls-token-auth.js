'use strict';

const crypto = require('node:crypto');

/**
 * Prüft einen HLS-Zugriffstoken.
 * Es werden keine Tokenwerte protokolliert.
 */
function validHlsToken(provided, expected) {
    if (
        typeof provided !== 'string' ||
        typeof expected !== 'string' ||
        !provided ||
        !expected
    ) {
        return false;
    }

    const a = crypto
        .createHash('sha256')
        .update(provided)
        .digest();

    const b = crypto
        .createHash('sha256')
        .update(expected)
        .digest();

    return crypto.timingSafeEqual(a, b);
}

/**
 * Ergänzt bei HLS-Segmenten den Zugriffstoken.
 * Nur einfache relative TS-Dateinamen werden akzeptiert.
 */
function protectHlsPlaylist(playlist, token) {
    if (
        typeof playlist !== 'string' ||
        typeof token !== 'string' ||
        !token
    ) {
        throw new Error('Invalid HLS playlist or token');
    }

    return playlist
        .split('\n')
        .map(line => {
            const trimmed = line.trim();

            if (
                !trimmed ||
                trimmed.startsWith('#')
            ) {
                return line;
            }

            if (!/^seg_\d{3,}\.ts$/.test(trimmed)) {
                throw new Error(
                    'Unsupported HLS segment reference'
                );
            }

            return (
                trimmed +
                '?token=' +
                encodeURIComponent(token)
            );
        })
        .join('\n');
}

module.exports = {
    validHlsToken,
    protectHlsPlaylist,
};
