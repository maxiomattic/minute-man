// Voting-plan rules shared by the app (web/app.js) and the server (src/v2.js), so both agree on
// which days and times each way of voting allows.
//
// Ways to vote, in the order Minute Man recommends them:
//   1. 'early'  in person at the county voting center before Election Day (plan.how = 'in_person')
//   2. 'paper'  fill in the mailed ballot early and return it early (plan.how = 'dropbox' | 'mail')
//   3. 'eday'   in person at the voting center on Election Day (plan.how = 'in_person', day = Election Day)

// Time of day a plan slot means, local time: [hour, minute, label, short time].
export const SLOTS = {
  morning: [9, 0, 'Morning', '9 AM'],
  lunch: [12, 0, 'Lunch', 'noon'],
  afternoon: [15, 0, 'Afternoon', '3 PM'],
  evening: [18, 30, 'Evening', '6:30 PM'],
};
const PAPER_SLOTS = ['morning', 'lunch', 'evening'];

const noon = (d) => new Date(d + 'T12:00:00Z');
export const addDays = (d, n) => new Date(noon(d).getTime() + n * 86400000).toISOString().slice(0, 10);
const isWeekend = (d) => [0, 6].includes(noon(d).getUTCDay());
const mins = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Which way of voting a saved plan is. */
export const methodOf = (plan, electionDate) =>
  !plan ? null : plan.how === 'in_person' ? (plan.day === electionDate ? 'eday' : 'early') : 'paper';

/** First day the voting center takes voters for this election (null if we don't know of one). */
export const centerOpens = (electionDate, vc) => (vc?.opensDaysBefore ? addDays(electionDate, -vc.opensDaysBefore) : null);

/** Is the voting center open for early voting on this day (before Election Day)? */
export function centerOpenOn(day, electionDate, vc) {
  const open = centerOpens(electionDate, vc);
  if (!open || day < open || day >= electionDate) return false;
  return !(vc.weekdaysOnly && isWeekend(day));
}

/** Days from `from` on that the center is open before Election Day (up to `max`). */
export function earlyDays(electionDate, vc, from, max = 60) {
  const out = [];
  const open = centerOpens(electionDate, vc);
  if (!open) return out;
  for (let d = from > open ? from : open; d < electionDate && out.length < max; d = addDays(d, 1)) if (centerOpenOn(d, electionDate, vc)) out.push(d);
  return out;
}

/** Time slots a plan can use: in person, only while the center is open (at least 30 minutes before it closes). */
export function slotsFor(method, day, electionDate, vc) {
  if (method === 'paper') return PAPER_SLOTS;
  if (!vc) return [];
  const open = mins(vc.open || '08:00');
  const close = mins(day === electionDate ? vc.electionDayClose || '20:00' : vc.close || '17:00');
  return Object.keys(SLOTS).filter((k) => {
    const t = SLOTS[k][0] * 60 + SLOTS[k][1];
    return t >= open && t <= close - 30;
  });
}

/** Why an in-person plan can't work, or null if it can. */
export function inPersonProblem(day, slot, electionDate, vc) {
  if (!vc) return "We don't know a voting center for your area yet.";
  if (day !== electionDate && !centerOpenOn(day, electionDate, vc)) return 'The voting center is not open that day.';
  if (!slotsFor(day === electionDate ? 'eday' : 'early', day, electionDate, vc).includes(slot)) return 'The voting center is closed at that time.';
  return null;
}
