# Minute Man v2: design

v1 is archived (git tag `v1`, branch `archive/v1`, live at https://minute-man-v1.careride.workers.dev).
v2 keeps v1's server internals and replaces the app people see.

## Who it's for

The everyman voter in **Benton County, Washington** (West Richland first). The app exists to make sure they:

1. **are registered,**
2. **vote,** and
3. **know who to vote for.**

Everything else waits until those three are rock solid.

## Rules for every screen

- **Dead simple.** One question or one button per screen. Big text, plain words, no jargon, no settings to find.
- **Value first, then a verified email.** Before any account exists you see what matters: your address finds your next election, the days left and your registration deadline. Then an email and a 6-digit code (no password) make the account, and only then is anything saved. Nobody gets into an account without the code from its email.
- **Stay signed in.** A phone that signed in stays signed in: sessions last a year and renew as they're used. You're asked for a new code only on a new device, after signing out, or if the session was ended from another device.
- **Zero friction to register.** We send them straight to the right state page, say exactly what to have ready, ask what happened when they come back, and keep asking (kindly) until it's done.
- **Persuasion for democracy.** Use what's known to work, and keep it true:
  - **A voting plan:** when, where and how. Voting-plan calls raised turnout by about 4 points in Nickerson & Rogers (2010).
  - **Commitment:** "When will you do it?" Then remind them at that moment.
  - **Deadlines and countdowns:** always the real date.
  - **Progress:** a 3-step checklist that wants finishing.
  - **Social accountability:** text your plan to someone, and family can see each other's status. Only whether you did it, never how you voted.
  - **Real social proof:** shown only when the numbers are real and at least 3.
  - **Never:** fake urgency, fake counts, guilt about other people, or anything that pulls you back for its own sake.
- **Fast everywhere.** One small file (HTML, CSS and JS inlined), one API call for everything on Home, and a cached copy on the device, so the app opens instantly offline and the ballot still opens at the drop box.
- **Updates itself.** The web app updates through its service worker; the phone app through a self-hosted live update (Capgo updater), applied when the app goes to the background. The version is shown in the app (Settings → About), and `/api/admin/devices` lists what each install is running.

## Value at each size

| Users | What makes it worth having |
|---|---|
| 1 | Works alone. Registration check, a voting plan, reminders at the right moments, picks for every race, and a nudge to confirm your ballot counted. |
| 5 (a family) | **Your people:** invite family; see who's registered, has a plan and has voted. One tap sends a reminder text. |
| 10–25 | The same, for friends. Invite links. A circle where everyone has voted feels good, and that's the point. |
| 100 | Real neighborhood counts ("38 West Richland neighbors have a plan"). |
| 1000 | County numbers, drop-box rush times, and volunteers: bring back v1's activism (feed, events, ladder) for the people who want it. |

## Flow

1. **Start:** "Make sure your vote counts." → address → confirm the match → your next election (days left, registration deadline) → email → code. The account is made here, with the districts from the address. "I already have an account" is email → code.
2. **Registered?** Yes / Not sure / No.
   - Not sure → VoteWA lookup (name + birth date) → "What did it say?"
   - No → VoteWA online registration (WA driver's license, ID or last 4 of SSN) → "Did you finish?" If not, "When will you?" and a reminder at that time.
3. **Plan:** guided, never a menu of ways to vote. It opens on the best way and offers the next only when the voter says this one won't work ("I can't get there before Election Day"):
   1. In person, early, at the county voting center (Benton County Elections Center, Kennewick): what day (weekdays it's open), then what time.
   2. Then the paper ballot at home: what day, what time, then the closest drop box. Other boxes and mail sit behind "Somewhere else".
   3. Then in person on Election Day: what time (until 8 PM).
   Then add it to your calendar or text it to someone. In-person plans show the address, hours and directions, not envelope steps.
4. **Reminders:** allow notifications. The server works out which reminders to send from your state; the phone schedules them on the device.
5. **Home:** the next step as one big button; the checklist (Registered, Plan, Voted, Counted); a countdown; your ballot; your people.
6. **Voted:** "I turned in my ballot" → a celebration → in 3 days, "Check it was counted" (VoteWA) → Counted ✓.

## Who to vote for

Picks come from the Benton County Republican Party's published endorsements. Where they didn't endorse, v1's fill-in rule applies. Each pick says where it came from.
