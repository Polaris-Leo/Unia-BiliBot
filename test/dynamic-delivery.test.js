import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const source = await readFile(new URL('../src/bot.js', import.meta.url), 'utf8');
const item = id => ({ id_str: id, type: 'DYNAMIC_TYPE_WORD', modules: {
    module_author: { name: 'Tester' }, module_dynamic: {}
} });
const optedIn = id => ({ id, monitorHistory: true });

// Isolate the real polling logic from disk, Chromium, Bilibili and QQ.
async function harness() {
    const h = { items: [], attempts: [], messages: [], failures: new Set(), snapshots: [], renders: 0, now: 1800000000000 };
    const config = { data: { cookie: '' }, save() { h.snapshots.push(JSON.stringify(h.user)); } };
    const send = async (id, message) => {
        h.attempts.push({ id, message });
        if (h.failures.has(id) || (h.failMessage && h.failMessage(message))) throw new Error('offline');
        h.messages.push({ id, message });
    };
    const dependencies = {
        './config.js': { config },
        './bili-api.js': {
            getSpaceDynamics: async () => h.feedError ? null : ({ code: 0, data: { items: h.items } }),
            getDynamicDetail: async id => h.detailError ? null : ({ code: 0, data: { item: item(id) } })
        },
        './napcat.js': { sendGroupMsg: send, sendPrivateMsg: send },
        './logger.js': { logEvent() {} },
        './image-generator.js': { generateDynamicCard: async () => { h.renders++; return Buffer.from('card'); } }
    };
    class Clock extends Date { static now() { return h.now; } }
    const context = vm.createContext({ console: { log() {}, warn() {}, error() {} }, Date: Clock, Buffer });
    const module = new vm.SourceTextModule(source + '\nexport { checkDynamics };', { context });
    await module.link(async specifier => {
        const exports = dependencies[specifier];
        return new vm.SyntheticModule(Object.keys(exports), function () {
            for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
        }, { context });
    });
    await module.evaluate();
    h.user = { mid: '1', monitorDynamic: true, lastDynamicId: '100', targetGroups: ['a', 'b'].map(optedIn) };
    h.poll = () => module.namespace.checkDynamics(h.user);
    h.restart = () => { h.user = JSON.parse(h.snapshots.at(-1)); };
    h.retryNow = () => {
        for (const state of Object.values(h.user.dynamicDeliveryState || {})) state.nextRetryAt = 0;
    };
    return h;
}

test('retry skips targets already confirmed, including after restart', async () => {
    const h = await harness();
    h.items = [item('101')];
    h.failures.add('b');
    await h.poll();
    h.restart();
    h.failures.clear();
    h.retryNow();
    await h.poll();
    assert.deepEqual(h.messages.map(m => m.id), ['a', 'b']);
    assert.match(h.messages[1].message, /<补发>/);
    assert.equal(h.user.lastDynamicId, '101');
});

test('history opt-out survives failed delivery and restart', async () => {
    const h = await harness();
    h.user.lastDynamicId = '';
    h.user.targetGroups = [{ id: 'a', monitorHistory: true }, { id: 'b', monitorHistory: false }];
    h.items = [item('101'), item('100')];
    h.failures.add('a');
    await h.poll();
    h.restart();
    h.retryNow();
    h.failures.clear();
    await h.poll();
    assert.deepEqual(h.messages.map(m => m.id), ['a']);
});

test('fresh dynamics only retry groups with the checkbox enabled', async () => {
    const h = await harness();
    h.user.notifyMissed = true; // A legacy user-level flag is not a checked target setting.
    h.user.targetGroups = [optedIn('a'), { id: 'b', monitorHistory: false }, { id: 'c' }, 'd'];
    h.items = [item('101')];
    for (const id of ['a', 'b', 'c', 'd']) h.failures.add(id);
    await h.poll();
    assert.deepEqual(h.attempts.map(m => m.id), ['a', 'b', 'c', 'd']);
    assert.ok(h.attempts.every(m => !m.message.includes('<补发>')));
    h.restart();
    h.retryNow();
    h.failures.clear();
    await h.poll();
    assert.deepEqual(h.attempts.map(m => m.id), ['a', 'b', 'c', 'd', 'a']);
    assert.match(h.messages[0].message, /<补发>/);
});

test('a group that disables the checkbox while a retry is pending is skipped', async () => {
    const h = await harness();
    h.items = [item('101')];
    h.failures.add('b');
    await h.poll();
    h.user.targetGroups[1].monitorHistory = false;
    h.retryNow();
    h.failures.clear();
    await h.poll();
    assert.deepEqual(h.attempts.map(m => m.id), ['a', 'b']);
    assert.equal(h.renders, 1);
    assert.equal(Object.keys(h.user.dynamicDeliveryState).length, 0);
});

test('a failed first send with redelivery disabled leaves no pending retry', async () => {
    const h = await harness();
    h.user.targetGroups = ['a'];
    h.items = [item('101')];
    h.failures.add('a');
    await h.poll();
    assert.deepEqual(h.attempts.map(m => m.id), ['a']);
    assert.equal(h.user.lastDynamicId, '101');
    assert.equal(Object.keys(h.user.dynamicDeliveryState).length, 0);
});

