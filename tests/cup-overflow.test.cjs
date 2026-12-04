const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function createStage() {
    const calls = [];
    const ctx = new Proxy({
        createLinearGradient() { return { addColorStop() {} }; },
        fill() { calls.push({ operation: 'fill', style: this.fillStyle }); },
        stroke() { calls.push({ operation: 'stroke', style: this.strokeStyle }); }
    }, {
        get(target, key) { return key in target ? target[key] : () => {}; }
    });
    const canvas = {
        getBoundingClientRect() { return { width: 300, height: 200 }; },
        getContext() { return ctx; }
    };
    const app = {
        document: { getElementById() { return canvas; } },
        window: { addEventListener() {} },
        performance: { now() { return 1000; } }
    };
    vm.createContext(app);
    vm.runInContext(script, app);
    return {
        app,
        draw() {
            calls.length = 0;
            vm.runInContext('drawBrewStage()', app);
            return [...calls];
        }
    };
}

test('overflow appears only above the cup capacity and remains after stopping', () => {
    const stage = createStage();
    const hasPuddle = calls => calls.some(call => call.operation === 'fill' && call.style === 'rgba(106, 49, 18, 0.9)');
    const hasOverflowStream = calls => calls.some(call => call.operation === 'stroke' && call.style === '#a8590f');
    vm.runInContext('Object.assign(state, { yieldGrams: 42, isBrewing: true, flowRateGs: 2 })', stage.app);
    assert.equal(hasPuddle(stage.draw()), false);

    vm.runInContext('state.yieldGrams = 45', stage.app);
    const spilling = stage.draw();
    assert.equal(hasPuddle(spilling), true);
    assert.equal(hasOverflowStream(spilling), true);

    vm.runInContext('state.isBrewing = false; state.flowRateGs = 0', stage.app);
    const stopped = stage.draw();
    assert.equal(hasPuddle(stopped), true);
    assert.equal(hasOverflowStream(stopped), false);

    vm.runInContext('state.targetYield = 56; resetExtractionMasses()', stage.app);
    assert.equal(vm.runInContext('state.cupCapacityGrams', stage.app), 61);
    assert.equal(hasPuddle(stage.draw()), false);
    vm.runInContext('state.yieldGrams = 56.2', stage.app);
    assert.equal(hasPuddle(stage.draw()), false);
    vm.runInContext('state.yieldGrams = 62', stage.app);
    assert.equal(hasPuddle(stage.draw()), true);
});
