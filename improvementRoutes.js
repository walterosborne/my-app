import { randomUUID } from 'node:crypto';
import { improvementTypes, improvementStatuses } from './improvementOptions.js';

const columns = 'improvementId, requestorMyId, requestorName, improvementType, reason, status, requestedAt, updatedAt';
const output = columns.split(', ').map((column) => `inserted.${column}`).join(', ');
const mapRequest = (row) => ({
    improvementId: row.improvementid,
    requestorMyId: row.requestormyid,
    requestorName: row.requestorname,
    improvementType: row.improvementtype,
    reason: row.reason,
    status: row.status,
    requestedAt: row.requestedat,
    updatedAt: row.updatedat
});

export function registerImprovementRoutes({ app, pool, getCurrentUserInfo, notifyRequest }) {
    app.get('/api/improvements', async (req, res) => {
        try {
            const user = await getCurrentUserInfo(req);
            if (!user?.myid) return res.status(403).json({ error: 'A roster account is required.' });
            const result = await pool.query(`SELECT ${columns} FROM improvement_requests_r ORDER BY requestedAt DESC, improvementId DESC`);
            res.json({ requests: result.rows.map(mapRequest), canUpdateStatus: Number(user.admin) === 1 });
        } catch (error) {
            console.error('Error listing improvement requests:', error);
            res.status(500).json({ error: 'Unable to load improvement requests.' });
        }
    });

    app.post('/api/submit-improvement', async (req, res) => {
        try {
            const user = await getCurrentUserInfo(req);
            if (!user?.myid) return res.status(403).json({ error: 'A roster account is required.' });
            const { improvementType, reason, submissionKey = randomUUID() } = req.body ?? {};
            if (!improvementTypes.includes(improvementType) || typeof reason !== 'string' || !reason.trim()) {
                return res.status(400).json({ error: 'Select a request type and describe the improvement.' });
            }
            if (typeof submissionKey !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(submissionKey)) {
                return res.status(400).json({ error: 'Invalid submission identifier.' });
            }

            // One insert per form submission, including retries after a lost response.
            const result = await pool.query(
                `INSERT INTO improvement_requests_r (requestorMyId, requestorName, improvementType, reason, submissionKey, status, requestedAt, updatedAt)
                 OUTPUT ${output}
                 SELECT $1, $2, $3, $4, $5, N'Submitted', SYSUTCDATETIME(), SYSUTCDATETIME()
                 WHERE NOT EXISTS (
                     SELECT 1 FROM improvement_requests_r WITH (UPDLOCK, HOLDLOCK)
                     WHERE requestorMyId = $1 AND submissionKey = $5
                 )`,
                [user.myid, user.rostername || null, improvementType, reason.trim(), submissionKey]
            );
            if (!result.rows.length) {
                const existing = await pool.query(
                    `SELECT ${columns} FROM improvement_requests_r WHERE requestorMyId = $1 AND submissionKey = $2`,
                    [user.myid, submissionKey]
                );
                const previous = mapRequest(existing.rows[0]);
                if (previous.improvementType !== improvementType || previous.reason !== reason.trim()) {
                    return res.status(409).json({ error: 'This submission identifier already belongs to another request.' });
                }
                return res.json({ success: true, request: previous });
            }

            const request = mapRequest(result.rows[0]);
            let emailWarning = null;
            try {
                const sent = await notifyRequest(req, user, request);
                if (!sent.success) throw new Error('Notification delivery failed.');
            } catch (error) {
                console.error('Improvement notification failed:', error);
                emailWarning = 'Your request was saved, but the notification email failed. Contact Walter directly.';
            }
            res.status(201).json({ success: true, request, emailWarning });
        } catch (error) {
            console.error('Error saving improvement request:', error);
            res.status(500).json({ error: 'Unable to save the improvement request.' });
        }
    });

    app.patch('/api/improvements/:id/status', async (req, res) => {
        try {
            const user = await getCurrentUserInfo(req);
            if (!user?.myid || Number(user.admin) !== 1) return res.status(403).json({ error: 'Admin access is required.' });
            const id = Number(req.params.id);
            const { status, previousStatus } = req.body ?? {};
            if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647
                || !improvementStatuses.includes(status) || !improvementStatuses.includes(previousStatus)) {
                return res.status(400).json({ error: 'Invalid improvement request or status.' });
            }

            const result = await pool.query(
                `UPDATE improvement_requests_r
                 SET updatedAt = CASE WHEN status <> $1 THEN SYSUTCDATETIME() ELSE updatedAt END, status = $1
                 OUTPUT ${output}
                 WHERE improvementId = $2 AND status = $3`,
                [status, id, previousStatus]
            );
            if (result.rows.length) return res.json({ request: mapRequest(result.rows[0]) });
            const current = await pool.query(`SELECT ${columns} FROM improvement_requests_r WHERE improvementId = $1`, [id]);
            if (!current.rows.length) return res.status(404).json({ error: 'Improvement request not found.' });
            res.status(409).json({ error: 'Another admin updated this request. Review its current status.', request: mapRequest(current.rows[0]) });
        } catch (error) {
            console.error('Error updating improvement status:', error);
            res.status(500).json({ error: 'Unable to update the improvement status.' });
        }
    });
}
