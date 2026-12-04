const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(script, 'The simulator inline script must exist');

function createSimulator({ mockAudio = true, mockStop = true } = {}) {
    const elements = new Map();
    const context = {
        clock: 0,
        shotControls: [{ disabled: false }, { disabled: false }, { disabled: false }],
        document: {
            querySelectorAll(selector) {
                assert.equal(selector, '[data-shot-setting]');
                return context.shotControls;
            },
            getElementById(id) {
                if (!elements.has(id)) {
                    elements.set(id, {
                        checked: id === 'autoStopCheck',
                        classList: { add() {}, remove() {}, toggle() {} },
                        setAttribute() {},
                        querySelector() { return { className: '' }; },
                        textContent: '',
                        innerHTML: '',
                        className: ''
                    });
                }
                return elements.get(id);
            }
        },
        window: { addEventListener() {} },
        performance: { now() { return context.clock; } },
        setInterval() { return 1; },
        clearInterval() {},
        setTimeout() { return 1; },
        clearTimeout() {}
    };
    vm.createContext(context);
    vm.runInContext(`${script[1]}
        showToast = message => { globalThis.lastToast = message; };
        ${mockAudio ? 'updatePumpAudio = () => {};' : ''}
        ${mockAudio ? 'enablePumpAudio = () => {};' : ''}
        drawGrindParticles = () => {};
        drawPuckCrossSection = () => {};
        drawBrewStage = () => {};
        drawTelemetryGraph = () => {};
        ${mockStop ? 'stopBrew = () => { state.isBrewing = false; };' : 'evaluateShot = () => {};'}
        globalThis.runShot = (options = {}, stepMs = 50, random = 0.5) => {
            Math.random = typeof random === 'function' ? random : () => random;
            Object.assign(state, options);
            startBrew();
            const samples = [];
            while (state.isBrewing && state.elapsedSec < 65) {
                clock += stepMs;
                brewStep();
                samples.push({
                    time: state.elapsedSec,
                    flow: state.flowRateGs,
                    input: state.waterInputGrams,
                    held: state.puckWaterGrams,
                    output: state.waterOutputGrams,
                    yield: state.yieldGrams,
                    solids: state.extractedSolidsG,
                    remaining: state.fastSolidsRemainingG + state.slowSolidsRemainingG,
                    phase: document.getElementById('shotPhaseBadge').textContent,
                    blonding: getBlondingFactor()
                });
            }
            return { samples, capacity: state.puckWaterCapacityGrams,
                availableSolids: state.doseGrams * beanProperties[state.bean].extractableFraction,
                channels: state.channelingEvents, markers: state.channelMarkers,
                risk: calculateChannelingRisk() };
        };
    `, context);
    return context;
}

function randomGenerator(seed) {
    return () => {
        seed = (1664525 * seed + 1013904223) >>> 0;
        return seed / 4294967296;
    };
}

test('default shot flow builds gradually after breakthrough', () => {
    const { samples } = createSimulator().runShot();
    const first = samples.findIndex(sample => sample.flow > 0.02);
    const flowing = samples.findIndex(sample => sample.flow > 1);
    assert.ok(first > 0 && flowing > first);
    assert.ok(samples[flowing].time - samples[first].time >= 2,
        'flow should take multiple seconds to build from first drops');
    let maxRise = 0;
    for (let i = first; i <= flowing; i++) {
        maxRise = Math.max(maxRise, samples[i].flow - samples[i - 1].flow);
    }
    assert.ok(maxRise < 0.1, `flow jumped by ${maxRise.toFixed(3)} g/s in one tick`);
    const last = samples.at(-1);
    assert.ok(last.time >= 25 && last.time <= 40);
    assert.ok(last.yield >= 36);
    assert.ok(last.solids / 18.5 >= 0.18 && last.solids / 18.5 <= 0.22);
});

test('gradual breakthrough conserves water and bounded solids across profiles', () => {
    for (const options of [
        {},
        { profile: 'blooming' },
        { profile: 'turbo', grindMicrons: 310 },
        { preinfusionSec: 0, grindMicrons: 150 },
        { bean: 'dark', doseGrams: 14, tempC: 98, peakBar: 11, grindMicrons: 210, targetYield: 60 }
    ]) {
        const { samples, capacity, availableSolids } = createSimulator().runShot(options);
        for (const sample of samples) {
            assert.ok(Math.abs(sample.input - sample.held - sample.output) < 1e-8);
            assert.ok(Math.abs(sample.yield - sample.output - sample.solids) < 1e-8);
            assert.ok(Math.abs(availableSolids - sample.solids - sample.remaining) < 1e-8);
            assert.ok(sample.held >= 0 && sample.held <= capacity + 1e-8);
            assert.ok(sample.solids >= 0 && sample.solids <= availableSolids + 1e-8);
        }
    }
});

