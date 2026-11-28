'use strict';
// Malaysia NATIONAL public holidays, preloaded on first run. State holidays are
// not included; an admin adds those (and each new year's list) in the app.
// 2027 follows the Cabinet's published list (announced Aug 2026); dates marked
// "subject to change" there are Hari Raya Puasa, Hari Raya Qurban and Deepavali.
// "(replacement)" days apply the rule that a national holiday falling on a
// Sunday moves to the next working day.
const MALAYSIA_NATIONAL = [
  ['2026-02-17', 'Chinese New Year'],
  ['2026-02-18', 'Chinese New Year (2nd day)'],
  ['2026-03-21', 'Hari Raya Puasa'],
  ['2026-03-22', 'Hari Raya Puasa (2nd day)'],
  ['2026-03-23', 'Hari Raya Puasa (replacement)'],
  ['2026-05-01', 'Workers’ Day'],
  ['2026-05-27', 'Hari Raya Qurban'],
  ['2026-05-31', 'Wesak Day'],
  ['2026-06-01', 'Yang di-Pertuan Agong’s Birthday'],
  ['2026-06-02', 'Wesak Day (replacement)'],
  ['2026-06-17', 'Awal Muharam'],
  ['2026-08-25', 'Prophet Muhammad’s Birthday'],
  ['2026-08-31', 'National Day'],
  ['2026-09-16', 'Malaysia Day'],
  ['2026-11-08', 'Deepavali'],
  ['2026-11-09', 'Deepavali (replacement)'],
  ['2026-12-25', 'Christmas'],

  ['2027-02-06', 'Chinese New Year'],
  ['2027-02-07', 'Chinese New Year (2nd day)'],
  ['2027-02-08', 'Chinese New Year (replacement)'],
  ['2027-03-10', 'Hari Raya Puasa'],
  ['2027-03-11', 'Hari Raya Puasa (2nd day)'],
  ['2027-05-01', 'Workers’ Day'],
  ['2027-05-17', 'Hari Raya Qurban'],
  ['2027-05-20', 'Wesak Day'],
  ['2027-06-06', 'Awal Muharam'],
  ['2027-06-07', 'Yang di-Pertuan Agong’s Birthday'],
  ['2027-06-08', 'Awal Muharam (replacement)'],
  ['2027-08-15', 'Prophet Muhammad’s Birthday'],
  ['2027-08-16', 'Prophet Muhammad’s Birthday (replacement)'],
  ['2027-08-31', 'National Day'],
  ['2027-09-16', 'Malaysia Day'],
  ['2027-10-28', 'Deepavali'],
  ['2027-12-25', 'Christmas'],
];

module.exports = { MALAYSIA_NATIONAL };