test('pending delivery survives falling out of the feed and an empty response', async () => {
    const h = await harness();
    h.items = [item('101')];
    h.failures.add('b');
    await h.poll();
    h.restart();
    h.items = [];
    h.retryNow();
    h.failures.clear();
    await h.poll();
    assert.deepEqual(h.messages.map(m => m.id), ['a', 'b']);
    assert.equal(Object.keys(h.user.dynamicDeliveryState).length, 0);
});

test('a deferred old retry does not block fresh dynamics', async () => {
    const h = await harness();
    h.items = [item('101')];
    h.failures.add('b');
    await h.poll();
    h.items = [item('102'), item('101')];
    h.failures.clear();
    await h.poll();
    assert.deepEqual(h.messages.map(m => m.id), ['a', 'a', 'b']);
    assert.match(h.messages[1].message, /\/102/);
    h.retryNow();
    await h.poll();
    assert.deepEqual(h.messages.map(m => m.id), ['a', 'a', 'b', 'b']);
    assert.equal(h.user.lastDynamicId, '102');
});

test('legacy pending records recover from detail after leaving the feed', async () => {
    const h = await harness();
    h.items = [item('102'), item('101')];
    h.user.targetGroups = [optedIn('a')];
    h.user.dynamicDeliveryState = { '101': { deliveredTargets: [], retryCount: 1, nextRetryAt: 0 } };
    // A legacy pending record must be recoverable even if its item leaves the feed.
    h.items = [item('102')];
    await h.poll();
    assert.deepEqual(h.messages.map(m => /\/(\d+)/.exec(m.message)[1]), ['101', '102']);
});

test('a failed old delivery does not block fresh dynamics in the same poll', async () => {
    const h = await harness();
    h.items = [item('102'), item('101')];
    h.user.targetGroups = [optedIn('a')];
    h.failMessage = message => message.includes('/101');
    await h.poll();
    assert.equal(h.messages.length, 1);
    assert.match(h.messages[0].message, /\/102/);
    assert.ok(h.user.dynamicDeliveryState['101']);
    assert.equal(h.user.lastDynamicId, '102');
});

test('persisted pending delivery runs even when feed fetching fails', async () => {
    const h = await harness();
    h.items = [item('101')];
    h.failures.add('b');
    await h.poll();
    h.restart();
    h.feedError = true;
    h.retryNow();
    h.failures.clear();
    await h.poll();
    assert.deepEqual(h.messages.map(m => m.id), ['a', 'b']);
});

test('history disabled everywhere does not render a card', async () => {
    const h = await harness();
    h.user.lastDynamicId = '';
    h.user.targetGroups = ['a', 'b'];
    h.items = [item('101')];
    await h.poll();
    assert.equal(h.renders, 0);
    assert.equal(h.user.lastDynamicId, '101');
});

test('group and private targets with the same ID are confirmed independently', async () => {
    const h = await harness();
    h.user.targetGroups = ['a'];
    h.user.targetPrivate = ['a'];
    h.items = [item('101')];
    await h.poll();
    assert.deepEqual(h.messages.map(m => m.id), ['a', 'a']);
    assert.equal(h.renders, 1);
    assert.equal(Object.keys(h.user.dynamicDeliveryState).length, 0);
});

test('retry backoff increases and stays capped at ten minutes', async () => {
    const h = await harness();
    h.items = [item('101')];
    h.failures.add('b');
    for (const delay of [30000, 60000, 120000, 240000, 480000, 600000, 600000]) {
        await h.poll();
        assert.equal(h.user.dynamicDeliveryState['101'].nextRetryAt, h.now + delay);
        const renders = h.renders;
        await h.poll();
        assert.equal(h.renders, renders);
        h.now += delay;
    }
    assert.deepEqual(h.messages.map(m => m.id), ['a']);
});

test('unavailable legacy detail is retained without blocking newer delivery', async () => {
    const h = await harness();
    h.user.dynamicDeliveryState = { '101': { deliveredTargets: ['group:a'], retryCount: 1, nextRetryAt: 0 } };
    h.items = [item('102')];
    h.detailError = true;
    await h.poll();
    assert.deepEqual(h.messages.map(m => m.id), ['a', 'b']);
    assert.ok(h.user.dynamicDeliveryState['101'].nextRetryAt > h.now);
    h.restart();
    h.detailError = false;
    h.retryNow();
    await h.poll();
    assert.deepEqual(h.messages.map(m => m.id), ['a', 'b', 'b']);
    assert.equal(h.user.lastDynamicId, '102');
});

test('a removed failed target completes without another card render', async () => {
    const h = await harness();
    h.items = [item('101')];
    h.failures.add('b');
    await h.poll();
    h.user.targetGroups = ['a'];
    h.retryNow();
    await h.poll();
    assert.equal(h.renders, 1);
    assert.equal(h.user.lastDynamicId, '101');
    assert.equal(Object.keys(h.user.dynamicDeliveryState).length, 0);
});

test('pending older items remain saved when a newer item advances the cursor', async () => {
    const h = await harness();
    h.items = [item('102'), item('101')];
    h.failMessage = message => message.includes('/101');
    await h.poll();
    h.restart();
    h.failMessage = null;
    h.items = [];
    h.retryNow();
    await h.poll();
    assert.deepEqual(h.messages.map(m => /\/(\d+)/.exec(m.message)[1]), ['102', '102', '101', '101']);
    assert.equal(h.user.lastDynamicId, '102');
});
