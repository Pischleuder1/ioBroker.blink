'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../admin/webcomponents/blink-widgets.js'), 'utf8');
const A = 'blink.0.cameras.123';
const B = 'blink.0.cameras.456';
const jpeg = '/9j/AAAA';
const url = (id, kind, time) => `/blink.0.storage/snapshots/${id}_${kind}.jpg?t=${time}`;
const tick = () => new Promise(resolve => setImmediate(() => resolve(undefined)));

/** Test double for the DOM; no browser, network or actual camera is used. */
/** @param {any} [fetchImage] - Optional same-origin file mock.
 * @param {{setTimeout:typeof setTimeout,clearTimeout:typeof clearTimeout}} [timers] - Optional timer mock.
 * @param {{nativeHls?:boolean,importHls?:(url:string)=>Promise<any>}} [options] - Player fixture.
 */
function fixture(fetchImage,timers,options) {
    class Element {
        constructor() {
            /** @type {any[]} */
            this.children = [];
            this.style = {};
            this.textContent = '';
            this.hidden = false;
            this.isConnected = false;
            this.localName = '';
            this.src = '';
            this.disabled = false;
            this.listeners = new Map();
            this.fullscreenCalls = 0;
            this.open = false;
            this.value = '';
            this.attributes = new Map();
            this.pauses = 0;
        }
        append(...children) { this.children.push(...children); }
        replaceChildren(...children) { this.children = children; }
        removeAttribute(name) { if (name === 'src') this.src = ''; }
        attachShadow() { return new Element(); }
        setAttribute(name, value) { this.attributes.set(name,value); }
        getAttribute(name) {
            if (name === 'src') return this.src || null;
            return this.attributes.get(name) ?? null;
        }
        showModal() { this.open = true; }
        close() { this.open = false; this.listeners.get('close')?.(); }
        pause() { this.pauses++; }
        load() {}
        canPlayType() { return options?.nativeHls === false ? '' : 'maybe'; }
        play() { return Promise.resolve(); }
        addEventListener(name, callback) { this.listeners.set(name, callback); }
        click() { this.listeners.get('click')?.({stopPropagation() {}}); }
        requestFullscreen() { this.fullscreenCalls++; return Promise.resolve(); }
    }
    const registry = new Map();
    const document = {
        createElement: () => new Element(),
        fullscreenElement: null,
        exits: 0,
        exitFullscreen() {
            this.exits++;
            this.fullscreenElement = null;
            return Promise.resolve();
        },
    };
    const customElements = { get: tag => registry.get(tag), define: (tag, cls) => registry.set(tag, cls) };
    const testSource = source.replace('await import(assetPath)','await importHls(assetPath)');
    vm.runInNewContext(testSource, {
        importHls:options?.importHls || (async()=>{throw new Error('No bundled player in fixture');}),
        TypeError,
        location:{origin:'http://192.168.10.20:8095'},
        document,
        HTMLElement: Element,
        customElements,
        queueMicrotask,
        setTimeout:timers?.setTimeout || setTimeout,
        clearTimeout:timers?.clearTimeout || clearTimeout,
        fetch: fetchImage || (() => Promise.reject(new Error('Unexpected HTTP request'))),
        btoa,
        URL,
        AbortController,
    });
    function widget(tag) {
        const W = registry.get(tag);
        const el = new W();
        el.localName = tag;
        el.isConnected = true;
        el.connectedCallback();
        return el;
    }
    const states = {
        [A + '.info.name']: { val: '<script>test</script>' },
        [A + '.live.image_url']: { val: url(123, 'live', 1000) },
        [A + '.video.snapshot_url']: { val: url(123, 'motion', 2000) },
        [B + '.info.name']: { val: 'Camera B' },
        [B + '.live.image_base64']: { val: jpeg, ts: 3000 },
    };
    /** @type {any[]} */
    const subscriptions = [];
    /** @type {any[]} */
    const unsubscribes = [];
    /** @type {any[]} */
    const reads = [];
    const socket = {
        async getObjectViewSystem(type, start, end) {
            assert.equal(type, 'device');
            assert.equal(start, 'blink.0.cameras.');
            assert.ok(end.startsWith(start));
            return { [A]: {}, [B]: {}, 'blink.1.cameras.1': {}, 'blink.0.cameras.123.extra': {} };
        },
        async subscribeState(ids, cb) {
            subscriptions.push({ids, cb});
            for (const id of ids) {
                if (states[id]) cb(id, states[id]);
            }
        },
        unsubscribeState(ids, cb) { unsubscribes.push({ids, cb}); },
        async readFile(ns, name, base64) {
            reads.push([ns, name, base64]);
            return { file: jpeg };
        },
    };
    /** @type {any[]} */
    const writes = [];
    /** @type {any} */
    const controlSocket = {
        ...socket,
        async getState(id) {
            if (/\.commands\.(start_live|stop_live)$/.test(id)) return {val: false, ack: true};
            return states[id] || null;
        },
        async setState(id, val, ack) { writes.push([id, val, ack]); },
    };
    return { widget, socket, reads, subscriptions, unsubscribes, states, controlSocket, writes, document };
}

