'use strict';

const ALLOWED_FIELDS = [
    'command_id',
    'parent_command_id',
    'server',
    'liveview_token',
    'duration',
    'extended_duration',
    'continue_interval',
    'continue_warning',
    'transaction',
    'device_id',
    'status',
    'error',
    'code',
    'message',
];

function summarizeResponse(data) {
    if (!data || typeof data !== 'object' ||
        Array.isArray(data)) {
        return {
            responseType: Array.isArray(data)
                ? 'array'
                : typeof data,
            fields: [],
        };
    }

    return {
        responseType: 'object',
        fields: ALLOWED_FIELDS.filter(field =>
            Object.prototype.hasOwnProperty.call(
                data, field
            )
        ),
    };
}

/**
 * Diagnoses the experimental Dunlin LiveView endpoint.
 *
 * The caller supplies an authenticated request function.
 * No credentials or response values are logged.
 *
 * @param {object} options - Diagnostic options.
 * @param {Function} options.request - Authenticated API request.
 * @param {string|number} options.accountId - Account ID.
 * @param {string|number} options.networkId - Network ID.
 * @param {string|number} options.cameraId - Camera ID.
 * @returns {Promise<object>} Sanitized diagnostic result.
 */
async function diagnoseDunlinLiveView(options) {
    const {
        request,
        accountId,
        networkId,
        cameraId,
        deviceType,
        enabled,
    } = options || {};

    if (enabled !== true) {
        throw new Error('Dunlin diagnostic not explicitly enabled');
    }

    if (deviceType !== 'dunlin_camera') {
        throw new Error('Dunlin camera type required');
    }

    if (typeof request !== 'function') {
        throw new Error('Authenticated request function required');
    }

    const validId = value =>
        /^[1-9][0-9]*$/.test(String(value ?? ''));

    if (![accountId, networkId, cameraId].every(validId)) {
        throw new Error('Valid numeric IDs required');
    }

    const path =
        `/api/v6/accounts/${accountId}` +
        `/networks/${networkId}` +
        `/cameras/${cameraId}/liveview`;

    const body = {
        intent: 'liveview',
        motion_event_start_time: null,
    };

    try {
        const response = await request({
            method: 'POST',
            path,
            body,
        });

        const status = Number(
            response?.statusCode ?? 200
        );

        const data = response?.data ?? response;

        return {
            deviceType: 'dunlin_camera',
            endpoint: 'classic_camera_v6',
            httpStatus: status,
            success: status >= 200 && status < 300,
            ...summarizeResponse(data),
        };
    } catch (error) {
        const status = Number(
            error?.statusCode ?? error?.status
        );

        return {
            deviceType: 'dunlin_camera',
            endpoint: 'classic_camera_v6',
            httpStatus: Number.isInteger(status)
                ? status
                : null,
            success: false,
            ...summarizeResponse(
                error?.body ?? error?.data
            ),
        };
    }
}

module.exports = {
    diagnoseDunlinLiveView,
    summarizeResponse,
};
