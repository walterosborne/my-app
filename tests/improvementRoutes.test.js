import assert from 'node:assert/strict';
import test from 'node:test';
import { registerImprovementRoutes } from '../improvementRoutes.js';

const submission = {
    improvementType: 'Enhancement', reason: 'Show the request history.',
    submissionKey: '5cdfda21-617a-4329-92d0-d3fa12e5d410'
};

function setup({ emailSucceeds = true, myid = '00123', admin = false } = {}) {
    const handlers = {};
    let saved;
    const notices = [];
    const app = Object.fromEntries(['get', 'post', 'patch'].map((method) =>
        [method, (path, fn) => { handlers[method] = fn; }]
    ));
    const pool = { async query(sql, params = []) {
        if (sql.startsWith('INSERT')) {
            assert.match(sql, /N'In Review'/);
            if (saved) return { rows: [] };
            const [requestormyid, requestorname, improvementtype, reason] = params;
            saved = { improvementid: 1, requestormyid, requestorname, improvementtype, reason,
                status: 'In Review', requestedat: '2026-11-30T15:00:00Z', updatedat: '2026-11-30T15:00:00Z' };
        }
        if (sql.startsWith('UPDATE') && saved) {
            assert.deepEqual(params, ['Completed', 1]);
            assert.match(sql, /SYSUTCDATETIME\(\)/);
            saved = { ...saved, status: params[0], updatedat: '2026-12-02T15:00:00Z' };
        }
        return { rows: saved ? [saved] : [] };
    } };
    registerImprovementRoutes({
        app, pool, getCurrentUserInfo: async () => ({ myid, admin, rostername: 'Sample User' }),
        notifyRequest: async (_req, _user, request) => {
            notices.push(request.improvementId);
            return { success: emailSucceeds };
        }
    });
    async function call(method, body = {}) {
        let status = 200;
        let data;
        const res = { status(code) { status = code; return this; }, json(value) { data = value; } };
        await handlers[method]({ body, params: { id: '1' } }, res);
        return { status, data };
    }
    return { call, notices, handlers };
}

test('creation records the authenticated MyID, preserves the saved record on email failure and deduplicates retries', async () => {
    const { call, notices } = setup({ emailSucceeds: false });
    const first = await call('post', { ...submission, requestorMyId: 'wrong', status: 'Completed' });
    assert.equal(first.status, 201);
    assert.equal(first.data.request.requestorMyId, '00123');
    assert.equal(first.data.request.status, 'In Review');
    assert.match(first.data.emailWarning, /saved/);
    assert.equal((await call('post', submission)).status, 200);
    assert.deepEqual(notices, [1]);
    assert.deepEqual((await call('get')).data.requests, [first.data.request]);
    assert.equal((await call('post', { ...submission, reason: 'Different request' })).status, 409);
});

test('only roster admins can change the status of a saved request', async () => {
    const user = setup();
    await user.call('post', submission);
    assert.equal((await user.call('get')).data.canEditStatus, false);
    assert.equal((await user.call('patch', { status: 'Completed', admin: true })).status, 403);
    assert.equal((await user.call('get')).data.requests[0].status, 'In Review');
    const admin = setup({ admin: 1 });
    assert.equal((await admin.call('get')).data.canEditStatus, true);
    assert.equal((await admin.call('patch', { status: 'Completed' })).status, 404);
    const original = (await admin.call('post', submission)).data.request;
    assert.equal((await admin.call('patch', { status: 'Submitted' })).status, 400);
    const updated = (await admin.call('patch', { status: 'Completed' })).data.request;
    assert.equal(updated.status, 'Completed');
    assert.equal(updated.requestedAt, original.requestedAt);
    assert.notEqual(updated.updatedAt, original.updatedAt);
});

test('a roster account and valid submission fields are required', async () => {
    for (const method of ['get', 'post']) assert.equal((await setup({ myid: null }).call(method, submission)).status, 403);
    for (const override of [{ reason: ' ' }, { improvementType: 'Unknown' }, { submissionKey: 'invalid' }]) {
        assert.equal((await setup().call('post', { ...submission, ...override })).status, 400);
    }
});
