'use strict';
const biz = require('../public/bizhours');

// Default targets per priority, in minutes of office time (a working day is 9 h).
// Admins can change them in the app.
const DEFAULT_POLICY = {
  critical: { response_minutes: 15, resolution_minutes: 4 * 60 },
  high: { response_minutes: 60, resolution_minutes: 9 * 60 }, // 1 working day
  medium: { response_minutes: 4 * 60, resolution_minutes: 18 * 60 }, // 2 working days
  low: { response_minutes: 9 * 60, resolution_minutes: 45 * 60 }, // 1 / 5 working days
};
const DUE_SOON_FRACTION = 0.2; // warn when less than 20% of the target is left

function timer(dueMs, doneMs, targetMinutes, now, paused) {
  const remaining = doneMs === null ? biz.remainingSeconds(now, dueMs) : null;
  let state;
  if (doneMs !== null) state = doneMs <= dueMs ? 'met' : 'breached';
  else if (paused) state = 'paused';
  else if (now > dueMs) state = 'overdue';
  else state = remaining < targetMinutes * 60 * DUE_SOON_FRACTION ? 'due_soon' : 'on_track';
  return { state, target_minutes: targetMinutes, due_at: new Date(dueMs).toISOString(), remaining_seconds: remaining };
}

/**
 * Two clocks per ticket, both counting office hours only (see public/bizhours.js):
 *  - response:   until an engineer first acts on the ticket
 *  - resolution: until the ticket is resolved/closed; office time the ticket
 *                spends in "pending client" is not counted.
 * tickets.paused_seconds holds finished pauses, already in office-time seconds.
 */
function computeSla(ticket, policy, now = Date.now()) {
  const p = policy[ticket.priority];
  if (!p) return null;
  const created = Date.parse(ticket.created_at);
  const pausedMs = (ticket.paused_seconds || 0) * 1000 + (ticket.paused_at ? biz.between(Date.parse(ticket.paused_at), now) : 0);
  return {
    response: timer(biz.add(created, p.response_minutes * 60e3),
      ticket.first_response_at ? Date.parse(ticket.first_response_at) : null, p.response_minutes, now, false),
    resolution: timer(biz.add(created, p.resolution_minutes * 60e3 + pausedMs),
      ticket.closed_at ? Date.parse(ticket.closed_at) : null, p.resolution_minutes, now, Boolean(ticket.paused_at)),
  };
}

const isOverdue = (sla) => Boolean(sla) && (sla.response.state === 'overdue' || sla.resolution.state === 'overdue');

module.exports = { DEFAULT_POLICY, computeSla, isOverdue, biz };
