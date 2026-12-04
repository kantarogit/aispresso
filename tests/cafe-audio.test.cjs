const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function createSimulator() {
    const tracks = {};
    for (const id of ['cafeChatter', 'cafeMusic', 'cafeDishes']) {
        tracks[id] = {
            paused: true,
            play() { this.paused = false; return Promise.resolve(); },
            pause() { this.paused = true; }
        };
        const element = html.match(new RegExp(`<audio id="${id}"[^>]+>`))[0];
        const src = element.match(/src="([^"]+)"/)[1];
        assert.ok(fs.existsSync(path.join(root, src)), `${src} must exist`);
        assert.match(element, /preload="none"/);
        assert.match(element, /\bloop\b/);
    }
    const button = {
        attributes: {},
        setAttribute(name, value) { this.attributes[name] = value; },
        classList: { add() {}, remove() {}, toggle() {} }
    };
    const context = {
        document: { getElementById(id) { return tracks[id] || button; } },
        window: { addEventListener() {} },
        console: { error() {} },
        tracks,
        button
    };
    vm.createContext(context);
    vm.runInContext(`${script}
        showToast = message => { globalThis.lastToast = message; };
        globalThis.getAudioState = () => ({ cafeEnabled: state.cafeEnabled, soundEnabled: state.soundEnabled });
    `, context);
    return context;
}

test('café tracks start by default and can be stopped independently of the pump', async () => {
    const app = createSimulator();
    assert.equal(app.getAudioState().cafeEnabled, true);
    await app.startCafeAmbience();
    assert.equal(app.button.attributes['aria-pressed'], 'true');
    assert.ok(Object.values(app.tracks).every(track => !track.paused && track.volume > 0 && track.volume < 1));
    assert.equal(app.getAudioState().soundEnabled, true);
    await app.toggleCafeAmbience();
    assert.equal(app.button.attributes['aria-pressed'], 'false');
    assert.ok(Object.values(app.tracks).every(track => track.paused));
});

test('a playback failure stops all tracks and reports the error', async () => {
    const app = createSimulator();
    app.tracks.cafeMusic.play = () => Promise.reject(new Error('blocked'));
    await app.startCafeAmbience();
    assert.equal(app.getAudioState().cafeEnabled, false);
    assert.equal(app.button.attributes['aria-pressed'], 'false');
    assert.ok(Object.values(app.tracks).every(track => track.paused));
    assert.match(app.lastToast, /Unable to play/);
});

test('turning off while playback is pending ignores a stale rejection', async () => {
    const app = createSimulator();
    app.stopCafeAmbience();
    let reject;
    app.tracks.cafeMusic.play = () => new Promise((resolve, fail) => { reject = fail; });
    const pending = app.toggleCafeAmbience();
    await app.toggleCafeAmbience();
    reject(new Error('interrupted'));
    await pending;
    assert.ok(Object.values(app.tracks).every(track => track.paused));
    assert.equal(app.lastToast, undefined);
});

test('blocked autoplay waits for interaction and respects muting', async () => {
    const app = createSimulator();
    app.tracks.cafeMusic.play = () => Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
    await app.startCafeAmbience();
    assert.equal(app.getAudioState().cafeEnabled, true);
    assert.equal(app.button.attributes['aria-pressed'], 'true');
    assert.match(app.button.attributes['aria-label'], /waiting for interaction/);
    assert.ok(Object.values(app.tracks).every(track => track.paused));
    app.tracks.cafeMusic.play = function () { this.paused = false; return Promise.resolve(); };
    app.resumeCafeOnInteraction({ type: 'keydown', key: 'Tab', target: { closest() { return null; } } });
    assert.ok(Object.values(app.tracks).every(track => track.paused));
    app.resumeCafeOnInteraction({ target: { closest() { return null; } } });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(Object.values(app.tracks).every(track => !track.paused));
    await app.toggleCafeAmbience();
    app.resumeCafeOnInteraction({ target: { closest() { return null; } } });
    assert.ok(Object.values(app.tracks).every(track => track.paused));
});

test('the café button starts blocked autoplay and then mutes normally', async () => {
    const app = createSimulator();
    app.tracks.cafeMusic.play = () => Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
    await app.startCafeAmbience();
    await app.toggleCafeAmbience();
    assert.equal(app.getAudioState().cafeEnabled, true);
    assert.match(app.button.attributes['aria-label'], /waiting for interaction/);
    app.tracks.cafeMusic.play = function () { this.paused = false; return Promise.resolve(); };
    await app.toggleCafeAmbience();
    assert.equal(app.getAudioState().cafeEnabled, true);
    assert.ok(Object.values(app.tracks).every(track => !track.paused));
    await app.toggleCafeAmbience();
    app.resumeCafeOnInteraction({ target: { closest() { return null; } } });
    assert.equal(app.getAudioState().cafeEnabled, false);
    assert.equal(app.button.attributes['aria-pressed'], 'false');
    assert.ok(Object.values(app.tracks).every(track => track.paused));
});

test('a media error after playback starts switches ambience off', async () => {
    const app = createSimulator();
    await app.startCafeAmbience();
    app.cafeAudioError();
    assert.equal(app.getAudioState().cafeEnabled, false);
    assert.ok(Object.values(app.tracks).every(track => track.paused));
    assert.match(app.lastToast, /Unable to play/);
});

test('café mix is quieter while the pump is sounding and returns when muted', async () => {
    const app = createSimulator();
    await app.startCafeAmbience();
    const normal = Object.values(app.tracks).map(track => track.volume);
    vm.runInContext(`
        state.audioContext = {
            destination: {},
            createOscillator() { return { frequency: {}, connect() {}, start() {}, stop() {}, disconnect() {} }; },
            createBiquadFilter() { return { frequency: {}, connect() {}, disconnect() {} }; },
            createGain() { return { gain: {}, connect() {}, disconnect() {} }; }
        };
        state.isBrewing = true;
        startPumpAudio();
    `, app);
    Object.values(app.tracks).forEach((track, i) => assert.equal(track.volume, normal[i] * 0.5));
    await app.toggleAudio();
    Object.values(app.tracks).forEach((track, i) => assert.equal(track.volume, normal[i]));
});