describe('Native Blink web components', () => {
    it('waits for the host socket and reads only the latest valid image', async () => {
        const f = fixture();
        const widget = f.widget('iob-blink-camera');
        widget.settings = { camera: A };
        await tick();
        assert.equal(f.reads.length, 0);
        widget.socket = f.socket;
        await tick();
        assert.deepEqual(f.reads, [['blink.0.storage', 'snapshots/123_motion.jpg', true]]);
        const card = widget.context.cards.get(A);
        assert.equal(card.title.textContent, '<script>test</script>');
        assert.equal(card.image.src, 'data:image/jpeg;base64,' + jpeg);
        assert.equal(card.image.hidden, false);
    });

    it('discovers cameras within the configured instance and limits its reads', async () => {
        const f = fixture();
        const widget = f.widget('iob-blink-grid');
        widget.socket = f.socket;
        widget.settings = { instance: 'system.adapter.blink.0', columns: 3 };
        await tick();
        assert.deepEqual(Array.from(widget.context.cards.keys()), [A, B]);
        assert.equal(widget.context.cards.get(B).image.src, 'data:image/jpeg;base64,' + jpeg);
        assert.equal(widget.layout.style.gridTemplateColumns,
            'repeat(auto-fit, minmax(min(100%, max(200px, calc((100% - 20px) / 3))), 1fr))');
        assert.equal(widget.layout.style.maxWidth, '1104px');
        assert.equal(widget.layout.className, 'layout grid');
        assert.equal(f.reads.length, 1);
    });

    it('rejects external URLs, unexpected storage paths and non-JPEG values', async () => {
        const f = fixture();
        const widget = f.widget('iob-blink-camera');
        widget.settings = { camera: A };
        widget.socket = f.socket;
        await tick();
        const cb = f.subscriptions[0].cb;
        const count = f.reads.length;
        cb(A + '.live.image_url', { val: 'https://example.invalid/a.jpg' });
        cb(A + '.video.snapshot_url', { val: '/blink.0.storage/snapshots/../../secret.jpg?t=9999' });
        cb(A + '.live.image_base64', { val: 'data:image/svg+xml;base64,AAAA' });
        await tick();
        assert.equal(f.reads.length, count);
        assert.equal(widget.context.cards.get(A).image.hidden, true);
        assert.equal(widget.context.cards.get(A).fullButton.hidden, true);
    });

    it('unsubscribes only its own callbacks and ignores obsolete events', async () => {
        const f = fixture();
        const widget = f.widget('iob-blink-camera');
        widget.settings = { camera: A };
        widget.socket = f.socket;
        await tick();
        const old = f.subscriptions[0];
        widget.settings = { camera: B };
        await tick();
        assert.equal(f.unsubscribes[0].cb, old.cb);
        old.cb(A + '.info.name', { val: 'old callback' });
        await tick();
        assert.equal(widget.context.cards.get(B).title.textContent, 'Camera B');
        widget.isConnected = false;
        widget.disconnectedCallback();
        assert.equal(f.unsubscribes.length, f.subscriptions.length);
    });

    it('reads the Aura webfs route only when the host has no readFile', async () => {
        /** @type {any[]} */
        const requests = [];
        const f = fixture(async (path, options) => {
            requests.push({path, ...options});
            return new Response(Buffer.from(jpeg, 'base64'), {
                status: 200, headers: {'Content-Type': 'image/jpeg'},
            });
        });
        /** @type {any} */
        const socket = {...f.socket};
        delete socket.readFile;
        const widget = f.widget('iob-blink-camera');
        widget.settings = { camera: A };
        widget.socket = socket;
        await tick();
        assert.equal(requests.length, 1);
        assert.equal(requests[0].path, '/webfs/blink.0.storage/snapshots/123_motion.jpg?t=2000');
        assert.equal(requests[0].mode, 'same-origin');
        assert.equal(requests[0].credentials, 'same-origin');
        assert.equal(requests[0].redirect, 'error');
        assert.equal(widget.context.cards.get(A).image.src, 'data:image/jpeg;base64,' + jpeg);
    });

    it('does not retry through HTTP when an existing readFile method denies access', async () => {
        let requests = 0;
        const f = fixture(async () => { requests++; return new Response(); });
        f.socket.readFile = async () => { throw new Error('denied'); };
        const widget = f.widget('iob-blink-camera');
        widget.settings = { camera: A };
        widget.socket = f.socket;
        await tick();
        assert.equal(requests, 0);
        assert.equal(widget.context.cards.get(A).image.hidden, true);
    });

    it('rejects HTML and invalid JPEG bodies from the webfs route', async () => {
        for (const response of [
            new Response('<html>login required</html>', {headers: {'Content-Type': 'text/html'}}),
            new Response('not a JPEG', {headers: {'Content-Type': 'image/jpeg'}}),
        ]) {
            const f = fixture(async () => response);
            /** @type {any} */
            const socket = {...f.socket};
            delete socket.readFile;
            const widget = f.widget('iob-blink-camera');
            widget.settings = { camera: A };
            widget.socket = socket;
            await tick();
            assert.equal(widget.context.cards.get(A).image.hidden, true);
            assert.equal(widget.context.cards.get(A).placeholder.textContent, 'Gespeichertes Bild nicht verfügbar');
        }
    });

    it('does not fetch an invalid path when Aura has no readFile method', async () => {
        let count = 0;
        const f = fixture(async () => {
            count++;
            return new Response(Buffer.from(jpeg, 'base64'), {headers: {'Content-Type':'image/jpeg'}});
        });
        /** @type {any} */
        const socket = {...f.socket};
        delete socket.readFile;
        const widget = f.widget('iob-blink-camera');
        widget.settings = { camera: A };
        widget.socket = socket;
        await tick();
        const cb = f.subscriptions[0].cb;
        assert.equal(count, 1);
        cb(A + '.live.image_url', { val: 'https://example.invalid/a.jpg' });
        cb(A + '.video.snapshot_url', { val: '/blink.0.storage/snapshots/../../secret.jpg?t=9999' });
        await tick();
        assert.equal(count, 1);
        assert.equal(widget.context.cards.get(A).image.hidden, true);
    });

    it('uses content-sized rows and hides horizontal overflow', async () => {
        const f = fixture();
        const widget = f.widget('iob-blink-grid');
        widget.socket = f.socket;
        await tick();
        const css = widget.root.children[0].textContent;
        assert(css.includes('grid-auto-rows:max-content'));
        assert(css.includes('overflow-x:hidden'));
        assert(css.includes('max-width:360px'));
        assert(css.includes('aspect-ratio:16/9'));
        assert(widget.layout.style.gridTemplateColumns.includes('auto-fit'));
    });

    it('primes current images on a changes-only socket without reading unneeded Base64', async () => {
        const f = fixture();
        /** @type {string[]} */
        const stateReads = [];
        const socket = {
            ...f.socket,
            async subscribeState(ids, cb) {
                f.subscriptions.push({ids, cb});
            },
            async getState(id) {
                stateReads.push(id);
                return f.states[id] || null;
            },
        };
        const widget = f.widget('iob-blink-grid');
        widget.socket = socket;
        widget.settings = {instance: 'blink.0'};
        await tick();
        assert.equal(widget.context.cards.get(A).image.hidden, false);
        assert.equal(widget.context.cards.get(B).image.hidden, false);
        assert.equal(stateReads.includes(A + '.live.image_base64'), false);
        assert.equal(stateReads.includes(B + '.live.image_base64'), true);
        assert.equal(f.reads.length, 1);
    });

    it('never overwrites a newer subscription event with the initial state read', async () => {
        const f = fixture();
        /** @type {any} */
        let release;
        const socket = {
            ...f.socket,
            async subscribeState(ids, cb) {
                f.subscriptions.push({ids, cb});
            },
            async getState(id) {
                if (id === A + '.live.image_url') {
                    return new Promise(resolve => { release = resolve; });
                }
                return f.states[id] || null;
            },
        };
        const widget = f.widget('iob-blink-camera');
        widget.settings = {camera: A};
        widget.socket = socket;
        await tick();
        f.subscriptions[0].cb(A + '.live.image_url', {val: url(123, 'live', 4000)});
        release({val: url(123, 'live', 1000)});
        await tick();
        assert.equal(widget.context.cards.get(A).key, url(123, 'live', 4000));
        assert.deepEqual(f.reads, [['blink.0.storage', 'snapshots/123_live.jpg', true]]);
    });

    it('ignores a delayed initial state after the widget was disconnected', async () => {
        const f = fixture();
        /** @type {any} */
        let release;
        const socket = {
            ...f.socket,
            async subscribeState(ids, cb) {
                f.subscriptions.push({ids, cb});
            },
            async getState(id) {
                if (id === A + '.live.image_url') {
                    return new Promise(resolve => { release = resolve; });
                }
                return f.states[id] || null;
            },
        };
        const widget = f.widget('iob-blink-camera');
        widget.settings = {camera: A};
        widget.socket = socket;
        await tick();
        widget.isConnected = false;
        widget.disconnectedCallback();
        release({val: url(123, 'live', 1000)});
        await tick();
        assert.equal(f.reads.length, 0);
        assert.equal(f.unsubscribes.length, 1);
    });

    it('does not display a late image after settings changed', async () => {
        const f = fixture();
        /** @type {any} */
        let release;
        f.socket.readFile = () => new Promise(resolve => { release = resolve; });
        const widget = f.widget('iob-blink-camera');
        widget.settings = { camera: A };
        widget.socket = f.socket;
        await tick();
        assert.equal(typeof release, 'function');
        const old = widget.context.cards.get(A);
        widget.settings = { camera: B };
        await tick();
        release({file:jpeg});
        await tick();
        assert.equal(old.image.hidden, true);
        assert.equal(widget.context.cards.get(B).image.hidden, false);
    });
    it('shows only LiveView, Videos and Archiv below each camera; fullscreen is over the image', async () => {
        for (const tag of ['iob-blink-camera', 'iob-blink-grid']) {
            const f = fixture();
            const widget = f.widget(tag);
            widget.socket = f.controlSocket;
            widget.settings = {camera:A, instance:'blink.0'};
            await tick();
            for (const card of widget.context.cards.values()) {
                const details = card.element.children[1];
                const actions = details.children.find(child => child.className === 'actions');
                assert.deepEqual(actions.children.map(child => child.textContent), ['LiveView','Videos','Archiv']);
                assert.equal(card.picture.children.includes(card.fullButton),true);
                assert.equal(card.fullButton.className,'fullscreen-button');
                assert.equal(card.fullButton.getAttribute('aria-label'),'Vollbild');
                assert.equal(card.fullButton.hidden,true);
                assert.equal(card.snapshotButton,undefined);
                assert.equal(card.clipButton,undefined);
            }
            widget.editMode = false;
            for (const card of widget.context.cards.values()) {
                assert.equal(card.fullButton.hidden,false);
                assert.equal(card.liveButton.disabled,false);
                assert.equal(card.historyButton.disabled,false);
                assert.equal(card.archiveButton.disabled,false);
            }
            assert.match(source,/\.fullscreen-button\s*\{[^}]*top:7px; right:7px;/);
            assert.equal(f.writes.length,0);
        }
    });

    it('never reads or writes camera command states without explicit LiveView start or stop', async () => {
        const f = fixture();
        /** @type {string[]} */
        const commandReads = [];
        const oldGet = f.controlSocket.getState;
        f.controlSocket.getState = id => {
            if (id.includes('.commands.')) commandReads.push(id);
            return oldGet(id);
        };
        const widget = f.widget('iob-blink-grid');
        widget.socket = f.controlSocket;
        await tick();
        widget.editMode = false;
        const card = widget.context.cards.get(A);
        card.fullButton.click();
        card.historyButton.click();
        card.archiveButton.click();
        widget.editMode = true;
        widget.settings = {instance:'blink.0', columns:2};
        await tick();
        widget.isConnected = false;
        widget.disconnectedCallback();
        assert.equal(commandReads.length,0);
        assert.equal(f.writes.length,0);
        assert.equal(widget.requestAction,undefined);
        assert.ok(f.subscriptions.every(sub => sub.ids.every(id => !id.includes('.commands.'))));
    });

    it('opens fullscreen only on a visible current image in viewing mode', async () => {
        const f = fixture();
        const widget = f.widget('iob-blink-camera');
        widget.settings = {camera:A};
        widget.socket = f.socket;
        await tick();
        const card = widget.context.cards.get(A);
        card.fullButton.click();
        assert.equal(card.picture.fullscreenCalls,0);
        widget.editMode = false;
        assert.equal(card.fullButton.disabled,false);
        card.fullButton.click();
        assert.equal(card.picture.fullscreenCalls,1);
        card.image.hidden = true;
        card.fullButton.click();
        assert.equal(card.picture.fullscreenCalls,1);
        card.image.hidden = false;
        widget.settings = {camera:B};
        card.fullButton.click();
        assert.equal(card.picture.fullscreenCalls,1);
    });

    it('exits fullscreen using the overlay button on the active picture', async () => {
        const f = fixture();
        const widget = f.widget('iob-blink-camera');
        widget.settings = {camera:A};
        widget.socket = f.socket;
        widget.editMode = false;
        await tick();
        const card = widget.context.cards.get(A);
        widget.root.fullscreenElement = card.picture;
        card.fullButton.click();
        assert.equal(f.document.exits,1);
        assert.equal(card.picture.fullscreenCalls,0);
    });

    it('reports fullscreen rejection safely', async () => {
        const f = fixture();
        const widget = f.widget('iob-blink-camera');
        widget.settings = {camera:A};
        widget.socket = f.socket;
        widget.editMode = false;
        await tick();
        const card = widget.context.cards.get(A);
        card.picture.requestFullscreen = () => Promise.reject(new Error('not supported'));
        card.fullButton.click();
        await tick();
        assert.match(card.actionStatus.textContent,/Vollbild.*nicht verfügbar/);
    });

    it('does not request media on mount, and requires a configured private web origin', async () => {
        const mediaRequests=[];
        const f=fixture(async (url,options)=>{
            mediaRequests.push([url,options]);
            return new Response('{}',{headers:{'Content-Type':'application/json'}});
        });
        const widget=f.widget('iob-blink-camera');
        widget.socket=f.socket;
        widget.settings={camera:A,mediaBaseUrl:'https://example.invalid'};
        widget.editMode=false;
        await tick();
        const card=widget.context.cards.get(A);
        assert.equal(mediaRequests.length,0);
        card.historyButton.click();
        await tick();
        assert.equal(mediaRequests.length,0);
        assert.match(card.actionStatus.textContent,/Web-Adapter-Adresse/);
        for (const address of ['http://8.8.8.8:8082','http://192.168.10.10:8082/path',
            'http://user@192.168.10.10:8082','http://192.168.10.10:0','http://192.168.10.10:65536','http://127.0.0.1:8082']) {
            widget.settings={camera:A,mediaBaseUrl:address};
            await tick();
            widget.context.cards.get(A).archiveButton.click();
            await tick();
            assert.equal(mediaRequests.length,0);
        }
    });

    it('lists stored history and constructs playback URLs only from validated clip identities', async () => {
        const requests=[];
        const id='a'.repeat(64);
        const f=fixture(async (url,options)=>{
            requests.push({url,options});
            return Response.json({clips:[
                {id,slot:0,timestamp:'2026-12-19T10:00:00Z'},
                {id:'https://example.invalid/evil',slot:1,timestamp:1000},
                {id:'b'.repeat(64),slot:50,timestamp:1000},
            ]});
        });
        const widget=f.widget('iob-blink-camera');
        widget.socket=f.socket;
        widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082/'};
        widget.editMode=false;
        await tick();
        widget.context.cards.get(A).historyButton.click();
        await tick();
        const panel=widget.mediaPanel;
        assert.equal(panel.dialog.open,true);
        assert.equal(requests.length,1);
        assert.equal(requests[0].url,'http://192.168.10.10:8082/blink.0/api/cameras/123/history');
        assert.equal(requests[0].options.mode,'cors');
        assert.equal(requests[0].options.credentials,'omit');
        assert.equal(requests[0].options.redirect,'error');
        assert.equal(panel.video.hidden,true);
        const list=panel.body.children[0];
        assert.equal(list.children.length,1);
        list.children[0].click();
        assert.equal(panel.video.src,'http://192.168.10.10:8082/blink.0/api/cameras/123/history/0/'+id);
        assert.equal(panel.video.crossOrigin,'anonymous');
        panel.close();
        assert.equal(panel.video.src,'');
        assert.equal(panel.video.pauses,1);
        assert.equal(panel.video.hidden,true);
        assert.equal(panel.dialog.open,false);
    });

    it('loads the monthly archive calendar, selects a day and paginates MP4 playback', async () => {
        const requests=[];
        const id='c'.repeat(64);
        const f=fixture(async url=>{
            requests.push(url);
            if (url.endsWith('archive/calendar')) return Response.json({camera:'123',days:[
                {date:'2026-12-19',count:51},
                {date:'2026-11-25',count:1},
                {date:'2026-12-01',count:0},
                {date:'2026-02-30',count:3},
            ]});
            const page=Number(new URL(url).searchParams.get('page'));
            return Response.json({camera:'123',date:'2026-12-19',page,pageSize:50,total:51,pages:2,
                clips:[{id,timestamp:'2026-12-19T10:00:00Z'}]});
        });
        const widget=f.widget('iob-blink-grid');
        widget.socket=f.socket;
        widget.settings={instance:'blink.0',mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.editMode=false;
        await tick();
        widget.context.cards.get(A).archiveButton.click();
        await tick();
        const panel=widget.mediaPanel;
        const calendar=panel.body.children[1];
        assert.equal(panel.session.month,'2026-12');
        assert.equal(panel.session.days.size,2);
        assert.equal(calendar.children.filter(el=>el.disabled===false && el.listeners.has('click')).length,1);
        const day=calendar.children.find(el=>el.textContent==='19 · 51');
        day.click();
        await tick();
        assert.match(requests[1],/archive\/clips\?date=2026-12-19&page=1$/);
        panel.body.children[1].children[0].click();
        assert.equal(panel.video.src,'http://192.168.10.10:8082/blink.0/api/cameras/123/archive/video/'+id);
        panel.body.children[2].children[2].click();
        await tick();
        assert.match(requests[2],/page=2$/);
        assert.equal(panel.video.hidden,true);
        assert.equal(panel.body.children[2].children[2].disabled,true);
        panel.body.children[0].click();
        assert.equal(panel.body.children[1].className,'media-calendar');
        assert.equal(requests.length,3);
    });

    it('discards late media results after closing, switching cameras or entering edit mode', async () => {
        for (const transition of ['close','camera','edit']) {
            /** @type {any} */
            let release;
            /** @type {any} */
            let signal;
            const f=fixture((_url,options)=>{
                signal=options.signal;
                return new Promise(resolve=>{release=resolve;});
            });
            const widget=f.widget('iob-blink-camera');
            widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
            widget.socket=f.socket;
            widget.editMode=false;
            await tick();
            widget.context.cards.get(A).historyButton.click();
            await tick();
            const panel=widget.mediaPanel;
            assert.equal(typeof release,'function');
            if (transition==='close') panel.close();
            if (transition==='camera') widget.settings={camera:B,mediaBaseUrl:'http://192.168.10.10:8082'};
            if (transition==='edit') widget.editMode=true;
            release(Response.json({clips:[{id:'d'.repeat(64),slot:0,timestamp:1000}]}));
            await tick();
            assert.equal(signal.aborted,true);
            assert.equal(panel.dialog.open,false);
            assert.equal(panel.video.hidden,true);
            assert.equal(panel.session,null);
        }
    });

    it('does not fall back to a proxy after media authorization fails', async () => {
        const urls=[];
        const f=fixture(async url=>{
            urls.push(url);
            return new Response('',{status:403});
        });
        const widget=f.widget('iob-blink-camera');
        widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.socket=f.socket;
        widget.editMode=false;
        await tick();
        widget.context.cards.get(A).historyButton.click();
        await tick();
        assert.equal(urls.length,1);
        assert.match(widget.mediaPanel.status.textContent,/Medienzugriff nicht möglich/);
        assert.equal(widget.mediaPanel.video.hidden,true);
    });

    it('does not allow a media request in the editor even through synthetic clicks', async () => {
        let requests=0;
        const f=fixture(async()=>{requests++;return Response.json({clips:[]});});
        const widget=f.widget('iob-blink-camera');
        widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.socket=f.socket;
        await tick();
        const card=widget.context.cards.get(A);
        assert.equal(card.historyButton.disabled,true);
        assert.equal(card.archiveButton.disabled,true);
        card.historyButton.click();
        card.archiveButton.click();
        await tick();
        assert.equal(requests,0);
    });

    it('rejects archive responses for a different camera and invalid page identities', async () => {
        const f=fixture(async()=>Response.json({camera:'456',days:[{date:'2026-12-19',count:1}]}));
        const widget=f.widget('iob-blink-camera');
        widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.socket=f.socket;
        widget.editMode=false;
        await tick();
        widget.context.cards.get(A).archiveButton.click();
        await tick();
        assert.equal(widget.mediaPanel.session.days.size,0);
        assert.match(widget.mediaPanel.status.textContent,/Medienzugriff nicht möglich/);
    });

    it('allows slow archive scans while retaining the 15-second history timeout', async () => {
        for (const [mode,expected] of [['archive',90000],['history',15000]]) {
            /** @type {any} */
            let fire;
            const delays=[];
            /** @type {any} */
            const timers={
                setTimeout(callback,delay){delays.push(delay);fire=callback;return 1;},
                clearTimeout(){},
            };
            const f=fixture((_url,options)=>new Promise((resolve,reject)=>{
                options.signal.addEventListener('abort',()=>reject(new Error('aborted')));
            }),timers);
            const widget=f.widget('iob-blink-camera');
            widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
            widget.socket=f.socket;
            widget.editMode=false;
            await tick();
            const card=widget.context.cards.get(A);
            if (mode==='archive') card.archiveButton.click();
            else card.historyButton.click();
            await tick();
            assert.deepEqual(delays,[expected]);
            assert.equal(typeof fire,'function');
            fire();
            await tick();
            assert.match(widget.mediaPanel.status.textContent,/Zeitlimit/);
            assert.equal(widget.mediaPanel.video.hidden,true);
        }
    });

    it('shows a server-side media failure separately from an authorization error', async () => {
        const f=fixture(async()=>new Response('',{status:503}));
        const widget=f.widget('iob-blink-camera');
        widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.socket=f.socket;
        widget.editMode=false;
        await tick();
        widget.context.cards.get(A).archiveButton.click();
        await tick();
        assert.match(widget.mediaPanel.status.textContent,/Blink-Web-Adapter fehlgeschlagen/);
    });

    it('reports archive video loading until metadata is ready and clears the handler on close', async () => {
        const id='c'.repeat(64);
        const f=fixture(async url=>url.endsWith('calendar')
            ? Response.json({camera:'123',days:[{date:'2026-12-19',count:1}]})
            : Response.json({camera:'123',date:'2026-12-19',page:1,pageSize:50,pages:1,
                clips:[{id,timestamp:'2026-12-19T10:00:00Z'}]}));
        const widget=f.widget('iob-blink-camera');
        widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.socket=f.socket;
        widget.editMode=false;
        await tick();
        widget.context.cards.get(A).archiveButton.click();
        await tick();
        const panel=widget.mediaPanel;
        panel.body.children[1].children.find(el=>el.textContent==='19 · 1').click();
        await tick();
        panel.body.children[1].children[0].click();
        assert.match(panel.status.textContent,/Archivvideo wird gesucht/);
        panel.video.onloadedmetadata();
        assert.match(panel.status.textContent,/Aufnahme bereit/);
        panel.close();
        assert.equal(panel.video.onloadedmetadata,null);
    });

    it('opens live status without a camera command, starts and stops only on explicit clicks', async () => {
        let status={active:false,mode:'idle',playable:false,unsupported:false};
        const requests=[];
        const f=fixture(async (url,options)=>{
            requests.push({url,options});
            return Response.json(status);
        });
        const widget=f.widget('iob-blink-grid');
        widget.socket=f.controlSocket;
        widget.settings={instance:'blink.0',mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.editMode=false;
        await tick();
        const card=widget.context.cards.get(A);
        assert.equal(requests.length,0);
        card.liveButton.click();
        await tick();
        const panel=widget.mediaPanel;
        const live=panel.live;
        try {
            assert.equal(requests[0].url,'http://192.168.10.10:8082/blink.0/api/cameras/123/live');
            assert.equal(requests[0].options.mode,'cors');
            assert.equal(requests[0].options.credentials,'omit');
            assert.equal(requests[0].options.redirect,'error');
            assert.equal(f.writes.length,0);
            assert.equal(live.startButton.disabled,false);
            assert.equal(live.stopButton.disabled,true);
            live.startButton.click();
            live.startButton.click();
            await tick();
            assert.deepEqual(f.writes,[[A+'.commands.start_live',true,false]]);
            assert.equal(live.startButton.disabled,true);
            assert.equal(panel.video.hidden,true);
            status={active:true,mode:'running',playable:true,unsupported:false};
            clearTimeout(live.timer);
            live.timer=null;
            await live.poll();
            assert.equal(panel.video.src,'http://192.168.10.10:8082/blink.0/live/123/index.m3u8');
            assert.equal(panel.video.crossOrigin,'anonymous');
            assert.equal(panel.video.hidden,false);
            assert.equal(live.stopButton.disabled,false);
            panel.video.onloadedmetadata();
            assert.match(panel.status.textContent,/LiveView aktiv/);
            live.stopButton.click();
            await tick();
            assert.deepEqual(f.writes,[[A+'.commands.start_live',true,false],[A+'.commands.stop_live',true,false]]);
            status={active:false,mode:'idle',playable:false,unsupported:false};
            clearTimeout(live.timer);
            live.timer=null;
            await live.poll();
            assert.equal(panel.video.hidden,true);
            assert.equal(panel.video.src,'');
            assert.equal(live.stopButton.disabled,true);
        } finally {
            panel.close();
        }
        assert.equal(live.timer,null);
        assert.equal(f.writes.length,2);
    });

    it('requires authorized status before loading a browser player or sending a command', async () => {
        let imports=0;
        const f=fixture(async()=>new Response('',{status:403}),undefined,{
            nativeHls:false,importHls:async()=>{imports++;throw new Error('not expected');},
        });
        const widget=f.widget('iob-blink-camera');
        widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.socket=f.controlSocket;
        widget.editMode=false;
        await tick();
        widget.context.cards.get(A).liveButton.click();
        await tick();
        const panel=widget.mediaPanel;
        try {
            assert.equal(panel.live.startButton.disabled,true);
            assert.equal(panel.live.stopButton.disabled,true);
            await panel.live.command('start');
            assert.equal(f.writes.length,0);
            assert.equal(imports,0);
            assert.equal(panel.live.timer,null);
            assert.match(panel.status.textContent,/LiveView nicht verfügbar/);
        } finally {
            panel.close();
        }
    });

    it('does not start unsupported cameras, unknown status, or a read-only host', async () => {
        for (const [status,writable] of [
            [{active:false,mode:'idle',playable:false,unsupported:true},true],
            [{active:false,mode:'unknown',playable:false,unsupported:false},true],
            [{active:false,mode:'idle',playable:false,unsupported:false},false],
            [{active:false,mode:'running',playable:true,unsupported:false},true],
        ]) {
            const f=fixture(async()=>Response.json(status));
            const widget=f.widget('iob-blink-camera');
            widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
            widget.socket=writable ? f.controlSocket : f.socket;
            widget.editMode=false;
            await tick();
            widget.context.cards.get(A).liveButton.click();
            await tick();
            const panel=widget.mediaPanel;
            try {
                assert.equal(panel.live.startButton.disabled,true);
                panel.live.startButton.click();
                await panel.live.command('start');
                assert.equal(f.writes.length,0);
            } finally {
                panel.close();
            }
        }
    });

    it('never sends LiveView commands from editor or after closing during preflight', async () => {
        /** @type {any} */
        let release;
        const f=fixture(async()=>Response.json({active:false,mode:'idle',playable:false,unsupported:false}));
        const oldGet=f.controlSocket.getState;
        f.controlSocket.getState=id=>id.endsWith('.commands.start_live')
            ? new Promise(resolve=>{release=resolve;}) : oldGet(id);
        const widget=f.widget('iob-blink-camera');
        widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.socket=f.controlSocket;
        await tick();
        const card=widget.context.cards.get(A);
        card.liveButton.click();
        assert.equal(widget.mediaPanel.live,null);
        widget.editMode=false;
        card.liveButton.click();
        await tick();
        const panel=widget.mediaPanel;
        const live=panel.live;
        live.startButton.click();
        assert.equal(typeof release,'function');
        widget.editMode=true;
        release({val:false,ack:true});
        await tick();
        assert.equal(f.writes.length,0);
        assert.equal(live.timer,null);
        assert.equal(panel.live,null);
    });

    it('rejects unknown and unacknowledged LiveView command states', async () => {
        const f=fixture(async()=>Response.json({active:false,mode:'idle',playable:false,unsupported:false}));
        const oldGet=f.controlSocket.getState;
        f.controlSocket.getState=id=>id.endsWith('.commands.start_live')
            ? Promise.resolve({val:false,ack:false}) : oldGet(id);
        const widget=f.widget('iob-blink-camera');
        widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.socket=f.controlSocket;
        widget.editMode=false;
        await tick();
        widget.context.cards.get(A).liveButton.click();
        await tick();
        const live=widget.mediaPanel.live;
        try {
            await live.command('unexpected');
            live.startButton.click();
            await tick();
            assert.equal(f.writes.length,0);
            assert.match(live.notice.textContent,/nicht verfügbar/);
        } finally {
            widget.mediaPanel.close();
        }
    });

    it('prefers HLS.js and waits for MEDIA_ATTACHED before loading the allowed playlist', async () => {
        /** @type {any[]} */
        const instances=[];
        /** @type {string[]} */
        const imports=[];
        class Hls {
            static isSupported(){return true;}
            static Events={MEDIA_ATTACHED:'attached',MANIFEST_PARSED:'manifest',ERROR:'error'};
            constructor(config){this.config=config;this.events=new Map();this.src='';this.loads=0;this.destroyed=false;instances.push(this);}
            on(name,callback){this.events.set(name,callback);}
            attachMedia(video){this.video=video;}
            loadSource(src){this.src=src;this.loads++;}
            destroy(){this.destroyed=true;}
        }
        const f=fixture(async()=>Response.json({active:true,mode:'running',playable:true,unsupported:false}),
            undefined,{nativeHls:true,importHls:async url=>{imports.push(url);return {default:Hls};}});
        const widget=f.widget('iob-blink-camera');
        widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.socket=f.controlSocket;
        widget.editMode=false;
        await tick();
        widget.context.cards.get(A).liveButton.click();
        await tick();
        const panel=widget.mediaPanel;
        const live=panel.live;
        try {
            assert.deepEqual(imports,['http://192.168.10.20:8095/webfs/blink.admin/webcomponents/blink-hls.js']);
            assert.equal(instances.length,1);
            const player=instances[0];
            assert.equal(live.nativeHls,true);
            assert.equal(live.Hls,Hls);
            assert.equal(panel.video.src,'');
            assert.equal(player.src,'');
            player.events.get('attached')();
            player.events.get('attached')();
            assert.equal(player.loads,1);
            assert.equal(player.src,'http://192.168.10.10:8082/blink.0/live/123/index.m3u8');
            assert.equal(player.config.enableWorker,false);
            assert.equal(player.config.lowLatencyMode,false);
            assert.equal(player.config.liveSyncDurationCount,2);
            assert.equal(player.config.liveMaxLatencyDurationCount,4);
            assert.equal(player.config.maxBufferLength,10);
            assert.equal(player.config.backBufferLength,5);
            player.events.get('manifest')();
            panel.video.onloadedmetadata();
            assert.match(panel.status.textContent,/LiveView aktiv/);
            const xhr={withCredentials:true};
            for (const url of [player.src,'seg_123.ts','segment12345.ts']) {
                player.config.xhrSetup(xhr,url);
                assert.equal(xhr.withCredentials,false);
            }
            for (const url of ['https://example.invalid/blink.0/live/123/index.m3u8',
                '../456/index.m3u8','/blink.1/live/123/index.m3u8','seg_123.ts?x=1',
                'other.mp4','http://user@192.168.10.10:8082/blink.0/live/123/index.m3u8']) {
                assert.throws(()=>player.config.xhrSetup(xhr,url),/BLINK_LIVE_URL_REJECTED/);
            }
            assert.equal(f.writes.length,0);
        } finally {
            panel.close();
        }
        assert.equal(instances[0].destroyed,true);
        assert.equal(instances[0].loads,1);
        instances[0].events.get('attached')();
        instances[0].events.get('error')('error',{fatal:true,type:'networkError'});
        assert.equal(instances[0].loads,1);
        assert.equal(live.timer,null);
        assert.equal(panel.video.hidden,true);
        assert.equal(f.writes.length,0);
    });

    it('shows a sanitized fatal HLS error and still permits explicit stop', async () => {
        /** @type {any[]} */
        const instances=[];
        class Hls {
            static isSupported(){return true;}
            static Events={MEDIA_ATTACHED:'attached',MANIFEST_PARSED:'manifest',ERROR:'error'};
            constructor(){this.events=new Map();this.destroyed=false;instances.push(this);}
            on(name,callback){this.events.set(name,callback);}
            attachMedia(){this.events.get('attached')();}
            loadSource(){}
            destroy(){this.destroyed=true;}
        }
        const f=fixture(async()=>Response.json({active:true,mode:'running',playable:true,unsupported:false}),
            undefined,{nativeHls:false,importHls:async()=>({default:Hls})});
        const widget=f.widget('iob-blink-camera');
        widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.socket=f.controlSocket;
        widget.editMode=false;
        await tick();
        widget.context.cards.get(A).liveButton.click();
        await tick();
        const panel=widget.mediaPanel;
        const live=panel.live;
        try {
            const player=instances[0];
            player.events.get('error')('error',{fatal:false,type:'networkError',details:'fragLoadError'});
            assert.equal(panel.video.hidden,false);
            player.events.get('error')('error',{fatal:true,type:'networkError',details:'manifestLoadError',
                response:{code:403,text:'secret response'},url:'http://user:password@private.invalid/'});
            assert.equal(panel.video.hidden,true);
            assert.equal(player.destroyed,true);
            assert.match(panel.status.textContent,/networkError\/manifestLoadError\/HTTP 403/);
            assert.doesNotMatch(panel.status.textContent,/secret|password|private/);
            assert.equal(live.stopButton.disabled,false);
            assert.equal(f.writes.length,0);
            clearTimeout(live.timer);
            live.timer=null;
            await live.poll();
            assert.equal(instances.length,1);
            live.stopButton.click();
            await tick();
            assert.deepEqual(f.writes,[[A+'.commands.stop_live',true,false]]);
        } finally {
            panel.close();
        }
    });

    it('recovers from a transient status failure via read-only polling without another start command', async () => {
        let count=0;
        const f=fixture(async()=>{
            count++;
            if(count===1) return Response.json({active:false,mode:'idle',playable:false,unsupported:false});
            if(count===2) throw new TypeError('network disconnected');
            return Response.json({active:true,mode:'running',playable:true,unsupported:false});
        });
        const widget=f.widget('iob-blink-camera');
        widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.socket=f.controlSocket;
        widget.editMode=false;
        await tick();
        widget.context.cards.get(A).liveButton.click();
        await tick();
        const panel=widget.mediaPanel;
        const live=panel.live;
        try {
            live.startButton.click();
            await tick();
            assert.deepEqual(f.writes,[[A+'.commands.start_live',true,false]]);
            clearTimeout(live.timer);
            live.timer=null;
            await live.poll();
            assert.equal(live.status,null);
            assert.match(panel.status.textContent,/Verbindung unterbrochen/);
            assert.notEqual(live.timer,null);
            assert.equal(live.startButton.disabled,true);
            assert.equal(live.stopButton.disabled,true);
            clearTimeout(live.timer);
            live.timer=null;
            await live.poll();
            assert.equal(panel.video.hidden,false);
            assert.equal(live.stopButton.disabled,false);
            assert.equal(f.writes.length,1);
        } finally {
            panel.close();
        }
        assert.equal(live.timer,null);
    });

    it('retries temporary 503 status failures but cancels the retry when the dialog closes', async () => {
        const f=fixture(async()=>new Response('',{status:503}));
        const widget=f.widget('iob-blink-camera');
        widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.socket=f.controlSocket;
        widget.editMode=false;
        await tick();
        widget.context.cards.get(A).liveButton.click();
        await tick();
        const panel=widget.mediaPanel;
        const live=panel.live;
        assert.match(panel.status.textContent,/Verbindung unterbrochen/);
        assert.notEqual(live.timer,null);
        assert.equal(live.startButton.disabled,true);
        assert.equal(f.writes.length,0);
        panel.close();
        assert.equal(live.timer,null);
        assert.equal(f.writes.length,0);
    });

    it('stops status retries after six temporary failures and never sends commands', async () => {
        const f=fixture(async()=>new Response('',{status:503}));
        const widget=f.widget('iob-blink-camera');
        widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.socket=f.controlSocket;
        widget.editMode=false;
        await tick();
        widget.context.cards.get(A).liveButton.click();
        await tick();
        const panel=widget.mediaPanel;
        const live=panel.live;
        try {
            for(let i=0;i<6;i++) {
                assert.notEqual(live.timer,null);
                clearTimeout(live.timer);
                live.timer=null;
                await live.poll();
            }
            assert.equal(live.timer,null);
            assert.match(panel.status.textContent,/Bitte LiveView-Fenster erneut öffnen/);
            assert.equal(f.writes.length,0);
        } finally {
            panel.close();
        }
    });

    it('ignores a delayed status after closing and never loads HLS or starts', async () => {
        /** @type {any} */
        let release;
        /** @type {any} */
        let signal;
        const f=fixture((_url,options)=>{
            signal=options.signal;
            return new Promise(resolve=>{release=resolve;});
        });
        const widget=f.widget('iob-blink-camera');
        widget.settings={camera:A,mediaBaseUrl:'http://192.168.10.10:8082'};
        widget.socket=f.controlSocket;
        widget.editMode=false;
        await tick();
        widget.context.cards.get(A).liveButton.click();
        await tick();
        const panel=widget.mediaPanel;
        const live=panel.live;
        panel.close();
        release(Response.json({active:true,mode:'running',playable:true,unsupported:false}));
        await tick();
        assert.equal(signal.aborted,true);
        assert.equal(live.timer,null);
        assert.equal(panel.video.src,'');
        assert.equal(f.writes.length,0);
    });


});
