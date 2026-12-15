// Findings can reference several PrOPs, and several findings can reference
// the same document. Index distinct document IDs for each audit before grouping.
export function buildPrOPLabelsBySchedule(findings, props) {
  const labelsById = new Map(props.map((prop) => [
    Number(prop.propId),
    String(prop.PrOP ?? '').trim() || `PrOP #${prop.propId}`
  ]));
  const labelCounts = new Map();
  for (const label of labelsById.values()) {
    labelCounts.set(label, (labelCounts.get(label) || 0) + 1);
  }

  const idsBySchedule = new Map();
  for (const finding of findings) {
    const scheduleId = Number(finding.scheduleId ?? finding.scheduleid);
    if (!Number.isSafeInteger(scheduleId) || scheduleId <= 0) continue;
    // The lightweight metrics endpoint supplies propIds. The full findings
    // endpoint returns the existing four PrOP association arrays.
    const ids = Array.isArray(finding.propIds)
      ? finding.propIds
      : [finding.qma, finding.sector, finding.division, finding.other]
        .flatMap((value) => Array.isArray(value) ? value : []);
    for (const rawId of ids) {
      const id = Number(rawId);
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      if (!idsBySchedule.has(scheduleId)) idsBySchedule.set(scheduleId, new Set());
      idsBySchedule.get(scheduleId).add(id);
    }
  }
  return new Map([...idsBySchedule].map(([scheduleId, ids]) => [
    scheduleId,
    [...ids].map((id) => {
      const label = labelsById.get(id);
      if (!label) return `PrOP #${id}`;
      // Different documents with the same name remain distinct categories.
      return labelCounts.get(label) > 1 ? `${label} (#${id})` : label;
    })
  ]));
}