test('breakthrough remains smooth with different tick durations and channeling', () => {
    for (const stepMs of [20, 50, 100]) {
        const { samples } = createSimulator().runShot({}, stepMs);
        const first = samples.findIndex(sample => sample.flow > 0.02);
        assert.ok(first > 0 && samples[first].flow < 0.1);
    }
    const { samples, channels } = createSimulator().runShot({}, 50, 0);
    assert.ok(channels > 0, 'channeling must remain possible');
    const last = samples.at(-1);
    assert.ok(Math.abs(last.input - last.held - last.output) < 1e-8);
});

test('blonding follows declining stream concentration, not the stop target', () => {
    const shortShot = createSimulator().runShot({ targetYield: 36 });
    const longShot = createSimulator().runShot({ targetYield: 60 });
    const early = shortShot.samples.find(sample => sample.flow > 0.5);
    const blond = shortShot.samples.find(sample => sample.phase === 'BLONDING');
    const longBlond = longShot.samples.find(sample => sample.phase === 'BLONDING');
    assert.ok(early && early.blonding === 0);
    assert.ok(blond && blond.blonding >= 0.5 && blond.yield < 36);
    assert.ok(longBlond && Math.abs(longBlond.yield - blond.yield) < 0.01);
});

test('preinfusion and puck preparation affect channeling risk and events', () => {
    const unprepared = { wdt: false, rdt: false, screen: false };
    const prepared = { wdt: true, rdt: true, screen: true };
    const noPreinfusion = createSimulator().runShot({ prep: unprepared, tampKg: 5, preinfusionSec: 0 });
    const withPreinfusion = createSimulator().runShot({ prep: unprepared, tampKg: 5, preinfusionSec: 8 });
    const weakerPreinfusion = createSimulator().runShot({ prep: unprepared, tampKg: 5, preinfusionSec: 8, preinfusionBar: 1.5 });
    const wellPrepared = createSimulator().runShot({ prep: prepared, tampKg: 15, preinfusionSec: 8 });
    assert.ok(noPreinfusion.risk > withPreinfusion.risk);
    assert.ok(weakerPreinfusion.risk > withPreinfusion.risk);
    assert.ok(withPreinfusion.risk > wellPrepared.risk);

    let badChannels = 0;
    let goodChannels = 0;
    let badMultiple = 0;
    let earlyChannels = 0;
    for (let seed = 1; seed <= 120; seed++) {
        const bad = createSimulator().runShot({ prep: unprepared, tampKg: 5, preinfusionSec: 0 }, 50, randomGenerator(seed * 7919));
        const good = createSimulator().runShot({ prep: prepared, tampKg: 15, preinfusionSec: 8 }, 50, randomGenerator(seed * 7919));
        if (bad.channels > 0) badChannels++;
        if (bad.channels > 1) badMultiple++;
        if (bad.markers.some(marker => marker.t < 15)) earlyChannels++;
        if (good.channels > 0) goodChannels++;
    }
    assert.ok(badChannels > goodChannels * 2, `poor prep: ${badChannels}, good prep: ${goodChannels}`);
    assert.ok(badMultiple > 0, 'multiple channel events remain possible');
    assert.ok(earlyChannels > 0, 'channeling is possible during early extraction');
});

test('very light tamp remains high risk despite WDT and long preinfusion', () => {
    const recipe = { preinfusionSec: 15, preinfusionBar: 3, prep: { wdt: true, rdt: false, screen: false } };
    const light = createSimulator().runShot({ ...recipe, tampKg: 5 });
    const firm = createSimulator().runShot({ ...recipe, tampKg: 15 });
    const withoutPreinfusion = createSimulator().runShot({ ...recipe, tampKg: 5, preinfusionSec: 0 });
    assert.ok(light.risk - firm.risk > 0.35);
    assert.ok(light.risk < withoutPreinfusion.risk);

    let channeled = 0;
    for (let seed = 1; seed <= 120; seed++) {
        const shot = createSimulator().runShot({ ...recipe, tampKg: 5 }, 50, randomGenerator(seed * 7919));
        if (shot.channels > 0) channeled++;
    }
    assert.ok(channeled > 60 && channeled < 120, `channeled shots: ${channeled}/120`);
});

