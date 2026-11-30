'use strict';

const {
    startDunlinLiveView,
} = require('./dunlin-live-start');

const {
    launchDunlinLive,
} = require('./dunlin-live-launch');

/**
 * Verbindet den experimentellen Dunlin-API-Start
 * mit der lokalen IMMI-Bridge.
 *
 * Keine Aktivierung ohne enabled === true.
 * Keine Protokollierung vertraulicher Sitzungsdaten.
 *
 * Die Bereinigung bei Startfehlern übernimmt
 * launchDunlinLive().
 */
async function startDunlinImmiLive(options = {}) {
    const {
        enabled,
        request,
        accountId,
        networkId,
        cameraId,
        deviceType,
        serial,
        pollAttempts,
        pollIntervalMs,
        launchOptions,
        isCancelled = () => false,
        startupTimeoutMs = 20000,
        signal,
        now = Date.now,
    } = options;

    if (enabled !== true) {
        throw new Error(
            'Dunlin IMMI LiveView not explicitly enabled'
        );
    }

    const startApi =
        options.startApi || startDunlinLiveView;

    const launch =
        options.launch || launchDunlinLive;

    if (
        typeof startApi !== 'function' ||
        typeof launch !== 'function'
    ) {
        throw new Error(
            'Invalid Dunlin LiveView dependencies'
        );
    }

    if (typeof isCancelled !== 'function') {
        throw new Error('Invalid Dunlin cancellation callback');
    }

    if (
        !Number.isInteger(startupTimeoutMs) ||
        startupTimeoutMs < 1000 ||
        startupTimeoutMs > 120000 ||
        typeof now !== 'function'
    ) {
        throw new Error(
            'Invalid Dunlin startup timeout configuration'
        );
    }

    const startedAt = now();

    if (!Number.isFinite(startedAt)) {
        throw new Error('Invalid Dunlin startup clock');
    }

    const checkCancelled = () => {
        if (signal?.aborted || isCancelled() === true) {
            const error = new Error('Dunlin LiveView start cancelled');
            error.code = 'DUNLIN_START_CANCELLED';
            throw error;
        }

        if (now() - startedAt >= startupTimeoutMs) {
            const error = new Error(
                'Dunlin LiveView startup timeout'
            );

            error.code = 'DUNLIN_START_TIMEOUT';
            throw error;
        }
    };

    checkCancelled();

    const result = await startApi({
        enabled: true,
        request,
        accountId,
        networkId,
        cameraId,
        deviceType,
        serial,
        pollAttempts,
        pollIntervalMs,
        signal,
        timeoutMs: startupTimeoutMs,
    });

    checkCancelled();

    if (
        !result ||
        !result.session ||
        !result.commandId
    ) {
        throw new Error(
            'Invalid Dunlin LiveView API result'
        );
    }

    checkCancelled();

    const controller = await launch(
        result.session,
        serial,
        launchOptions || {}
    );

    // Auch nach erfolgreichem Prozessstart kann
    // der ursprüngliche Start bereits abgebrochen sein.
    let validationError = null;

    try {
        checkCancelled();

        if (
            !controller ||
            typeof controller.stop !== 'function' ||
            typeof controller.isRunning !== 'function' ||
            !controller.isRunning()
        ) {
            throw new Error(
                'Invalid Dunlin IMMI launch result'
            );
        }
    } catch (error) {
        validationError = error;
    }

    if (validationError) {
        if (typeof controller?.stop === 'function') {
            try {
                controller.stop();
            } catch {
                // Ursprünglichen Fehler beibehalten.
            }
        }

        throw validationError;
    }

    return {
        controller,
        commandId: String(result.commandId),
        backend: 'dunlin_immi',
    };
}

module.exports = {
    startDunlinImmiLive,
};
