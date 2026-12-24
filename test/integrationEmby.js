'use strict';

// Integration test against a mock Emby server (HTTP + WebSocket on 127.0.0.1).
// Covers: API key migration (separate suite), keepalive, invalid messages, commands (also rejected ones), reconnect,
// offline marking, device ids as object ids, migration of objects of version 2.x / 1.3.0, cleanup.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { tests } = require('@iobroker/testing');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.EMBY_MOCK_PORT) || 18096;
const KEY = '0123456789abcdef0123456789abcdef';
const WEB_DEVICE_ID =
    'TW96aWxsYS81LjAgKFdpbmRvd3MgTlQgMTAuMDsgV2luNjQ7IHg2NCkgQXBwbGVXZWJLaXQvNTM3LjM2fDE3NTk5NDkyMzg2NDU1';
const WEB_KEY = crypto.createHash('sha1').update(WEB_DEVICE_ID).digest('hex').substring(0, 16);

const requests = [];
const wsReceived = [];
let connections = 0;
let currentSocket = null;
let currentSessions = [];
/** Answers commands to clients with an error */
let failCommands = false;
/** Playlists of the second user added during the test */
const newPlaylists = [];

const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
        requests.push({
            method: req.method,
            url: req.url,
            token: req.headers['x-emby-token'],
            auth: req.headers['x-emby-authorization'],
            body,
        });
        if (req.method === 'GET' && req.url === '/Devices') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            // dev-pc was removed in the dashboard
            res.end(
                JSON.stringify({
                    Items: ['dev-tv', 'dev-old', 'dev-recent', WEB_DEVICE_ID].map((id, i) => ({
                        Id: String(i + 1),
                        ReportedDeviceId: id,
                    })),
                }),
            );
            return;
        }
        if (req.method === 'GET' && req.url === '/System/Info') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
                JSON.stringify({
                    ServerName: 'Mock',
                    Version: '4.10.2.0',
                    HasUpdateAvailable: true,
                    HasPendingRestart: false,
                }),
            );
            return;
        }
        const json = data => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(data));
        };
        const url = new URL(req.url, 'http://mock');
        const q = url.searchParams;
        if (req.method === 'GET' && url.pathname === '/Users') {
            return json([
                { Id: 'u1', Name: 'tester' },
                { Id: 'u2', Name: 'kids' },
            ]);
        }
        if (req.method === 'GET' && url.pathname === '/Users/u1/Items') {
            return json({ Items: [{ Id: '500', Name: 'Party', Type: 'Playlist', ChildCount: 3 }] });
        }
        if (req.method === 'GET' && url.pathname === '/Users/u2/Items') {
            // shared with the first user, must appear once
            return json({
                Items: [
                    { Id: '500', Name: 'Party', Type: 'Playlist' },
                    { Id: '501', Name: 'Kids', Type: 'Playlist' },
                    ...newPlaylists,
                ],
            });
        }
        if (req.method === 'GET' && url.pathname === '/Items') {
            if (q.get('Ids')) {
                return json({ Items: [{ Id: q.get('Ids'), Name: 'By id', Type: 'Movie' }] });
            }
            if (q.get('ArtistIds') === '700') {
                // already in track order as requested by SortBy
                return json({ Items: [{ Id: '703' }, { Id: '701' }, { Id: '702' }] });
            }
            if (q.get('SearchTerm') === 'Band' && q.get('IncludeItemTypes') === 'MusicArtist') {
                return json({
                    Items: [
                        { Id: '799', Name: 'Band Two', Type: 'MusicArtist' },
                        { Id: '700', Name: 'Band', Type: 'MusicArtist' },
                    ],
                });
            }
            if (q.get('SearchTerm') === 'Star') {
                return json({ Items: [{ Id: '410', Name: 'Star City', Type: 'Series' }] });
            }
            return json({ Items: [] });
        }
        if (req.method === 'GET' && req.url === '/Sessions') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(currentSessions));
            return;
        }
        if (req.method === 'POST' && failCommands) {
            res.writeHead(500);
            res.end();
            return;
        }
        res.writeHead(204);
        res.end();
    });
});
const wss = new WebSocketServer({ server });

