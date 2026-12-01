import assert from 'node:assert/strict';
import test from 'node:test';
import { canAccessAudit, canEditAudit, canManageAudit, canViewAuditByProgram, readOrgViewAccess } from '../auditAccess.js';
import { registerNgatReadRoutes } from '../ngatReadRoutes.js';

const audit = {
    stage: 2, divisionId: [3, 4], businessUnitIds: [12, 14], operatingUnitIds: [31],
    programIds: [25], leadAuditorId: 10, additionalAuditorIds: [11]
};
const viewer = { auditorid: 5, active: 1, divisionid: 3, viewAccess: readOrgViewAccess({}) };

for (const [field, id] of [['divisionIds', 4], ['businessUnitIds', 14], ['operatingUnitIds', 31]]) {
    test(`a matching ${field} selection grants read access only`, () => {
        const userInfo = { ...viewer, viewAccess: { ...viewer.viewAccess, [field]: [99, id] } };
        const args = { audit, userInfo };
        assert.equal(canAccessAudit(args), true);
        assert.equal(canAccessAudit({ ...args, report: true }), true);
        assert.equal(canEditAudit(args), false);
        assert.equal(canManageAudit(args), false);
        assert.equal(canViewAuditByProgram(args), false);
        assert.equal(canAccessAudit({ audit, userInfo: { ...userInfo, active: 0 } }), false);
        assert.equal(canAccessAudit({ audit: { ...audit, stage: -3 }, userInfo }), false);
        assert.equal(canAccessAudit({ audit: { ...audit, cui: 1 }, userInfo }), false);
        assert.equal(canAccessAudit({ audit: { ...audit, cui: 1 }, userInfo: { ...userInfo, cuiapproved: 1 } }), true);
    });
}

test('scope IDs match only within their own level, independently of the home division', () => {
    assert.equal(canAccessAudit({ audit, userInfo: viewer }), false);
    const viewAccess = readOrgViewAccess({ viewdivisionids: '[12]', viewbusinessunitids: '[31]', viewoperatingunitids: '[3]' });
    assert.equal(canAccessAudit({ audit, userInfo: { ...viewer, viewAccess } }), false);
    assert.equal(canAccessAudit({ audit, userInfo: { ...viewer, viewAccess, programids: '[25]' } }), true);
    for (const userInfo of [{ ...viewer, admin: 1 }, { ...viewer, auditorid: 10 }, { ...viewer, auditorid: 11 }]) {
        assert.equal(canEditAudit({ audit, userInfo }), true);
    }
});

test('entry and report pickers use persisted grants and reflect revocation', async () => {
    const row = { scheduleid: 1, stage: 2, divisionid: '3,4', businessunitids: '[12,14]', operatingunitids: '31', cui: 0 };
    let userInfo = { ...viewer, viewAccess: readOrgViewAccess({ viewbusinessunitids: '[14]', viewoperatingunitids: '[31]' }) };
    const routes = new Map();
    const pool = {
        query: async (sql) => {
            for (const field of ['divisionid', 'businessunitids', 'operatingunitids', 'cui']) {
                assert.match(sql, new RegExp(`\\b${field}\\b`));
            }
            return { rows: [row, { ...row, scheduleid: 2, cui: 1 }] };
        }
    };
    registerNgatReadRoutes({ app: { get: (path, handler) => routes.set(path, handler) }, pool, getCurrentUserInfo: async () => userInfo });
    let result;
    const res = { json: (data) => { result = data; }, set() {} };
    for (const type of ['summary', 'schedule', 'planning', 'results', 'nonconformities']) {
        await routes.get('/api/entry-audits')({ query: { type } }, res);
        assert.deepEqual(result.map((r) => [r.scheduleId, r.canEdit, r.canManage]), [[1, false, false]]);
    }
    await routes.get('/api/report-audits')({}, res);
    assert.deepEqual(result.map((r) => [r.scheduleId, r.canEdit, r.canManage]), [[1, false, false]]);
    userInfo = viewer;
    await routes.get('/api/report-audits')({}, res);
    assert.deepEqual(result, []);
});
