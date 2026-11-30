'use strict';

const assert = require('node:assert/strict');

const {
    validHlsToken,
    protectHlsPlaylist,
} = require('../lib/hls-token-auth');

describe('HLS token authentication', () => {

    it('accepts a valid token', () => {
        assert.equal(
            validHlsToken('secret123', 'secret123'),
            true
        );
    });

    it('rejects an invalid token', () => {
        assert.equal(
            validHlsToken('wrong', 'secret123'),
            false
        );
    });

    it('rejects missing tokens', () => {
        assert.equal(validHlsToken('', 'secret'), false);
        assert.equal(validHlsToken('secret', ''), false);
        assert.equal(validHlsToken(null, 'secret'), false);
    });

    it('protects all playlist segments', () => {
        const playlist = [
            '#EXTM3U',
            '#EXT-X-VERSION:3',
            '#EXTINF:2.0,',
            'seg_00001.ts',
            '#EXTINF:2.0,',
            'seg_00002.ts',
            '',
        ].join('\n');

        const result = protectHlsPlaylist(
            playlist,
            'test-token'
        );

        assert.match(
            result,
            /seg_00001\.ts\?token=test-token/
        );

        assert.match(
            result,
            /seg_00002\.ts\?token=test-token/
        );

        assert.match(result, /#EXTM3U/);
    });

    it('supports existing FFmpeg HLS segments', () => {
        const playlist = [
            '#EXTM3U',
            '#EXTINF:1.0,',
            'seg_001.ts',
            '#EXTINF:1.0,',
            'seg_002.ts',
            '',
        ].join('\n');

        const result = protectHlsPlaylist(
            playlist,
            'test-token'
        );

        assert.match(
            result,
            /seg_001\.ts\?token=test-token/
        );

        assert.match(
            result,
            /seg_002\.ts\?token=test-token/
        );
    });

    it('encodes special characters in tokens', () => {
        const result = protectHlsPlaylist(
            '#EXTM3U\nseg_00001.ts\n',
            'a+b/c='
        );

        assert.match(
            result,
            /token=a%2Bb%2Fc%3D/
        );
    });

    it('rejects external segment URLs', () => {
        assert.throws(
            () => protectHlsPlaylist(
                '#EXTM3U\nhttps://example.com/a.ts',
                'secret'
            ),
            /Unsupported HLS segment reference/
        );
    });

    it('rejects path traversal', () => {
        assert.throws(
            () => protectHlsPlaylist(
                '#EXTM3U\n../seg_00001.ts',
                'secret'
            ),
            /Unsupported HLS segment reference/
        );
    });

});
