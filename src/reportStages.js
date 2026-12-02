export const getStageLabel = (audit) => {
  const stage = Number(audit?.stage);
  if (stage === -2) return 'Cancelled';
  if (stage === -1) return 'Historical';
  if (audit?.approvedAt) return 'Approved';
  if (Number(audit?.locked) === 1) return 'Pending Approval';
  if (stage === 1) return 'Planning';
  if (stage === 2) return 'Conduct Audit';
  if (stage === 3 || stage === 4) return 'Nonconformities';
  return 'Unknown';
};
export const stageOptions = ['Planning', 'Conduct Audit', 'Nonconformities', 'Pending Approval', 'Approved', 'Historical', 'Cancelled', 'Unknown']
  .map((label) => ({ value: label, label }));
