// Decides when a start.gg event is really over.
//
// Phase 3 used to mark every tournament 'synced' the first time it was pulled,
// and never look at it again. Tournaments are often matched weeks before they
// are played, so those kept an entrant list and no results for good: 106
// tournaments by December 2026, all of them complete on start.gg.
const DAY_MS = 24 * 60 * 60 * 1000;

// Organizers sometimes never close an event on start.gg. After this long,
// accept what is there instead of re-fetching it on every run forever.
const GRACE_DAYS = 14;

/** Is this event's data final? Otherwise it must be synced again later. */
function isEventFinal({ state, endDate, now = new Date() }) {
  if (state === 'COMPLETED') return true;
  if (!endDate) return false;
  return now.getTime() - new Date(endDate).getTime() > GRACE_DAYS * DAY_MS;
}

/**
 * Mongo filter for 'synced' tournaments last pulled before they were over (or
 * within a day of it). Each drops out by itself once it is pulled again later.
 */
function syncedTooEarlyFilter() {
  return {
    SyncStatus: 'synced',
    StartggEventId: { $ne: null },
    LastSyncedAt: { $ne: null },
    $expr: { $lte: ['$LastSyncedAt', { $add: [{ $ifNull: ['$EndDate', '$EventDate'] }, DAY_MS] }] },
  };
}

module.exports = { isEventFinal, syncedTooEarlyFilter, GRACE_DAYS };
