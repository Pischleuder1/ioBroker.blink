'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const filename = require.resolve('../lib/blink-web-extension');
const localRequire = createRequire(filename);
const source = fs.readFileSync(filename, 'utf8');
const testModule = { exports: null };
const calls = [];
/** @type {string[]} */
const hlsPaths = [];
let hlsIdentity = 'blink-hls-v1:blink.0';

vm.runInNewContext(source, {
    module: testModule,
    URL,
    require(name) {
        if (name === 'node:http') {
            return {
                request(options, callback) {
                    hlsPaths.push(options.path);
                    return {
                        setTimeout() {},
                        on() {},
                        destroy() {},
                        end() {
                            callback({
                                headers: {'x-blink-hls-instance':hlsIdentity},
                                statusCode:200,
                                on() {},
                                destroy() {},
                                pipe(res) { res.end(); },
                            });
                        },
                    };
                },
            };
        }
        if (name === './instance-paths') {
            return {
                ...localRequire(name),
                resolveInstancePaths(namespace) {
                    return {namespace, snapshotDir: '/fixture/snapshots', archiveDir: '/fixture/archive'};
                },
            };
        }
        // Stub only the storage handlers. Real route registration and all
        // repeated web-extension authorization checks are exercised.
        if (name === './history-native' || name === './archive-http') {
            const handle = async ({req, res, kind, authorize}) => {
                if (!authorize()) return;
                calls.push([name, kind, req.params.cameraId]);
                res.writeHead(200, {'Content-Type': 'application/json'});
                res.end('{}');
            };
            return {handleHistory: handle, handleArchive: handle};
        }
        return localRequire(name);
    },
}, {filename});

const Extension = /** @type {any} */ (testModule.exports);
const origin = 'http://192.168.10.20:8095';
const dashboardOrigin = 'http://192.168.10.10:8082';
const dashboard = '/blink.0/';
const root = '/blink.0/api/cameras/:cameraId/';
const mediaRoutes = [
    root + 'history',
    root + 'history/:slot/:clipId',
    root + 'archive/calendar',
    root + 'archive/clips',
    root + 'archive/video/:clipId',
];

function fixture(overrides = {}, protectedMode = false) {
    calls.length = 0;
    hlsPaths.length = 0;
    hlsIdentity = 'blink-hls-v1:blink.0';
    const routes = new Map();
    const extension = new Extension(
        {},
        {auth: protectedMode, secure: protectedMode, port: 8082},
        {host: 'test-host', namespace:'web.0', log:{info(){},warn(){}}},
        {
            _id:'system.adapter.blink.0', common:{host:'test-host'},
            native: {
                webInstance:'web.0',
                liveWebSecurityMode: protectedMode ? 'protected' : 'trustedLan',
                liveWebLanHost:'192.168.10.10:8082',
                liveWebLanCidr:'192.168.10.0/24',
                liveWebLanIframeEnabled:true,
                liveWebLanIframeOrigin:origin,
                liveWebLanWidgetMediaEnabled:true,
                liveWebLanWidgetMediaOrigin:origin,
                ...overrides,
            },
        },
        {
            use(path,handler){routes.set(path,handler);},
            get(path,handler){routes.set(path,handler);},
            post(path,handler){routes.set(path,handler);},
        },
    );
    assert.equal(extension.active,true);
    const counts = {directory:0};
    extension.checkDirectoryAccess2284 = async () => {counts.directory++;return true;};
    extension.renderDashboard = () => '<html>Fixture</html>';
    extension.readLiveStatus = async () => ({active:false});
    return {extension,routes,counts};
}

function request(headers = {}, overrides = {}) {
    return {
        method:'GET',
        params:{cameraId:'123'},
        socket:{remoteAddress:'192.168.10.25',encrypted:true},
        isAuthenticated:()=>true,
        user:'admin',
        headers:{
            host:'192.168.10.10:8082',
            origin,
            'sec-fetch-site':'cross-site',
            'sec-fetch-mode':'cors',
            'sec-fetch-dest':'empty',
            ...headers,
        },
        ...overrides,
    };
}

