import assert from 'node:assert/strict';
import test from 'node:test';
import { registerImprovementRoutes } from '../improvementRoutes.js';

const submission = {
    improvementType: 'Enhancement', reason: 'Show the request history.',
    submissionKey: '5cdfda21-617a-4329-92d0-d3fa12e5d410'
};

function setup({ admin = 0, emailSucceeds = true, myid = '00123' } = {}) {
    const handlers = {};
    let saved;
    const notices = [];
    const app = Object.fromEntries(['get', 'post', 'patch'].map((method) =>
        [method, (path, fn) => { handlers[method] = fn; }]
    ));
    const pool = { async query(sql, params = []) {
        if (sql.startsWith('INSERT')) {
            if (saved) return { rows: [] };
            const [requestormyid, requestorname, improvementtype, reason] = params;
            saved = { improvementid: 1, requestormyid, requestorname, improvementtype, reason,
                status: 'Submitted', requestedat: '2026-11-30T15:00:00Z', updatedat: '2026-11-30T15:00:00Z' };
        }
        if (sql.startsWith('UPDATE')) {
            if (saved?.status !== params[2]) return { rows: [] };
            saved = { ...saved, status: params[0], updatedat: '2026-12-01T15:00:00Z' };
        }
        return { rows: saved ? [saved] : [] };
    } };
    registerImprovementRoutes({
        app, pool, getCurrentUserInfo: async () => ({ admin, myid, rostername: 'Sample User' }),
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
    return { call, notices };
}

test('creation records the authenticated MyID, preserves the saved record on email failure and deduplicates retries', async () => {
    const { call, notices } = setup({ emailSucceeds: false });
    const first = await call('post', { ...submission, requestorMyId: 'wrong', status: 'Completed' });
    assert.equal(first.status, 201);
    assert.equal(first.data.request.requestorMyId, '00123');
    assert.equal(first.data.request.status, 'Submitted');
    assert.match(first.data.emailWarning, /saved/);
    assert.equal((await call('post', submission)).status, 200);
    assert.deepEqual(notices, [1]);
    assert.deepEqual((await call('get')).data.requests, [first.data.request]);
    assert.equal((await call('post', { ...submission, reason: 'Different request' })).status, 409);
    assert.equal((await call('patch', { status: 'Completed', previousStatus: 'Submitted' })).status, 403);
});

test('admins can change status while conflicting changes return the current record', async () => {
    const { call } = setup({ admin: 1 });
    const first = (await call('post', submission)).data.request;
    const updated = (await call('patch', { status: 'In Progress', previousStatus: 'Submitted' })).data.request;
    assert.equal(updated.status, 'In Progress');
    assert.equal(updated.requestedAt, first.requestedAt);
    assert.notEqual(updated.updatedAt, first.updatedAt);
    const conflict = await call('patch', { status: 'Declined', previousStatus: 'Submitted' });
    assert.equal(conflict.status, 409);
    assert.deepEqual(conflict.data.request, updated);
    assert.equal((await call('patch', { status: 'Unknown', previousStatus: updated.status })).status, 400);
});

test('a roster account and valid submission fields are required', async () => {
    for (const method of ['get', 'post', 'patch']) assert.equal((await setup({ myid: null }).call(method, submission)).status, 403);
    for (const override of [{ reason: ' ' }, { improvementType: 'Unknown' }, { submissionKey: 'invalid' }]) {
        assert.equal((await setup().call('post', { ...submission, ...override })).status, 400);
    }
});
