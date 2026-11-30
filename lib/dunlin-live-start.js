'use strict';

const {
    prepareDunlinImmiSession,
} = require('./dunlin-live-api');

/**
 * Startet experimentell eine Dunlin-LiveView-Session.
 *
 * API-Aufrufe nur bei enabled === true.
 * Die Request-Funktion wird vom Aufrufer übergeben.
 * Keine Protokollierung vertraulicher Antworten.
 */
async function startDunlinLiveView(options = {}) {
    const {
        enabled,
        request,
        accountId,
        networkId,
        cameraId,
        deviceType,
        serial,
        pollAttempts = 3,
        pollIntervalMs = 1000,
        signal,
        timeoutMs,
    } = options;

    if (enabled !== true) {
        throw new Error(
            'Dunlin LiveView not explicitly enabled'
        );
    }

    if (
        deviceType !== 'dunlin_camera' &&
        deviceType !== 'dunlin'
    ) {
        throw new Error(
            'Dunlin camera type required'
        );
    }

    if (typeof request !== 'function') {
        throw new Error(
            'Authenticated request function required'
        );
    }

    const validId = value =>
        /^[1-9][0-9]*$/.test(String(value ?? ''));

    if (![accountId, networkId, cameraId].every(validId)) {
        throw new Error('Valid numeric IDs required');
    }

    if (
        typeof serial !== 'string' ||
        !/^[A-Za-z0-9]{6,32}$/.test(serial)
    ) {
        throw new Error('Valid Dunlin serial required');
    }

    if (
        !Number.isInteger(pollAttempts) ||
        pollAttempts < 1 ||
        pollAttempts > 5 ||
        !Number.isInteger(pollIntervalMs) ||
        pollIntervalMs < 0 ||
        pollIntervalMs > 5000
    ) {
        throw new Error('Invalid Dunlin polling configuration');
    }

    const checkAborted = () => {
        if (signal?.aborted) {
            const error = new Error(
                'Dunlin LiveView request cancelled'
            );
            error.code = 'DUNLIN_START_CANCELLED';
            throw error;
        }
    };

    checkAborted();

    const startPath =
        `/api/v6/accounts/${accountId}` +
        `/networks/${networkId}` +
        `/cameras/${cameraId}/liveview`;

    const startResponse = await request({
        method: 'POST',
        path: startPath,
        body: {
            intent: 'liveview',
            motion_event_start_time: null,
        },
        signal,
        timeoutMs,
    });

    const start =
        startResponse?.data ?? startResponse;

    if (
        !start ||
        typeof start !== 'object' ||
        Array.isArray(start)
    ) {
        throw new Error(
            'Invalid Dunlin LiveView start response'
        );
    }

    const commandId =
        start.command_id || start.commandId;

    if (!validId(commandId)) {
        throw new Error(
            'Dunlin LiveView command ID missing or invalid'
        );
    }

    const pollPath =
        `/accounts/${accountId}` +
        `/networks/${networkId}` +
        `/commands/${commandId}`;

    let session = null;

    for (let attempt = 0; attempt < pollAttempts; attempt++) {
        checkAborted();

        if (attempt > 0 && pollIntervalMs > 0) {
            await new Promise((resolve, reject) => {
                if (signal?.aborted) {
                    return reject(
                        Object.assign(
                            new Error('Dunlin LiveView request cancelled'),
                            { code: 'DUNLIN_START_CANCELLED' }
                        )
                    );
                }

                let timer;

                const onAbort = () => {
                    clearTimeout(timer);
                    signal.removeEventListener('abort', onAbort);

                    reject(
                        Object.assign(
                            new Error('Dunlin LiveView request cancelled'),
                            { code: 'DUNLIN_START_CANCELLED' }
                        )
                    );
                };

                signal?.addEventListener(
                    'abort',
                    onAbort,
                    { once: true }
                );

                timer = setTimeout(() => {
                    signal?.removeEventListener('abort', onAbort);
                    resolve();
                }, pollIntervalMs);
            });
        }

        checkAborted();

        const pollResponse = await request({
            method: 'GET',
            path: pollPath,
            signal,
            timeoutMs,
        });

        const poll =
            pollResponse?.data ?? pollResponse;

        if (
            !poll ||
            typeof poll !== 'object' ||
            Array.isArray(poll)
        ) {
            throw new Error(
                'Invalid Dunlin LiveView poll response'
            );
        }

        const command = Array.isArray(poll.commands)
            ? poll.commands[0] || {}
            : {};

        const server =
            start.server ||
            command.server;

        const token =
            start.liveview_token ||
            start.liveViewToken ||
            command.liveview_token;

        const transaction =
            command.transaction ||
            command.player_transaction ||
            start.transaction;

        // Nur tatsächlich fehlende Sitzungsdaten
        // rechtfertigen einen weiteren Poll-Versuch.
        if (!server || !token || !transaction) {
            continue;
        }

        // Vollständige Daten sofort validieren.
        // Ungültige Adressen oder client_id-Werte
        // führen ohne weitere Poll-Versuche zum Abbruch.
        session = prepareDunlinImmiSession({
            device_id: cameraId,
            start,
            poll,
        }, serial);

        break;
    }

    if (!session) {
        throw new Error(
            'Dunlin IMMI session incomplete after polling'
        );
    }

    checkAborted();

    return {
        session,
        commandId: String(commandId),
    };
}

module.exports = {
    startDunlinLiveView,
};
