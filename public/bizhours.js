/* Office-hours arithmetic for the SLA clocks. Shared by the server (require)
   and the browser (window.BizHours) so both count time the same way.
   Weekends and public holidays count as no time.
   Times are read in the local time zone of the machine running the code. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BizHours = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  // Change office hours here. days: 0 = Sunday … 6 = Saturday.
  var CONFIG = { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 18, label: 'Mon–Fri, 09:00–18:00' };

  // Public holidays as local dates, 'YYYY-MM-DD'. Loaded from the database via setHolidays().
  var holidays = {};
  function setHolidays(dates) {
    holidays = {};
    for (var i = 0; i < dates.length; i++) holidays[dates[i]] = true;
  }
  function dateKey(d) {
    var m = d.getMonth() + 1, day = d.getDate();
    return d.getFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (day < 10 ? '0' : '') + day;
  }

  function startOfDay(ms) { var d = new Date(ms); d.setHours(0, 0, 0, 0); return d; }
  /** [open, close] in ms for the calendar day of `day`, or null on a non-working day. */
  function hoursOn(day) {
    if (CONFIG.days.indexOf(day.getDay()) === -1 || holidays[dateKey(day)]) return null;
    var open = new Date(day); open.setHours(CONFIG.startHour, 0, 0, 0);
    var close = new Date(day); close.setHours(CONFIG.endHour, 0, 0, 0);
    return [open.getTime(), close.getTime()];
  }

  /** Office-hours milliseconds between two instants (0 if b <= a). */
  function between(a, b) {
    if (!(b > a)) return 0;
    var total = 0;
    for (var day = startOfDay(a); day.getTime() < b; day.setDate(day.getDate() + 1)) {
      var h = hoursOn(day);
      if (h) total += Math.max(0, Math.min(b, h[1]) - Math.max(a, h[0]));
    }
    return total;
  }

  /** The instant that is `ms` of office time after `start`. */
  function add(start, ms) {
    var remaining = Math.max(0, ms);
    var day = startOfDay(start);
    for (var i = 0; i < 36600; i++, day.setDate(day.getDate() + 1)) {
      var h = hoursOn(day);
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
});
