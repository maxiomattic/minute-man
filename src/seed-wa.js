// Minute Man v2 reference data: Washington State and Benton County (West Richland first).
// Sources (read Nov 28, 2026): sos.wa.gov (registration, calendar, county offices),
// bentoncountywa.gov Auditor/Elections (drop boxes, vote by mail, signature challenges).
// Drop-box coordinates come from the US Census geocoder. No sample people: v2 runs on real accounts.
import { ingest } from './app.js';
import { loadSources } from './seed.js';

export const WA_RULES = {
  covered: false, // only the counties below get the full experience
  minAge: 18, preregisterAge: 16, sameDayRegistration: true, idRequired: 'none',
  onlineRegistrationUrl: 'https://olvr.votewa.gov/OLVR2024/landing.aspx',
  statusLookupUrl: 'https://voter.votewa.gov/',
  registration: {
    lookupNeeds: ['Your first and last name', 'Your date of birth'],
    applyNeeds: ['Your Washington driver license, permit or state ID', 'No WA license or ID? The last 4 digits of your Social Security number work'],
    minutes: 5,
    futureVoterUrl: 'https://www.sos.wa.gov/elections/voters/voter-eligibility-resources/future-voter-program',
    deadlineNote: 'Online or by mail: 8 days before Election Day. In person at the county elections office: until 8 PM on Election Day.',
  },
  voting: {
    allMail: true,
    ballotDays: 18,
    noStamp: true,
    closes: '8 PM on Election Day',
    mailAdvice: 'Mailing it? Do it at least a week before Election Day. After that, use a drop box.',
    trackUrl: 'https://voter.votewa.gov/',
    signature: "Sign the back of the envelope with your usual signature. If it doesn't match your record, the county mails you a form to fix it before the election is certified.",
  },
};

export const BENTON_RULES = {
  covered: true,
  match: { state: 'WA', county: 'Benton County' },
  office: {
    name: 'Benton County Elections',
    address: '7122 W Okanogan Pl, Building F, Kennewick, WA 99336',
    mail: 'PO Box 1000, Richland, WA 99352',
    phone: '509-736-3085',
    hours: 'Monday to Friday, 8:30 AM to 4:30 PM',
    url: 'https://www.bentoncountywa.gov/elections',
  },
};

// [name, street, city zip, drive-up, lat, lng]
const DROP_BOXES = [
  ['West Richland City Hall', '3100 Belmont Blvd', 'West Richland 99353', 1, 46.2736, -119.37031],
  ['West Richland Library', '3803 W Van Giesen St', 'West Richland 99353', 1, 46.29683, -119.3371],
  ['Badger Mountain Community Park', '350 Keene Rd', 'Richland 99352', 1, 46.23514, -119.2812],
  ['Jefferson Park', '1000 Symons St', 'Richland 99352', 1, 46.28825, -119.28495],
  ['WSU Tri-Cities', '2770 Crimson Way', 'Richland 99354', 1, 46.33389, -119.26742],
  ['Benton County Campus', '7122 W Okanogan Pl', 'Kennewick 99336', 1, 46.22177, -119.2171],
  ['Benton County Elections Center', '7122 W Okanogan Pl, Building F', 'Kennewick 99336', 0, 46.22177, -119.2171],
  ['Kennewick City Hall', '524 S Auburn St', 'Kennewick 99336', 1, 46.20327, -119.11857],
  ['Southridge Sports Complex', '2901 Southridge Blvd', 'Kennewick 99338', 1, 46.18134, -119.18786],
  ['Finley Middle School', '37208 S Finley Rd', 'Kennewick 99337', 1, 46.1546, -119.0334],
  ['Benton City City Hall', '1009 Dale Ave', 'Benton City 99320', 0, 46.2639, -119.49096],
  ['Prosser Courthouse', '620 Market St', 'Prosser 99350', 0, 46.20362, -119.77121],
];

// WA elections are all by mail: ballots go out 18 days before, online/mail registration closes 8 days before.
// early_voting_start holds the day ballots are mailed (voting opens when your ballot arrives).
const el = (id, name, kind, date, jurisdictionId, regDeadline, ballotsOut) =>
  ({ id, name, kind, date, jurisdictionId, registrationDeadline: regDeadline, earlyVotingStart: ballotsOut });
export const WA_ELECTIONS = [
  // Feb and April specials carry local measures; which areas have one is set by Dec 11 / Feb resolutions.
  el('wa-benton-2027-02', 'February Special Election', 'special', '2027-02-09', 'wa-benton', '2027-02-01', '2027-01-22'),
  el('wa-benton-2027-04', 'April Special Election', 'special', '2027-04-27', 'wa-benton', '2027-04-19', '2027-04-09'),
  el('wa-2027-08', 'Primary Election', 'primary', '2027-08-03', 'wa', '2027-07-26', '2027-07-16'),
  el('wa-2027-11', 'General Election', 'general', '2027-11-02', 'wa', '2027-10-25', '2027-10-15'),
];

export function waData() {
  return {
    jurisdictions: [
      { id: 'wa', name: 'Washington', rules: WA_RULES },
      { id: 'wa-benton', name: 'Benton County, Washington', parentId: 'wa', rules: BENTON_RULES },
    ],
    pollingPlaces: DROP_BOXES.map(([name, street, cityZip, drive, lat, lng]) => ({
      jurisdictionId: 'wa-benton', kind: 'dropbox', name, address: `${street}, ${cityZip.replace(/ (\d{5})$/, ', WA $1')}`,
      lat, lng, hours: `Open 20 days before each election until 8 PM on Election Day${drive ? '. Drive-up' : ''}`,
    })),
    elections: WA_ELECTIONS,
  };
}

/** Reference data only; safe to run on every start. */
export async function seedWa(db, { preview = false } = {}) {
  // The TX showcase's state row has no rules; make sure WA has its own before anything matches it.
  ingest(db, waData());
  await loadSources(db);
}