test('shot settings lock while brewing and unlock after manual, automatic, timeout, and reset stops', () => {
    const simulator = createSimulator({ mockStop: false });
    vm.runInContext('startBrew()', simulator);
    assert.ok(simulator.shotControls.every(control => control.disabled));
    vm.runInContext('setTargetRatio("lungo"); cyclePreinfusionBar(); updatePrep(); updateMachine()', simulator);
    assert.equal(vm.runInContext('state.targetYield', simulator), 37);
    assert.equal(vm.runInContext('state.preinfusionBar', simulator), 2.5);
    assert.equal(vm.runInContext('state.grindMicrons', simulator), 260);
    assert.equal(vm.runInContext('state.tempC', simulator), 93);

    vm.runInContext("stopBrew('Manual Stop')", simulator);
    assert.ok(simulator.shotControls.every(control => !control.disabled));

    simulator.runShot();
    assert.ok(simulator.shotControls.every(control => !control.disabled));

    vm.runInContext("document.getElementById('autoStopCheck').checked = false", simulator);
    simulator.runShot();
    assert.ok(simulator.shotControls.every(control => !control.disabled));

    vm.runInContext('startBrew(); resetAllDefaults()', simulator);
    assert.ok(simulator.shotControls.every(control => !control.disabled));
});

test('manual pressure controls the whole shot while other settings remain locked', () => {
    const simulator = createSimulator({ mockStop: false });
    vm.runInContext(`
        document.getElementById('tempSlider').value = 93;
        document.getElementById('pressureSlider').value = 9;
        document.getElementById('preinfusionSlider').value = 15;
        document.getElementById('profileSelect').value = 'manual';
        document.getElementById('restSlider').value = 12;
        document.getElementById('grindSlider').value = 260;
        document.getElementById('tampSlider').value = 15;
        updateMachine();
    `, simulator);
    assert.equal(vm.runInContext("document.getElementById('manualPressureSlider').disabled", simulator), false);
    assert.equal(vm.runInContext("document.getElementById('preinfusionSlider').disabled", simulator), true);

    vm.runInContext(`
        Math.random = () => 0.5;
        startBrew();
        for (let i = 0; i < 20; i++) { clock += 50; brewStep(); }
    `, simulator);
    assert.ok(simulator.shotControls.every(control => control.disabled));
    assert.equal(vm.runInContext('state.currentBar', simulator), 0);
    const initialRisk = vm.runInContext('calculateChannelingRisk()', simulator);
    vm.runInContext(`
        document.getElementById('manualPressureSlider').value = 2.5;
        updateManualPressure();
        for (let i = 0; i < 200; i++) { clock += 50; brewStep(); }
    `, simulator);
    assert.ok(Math.abs(vm.runInContext('state.currentBar', simulator) - 2.5) < 0.01);
    assert.ok(vm.runInContext('calculateChannelingRisk()', simulator) < initialRisk);

    vm.runInContext(`
        document.getElementById('manualPressureSlider').value = 12;
        updateManualPressure();
        for (let i = 0; i < 30; i++) { clock += 50; brewStep(); }
    `, simulator);
    assert.equal(vm.runInContext('state.manualPressureBar', simulator), 9);
    assert.ok(vm.runInContext('state.currentBar', simulator) > 8.9);
    const wetting = vm.runInContext('state.manualPreinfusionExposureSec', simulator);
    vm.runInContext(`
        document.getElementById('manualPressureSlider').value = 3;
        updateManualPressure();
        for (let i = 0; i < 50; i++) { clock += 50; brewStep(); }
    `, simulator);
    assert.ok(Math.abs(vm.runInContext('state.currentBar', simulator) - 3) < 0.01);
    assert.equal(vm.runInContext('state.manualPreinfusionExposureSec', simulator), wetting);
    assert.equal(vm.runInContext("document.getElementById('manualPressureSlider').disabled", simulator), false);
    vm.runInContext("stopBrew('Manual Stop')", simulator);
    assert.ok(simulator.shotControls.every(control => !control.disabled));
    assert.equal(vm.runInContext("document.getElementById('preinfusionSlider').disabled", simulator), true);
});

test('automated profiles ignore the manual control', () => {
    const simulator = createSimulator();
    vm.runInContext(`
        state.profile = 'flat';
        state.manualPressureBar = 0;
        document.getElementById('manualPressureSlider').value = 5;
        updateManualPressure();
    `, simulator);
    assert.equal(vm.runInContext('state.manualPressureBar', simulator), 0);
    assert.equal(vm.runInContext('getTargetPressure(15)', simulator), 9);
});

