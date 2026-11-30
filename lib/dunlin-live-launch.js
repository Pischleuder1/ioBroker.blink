'use strict';

const { findDunlinLivePort } = require('./dunlin-live-port');

const {
    startDunlinLiveProcess,
} = require('./dunlin-live-process');

const {
    waitForDunlinHlsReady,
} = require('./dunlin-live-ready');

/**
 * Startet die lokale Dunlin-IMMI-Bridge und wartet
 * auf die erste HLS-Playlist mit Videosegment.
 *
 * Bei Fehlern wird der Prozesscontroller gestoppt.
 *
 * Keine Blink-API-Aufrufe.
 * Keine Protokollierung vertraulicher Sitzungsdaten.
 */
async function launchDunlinLive(
    session,
    serial,
    options = {}
) {
    const {
        timeoutMs = 10000,
        intervalMs = 250,
    } = options;

    // Nur für automatisierte Tests austauschbar.
    const allocatePort =
        options.allocatePort || findDunlinLivePort;

    const startProcess =
        options.startProcess || startDunlinLiveProcess;

    const waitForReady =
        options.waitForReady || waitForDunlinHlsReady;

    if (
        typeof allocatePort !== 'function' ||
        typeof startProcess !== 'function' ||
        typeof waitForReady !== 'function'
    ) {
        throw new Error(
            'Invalid Dunlin launch dependencies'
        );
    }

    let controller = null;

    try {
        const port = await allocatePort();

        if (
            !Number.isInteger(port) ||
            port < 1024 ||
            port > 65535
        ) {
            throw new Error(
                'Invalid allocated Dunlin HLS port'
            );
        }

        controller = await startProcess(
            session,
            serial,
            port
        );

        if (
            !controller ||
            typeof controller.stop !== 'function' ||
            typeof controller.isRunning !== 'function'
        ) {
            throw new Error(
                'Invalid Dunlin process controller'
            );
        }

        await waitForReady(controller, {
            timeoutMs,
            intervalMs,
        });

        if (!controller.isRunning()) {
            throw new Error(
                'Dunlin IMMI process stopped after readiness'
            );
        }

        return controller;
    } catch (error) {
        if (
            controller &&
            typeof controller.stop === 'function'
        ) {
            try {
                controller.stop();
            } catch {
                // Ursprünglichen Startfehler beibehalten.
            }
        }

        throw error;
    }
}

module.exports = {
    launchDunlinLive,
};
