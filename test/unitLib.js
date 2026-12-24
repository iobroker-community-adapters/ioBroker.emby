'use strict';

// Unit tests of the helper modules (run against the build output: npm run build first).

const assert = require('node:assert/strict');
const { describe, it } = require('mocha');
const play = require('../build/lib/play');
const { progressValues, skipProgress, updateProgress } = require('../build/lib/progress');
const { parseServer } = require('../build/lib/server');

const T = 10_000_000;
const session = (pos, paused = false, id = 'a') => ({
    Id: 's',
    NowPlayingItem: { Id: id, RunTimeTicks: 100 * T },
    PlayState: { PositionTicks: pos * T, IsPaused: paused },
});

describe('progress', () => {
    it('counts on between two reports and keeps the base while the server repeats the position', () => {
        const p1 = updateProgress(undefined, session(10), 0);
        assert.equal(progressValues(p1, 5000).elapsed, 15);
        const p2 = updateProgress(p1, session(10), 5000);
        assert.equal(progressValues(p2, 8000).elapsed, 18);
        assert.equal(progressValues(p2, 8000).seek, 18);
    });

    it('stops while paused and continues from the shown position', () => {
        const p1 = updateProgress(undefined, session(10), 0);
        const paused = updateProgress(p1, session(10, true), 4000);
        assert.equal(progressValues(paused, 20_000).elapsed, 14);
        const resumed = updateProgress(paused, session(10), 20_000);
        assert.equal(progressValues(resumed, 21_000).elapsed, 15);
    });

    it('takes a new base on a new position or item and stops at the duration', () => {
        const p1 = updateProgress(undefined, session(10), 0);
        assert.equal(progressValues(updateProgress(p1, session(50), 1000), 1000).elapsed, 50);
        assert.equal(progressValues(updateProgress(p1, session(10, false, 'b'), 9000), 9000).elapsed, 10);
        assert.equal(progressValues(p1, 500_000).elapsed, 100);
        assert.equal(updateProgress(p1, { Id: 's' }, 0), undefined);
    });

    it('skips relative to the counted position and stays inside the item', () => {
        const p1 = updateProgress(undefined, session(10), 0);
        assert.equal(progressValues(skipProgress(p1, 5000, 30), 5000).elapsed, 45);
        assert.equal(progressValues(skipProgress(p1, 0, -30), 0).elapsed, 0);
        assert.equal(progressValues(skipProgress(p1, 80_000, 30), 80_000).elapsed, 99);
        const unknown = updateProgress(undefined, { Id: 's', NowPlayingItem: { Id: 'x' }, PlayState: {} }, 0);
        assert.equal(skipProgress(unknown, 0, 30), undefined);
    });
});

describe('play', () => {
    it('recognises item ids', () => {
        assert.ok(play.isItemId('410224'));
        assert.ok(play.isItemId('2eaf53d127986249dc66413134b0ef4b'));
        assert.ok(!play.isItemId('Star City'));
    });

    it('prefers an exact name', () => {
        const items = [
            { Id: '1', Name: 'Band Two' },
            { Id: '2', Name: 'band' },
        ];
        assert.equal(play.bestMatch(items, 'Band').Id, '2');
        assert.equal(play.bestMatch(items, 'Ban').Id, '1');
        assert.equal(play.bestMatch([], 'x'), undefined);
    });

    it('expands albums and artists in track order, sends other items as they are', () => {
        assert.equal(play.entriesQuery({ Id: '5', Type: 'MusicAlbum' }).ParentId, '5');
        assert.equal(play.entriesQuery({ Id: '6', Type: 'MusicArtist' }).ArtistIds, '6');
        assert.equal(
            play.entriesQuery({ Id: '7', Type: 'MusicArtist' }).SortBy,
            'Album,ParentIndexNumber,IndexNumber,SortName',
        );
        assert.equal(play.entriesQuery({ Id: '8', Type: 'Playlist' }), undefined);
        assert.equal(play.entriesQuery({ Id: '9', Type: 'Series' }), undefined);
    });

    it('splits long lists and shuffles them itself', () => {
        const ids = Array.from({ length: 450 }, (_, i) => String(i));
        const steps = play.playSteps(ids, false);
        assert.deepEqual(
            steps.map(s => [s.command, s.ids.length]),
            [
                ['PlayNow', 200],
                ['PlayLast', 200],
                ['PlayLast', 50],
            ],
        );
        assert.deepEqual(play.playSteps(['1', '2'], true), [{ command: 'PlayShuffle', ids: ['1', '2'] }]);
        const mixed = play.playSteps(ids, true, () => 0).flatMap(s => s.ids);
        assert.equal(mixed.length, 450);
        assert.notDeepEqual(mixed, ids);
        assert.deepEqual(play.playSteps([], false), []);
    });

    it('merges playlists of several users and finds them by name or id', () => {
        const list = play.mergePlaylists([
            [{ Id: '2', Name: 'Party', ChildCount: 3 }],
            [
                { Id: '2', Name: 'Party' },
                { Id: '1', Name: 'abend' },
            ],
        ]);
        assert.deepEqual(list, [
            { id: '1', name: 'abend' },
            { id: '2', name: 'Party', count: 3 },
        ]);
        assert.deepEqual(play.playlistStates(list), { abend: 'abend', Party: 'Party' });
        assert.equal(play.findPlaylist(list, 'PARTY').id, '2');
        assert.equal(play.findPlaylist(list, '1').name, 'abend');
        assert.equal(play.findPlaylist(list, 'none'), undefined);
    });

    it('maps the repeat mode', () => {
        assert.equal(play.repeatValue('RepeatNone'), 0);
        assert.equal(play.repeatValue('RepeatAll'), 1);
        assert.equal(play.repeatValue('RepeatOne'), 2);
        assert.equal(play.repeatValue(undefined), null);
    });
});

