'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('mocha');

const { prepareDunlinImmiSession } =
    require('../lib/dunlin-live-api');

describe('Dunlin IMMI API session adapter', () => {

    it('accepts IMMI server from poll command', () => {
        const serial = 'DUNLIN123456';

        const result = prepareDunlinImmiSession({
            device_id: 123,
            start: {
                liveview_token: 'secret-token',
            },
            poll: {
                commands: [{
                    server: 'immis://example.invalid:443/live?client_id=250',
                    transaction: 'transaction-123',
                }],
            },
        }, serial);

        assert.equal(
            result.server,
            'immis://example.invalid:443/live?client_id=250'
        );

        assert.equal(result.transaction, 'transaction-123');
        assert.equal(result.liveview_token, 'secret-token');
    });

    it('accepts IMMI token from poll command', () => {
        const result = prepareDunlinImmiSession({
            device_id: 123,
            start: {
                server: 'immis://example.invalid:443/live?client_id=250',
            },
            poll: {
                commands: [{
                    liveview_token: 'poll-token',
                    transaction: 'transaction-456',
                }],
            },
        }, 'DUNLIN123456');

        assert.equal(result.liveview_token, 'poll-token');
        assert.equal(result.transaction, 'transaction-456');
    });

    it('does not copy unrelated poll response fields', () => {
        const result = prepareDunlinImmiSession({
            device_id: 123,
            start: {
                server: 'immis://example.invalid:443/live?client_id=250',
                liveview_token: 'secret-token',
            },
            poll: {
                commands: [{
                    transaction: 'transaction-789',
                    private_data: 'must-not-copy',
                }],
                unrelated_secret: 'must-not-copy',
            },
        }, 'DUNLIN123456');

        assert.equal(result.private_data, undefined);
        assert.equal(result.unrelated_secret, undefined);
        assert.equal(
            JSON.stringify(result).includes('must-not-copy'),
            false
        );
    });


    const serial = 'TEST123456';

    const base = {
        server: 'immis://example.invalid:443/live?client_id=250',
        liveview_token: 'TEST_ONLY_SECRET',
        device_id: 456,
        transaction: 'TEST_TRANSACTION',
    };

    it('accepts a summarized LiveView response', () => {
        const result = prepareDunlinImmiSession(base, serial);

        assert.equal(result.server, base.server);
        assert.equal(result.liveview_token, base.liveview_token);
        assert.equal(result.device_id, 456);
        assert.equal(result.transaction, 'TEST_TRANSACTION');
    });

    it('extracts start and poll response fields', () => {
        const result = prepareDunlinImmiSession({
            start: {
                server: base.server,
                liveview_token: base.liveview_token,
            },
            poll: {
                commands: [{
                    transaction: 'POLL_TRANSACTION',
                }],
            },
            device_id: 456,
        }, serial);

        assert.equal(result.transaction, 'POLL_TRANSACTION');
        assert.equal(result.server, base.server);
    });

    it('does not copy unrelated private data', () => {
        const result = prepareDunlinImmiSession({
            ...base,
            raw_start: {
                password: 'DO_NOT_COPY',
            },
            raw_poll: {
                private_data: 'DO_NOT_COPY',
            },
        }, serial);

        assert.equal(Object.keys(result).length, 4);
        assert.ok(!JSON.stringify(result).includes('DO_NOT_COPY'));
    });

    it('rejects a missing IMMI token', () => {
        assert.throws(() =>
            prepareDunlinImmiSession({
                ...base,
                liveview_token: '',
            }, serial)
        );
    });

    it('rejects a missing transaction', () => {
        assert.throws(() =>
            prepareDunlinImmiSession({
                ...base,
                transaction: null,
            }, serial)
        );
    });

    it('rejects a missing device ID', () => {
        assert.throws(() =>
            prepareDunlinImmiSession({
                ...base,
                device_id: null,
            }, serial)
        );
    });

    it('rejects an invalid IMMI server address', () => {
        assert.throws(() =>
            prepareDunlinImmiSession({
                ...base,
                server: 'https://example.invalid/live',
            }, serial)
        );
    });
});