async function invoke(f, path, req) {
    const handler = f.routes.get(path);
    assert.equal(typeof handler,'function');
    const res = {
        status:0,
        headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Credentials':'true','Vary':'Accept-Encoding'},
        destroyed:false,writableEnded:false,headersSent:false,
        removeHeader(name){delete this.headers[name];},
        getHeader(name){return this.headers[name];},
        setHeader(name,value){this.headers[name]=value;},
        writeHead(status,headers){this.status=status;Object.assign(this.headers,headers);this.headersSent=true;},
        once(){},
        end(){this.writableEnded=true;},
        destroy(){this.destroyed=true;},
    };
    await handler(req,res);
    assert.equal(res.headers['Access-Control-Allow-Credentials'],undefined);
    assert.equal(f.extension.widgetMediaRequests.has(req),false);
    assert.equal(f.extension.widgetLiveRequests.has(req),false);
    return res;
}

describe('Trusted LAN native widget media', () => {
    it('permits only five explicit read-only media routes with the exact configured Origin', async () => {
        const f = fixture();
        for (const route of mediaRoutes) {
            const res = await invoke(f,route,request());
            assert.equal(res.status,200,route);
            assert.equal(res.headers['Access-Control-Allow-Origin'],origin);
            assert.equal(res.headers.Vary,'Accept-Encoding, Origin');
        }
        assert.equal(calls.length,5);
        assert.equal(f.counts.directory,5);
    });

    it('allows a video CORS request and single byte range without changing the existing handler', async () => {
        const f = fixture();
        for (const route of [mediaRoutes[1],mediaRoutes[4]]) {
            const res = await invoke(f,route,request({'sec-fetch-dest':'video',range:'bytes=0-63'}));
            assert.equal(res.status,200);
            assert.equal(res.headers['Access-Control-Allow-Origin'],origin);
        }
        assert.equal(calls.length,2);
    });

    it('allows HTTP browser CORS without Fetch Metadata only with the exact Origin', async () => {
        const f = fixture();
        const res = await invoke(f,mediaRoutes[0],request({
            'sec-fetch-site':undefined,'sec-fetch-mode':undefined,'sec-fetch-dest':undefined,
        }));
        assert.equal(res.status,200);
        assert.equal(res.headers['Access-Control-Allow-Origin'],origin);
    });

    it('does not enable widget media from iframe configuration alone or older settings', async () => {
        for (const enabled of [false,undefined,'true']) {
            const f = fixture({liveWebLanWidgetMediaEnabled:enabled});
            const res = await invoke(f,mediaRoutes[0],request());
            assert.equal(res.status,403);
            assert.equal(res.headers['Access-Control-Allow-Origin'],undefined);
            assert.equal(calls.length,0);
            assert.equal(f.counts.directory,0);
        }
    });

    it('rejects invalid configured visualization origins', async () => {
        for (const address of ['', 'http://8.8.8.8:8095','http://192.168.11.20:8095',
            'http://*.example.com:8095','http://192.168.10.20:0','https://192.168.10.20:8095',
            'http://user@192.168.10.20:8095','http://192.168.10.20:8095/path']) {
            const f = fixture({liveWebLanWidgetMediaOrigin:address});
            const res = await invoke(f,mediaRoutes[0],request());
            assert.equal(res.status,403,address);
            assert.equal(res.headers['Access-Control-Allow-Origin'],undefined);
            assert.equal(calls.length,0);
        }
    });

    it('rejects foreign, missing or null Origin on cross-site requests', async () => {
        for (const actual of ['http://192.168.10.20:8096','http://192.168.10.21:8095','null',undefined]) {
            const f = fixture();
            const res = await invoke(f,mediaRoutes[0],request({origin:actual}));
            assert.equal(res.status,403);
            assert.equal(res.headers['Access-Control-Allow-Origin'],undefined);
            assert.equal(f.counts.directory,0);
        }
    });

    it('rejects non-CORS navigation and cross-origin embedding of a media route', async () => {
        for (const headers of [
            {'sec-fetch-mode':'navigate','sec-fetch-dest':'iframe'},
            {'sec-fetch-mode':'no-cors','sec-fetch-dest':'video'},
            {'sec-fetch-mode':'cors','sec-fetch-dest':'script'},
        ]) {
            const f = fixture();
            const res = await invoke(f,mediaRoutes[0],request(headers));
            assert.equal(res.status,403);
            assert.equal(calls.length,0);
        }
    });

    it('keeps peer network, exact Host and direct connection guards', async () => {
        for (const req of [
            request({}, {socket:{remoteAddress:'192.168.11.25'}}),
            request({host:'192.168.10.11:8082'}),
            request({'x-forwarded-for':'192.168.10.25'}),
            request({'forwarded':'for=192.168.10.25'}),
            request({'x-real-ip':'192.168.10.25'}),
        ]) {
            const f = fixture();
            const res = await invoke(f,mediaRoutes[0],req);
            assert.equal(res.status,403);
            assert.equal(res.headers['Access-Control-Allow-Origin'],undefined);
            assert.equal(f.counts.directory,0);
        }
    });

    it('does not expose dashboard, snapshot, HLS, live status or control routes', async () => {
        const f = fixture();
        for (const route of [dashboard,'/blink.0/live','/blink.0/hls.min.js','/blink.0/dashboard.js',
            '/blink.0/preview/:cameraId.jpg',root+'live','/blink.0/api/history/latest','/blink.0/archive.js',
            '/blink.0/history.js',root+'live/:action']) {
            const res = await invoke(f,route,request());
            assert.equal(res.status,403,route);
            assert.equal(res.headers['Access-Control-Allow-Origin'],undefined);
        }
        const res = await invoke(f,root+'live/:action',request({}, {method:'POST'}));
        assert.equal(res.status,403);
        assert.equal(calls.length,0);
        assert.equal(f.counts.directory,0);
    });

    it('rejects every non-GET verb on media routes', async () => {
        for (const method of ['POST','PUT','DELETE','HEAD','OPTIONS']) {
            const f = fixture();
            const res = await invoke(f,mediaRoutes[0],request({}, {method}));
            assert.equal(res.status,403);
            assert.equal(calls.length,0);
        }
    });

    it('continues to require host resource checks and repeated authorization', async () => {
        const f = fixture();
        f.extension.checkDirectoryAccess2284=async()=>false;
        assert.equal((await invoke(f,mediaRoutes[0],request())).status,503);
        assert.equal(calls.length,0);
        const req = request();
        f.extension.checkDirectoryAccess2284=async()=>{
            req.headers.origin='http://192.168.10.21:8095';
            return true;
        };
        const res=await invoke(f,mediaRoutes[0],req);
        assert.equal(res.status,403);
        assert.equal(res.headers['Access-Control-Allow-Origin'],undefined);
        assert.equal(calls.length,0);
    });

    it('keeps existing trusted-LAN same-origin requests and protected mode restrictions', async () => {
        const f=fixture();
        const same=request({origin:dashboardOrigin,'sec-fetch-site':'same-origin'});
        const res=await invoke(f,mediaRoutes[0],same);
        assert.equal(res.status,200);
        assert.equal(res.headers['Access-Control-Allow-Origin'],undefined);
        const p=fixture({},true);
        assert.equal(p.extension.lan,null);
        const rejected=await invoke(p,mediaRoutes[0],request());
        assert.equal(rejected.status,403);
        assert.equal(rejected.headers['Access-Control-Allow-Origin'],undefined);
        const allowed=await invoke(p,mediaRoutes[0],same);
        assert.equal(allowed.status,200);
        assert.equal(allowed.headers['Access-Control-Allow-Origin'],undefined);
    });
    it('requires a separate opt-in for LiveView status and HLS only', async () => {
        for (const enabled of [false,undefined,'true',true]) {
            const f=fixture({liveWebLanWidgetLiveEnabled:enabled});
            const status=await invoke(f,root+'live',request());
            assert.equal(status.status,enabled===true ? 200 : 403);
            const playlist=await invoke(f,'/blink.0/live',request({}, {url:'/123/index.m3u8'}));
            assert.equal(playlist.status,enabled===true ? 200 : 403);
            assert.equal(playlist.headers['Access-Control-Allow-Origin'],enabled===true ? origin : undefined);
            assert.deepEqual(hlsPaths,enabled===true ? ['/live/123/index.m3u8'] : []);
            assert.equal((await invoke(f,mediaRoutes[0],request())).status,200);
        }
    });

    it('does not activate live reads when stored-media origin is disabled or invalid', async () => {
        for (const overrides of [
            {liveWebLanWidgetMediaEnabled:false},
            {liveWebLanWidgetMediaOrigin:'http://8.8.8.8:8095'},
        ]) {
            const f=fixture({...overrides,liveWebLanWidgetLiveEnabled:true});
            assert.equal((await invoke(f,root+'live',request())).status,403);
            assert.equal((await invoke(f,'/blink.0/live',request({}, {url:'/123/index.m3u8'}))).status,403);
            assert.deepEqual(hlsPaths,[]);
        }
    });

    it('passes only recognized HLS paths through the existing instance-bound proxy', async () => {
        const f=fixture({liveWebLanWidgetLiveEnabled:true});
        for (const url of ['/123/index.m3u8','/123/seg_123.ts','/123/segment12345.ts']) {
            const res=await invoke(f,'/blink.0/live',request({}, {url}));
            assert.equal(res.status,200);
            assert.equal(res.headers['Access-Control-Allow-Origin'],origin);
            assert.equal(res.headers['Cross-Origin-Resource-Policy'],'same-origin');
            assert.equal(res.headers['Content-Type'],url.endsWith('m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t');
        }
        for (const url of ['/123/index.m3u8?x=1','/123/../index.m3u8','/123/other.mp4','/abc/index.m3u8']) {
            assert.equal((await invoke(f,'/blink.0/live',request({}, {url}))).status,404);
        }
        assert.equal(hlsPaths.length,3);
        hlsIdentity='blink-hls-v1:blink.1';
        assert.equal((await invoke(f,'/blink.0/live',request({}, {url:'/123/index.m3u8'}))).status,502);
    });

    it('does not grant LiveView to other network peers, origins, verbs or proxy requests', async () => {
        const f=fixture({liveWebLanWidgetLiveEnabled:true});
        for (const req of [
            request({origin:'http://192.168.10.21:8095'}),
            request({origin:undefined}),
            request({'sec-fetch-mode':'no-cors'}),
            request({'x-forwarded-for':'192.168.10.25'}),
            request({host:'192.168.10.11:8082'}),
            request({}, {socket:{remoteAddress:'192.168.11.25'}}),
            request({}, {method:'POST'}),
            request({}, {method:'OPTIONS'}),
        ]) {
            assert.equal((await invoke(f,root+'live',req)).status,403);
            assert.equal((await invoke(f,'/blink.0/live',{...req,url:'/123/index.m3u8'})).status,403);
        }
        assert.deepEqual(hlsPaths,[]);
        for (const route of ['/blink.0/hls.min.js','/blink.0/dashboard.js',root+'live/:action',dashboard]) {
            assert.equal((await invoke(f,route,request())).status,403);
        }
        assert.equal((await invoke(f,root+'live/:action',request({}, {method:'POST'}))).status,403);
    });

    it('keeps protected mode restrictive and repeats directory authorization with live enabled', async () => {
        const p=fixture({liveWebLanWidgetLiveEnabled:true},true);
        assert.equal((await invoke(p,root+'live',request())).status,403);
        const f=fixture({liveWebLanWidgetLiveEnabled:true});
        f.extension.checkDirectoryAccess2284=async()=>false;
        assert.equal((await invoke(f,root+'live',request())).status,503);
        const req=request({}, {url:'/123/index.m3u8'});
        f.extension.checkDirectoryAccess2284=async()=>{
            req.headers.origin='http://192.168.10.21:8095';
            return true;
        };
        assert.equal((await invoke(f,'/blink.0/live',req)).status,403);
        assert.deepEqual(hlsPaths,[]);
    });

});
