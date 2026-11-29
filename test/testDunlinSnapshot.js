'use strict';

// @ts-nocheck

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('mocha');

const source = fs.readFileSync(
    path.join(__dirname, '../lib/blink-api.js'),
    'utf8',
);

const start = source.indexOf('async function snapshot(');
const end = source.indexOf('\n/**', start);

assert.ok(start >= 0);
assert.ok(end > start);

const thumbnail =
    '/api/v3/media/accounts/456/networks/10/dunlin/101/' +
    'thumbnail/thumbnail.jpg?ts=1795950000000&ext=jpg';

const jpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0,
    0x00, 0x10, 0x4a, 0x46,
    0x49, 0x46, 0x00, 0x01,
    0xff, 0xd9,
]);

function fixture(options = {}) {
    const calls = {
        get: 0,
        post: 0,
        download: 0,
        writes: [],
    };

    const context = {
        URL,
        Date,
        String,
        Buffer,
        path,
        fs: {
            mkdirSync: () => {},
            writeFileSync: (file, data) => {
                calls.writes.push({ file, data });
            },
        },
        _getAccountId: async () => 456,
        _restGet: async () => {
            calls.get++;
            throw new Error('Unexpected GET');
        },
        _restPost: async () => {
            calls.post++;
            throw new Error('Unexpected POST');
        },
        _downloadBinary: async url => {
            calls.download++;
            calls.url = url;
            return options.data || jpeg;
        },
        dbg: () => {},
    };

    const snapshot = vm.runInNewContext(
        source.slice(start, end) + '\nsnapshot',
        context,
    );

    const session = {
        apiHost: 'rest-e002.immedia-semi.com',
        accessToken: 'TEST_TOKEN',
    };

    return { snapshot, session, calls };
}

describe('Dunlin read-only thumbnail', () => {
    it('downloads the v4 thumbnail without POST', async () => {
        const t = fixture();
        const info = {};

        await t.snapshot(
            t.session, 10, 101, thumbnail,
            '/tmp/dunlin-test.jpg', 'dunlin', info,
        );

        assert.equal(t.calls.post, 0);
        assert.equal(t.calls.get, 0);
        assert.equal(t.calls.download, 1);
        assert.equal(t.calls.writes.length, 1);
        assert.equal(info.capturedAt, null);
        assert.match(t.calls.url, /dunlin\/101\/thumbnail/);
    });

    it('rejects missing thumbnail without POST', async () => {
        const t = fixture();

        await assert.rejects(
            t.snapshot(
                t.session, 10, 101, '',
                '/tmp/dunlin-test.jpg', 'dunlin',
            ),
            /Dunlin thumbnail URL unavailable/,
        );

        assert.equal(t.calls.post, 0);
        assert.equal(t.calls.writes.length, 0);
    });

    it('rejects incorrect camera path', async () => {
        const t = fixture();

        await assert.rejects(
            t.snapshot(
                t.session, 10, 101,
                thumbnail.replace('/dunlin/101/', '/dunlin/999/'),
                '/tmp/dunlin-test.jpg', 'dunlin',
            ),
            /Invalid Dunlin thumbnail URL/,
        );

        assert.equal(t.calls.download, 0);
        assert.equal(t.calls.post, 0);
    });

    it('rejects invalid JPEG data', async () => {
        const t = fixture({
            data: Buffer.from('not a jpeg'),
        });

        await assert.rejects(
            t.snapshot(
                t.session, 10, 101, thumbnail,
                '/tmp/dunlin-test.jpg', 'dunlin',
            ),
            /Invalid Dunlin JPEG response/,
        );

        assert.equal(t.calls.post, 0);
        assert.equal(t.calls.writes.length, 0);
    });

    it('rejects manipulated Dunlin thumbnail paths', async () => {
        const invalidUrls = [
            thumbnail.replace(
                '/accounts/456/',
                '/accounts/999/',
            ),
            thumbnail.replace(
                '/networks/10/',
                '/networks/99/',
            ),
            thumbnail.replace(
                '/dunlin/101/',
                '/dunlin/999/',
            ),
            thumbnail.replace(
                '/api/v3/media/',
                '/unexpected/api/v3/media/',
            ),
            thumbnail.replace(
                '/thumbnail/thumbnail.jpg',
                '/thumbnail/extra/thumbnail.jpg',
            ),
            thumbnail.replace(
                '/thumbnail/thumbnail.jpg',
                '/thumbnail/other.jpg',
            ),
            'http://rest-e002.immedia-semi.com' + thumbnail,
        ];

        for (const invalidUrl of invalidUrls) {
            const t = fixture();

            await assert.rejects(
                t.snapshot(
                    t.session,
                    10,
                    101,
                    invalidUrl,
                    '/tmp/dunlin-test.jpg',
                    'dunlin',
                ),
                /Invalid Dunlin thumbnail URL/,
            );

            assert.equal(t.calls.download, 0);
            assert.equal(t.calls.post, 0);
            assert.equal(t.calls.writes.length, 0);
        }
    });

    it('accepts a valid absolute HTTPS thumbnail URL', async () => {
        const t = fixture();

        const absoluteUrl =
            'https://rest-e002.immedia-semi.com' + thumbnail;

        await t.snapshot(
            t.session,
            10,
            101,
            absoluteUrl,
            '/tmp/dunlin-test.jpg',
            'dunlin',
        );

        assert.equal(t.calls.download, 1);
        assert.equal(t.calls.url, absoluteUrl);
        assert.equal(t.calls.post, 0);
    });

});
