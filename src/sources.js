// Endorsement sources every account follows by default, in priority order:
// America First Insight first; where it hasn't endorsed, Donald Trump's pick fills in.
export const SOURCES = [
  {
    key: 'bcrp', email: 'bcrp@sources.cvas.app', name: 'Benton County Republican Party', short: 'Benton County GOP', kind: 'organization', color: '#b22234',
    url: 'https://bcrpwa.com/',
    blurb: "The Benton County Republican Party's published endorsements (bcrpwa.com). Minute Man isn't affiliated with them.",
  },
  {
    key: 'afi', email: 'afi@sources.cvas.app', name: 'America First Insight', short: 'AFI', kind: 'organization', color: '#1c3f74',
    url: 'https://americafirstinsight.com/america-first-endorsements/',
    blurb: "America First Insight's published endorsements, imported from americafirstinsight.com. Minute Man isn't affiliated with them.",
  },
  {
    key: 'trump', email: 'trump@sources.cvas.app', name: 'Donald J. Trump', short: 'Trump', kind: 'individual', color: '#b22234',
    url: 'https://ballotpedia.org/Endorsements_by_Donald_Trump',
    blurb: "President Trump's endorsements, as tracked by Ballotpedia. Minute Man isn't affiliated with the President or his campaign.",
  },
];


/** Follow AFI first, then Trump as the fallback. Used for every new account. */
export function bindDefaults(db, userId) {
  SOURCES.forEach((s, i) => {
    const l = db.prepare('SELECT l.id FROM leaders l JOIN users u ON u.id=l.owner_id WHERE u.email=?').get(s.email);
    if (l) db.prepare('INSERT OR IGNORE INTO bindings (user_id, leader_id, priority) VALUES (?,?,?)').run(userId, l.id, i + 1);
  });
}

