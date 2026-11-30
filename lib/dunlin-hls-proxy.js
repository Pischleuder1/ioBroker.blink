'use strict';

const http = require('node:http');

const MAX_PLAYLIST_BYTES = 1024 * 1024;
const MAX_SEGMENT_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 3000;

/**
 * Holt ausschließlich HLS-Dateien von der lokalen
 * Dunlin-IMMI-Bridge.
 *
 * Keine externen Hosts.
 * Keine Redirects.
 * Keine Blink-API-Aufrufe.
 * Keine Protokollierung vertraulicher Daten.
 */
async function fetchDunlinHlsFile(controller, filename) {
    if (
        !controller ||
        typeof controller !== 'object' ||
        !Number.isInteger(controller.port) ||
        controller.port < 1024 ||
        controller.port > 65535
    ) {
        throw new Error('Invalid Dunlin HLS controller');
    }

    if (
        typeof controller.isRunning !== 'function' ||
        controller.isRunning() !== true
    ) {
        throw new Error('Dunlin HLS process is not running');
    }

    const isPlaylist = filename === 'live.m3u8';

    const isSegment =
        typeof filename === 'string' &&
        /^seg_[0-9]{5,}\.ts$/.test(filename);

    if (!isPlaylist && !isSegment) {
        throw new Error('Invalid Dunlin HLS filename');
    }

    const maxBytes = isPlaylist
        ? MAX_PLAYLIST_BYTES
        : MAX_SEGMENT_BYTES;

    return new Promise((resolve, reject) => {
        let settled = false;

        const finish = (error, result) => {
            if (settled) {
                return;
            }

            settled = true;

            if (error) {
                reject(error);
            } else {
                resolve(result);
            }
        };

        const req = http.get({
            hostname: '127.0.0.1',
            port: controller.port,
            path: `/${filename}`,
            method: 'GET',
            agent: false,
            timeout: REQUEST_TIMEOUT_MS,
            headers: {
                Accept: isPlaylist
                    ? 'application/vnd.apple.mpegurl'
                    : 'video/mp2t',
            },
        }, res => {
            if (res.statusCode !== 200) {
                res.resume();

                finish(
                    new Error(
                        'Dunlin HLS upstream unavailable'
                    )
                );

                return;
            }

            const chunks = [];
            let total = 0;

            res.on('data', chunk => {
                if (settled) {
                    return;
                }

                total += chunk.length;

                if (total > maxBytes) {
                    finish(
                        new Error(
                            'Dunlin HLS response too large'
                        )
                    );

                    res.destroy();
                    return;
                }

                chunks.push(chunk);
            });

            res.on('end', () => {
                if (settled) {
                    return;
                }

                finish(null, {
                    body: Buffer.concat(chunks),
                    contentType: isPlaylist
                        ? 'application/vnd.apple.mpegurl'
                        : 'video/mp2t',
                });
            });

            res.on('error', () => {
                finish(
                    new Error(
                        'Dunlin HLS upstream read failed'
                    )
                );
            });
        });

        req.on('timeout', () => {
            finish(
                new Error('Dunlin HLS upstream timeout')
            );

            req.destroy();
        });

        req.on('error', () => {
            finish(
                new Error('Dunlin HLS upstream connection failed')
            );
        });
    });
}

module.exports = {
    fetchDunlinHlsFile,
};
