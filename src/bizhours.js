/* Office-hours arithmetic for the SLA clocks. Shared by the server (require)
   and the browser (window.BizHours, see the end of this file) so both count
   time the same way. Weekends and public holidays count as no time.

   Office time is a fixed UTC offset, so results do not depend on the time
   zone of the machine running the code (cloud servers run in UTC). */
function factory() {
  'use strict';
  // Change office hours here. days: 0 = Sunday … 6 = Saturday.
  // utcOffsetMinutes 480 = Malaysia time (UTC+8, no daylight saving).
  var CONFIG = { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 18, utcOffsetMinutes: 480, label: 'Mon–Fri, 09:00–18:00 Malaysia time' };
  var DAY = 86400000, HOUR = 3600000, OFFSET = CONFIG.utcOffsetMinutes * 60000;

  // Public holidays as office-local dates, 'YYYY-MM-DD'. Loaded from the database via setHolidays().
  var holidays = {};
  function setHolidays(dates) {
    holidays = {};
    for (var i = 0; i < dates.length; i++) holidays[dates[i]] = true;
  }

  /** Office-local calendar day number that contains the instant `ms`. */
  function dayOf(ms) { return Math.floor((ms + OFFSET) / DAY); }
  /** [open, close] in ms for office-local day number `n`, or null on a non-working day. */
  function hoursOn(n) {
    var d = new Date(n * DAY); // UTC fields of this Date are the office-local calendar date
    if (CONFIG.days.indexOf(d.getUTCDay()) === -1 || holidays[d.toISOString().slice(0, 10)]) return null;
    var midnight = n * DAY - OFFSET;
    return [midnight + CONFIG.startHour * HOUR, midnight + CONFIG.endHour * HOUR];
  }

  /** Office-hours milliseconds between two instants (0 if b <= a). */
  function between(a, b) {
    if (!(b > a)) return 0;
    var total = 0;
    for (var n = dayOf(a); n * DAY - OFFSET < b; n++) {
      var h = hoursOn(n);
      if (h) total += Math.max(0, Math.min(b, h[1]) - Math.max(a, h[0]));
    }
    return total;
  }

  /** The instant that is `ms` of office time after `start`. */
  function add(start, ms) {
    var remaining = Math.max(0, ms);
    for (var n = dayOf(start), i = 0; i < 36600; i++, n++) {
      var h = hoursOn(n);
      if (!h) continue;
      var from = Math.max(start, h[0]);
      if (from >= h[1]) continue;
      if (remaining <= h[1] - from) return from + remaining;
      remaining -= h[1] - from;
    }
    throw new Error('Office hours have no working time');
  }

  /** Signed office-hours seconds from now until due (negative once overdue). */
  function remainingSeconds(now, due) {
    return Math.round((now <= due ? between(now, due) : -between(due, now)) / 1000);
  }

  return { CONFIG: CONFIG, setHolidays: setHolidays, between: between, add: add, remainingSeconds: remainingSeconds };
}

module.exports = factory();
// The same function, as text, is what the browser runs: the server sends this
// at /bizhours.js. (factory must stay self-contained: no outside variables.)
module.exports.BROWSER_SOURCE = `window.BizHours = (${factory.toString()})();\n`;
