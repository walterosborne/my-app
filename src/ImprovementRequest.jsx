import React, { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { toast } from 'react-toastify';
import { errorToast } from './errorToast.js';
import { API_BASE } from './assets/data/apiData';
import { improvementTypes, improvementStatuses } from '../improvementOptions.js';
import './Entry.css';
import './App.css';
import './ImprovementRequest.css';

const formatTime = (value) => new Date(value).toLocaleString(undefined, {
    dateStyle: 'medium', timeStyle: 'short'
});
const requestorLabel = (row) => row.requestorName ? `${row.requestorName} (${row.requestorMyId})` : row.requestorMyId;

export default function ImprovementRequest() {
    const [searchParams] = useSearchParams();
    const linkedId = Number(searchParams.get('request'));
    const linkedRow = useRef(null);
    const submissionKey = useRef(null);
    const [improvementType, setImprovementType] = useState('');
    const [reason, setReason] = useState('');
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [requests, setRequests] = useState([]);
    const [canEditStatus, setCanEditStatus] = useState(false);
    const [savingIds, setSavingIds] = useState([]);
    const [typeFilter, setTypeFilter] = useState('');
    const [requestorFilter, setRequestorFilter] = useState('');
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState('');
    const [reload, setReload] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        async function loadRequests() {
            setLoading(true);
            setLoadError('');
            try {
                const response = await fetch(`${API_BASE}/improvements`, { signal: controller.signal, cache: 'no-store' });
                const data = await response.json();
                if (!response.ok) throw new Error(data.error || 'Unable to load improvements.');
                if (!controller.signal.aborted) {
                    setRequests(data.requests);
                    setCanEditStatus(data.canEditStatus === true);
                }
            } catch (error) {
                if (!controller.signal.aborted) setLoadError(error.message);
            } finally {
                if (!controller.signal.aborted) setLoading(false);
            }
        }
        loadRequests();
        return () => controller.abort();
    }, [reload]);

    useEffect(() => {
        if (!loading && linkedId) linkedRow.current?.scrollIntoView({ block: 'center' });
    }, [linkedId, loading]);

    async function handleSubmit(event) {
        event.preventDefault();
        if (isSubmitting || !improvementType || !reason.trim()) return;
        setIsSubmitting(true);
        try {
            submissionKey.current ??= globalThis.crypto?.randomUUID?.();
            const response = await fetch(`${API_BASE}/submit-improvement`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ improvementType, reason: reason.trim(), submissionKey: submissionKey.current })
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Submission failed.');
            setRequests((previous) => [data.request, ...previous.filter((row) => row.improvementId !== data.request.improvementId)]);
            setImprovementType('');
            setReason('');
            submissionKey.current = null;
            toast.success(`Request #${data.request.improvementId} submitted.`);
            if (data.emailWarning) errorToast(data.emailWarning);
            if (loadError) setReload((value) => value + 1);
        } catch (error) {
            errorToast(error.message || 'Submission failed.');
        } finally {
            setIsSubmitting(false);
        }
    }

    async function updateStatus(id, status) {
        setSavingIds((ids) => [...ids, id]);
        try {
            const response = await fetch(`${API_BASE}/improvements/${id}/status`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ status })
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || 'Unable to update status.');
            setRequests((rows) => rows.map((row) => row.improvementId === id ? data.request : row));
        } catch (error) {
            errorToast(error.message || 'Unable to update status.');
        } finally {
            setSavingIds((ids) => ids.filter((savingId) => savingId !== id));
        }
    }

    const requestors = new Map();
    for (const row of requests) {
        if (!requestors.has(row.requestorMyId)) requestors.set(row.requestorMyId, requestorLabel(row));
    }
    const visibleRequests = requests.filter((row) =>
        (!typeFilter || typeFilter === row.improvementType) && (!requestorFilter || requestorFilter === row.requestorMyId)
    );

    return (
        <div className="entry-page improvements-page">
            <main className="entry-container">
                <h1>View/Submit Improvements</h1>
                <div className="improvements-layout">
                    <form className="improvements-panel improvement-form" onSubmit={handleSubmit}>
                        <h2>Submit a request</h2>
                        <fieldset disabled={isSubmitting}>
                            <legend>Request type</legend>
                            {improvementTypes.map((type) => (
                                <label key={type} className="improvement-type-option">
                                    <input type="radio" name="improvementType" required checked={improvementType === type}
                                        onChange={() => { setImprovementType(type); submissionKey.current = null; }} />
                                    {type}
                                </label>
                            ))}
                        </fieldset>
                        <label htmlFor="improvement-reason">Describe the improvement and why it should be made.</label>
                        <textarea id="improvement-reason" rows={6} required disabled={isSubmitting} value={reason}
                            onChange={(event) => { setReason(event.target.value); submissionKey.current = null; }} />
                        <button className="button improvement-submit" disabled={loading || isSubmitting || !improvementType || !reason.trim()}>
                            {isSubmitting ? 'Submitting…' : 'Submit request'}
                        </button>
                    </form>
                    <section className="improvements-panel" aria-labelledby="requested-improvements">
                        <h2 id="requested-improvements">Requested improvements</h2>
                        <div className="improvement-filters">
                            <label>Request type
                                <select value={typeFilter} onChange={(event) => setTypeFilter(event.target.value)}>
                                    <option value="">All types</option>
                                    {improvementTypes.map((type) => <option key={type}>{type}</option>)}
                                </select>
                            </label>
                            <label>Requestor
                                <select value={requestorFilter} onChange={(event) => setRequestorFilter(event.target.value)}>
                                    <option value="">All requestors</option>
                                    {[...requestors].sort((a, b) => a[1].localeCompare(b[1])).map(([id, name]) => (
                                        <option key={id} value={id}>{name}</option>
                                    ))}
                                </select>
                            </label>
                        </div>
                        {loading ? <p role="status">Loading improvements…</p>
                            : loadError ? <p role="alert">{loadError} <button type="button" onClick={() => setReload((n) => n + 1)}>Retry</button></p>
                            : !visibleRequests.length ? <p>{requests.length ? 'No requests match these filters.' : 'No improvements have been submitted yet.'}</p>
                            : visibleRequests.map((row) => (
                                <article key={row.improvementId} data-status={row.status} className={linkedId === row.improvementId ? 'improvement-row linked' : 'improvement-row'}
                                    ref={linkedId === row.improvementId ? linkedRow : undefined}>
                                    <header>
                                        <h3>#{row.improvementId} · {row.improvementType}</h3>
                                        {canEditStatus ? (
                                            <select aria-label={`Status for request #${row.improvementId}`}
                                                className="improvement-status" value={row.status}
                                                disabled={savingIds.includes(row.improvementId)}
                                                onChange={(event) => updateStatus(row.improvementId, event.target.value)}>
                                                {improvementStatuses.map((status) => <option key={status}>{status}</option>)}
                                            </select>
                                        ) : <span className="improvement-status">{row.status}</span>}
                                    </header>
                                    <p className="improvement-description">{row.reason}</p>
                                    <dl>
                                        <div><dt>Requestor</dt><dd>{requestorLabel(row)}</dd></div>
                                        <div><dt>Requested</dt><dd><time dateTime={row.requestedAt}>{formatTime(row.requestedAt)}</time></dd></div>
                                        <div><dt>Last updated</dt><dd><time dateTime={row.updatedAt}>{formatTime(row.updatedAt)}</time></dd></div>
                                    </dl>
                                </article>
                            ))}
                    </section>
                </div>
            </main>
        </div>
    );
}