test('mouse wheel adjusts manual pressure in bounded steps only while the lever is active', () => {
    const simulator = createSimulator();
    const slider = simulator.document.getElementById('manualPressureSlider');
    slider.value = 0;
    slider.max = 9;
    slider.disabled = false;
    slider.stepUp = function () { this.value = Math.min(this.max, Number(this.value) + 0.5); };
    slider.stepDown = function () { this.value = Math.max(0, Number(this.value) - 0.5); };
    vm.runInContext("state.profile = 'manual'; state.peakBar = 9", simulator);

    function wheel(deltaY, ctrlKey = false) {
        const event = { deltaY, ctrlKey, prevented: false, preventDefault() { this.prevented = true; } };
        simulator.event = event;
        vm.runInContext('adjustManualPressureWithWheel(event)', simulator);
        return event.prevented;
    }

    assert.equal(wheel(-100), true);
    assert.equal(vm.runInContext('state.manualPressureBar', simulator), 0.5);
    assert.equal(wheel(100), true);
    assert.equal(vm.runInContext('state.manualPressureBar', simulator), 0);
    assert.equal(wheel(100), true);
    assert.equal(vm.runInContext('state.manualPressureBar', simulator), 0);
    slider.value = 9;
    assert.equal(wheel(-100), true);
    assert.equal(vm.runInContext('state.manualPressureBar', simulator), 9);
    assert.equal(wheel(-100, true), false);
    slider.disabled = true;
    assert.equal(wheel(100), false);
    vm.runInContext("state.profile = 'flat'", simulator);
    slider.disabled = false;
    assert.equal(wheel(100), false);
});

test('pump sound uses a connected Web Audio oscillator and stops when muted', async () => {
    const simulator = createSimulator({ mockAudio: false });
    const nodes = [];
    class Node {
        constructor() {
            this.frequency = { value: 0, setTargetAtTime(value) { this.value = value; } };
            this.gain = { value: 0, setTargetAtTime(value) { this.value = value; } };
            nodes.push(this);
        }
        connect(node) { this.connectedTo = node; }
        disconnect() { this.disconnected = true; }
        start() { this.started = true; }
        stop() { this.stopped = true; }
    }
    simulator.window.AudioContext = class {
        constructor() { this.state = 'suspended'; this.currentTime = 0; this.destination = {}; }
        async resume() { this.state = 'running'; }
        createOscillator() { return new Node(); }
        createBiquadFilter() { return new Node(); }
        createGain() { return new Node(); }
    };

    vm.runInContext('startBrew()', simulator);
    await vm.runInContext('Promise.resolve()', simulator);
    vm.runInContext('updatePumpAudio(9, 1)', simulator);
    const [oscillator, filter, gain] = nodes;
    assert.ok(oscillator.started);
    assert.equal(oscillator.connectedTo, filter);
    assert.equal(filter.connectedTo, gain);
    assert.ok(gain.gain.value > 0);
    await vm.runInContext('toggleAudio()', simulator);
    assert.ok(oscillator.stopped && oscillator.disconnected && filter.disconnected && gain.disconnected);
});

test('unsupported browser audio reports an error instead of appearing enabled', async () => {
    const simulator = createSimulator({ mockAudio: false });
    simulator.console = { error() {} };
    await vm.runInContext('toggleAudio()', simulator);
    await vm.runInContext('toggleAudio()', simulator);
    assert.equal(vm.runInContext('state.soundEnabled', simulator), false);
    assert.match(simulator.lastToast, /Unable to enable audio/);
});

test('shot award tolerates small timing misses but penalises large ones', () => {
    const verdictFor = (postPiSec, ey = 20.3) => {
        const simulator = createSimulator();
        return vm.runInContext(`
            Math.random = () => 0.5;
            Object.assign(state, { doseGrams: 18.5, yieldGrams: 37, extractedSolidsG: ${ey / 100} * 18.5,
                channelingEvents: 0, elapsedSec: ${postPiSec} + state.preinfusionSec });
            evaluateShot('test');
            state.shotHistory[0].shortVerdict;`, simulator);
    };
    assert.equal(verdictFor(31.4), 'God Shot');
    assert.equal(verdictFor(27), 'God Shot');
    assert.notEqual(verdictFor(40), 'God Shot');
    assert.notEqual(verdictFor(27, 18), 'God Shot');
});