function tvSession(playing, remote = true, id = 'tv1') {
    return {
        Id: id,
        DeviceId: 'dev-tv',
        DeviceName: 'Test TV',
        LastActivityDate: '2026-10-27T15:00:00.0000000Z',
        UserName: 'tester',
        SupportsRemoteControl: remote,
        UserId: 'u1',
        SupportedCommands: [
            'DisplayMessage',
            'SetVolume',
            'Mute',
            'Unmute',
            'ToggleMute',
            'GoHome',
            'Back',
            'VolumeUp',
            'VolumeDown',
            'SetRepeatMode',
            'SetShuffle',
        ],
        PlayState: playing
            ? {
                  MediaSourceId: 'x',
                  IsPaused: false,
                  IsMuted: false,
                  VolumeLevel: 30,
                  PositionTicks: 9000000000,
                  RepeatMode: 'RepeatAll',
                  Shuffle: false,
              }
            : { RepeatMode: 'RepeatNone', Shuffle: false },
        NowPlayingItem: playing
            ? {
                  Id: 'm1',
                  Name: 'Film "mit" Quotes',
                  Type: 'Movie',
                  RunTimeTicks: 36000000000,
                  CommunityRating: 7.5,
                  ProductionYear: 2020,
                  Genres: ['Drama'],
              }
            : undefined,
    };
}

function webSession(id, playing) {
    return {
        Id: id,
        DeviceId: WEB_DEVICE_ID,
        DeviceName: 'Edge Windows',
        SupportsRemoteControl: true,
        SupportedCommands: ['DisplayMessage'],
        LastActivityDate: new Date().toISOString(),
        PlayState: playing ? { MediaSourceId: 'y' } : {},
        NowPlayingItem: playing ? { Id: 'm2', Name: 'Web movie', Type: 'Movie' } : undefined,
    };
}

