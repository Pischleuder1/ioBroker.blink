'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('mocha');

const { validateSession } =
    require('../lib/dunlin-live-session');

describe('Dunlin LiveView session validation', () => {
    const validSession = {
        server: 'immis://example.invalid:443/transaction?client_id=250',
        liveview_token: 'TEST_ONLY_SECRET',
    };

    const serial = 'TEST123456';

    it('accepts a valid IMMI session', () => {
        const result = validateSession(validSession, serial);

        assert.equal(result.host, 'example.invalid');
        assert.equal(result.port, 443);
        assert.equal(result.clientId, 250);
        assert.equal(result.serial, serial);
        assert.equal(result.protocol, 'immis');
    });

    it('does not expose the token', () => {
        const result = validateSession(validSession, serial);

        assert.ok(
            !JSON.stringify(result).includes('TEST_ONLY_SECRET')
        );
    });

    it('rejects HTTPS instead of IMMI', () => {
        assert.throws(() => validateSession({
            ...validSession,
            server: 'https://example.invalid/live',
        }, serial));
    });

    it('rejects a missing client ID', () => {
        assert.throws(() => validateSession({
            ...validSession,
            server: 'immis://example.invalid/live',
        }, serial));
    });

    it('rejects a missing token', () => {
        assert.throws(() => validateSession({
            ...validSession,
            liveview_token: '',
        }, serial));
    });

    it('rejects an invalid serial number', () => {
        assert.throws(() =>
            validateSession(validSession, '../invalid')
        );
    });

    it('rejects embedded URL credentials', () => {
        assert.throws(() => validateSession({
            ...validSession,
            server: 'immis://user:pass@example.invalid/live?client_id=250',
        }, serial));
    });

    it('rejects a missing session', () => {
        assert.throws(() =>
            validateSession(null, serial)
        );
    });
});
