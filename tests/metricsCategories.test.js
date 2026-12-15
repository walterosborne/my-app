import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPrOPLabelsBySchedule } from '../src/metricsPrOP.js';
import { registerNgatReadRoutes } from '../ngatReadRoutes.js';

test('PrOP categories deduplicate documents across findings and preserve separate audits', () => {
  const labels = buildPrOPLabelsBySchedule([
    { scheduleId: 1, propIds: [10, 20, 10] },
    { scheduleId: '1', propIds: ['10', 30, null, 0] },
    { scheduleId: 2, qma: [10], other: [30, 99] },
    { scheduleId: 3, propIds: [] }
  ], [
    { propId: 10, PrOP: 'Corporate policy' },
    { propId: 20, PrOP: 'Procedure' },
    { propId: 30, PrOP: 'Procedure' }
  ]);
  assert.deepEqual(labels.get(1), ['Corporate policy', 'Procedure (#20)', 'Procedure (#30)']);
  assert.deepEqual(labels.get(2), ['Corporate policy', 'Procedure (#30)', 'PrOP #99']);
  assert.equal(labels.has(3), false);
});

test('metrics endpoints include audit type and distinct numeric PrOP associations', async () => {
  const routes = new Map();
  const queries = [];
  const app = { get: (path, handler) => routes.set(path, handler) };
  const pool = { query: async (sql) => {
    queries.push(sql);
    return { rows: sql.includes('audit_findings_r')
      ? [{ scheduleid: 7, qma: '[1,2]', sector: '[2,3]', division: null, other: '4,5,0', findingtype: 2 }]
      : [{ scheduleid: 7, audittypeid: 9, delaycause: 8 }] };
  } };
  registerNgatReadRoutes({ app, pool });
  const request = async (route) => {
    let response;
    await routes.get(route)({}, { json: (value) => { response = value; } });
    return response;
  };
  const [audit] = await request('/api/metrics/audits');
  const [finding] = await request('/api/metrics/findings');
  assert.equal(audit.auditTypeId, 9);
  assert.equal(audit.delayCause, 8);
  assert.deepEqual(finding.propIds, [1,2,3,4,5]);
  assert.match(queries[0], /audittypeid/);
  for (const column of ['qma', 'sector', 'division', 'other']) assert.ok(queries[1].includes('f.' + column));
});