wss.on('connection', (socket, req) => {
    connections++;
    currentSocket = socket;
    socket.reqUrl = req.url;
    socket.on('message', m => wsReceived.push(JSON.parse(m.toString())));
    socket.send(JSON.stringify({ MessageType: 'ForceKeepAlive', Data: 6 }));
    socket.send('not json at all');
    // used to create "undefined" devices in 1.3.0
    socket.send(JSON.stringify({ MessageType: 'UserDataChanged', Data: 'abc' }));
    const self = { Id: 'self1', DeviceId: 'ioBroker-emby.0', DeviceName: 'Emby', Client: 'ioBroker' };
    if (connections === 1) {
        const pc = { Id: 'pc1', DeviceId: 'dev-pc', DeviceName: 'Test PC', SupportsRemoteControl: false };
        const old = {
            Id: 'old1',
            DeviceId: 'dev-old',
            DeviceName: 'Old Phone',
            SupportsRemoteControl: false,
            LastActivityDate: '2020-01-01T00:00:00.0000000Z',
        };
        const recent = {
            Id: 'recent1',
            DeviceId: 'dev-recent',
            DeviceName: 'Recent Phone',
            SupportsRemoteControl: false,
            LastActivityDate: new Date().toISOString(),
        };
        // connections of another instance and of version 1.3.0 (fixed device id)
        const otherInstance = { Id: 'other1', DeviceId: 'ioBroker-emby.5', DeviceName: 'ioBroker', Client: 'ioBroker' };
        const oldSelf = { Id: 'oldself1', DeviceId: '00001', DeviceName: 'ioBroker', Client: 'ioBroker' };
        // two browser tabs of the same client, only the second one plays
        const tabs = [webSession('web-a', false), webSession('web-b', true)];
        // web clients first report SupportsRemoteControl=false, then true
        currentSessions = [tvSession(true, false), self, otherInstance, oldSelf, pc, old, recent, ...tabs];
        socket.send(JSON.stringify({ MessageType: 'Sessions', Data: currentSessions }));
        setTimeout(() => {
            currentSessions = [tvSession(true, true), self, otherInstance, oldSelf, pc, old, recent, ...tabs];
            socket.send(JSON.stringify({ MessageType: 'Sessions', Data: currentSessions }));
        }, 1000);
    } else {
        // the TV reconnected with a new session id, the PC is gone; like Emby, no push after connect,
        // the adapter has to read the sessions via REST
        currentSessions = [tvSession(false, true, 'tv2')];
    }
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
const listening = new Promise(r => server.listen(PORT, '127.0.0.1', r));

const CONFIG = {
    ip: `127.0.0.1:${PORT}`,
    apikey: 'placeholder',
    isSSL: false,
    deviceIds: '',
    timeout: 500,
    pollInterval: 5,
    removeDeletedDevices: true,
    removeInactiveDays: 30,
};

/**
 * Stores the API key in the instance object, either in plain text like version 1.3.0 or encrypted
 * like the js-controller does for encryptedNative.
 *
 * @param harness test harness
 * @param encrypted encrypt the key with the system secret
 */
async function storeApiKey(harness, encrypted) {
    const inst = await harness.objects.getObjectAsync('system.adapter.emby.0');
    if (encrypted) {
        const secret = (await harness.objects.getObjectAsync('system.config')).native.secret;
        const iv = crypto.randomBytes(16);
        const cipher = crypto.createCipheriv('aes-192-cbc', Buffer.from(secret, 'hex'), iv);
        const enc = Buffer.concat([cipher.update(KEY), cipher.final()]);
        inst.native.apikey = `$/aes-192-cbc:${iv.toString('hex')}:${enc.toString('hex')}`;
    } else {
        inst.native.apikey = KEY;
    }
    await harness.objects.setObjectAsync('system.adapter.emby.0', inst);
}

/**
 * Creates objects like an older version did.
 *
 * @param harness test harness
 * @param sid session id used as object id
 * @param deviceId stored device id (2.x) or undefined (1.3.0)
 */
async function seedLegacyDevice(harness, sid, deviceId) {
    const base = `emby.0.${sid}`;
    await harness.objects.setObjectAsync(base, {
        type: 'device',
        common: { name: 'legacy' },
        native: deviceId ? { deviceId } : {},
    });
    await harness.objects.setObjectAsync(`${base}.media`, { type: 'channel', common: { name: 'Media' }, native: {} });
    await harness.objects.setObjectAsync(`${base}.media.title`, {
        type: 'state',
        common: {
            name: 'Title',
            type: 'string',
            role: 'media.title',
            read: true,
            write: false,
            custom: { 'history.0': { enabled: true } },
        },
        native: {},
    });
    await harness.states.setStateAsync(`${base}.media.title`, { val: `old title ${sid}`, ack: true });
    await harness.objects.setObjectAsync(`${base}.command`, {
        type: 'channel',
        common: { name: 'Command' },
        native: {},
    });
    // versions <= 1.3.0 used the invalid type "button"
    await harness.objects.setObjectAsync(`${base}.command.play`, {
        type: 'state',
        common: { name: 'Play', type: 'button', role: 'button', read: false, write: true },
        native: {},
    });
}

tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('API key stored in plain text by version 1.3.0', getHarness => {
            let harness;
            before(async function () {
                this.timeout(60_000);
                await listening;
                harness = getHarness();
                await harness.changeAdapterConfig('emby', { native: CONFIG });
                await storeApiKey(harness, false);
                await harness.startAdapterAndWait();
                await sleep(3000);
            });

            it('encrypts the key and waits for the restart instead of connecting', async () => {
                const inst = await harness.objects.getObjectAsync('system.adapter.emby.0');
                assert.match(inst.native.apikey, /^\$\/aes-192-cbc:/);
                assert.equal(connections, 0);
            });
        });

        suite('against a mock Emby server', getHarness => {
            let harness;
            const st = async id => (await harness.states.getStateAsync(`emby.0.${id}`))?.val;
            const obj = id => harness.objects.getObjectAsync(`emby.0.${id}`);
            const write = (id, val) => harness.states.setStateAsync(`emby.0.${id}`, { val, ack: false });
            /** Value of a command state, fails if it is not confirmed */
            const confirmed = async id => {
                const state = await harness.states.getStateAsync(`emby.0.${id}`);
                assert.equal(state?.ack, true, `${id} is not confirmed`);
                return state.val;
            };

            before(async function () {
                this.timeout(60_000);
                await listening;
                harness = getHarness();
                await harness.changeAdapterConfig('emby', { native: CONFIG });
                await storeApiKey(harness, true);
                // objects of version 2.x (device id known) and 1.3.0 (no device id)
                await seedLegacyDevice(harness, 'sess-legacy', 'dev-tv');
                await seedLegacyDevice(harness, 'pc1', undefined);
                // objects 1.3.0 and 2.x created for ioBroker connections
                await seedLegacyDevice(harness, 'other1', undefined);
                await seedLegacyDevice(harness, 'oldself1', undefined);
                await harness.objects.setObjectAsync('enum.rooms.living', {
                    type: 'enum',
                    common: { name: 'Living room', members: ['emby.0.sess-legacy.media.title'] },
                    native: {},
                });
                // command written while the adapter was not running
                await harness.objects.setObjectAsync('emby.0.dev-recent', {
                    type: 'device',
                    common: { name: 'Recent Phone' },
                    native: { deviceId: 'dev-recent' },
                });
                await harness.objects.setObjectAsync('emby.0.dev-recent.command.volume', {
                    type: 'state',
                    common: { name: 'Volume', type: 'number', role: 'level.volume', read: true, write: true },
                    native: {},
                });
                await harness.states.setStateAsync('emby.0.dev-recent.command.volume', { val: 77, ack: false });
                await harness.enableSendTo();
                await harness.startAdapterAndWait();
                await sleep(8000);
            });

            after(() => {
                wss.close();
                server.close();
            });

            it('connects with key and per-instance device id and subscribes', () => {
                assert.ok(currentSocket.reqUrl.includes(`api_key=${KEY}`));
                assert.ok(currentSocket.reqUrl.includes('deviceId=ioBroker-emby.0'));
                assert.ok(wsReceived.some(m => m.MessageType === 'SessionsStart'));
                assert.ok(wsReceived.some(m => m.MessageType === 'KeepAlive'));
            });

            it('migrates objects of version 2.x to the device id', async () => {
                assert.equal(await obj('sess-legacy'), null);
                const title = await obj('dev-tv.media.title');
                assert.deepEqual(title.common.custom, { 'history.0': { enabled: true } });
                const room = await harness.objects.getObjectAsync('enum.rooms.living');
                assert.deepEqual(room.common.members, ['emby.0.dev-tv.media.title']);
            });

            it('updates the roles of clients that are not connected', async () => {
                // pc1 (1.3.0, not connected at start) had role "button"; it is corrected at start
                const title = await obj('dev-tv.media.title');
                assert.equal(title.common.role, 'media.title');
                const play = await obj('dev-pc.command.play');
                assert.equal(play.common.role, 'button.play');
            });

            it('migrates objects of version 1.3.0 when the session is reported', async () => {
                assert.equal(await obj('pc1.media.title'), null);
                assert.equal((await obj('dev-pc')).native.deviceId, 'dev-pc');
                assert.equal((await obj('dev-pc.command.play')).common.type, 'boolean');
            });

            it('removes objects of ioBroker connections created by older versions', async () => {
                assert.equal(await obj('other1'), null);
                assert.equal(await obj('other1.media.title'), null);
                assert.equal(await obj('oldself1'), null);
                assert.equal(await obj('ioBroker-emby_5'), null);
                assert.equal(await obj('00001'), null);
            });

            it('creates one device per client with correct states', async () => {
                assert.equal(await st('info.connection'), true);
                assert.equal(await st('dev-tv.info.online'), true);
                assert.equal(await st('dev-tv.info.sessionId'), 'tv1');
                assert.equal(await st('dev-tv.info.unreachable'), false);
                assert.equal(await st('dev-tv.info.deviceId'), 'dev-tv');
                assert.equal(await st('dev-tv.media.state'), 'playing');
                assert.equal(await st('dev-tv.media.title'), 'Film "mit" Quotes');
                assert.equal(await st('dev-tv.media.rating'), 7.5);
                assert.equal(await st('dev-tv.command.volume'), 30);
                assert.equal(await st('dev-tv.info.lastActivity'), Date.parse('2026-10-27T15:00:00Z'));
                assert.equal((await obj('dev-tv.command.unmute')).common.type, 'boolean');
                // long web client ids are hashed, two tabs give one device, the playing tab wins
                assert.equal(await st(`${WEB_KEY}.info.sessionId`), 'web-b');
                assert.equal(await st(`${WEB_KEY}.media.title`), 'Web movie');
                // own connection and invalid messages create nothing
                assert.equal(await obj('self1'), null);
                assert.equal(await obj('ioBroker-emby_0'), null);
                assert.equal(await obj('undefined'), null);
                const getSessions = requests.find(r => r.method === 'GET' && r.url === '/Sessions');
                assert.ok(getSessions.auth.includes('DeviceId="ioBroker-emby.0"'));
            });

            it('sends commands to the current session of the client', async function () {
                this.timeout(30_000);
                await harness.states.setStateAsync('emby.0.dev-tv.command.volume', { val: 55, ack: false });
                await harness.states.setStateAsync('emby.0.dev-tv.command.dialog', {
                    val: 'Klingel|Es hat "geklingelt"',
                    ack: false,
                });
                await harness.states.setStateAsync('emby.0.dev-tv.command.pause', { val: true, ack: false });
                await harness.states.setStateAsync(`emby.0.${WEB_KEY}.command.message`, { val: 'hi', ack: false });
                await sleep(2000);
                const vol = requests.find(r => r.url === '/Sessions/tv1/Command');
                assert.equal(vol.token, KEY);
                assert.deepEqual(JSON.parse(vol.body), { Name: 'SetVolume', Arguments: { Volume: '55' } });
                const dlg = requests.find(r => r.url === '/Sessions/tv1/Message');
                assert.deepEqual(JSON.parse(dlg.body), { Header: 'Klingel', Text: 'Es hat "geklingelt"' });
                assert.ok(requests.some(r => r.url === '/Sessions/tv1/Playing/Pause'));
                assert.ok(requests.some(r => r.url === '/Sessions/web-b/Message'));
                assert.ok(requests.every(r => !r.url.includes('api_key')));
            });

            it('reports position, duration and server information', async function () {
                this.timeout(10_000);
                // the position is counted on every second between two reports of the server
                const elapsed = await st('dev-tv.media.elapsed');
                assert.ok(elapsed >= 900 && elapsed < 1000, `elapsed ${elapsed}`);
                assert.equal(await st('dev-tv.media.duration'), 3600);
                const seek = await st('dev-tv.command.seek');
                assert.ok(seek >= 25 && seek < 28, `seek ${seek}`);
                await sleep(2500);
                assert.ok((await st('dev-tv.media.elapsed')) >= elapsed + 2);
                assert.equal(await st('server.activeDevices'), 5);
                assert.equal(await st('server.playingDevices'), 2);
                assert.equal(await st('server.name'), 'Mock');
                assert.equal(await st('server.version'), '4.10.2.0');
                assert.equal(await st('server.updateAvailable'), true);
                assert.equal(await st('server.restartPending'), false);
            });

            it('sends playback, seek, general and server commands', async function () {
                this.timeout(30_000);
                assert.equal((await obj('dev-tv.command.next')).common.role, 'button.next');
                assert.equal((await obj('dev-tv.command.play')).common.role, 'button.play');
                assert.equal((await obj('dev-tv.command.pause')).common.role, 'button.pause');
                assert.equal((await obj('dev-tv.media.genres')).common.role, 'media.genre');
                assert.equal((await obj('dev-tv.media.seriesName')).common.role, 'text');
                assert.equal((await obj('dev-tv.media.episode')).common.role, 'value');
                assert.equal((await obj('dev-tv.info.userName')).common.role, 'text');
                assert.equal((await obj('dev-tv.posters.main')).common.role, 'media.cover');
                assert.equal((await obj('dev-tv.command.previous')).common.role, 'button.prev');
                assert.equal((await obj('dev-tv.command.stop')).common.role, 'button.stop');
                await harness.states.setStateAsync('emby.0.dev-tv.command.next', { val: true, ack: false });
                await harness.states.setStateAsync('emby.0.dev-tv.command.stop', { val: true, ack: false });
                await harness.states.setStateAsync('emby.0.dev-tv.command.seek', { val: 50, ack: false });
                await harness.states.setStateAsync('emby.0.dev-tv.command.generalCommand', {
                    val: '{"Name": "SetSubtitleStreamIndex", "Arguments": {"Index": 2}}',
                    ack: false,
                });
                await harness.states.setStateAsync('emby.0.server.refreshLibrary', { val: true, ack: false });
                await sleep(2000);
                assert.ok(requests.some(r => r.url === '/Sessions/tv1/Playing/NextTrack'));
                assert.ok(requests.some(r => r.url === '/Sessions/tv1/Playing/Stop'));
                const seek = requests.find(r => r.url.startsWith('/Sessions/tv1/Playing/Seek'));
                assert.equal(seek.url, '/Sessions/tv1/Playing/Seek?SeekPositionTicks=18000000000');
                assert.deepEqual(JSON.parse(seek.body), { Command: 'Seek', SeekPositionTicks: 18000000000 });
                const general = requests.filter(r => r.url === '/Sessions/tv1/Command').pop();
                assert.deepEqual(JSON.parse(general.body), {
                    Name: 'SetSubtitleStreamIndex',
                    Arguments: { Index: '2' },
                });
                assert.ok(requests.some(r => r.method === 'POST' && r.url === '/Library/Refresh'));
            });

            it('reports and sets repeat and shuffle, volume buttons', async function () {
                this.timeout(30_000);
                assert.equal(await st('dev-tv.media.repeat'), 1);
                assert.equal(await st('dev-tv.media.shuffle'), false);
                assert.equal((await obj('dev-tv.media.repeat')).common.role, 'media.mode.repeat');
                assert.equal((await obj('dev-tv.command.volumeUp')).common.role, 'button.volume.up');
                // the web client does not report the commands
                assert.equal(await obj(`${WEB_KEY}.media.repeat`), null);
                const before = requests.length;
                await harness.states.setStateAsync('emby.0.dev-tv.media.repeat', { val: 2, ack: false });
                await harness.states.setStateAsync('emby.0.dev-tv.media.shuffle', { val: true, ack: false });
                await harness.states.setStateAsync('emby.0.dev-tv.command.volumeDown', { val: true, ack: false });
                await harness.states.setStateAsync('emby.0.dev-tv.command.forward', { val: true, ack: false });
                await sleep(2000);
                const bodies = requests
                    .slice(before)
                    .filter(r => r.url === '/Sessions/tv1/Command')
                    .map(r => JSON.parse(r.body));
                assert.deepEqual(bodies, [
                    { Name: 'SetRepeatMode', Arguments: { RepeatMode: 'RepeatOne' } },
                    { Name: 'SetShuffle', Arguments: { Shuffle: 'true' } },
                    { Name: 'VolumeDown', Arguments: {} },
                ]);
                // forward is sent as a seek 30 s after the counted position (reported 900 s)
                const seek = requests.slice(before).find(r => r.url.startsWith('/Sessions/tv1/Playing/Seek'));
                assert.ok(seek, 'no seek sent for forward');
                const ticks = Number(new URL(`http://x${seek.url}`).searchParams.get('SeekPositionTicks'));
                assert.ok(ticks >= 930 * 10_000_000 && ticks < 960 * 10_000_000, `unexpected position ${ticks}`);
            });

            it('confirms commands that were not carried out with the actual value', async function () {
                this.timeout(30_000);
                // written while the adapter was not running: not sent, the real value is unknown
                assert.equal(await confirmed('dev-recent.command.volume'), null);
                // the poll (5 s) writes the values of the mock server again after the commands of the tests before
                await sleep(6000);
                const before = requests.length;
                await write('dev-tv.command.volume', 200);
                await write('dev-tv.command.seek', 150);
                await write('dev-tv.media.repeat', 7);
                await sleep(500);
                assert.equal(await confirmed('dev-tv.command.volume'), 30);
                const seek = await confirmed('dev-tv.command.seek');
                assert.ok(seek >= 25 && seek < 30, `seek ${seek}`);
                assert.equal(await confirmed('dev-tv.media.repeat'), 1);
                assert.deepEqual(
                    requests.slice(before).filter(r => r.method === 'POST'),
                    [],
                );
                // the server rejects the command
                failCommands = true;
                await write('dev-tv.command.volume', 40);
                await write('dev-tv.media.shuffle', true);
                await sleep(500);
                failCommands = false;
                assert.equal(await confirmed('dev-tv.command.volume'), 30);
                assert.equal(await confirmed('dev-tv.media.shuffle'), false);
            });

            it('lists playlists and starts titles, playlists and artists', async function () {
                this.timeout(30_000);
                assert.deepEqual(JSON.parse(await st('server.playlists')), [
                    { id: '501', name: 'Kids' },
                    { id: '500', name: 'Party', count: 3 },
                ]);
                assert.deepEqual((await obj('dev-tv.command.playPlaylist')).common.states, {
                    Kids: 'Kids',
                    Party: 'Party',
                });
                const before = requests.length;
                await harness.states.setStateAsync('emby.0.dev-tv.command.playPlaylist', { val: 'party', ack: false });
                await sleep(1000);
                await harness.states.setStateAsync('emby.0.dev-tv.command.playArtist', { val: 'Band', ack: false });
                await sleep(1000);
                await harness.states.setStateAsync('emby.0.dev-tv.command.playTitle', { val: 'Star', ack: false });
                await sleep(1000);
                await harness.states.setStateAsync('emby.0.dev-tv.command.playShuffled', { val: 'Party', ack: false });
                await sleep(1000);
                await harness.states.setStateAsync('emby.0.dev-tv.command.playTitle', { val: '12345', ack: false });
                await sleep(1500);
                const plays = requests
                    .slice(before)
                    .filter(r => r.method === 'POST' && r.url.startsWith('/Sessions/tv1/Playing?'))
                    .map(r => decodeURIComponent(r.url.substring(r.url.indexOf('?') + 1)));
                assert.deepEqual(plays, [
                    'PlayCommand=PlayNow&ItemIds=500',
                    'PlayCommand=PlayNow&ItemIds=703,701,702',
                    'PlayCommand=PlayNow&ItemIds=410',
                    'PlayCommand=PlayShuffle&ItemIds=500',
                    'PlayCommand=PlayNow&ItemIds=12345',
                ]);
                // searches use the user of the client
                const search = requests.find(r => r.url.startsWith('/Items?') && r.url.includes('SearchTerm=Band'));
                assert.ok(search.url.includes('UserId=u1'));
                assert.equal(await st('dev-tv.command.playTitle'), '');
            });

            it('sends messages via sendTo', async function () {
                this.timeout(30_000);
                const inst = await harness.objects.getObjectAsync('system.adapter.emby.0');
                assert.equal(inst.common.messagebox, true);
                const send = message => new Promise(resolve => harness.sendTo('emby.0', 'message', message, resolve));
                const one = await send({ text: 'Doorbell', header: 'Door', timeoutMs: 8000, device: 'Test TV' });
                assert.deepEqual(one, { result: 'ok', sent: ['dev-tv'] });
                const msg = requests.filter(r => r.url === '/Sessions/tv1/Message').pop();
                assert.deepEqual(JSON.parse(msg.body), { Header: 'Door', Text: 'Doorbell', TimeoutMs: 8000 });
                const all = await send('Hello all');
                assert.deepEqual(all.sent.sort(), ['dev-tv', WEB_KEY].sort());
                const none = await send({ text: 'x', device: 'unknown' });
                assert.ok(none.error);
            });

            it('reconnects, keeps the device id across session changes and cleans up', async function () {
                this.timeout(120_000);
                currentSocket.close();
                await sleep(1000);
                assert.equal(await st('info.connection'), false);
                await sleep(63_000);
                assert.equal(connections, 2);
                assert.equal(await st('info.connection'), true);
                // same object, new session id
                assert.equal(await st('dev-tv.info.sessionId'), 'tv2');
                assert.equal(await st('dev-tv.info.online'), true);
                assert.equal(await st('dev-tv.media.state'), 'idle');
                assert.equal(await st('dev-tv.command.seek'), null);
                assert.equal(await st('dev-tv.media.elapsed'), null);
                // dev-pc: removed in Emby, dev-old: inactive since 2020 -> both removed by the poll
                await sleep(7000);
                assert.equal(await obj('dev-pc'), null);
                assert.equal(await obj('dev-old'), null);
                assert.equal(await st('dev-recent.info.online'), false);
                assert.equal(await st('dev-recent.info.unreachable'), true);
                assert.notEqual(await obj('dev-recent'), null);
                // commands follow the new session id
                await harness.states.setStateAsync('emby.0.dev-tv.command.pause', { val: true, ack: false });
                await sleep(1000);
                assert.ok(requests.some(r => r.url === '/Sessions/tv2/Playing/Pause'));
                // the browser is closed: nothing is sent, the position is unknown
                await write(`${WEB_KEY}.command.seek`, 50);
                await sleep(500);
                assert.equal(await confirmed(`${WEB_KEY}.command.seek`), null);
            });

            it('recreates objects deleted by the user and does not resurrect inactive ones', async function () {
                this.timeout(30_000);
                for (const id of ['emby.0.dev-tv', 'emby.0.dev-recent']) {
                    const rows = (await harness.objects.getObjectListAsync({ startkey: id, endkey: `${id}.香` })).rows;
                    for (const row of rows) {
                        await harness.objects.delObjectAsync(row.id);
                        await harness.states.delState(row.id);
                    }
                }
                await sleep(500);
                currentSocket.send(JSON.stringify({ MessageType: 'Sessions', Data: [tvSession(false, true, 'tv2')] }));
                await sleep(1500);
                assert.equal((await obj('dev-tv')).common.name, 'Test TV');
                assert.notEqual(await obj('dev-tv.media.title'), null);
                assert.equal(await obj('dev-recent'), null);
                assert.equal(await harness.states.getStateAsync('emby.0.dev-recent.media.title'), null);
            });

            it('does not write the playlist selection of a deleted client', async function () {
                this.timeout(30_000);
                const id = `emby.0.${WEB_KEY}`;
                const rows = (await harness.objects.getObjectListAsync({ startkey: id, endkey: `${id}.香` })).rows;
                assert.ok(rows.some(row => row.id === `${id}.command.playPlaylist`));
                for (const row of rows) {
                    await harness.objects.delObjectAsync(row.id);
                    await harness.states.delState(row.id);
                }
                // the playlists are read again after a new connection (5 s after the loss)
                newPlaylists.push({ Id: '502', Name: 'New', Type: 'Playlist' });
                currentSocket.close();
                await sleep(9000);
                assert.deepEqual((await obj('dev-tv.command.playPlaylist')).common.states, {
                    Kids: 'Kids',
                    New: 'New',
                    Party: 'Party',
                });
                assert.equal(await obj(`${WEB_KEY}.command.playPlaylist`), null);
            });
        });
    },
});