describe('server address', () => {
    it('keeps an address entered as documented', () => {
        assert.deepEqual(parseServer('192.168.0.100:8096', false), { address: '192.168.0.100:8096', secure: false });
        assert.deepEqual(parseServer('emby.example.com', true), { address: 'emby.example.com', secure: true });
    });

    it('removes spaces and the protocol, the result is a valid URL', () => {
        for (const ip of [
            ' 192.168.0.100:8096',
            '192.168.0.100:8096 ',
            'http://192.168.0.100:8096',
            'WS://192.168.0.100:8096',
        ]) {
            const { address, secure } = parseServer(ip, false);
            assert.equal(address, '192.168.0.100:8096', ip);
            assert.equal(secure, false, ip);
            assert.equal(new URL(`ws://${address}?api_key=x`).host, '192.168.0.100:8096');
        }
    });

    it('never turns an explicit https address into an unencrypted connection', () => {
        assert.deepEqual(parseServer('https://emby.example.com', false), { address: 'emby.example.com', secure: true });
        assert.equal(parseServer('http://emby.example.com', true).secure, true);
    });

    it('keeps the path of a reverse proxy and an empty address', () => {
        assert.equal(parseServer('example.com/emby/', true).address, 'example.com/emby/');
        assert.equal(parseServer('  ', false).address, '');
        assert.equal(parseServer(undefined, false).address, '');
    });
});

describe('names', () => {
    it('has a translation in all languages for every object name', () => {
        const fs = require('node:fs');
        const path = require('node:path');
        const { TRANSLATED_NAMES, tr } = require('../build/lib/names');
        const src = fs.readFileSync(path.join(__dirname, '../src/main.ts'), 'utf8');
        const used = new Set();
        for (const m of src.matchAll(/\b(?:roState|button|playText|tr)\('([^']+)'/g)) {
            used.add(m[1]);
        }
        assert.ok(used.size > 40, `found only ${used.size} names`);
        for (const name of used) {
            assert.ok(TRANSLATED_NAMES.has(name), `missing translation: ${name}`);
            assert.equal(Object.keys(tr(name)).length, 11, name);
        }
        const io = require('../io-package.json');
        for (const o of io.instanceObjects) {
            assert.equal(Object.keys(o.common.name).length, 11, o._id);
        }
    });
});

/** Creates the adapter with a small fake instead of adapter-core, which needs an installed js-controller */
function createAdapter(objects) {
    class FakeAdapter {
        constructor() {
            this.namespace = 'emby.0';
            this.objects = objects;
            this.writes = [];
            this.log = { info() {} };
        }
        on() {}
        async getAdapterObjectsAsync() {
            return this.objects;
        }
        async setObjectNotExistsAsync(id, obj) {
            this.objects[`${this.namespace}.${id}`] ??= obj;
        }
        async extendObjectAsync(id, obj) {
            await this.extendForeignObjectAsync(`${this.namespace}.${id}`, obj);
        }
        async extendForeignObjectAsync(id, obj) {
            this.writes.push(id);
            const old = this.objects[id];
            this.objects[id] = { ...old, ...obj, common: { ...old?.common, ...obj.common } };
        }
    }
    const core = require.resolve('@iobroker/adapter-core');
    const main = require.resolve('../build/main.js');
    const original = require.cache[core];
    require.cache[core] = { id: core, filename: core, loaded: true, exports: { Adapter: FakeAdapter } };
    delete require.cache[main];
    try {
        return require(main)({});
    } finally {
        delete require.cache[main];
        if (original) {
            require.cache[core] = original;
        } else {
            delete require.cache[core];
        }
    }
}

describe('roles', () => {
    const ROLES = { 'info.userName': 'text', 'media.seriesName': 'text', 'media.episode': 'value' };

    it('corrects the stored roles of all clients and keeps name, type and custom settings', async () => {
        const custom = { 'history.0': { enabled: true } };
        const state = (type, role) => ({ type: 'state', common: { name: 'My name', type, role, custom }, native: {} });
        const adapter = createAdapter({
            'emby.0.dev1.info.userName': state('string', 'info.name'),
            'emby.0.dev1.info.deviceName': state('string', 'info.name'),
            'emby.0.dev1.media.title': state('string', 'media.title'),
            'emby.0.dev1.media.seriesName': state('string', 'media.title'),
            'emby.0.dev1.media.episode': state('number', 'media.episode'),
        });
        await adapter.updateStoredRoles();
        assert.deepEqual(adapter.objects, {
            'emby.0.dev1.info.userName': state('string', 'text'),
            'emby.0.dev1.info.deviceName': state('string', 'info.name'),
            'emby.0.dev1.media.title': state('string', 'media.title'),
            'emby.0.dev1.media.seriesName': state('string', 'text'),
            'emby.0.dev1.media.episode': state('number', 'value'),
        });
        // the next start writes nothing
        adapter.writes = [];
        await adapter.updateStoredRoles();
        assert.deepEqual(adapter.writes, []);
    });

    it('creates a new client with the same roles', async () => {
        const adapter = createAdapter({});
        await adapter.createDeviceObjects('dev1', { Id: 's', DeviceId: 'dev1', DeviceName: 'TV' });
        for (const [id, role] of Object.entries(ROLES)) {
            assert.equal(adapter.objects[`emby.0.dev1.${id}`].common.role, role, id);
        }
        adapter.writes = [];
        await adapter.updateStoredRoles();
        assert.deepEqual(adapter.writes, []);
    });
});
