import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { canAccessAudit, canEditAudit } from '../auditAccess.js';

// Run the registered save handler with an in-memory query recorder.
const server = readFileSync(new URL('../mssqlserver.js', import.meta.url), 'utf8');
const groups = server.slice(server.indexOf('const stageColumnGroups'), server.indexOf('// Conduct Audit saves'));
const route = server.slice(server.indexOf('// Save/update audit'), server.indexOf('// Negative stages:'));
const original = { scheduleId: 37, stage: 4, locked: 1, divisionId: [], programIds: [6], additionalAuditorIds: [] };
const viewer = { auditorid: 19, programids: [6] };

async function save(body, source = original, userInfo = viewer) {
    const queries = [];
    const client = {
        async query(sql, params = []) {
            queries.push({ sql, params });
            return { rows: [{ scheduleid: 99 }] };
        },
        release() {}
    };
    let handler;
    const services = {
        app: { post: (_url, fn) => { handler = fn; } },
        pool: { connect: async () => client },
        getCurrentUserInfo: async () => userInfo,
        getAuditForAccessCheck: async (_client, id) => id === source.scheduleId ? source : null,
        canAccessAudit, canEditAudit,
        hasCuiAccess: ({ audit, userInfo: user }) => !audit.cui || Boolean(user.cuiapproved),
        needsInternalLeadAuditor: async () => false, validateScheduleCustomer: async () => null,
        normalizeAuditArrayForStorage: JSON.stringify
    };
    new Function(...Object.keys(services), groups + route)(...Object.values(services));
    let status = 200, result;
    await handler({ body }, { status(code) { status = code; return this; }, json(value) { result = value; } });
    return { status, result, queries };
}

test('repeat saves a new stage-1 row from edited scheduling fields only', async () => {
    const { result, queries } = await save({
        scheduleId: null, previousScheduleId: 37, title: 'New schedule',
        expectedStartDate: '2027-06-01', customerId: 8, comment: 'Revised',
        stage: 4, targetStage: 3, scope: 'old plan', startDate: '2026-04-02',
        intervieweeIds: [23], overview: 'old results', cui: 1, locked: 1, cars: ['old CAR']
    });
    assert.equal(result.scheduleId, 99);
    assert.deepEqual(queries.map(({ sql }) => sql.trim().split(/\s+/)[0]), ['BEGIN', 'INSERT', 'COMMIT']);
    const insert = queries[1];
    const columns = insert.sql.match(/INSERT INTO audits_r\s*\(([^)]+)\)/)[1].split(',').map(s => s.trim());
    const row = Object.fromEntries(columns.map((key, i) => [key, insert.params[i]]));
    assert.equal(row.previousScheduleId, 37);
    assert.equal(row.stage, 1);
    assert.equal(row.expectedStartDate, '2027-06-01');
    assert.equal(row.title, 'New schedule');
    assert.equal(row.customerId, 8);
    assert.equal(row.comment, 'Revised');
    for (const key of ['scope', 'startDate', 'intervieweeIds', 'overview', 'cui', 'locked', 'cars']) assert.equal(row[key], undefined);
});

test('repeat requires an accessible source and cannot update the source row', async () => {
    for (const [body, source, user, expected] of [
        [{ previousScheduleId: 37, scheduleId: 37 }, original, viewer, 400],
        [{ previousScheduleId: -5 }, original, viewer, 400],
        [{ previousScheduleId: 85 }, original, viewer, 403],
        [{ previousScheduleId: 37 }, original, { auditorid: 20 }, 403],
        [{ previousScheduleId: 37 }, { ...original, stage: -2 }, viewer, 403],
        [{ previousScheduleId: 37 }, { ...original, stage: -3 }, viewer, 403],
        [{ previousScheduleId: 37 }, { ...original, cui: 1 }, viewer, 403]
    ]) {
        const { status, queries } = await save(body, source, user);
        assert.equal(status, expected);
        assert.deepEqual(queries, []);
    }
});

test('historical sources can be repeated and ordinary new audits have no predecessor', async () => {
    const history = await save({ previousScheduleId: 37 }, { ...original, stage: -1 });
    assert.equal(history.result.scheduleId, 99);
    const fresh = await save({ title: 'Ordinary new audit', stage: 1 });
    assert.equal(fresh.result.scheduleId, 99);
    assert.equal(fresh.queries[1].params.at(-1), null);
});
