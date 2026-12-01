// Invented sample mail. Safe to commit and publish: every person and address here is made up.
// Times are minutes-ago ("ago") so the data never goes stale; core.js turns them into real dates.
(function () {
  'use strict';

  var H = 60, D = 1440;
  var ACCOUNTS = [
    { id: 'home', email: 'sam@rivera.example', name: 'Sam Rivera', label: 'Personal' },
    { id: 'studio', email: 'sam@fieldnotes.example', name: 'Sam Rivera', label: 'Studio' },
    { id: 'seeds', email: 'hello@tinyseeds.example', name: 'Sam Rivera', label: 'Tiny Seeds' }
  ];
  var ME = {};
  ACCOUNTS.forEach(function (a) { ME[a.id] = { name: a.name, email: a.email }; });

  var threads = [];
  var seq = 0;

  // msgs: a string (one message from the sender), or [['them'|'me', minutesAgo, body], ...] oldest first.
  function T(accountId, name, email, subject, ago, bucketId, dueIn, unread, msgs, attachments) {
    var from = { name: name, email: email };
    var list = typeof msgs === 'string' ? [['them', ago, msgs]] : msgs;
    var id = 's' + (++seq);
    var messages = list.map(function (m, i) {
      var mine = m[0] === 'me';
      return {
        id: id + 'm' + i,
        from: mine ? ME[accountId] : from,
        to: [mine ? from : ME[accountId]],
        ago: m[1],
        mine: mine,
        body: m[2],
        snippet: m[2].replace(/\s+/g, ' ').slice(0, 140)
      };
    });
    var theirs = messages.filter(function (m) { return !m.mine; });
    var lead = theirs.length ? theirs[theirs.length - 1] : messages[0];
    threads.push({
      id: id, accountId: accountId, subject: subject, from: from, ago: ago, unread: unread,
      snippet: lead.snippet, attachments: attachments || [], messages: messages,
      bucketId: bucketId, dueIn: dueIn
    });
    return id;
  }

  // ───────── Personal ─────────
  T('home', 'Priya Nair', 'priya@nair.example', 'Saturday: are we still on?', 5, null, null, true,
    'Hey! Are we still doing the hike on Saturday?\n\nI can drive if you bring snacks. I need to know by Thursday so I can book the car park, it fills up fast.\n\nP x');
  T('home', 'Okafor Dental', 'reception@okafordental.example', 'Reminder: check-up Thursday 9:40am', 40, null, null, true,
    'Hi Sam,\n\nThis is a reminder of your check-up with Dr Okafor on Thursday at 9:40am.\n\nReply C to confirm or call us on 5550 0142 if you need to move it.\n\nOkafor Dental');
  T('home', 'Harbour Energy', 'billing@harbourenergy.example', 'Your bill is ready: $184.20 due 12 Dec', 2 * H, null, null, true,
    'Your electricity bill for 1 Sep to 30 Nov is ready.\n\nAmount due: $184.20\nDue date: 12 December\n\nYou used 9% less than the same time last year. Pay by card, BPAY or direct debit from your account page.');
  T('home', 'Mum', 'elena.rivera@family.example', 'Photos from the weekend', 3 * H, null, null, true,
    'Darling,\n\nHere are the photos from Sunday. The one of you and Nonna by the lemon tree is my favourite.\n\nCall me when you get a minute, nothing urgent.\n\nLove, Mum', ['lemon-tree.jpg', 'nonna-and-sam.jpg', 'lunch-table.jpg']);
  T('home', 'Northside Library', 'loans@northsidelibrary.example', '2 items are due back in 3 days', 5 * H, null, null, false,
    'These items are due back on Friday:\n\n• Four Thousand Weeks\n• The Overstory\n\nYou can renew both online once more.');
  var tLeo = T('home', 'Leo Marsh', 'leo.marsh@marshproperty.example', 'Plumber access next Tuesday?', 20 * H, null, null, true,
    'Hi Sam,\n\nThe plumber can come Tuesday between 8 and 10 to look at the hot water. Does that work for you?\n\nIf not, Wednesday afternoon is the other option. Let me know by Friday and I will lock it in.\n\nLeo');
  T('home', 'parkrun', 'results@parkrun.example', 'Your result: 27:41', 26 * H, null, null, false,
    'Well done Sam! You finished in 27:41, your second fastest time at Merri Creek. You came 88th of 212.');
  T('home', 'Wren & Co Books', 'orders@wrenbooks.example', 'Your order has shipped', 30 * H, null, null, false,
    'Good news, your order #WB-20418 is on its way.\n\n1 × A Field Guide to Getting Lost\n\nExpected delivery: Thursday. Tracking will update tonight.');
  var tJules = T('home', 'Jules Tan', 'jules@tan.example', 'Re: Borrowing the tent', 12, null, null, true, [
    ['me', 3 * D, 'Jules, any chance I could borrow the four-person tent for the long weekend? Happy to pick it up whenever suits.'],
    ['them', 12, 'Yes! It is yours for the weekend.\n\nI am home Wednesday after 6 or Thursday morning before 9. The poles are in a separate bag, do not let me forget them.\n\nJ']
  ]);

  T('home', 'Aunt Rosa', 'rosa@family.example', 'Christmas lunch: who is bringing what?', 2 * D, 'reply', 2, false,
    'Ciao tutti,\n\nI am doing the lasagne and the roast. Can everyone reply with ONE thing they will bring so we do not end up with five pavlovas again.\n\nSam, I have you down for drinks unless you say otherwise.\n\nRosa');
  T('home', 'Dan Whitlock', 'dan@whitlock.example', 'Re: Fantasy league fees', 3 * D, 'reply', null, false, [
    ['them', 3 * D, 'Mate, you are the last one. $40 to the usual account, and tell me your team name so I can stop calling you "Team 7".']
  ]);
  T('home', 'City of Merri', 'rego@merri.example', 'Vehicle registration expires today', 4 * D, 'do', 0, false,
    'Your registration for ABC-123 expires today.\n\nRenew online in about two minutes with your notice number 4471 0098. A late fee applies after 7 days.');
  T('home', 'Passport Office', 'noreply@passports.example', 'Your application needs a new photo', 5 * D, 'do', 4, false,
    'We could not accept the photo supplied with application P-7741920 because of shadows on the background.\n\nPlease upload a new photo within 28 days. Your application is on hold until then.');
  T('home', 'Merri Primary School', 'office@merriprimary.example', 'Excursion permission form: Year 3', 6 * D, 'do', -1, false,
    'Permission forms for the Year 3 museum excursion were due yesterday. If you have not yet returned yours, please sign the attached form and send it back so your child can attend.', ['excursion-form.pdf']);
  T('home', 'Harbour Water', 'accounts@harbourwater.example', 'Quarterly statement', 5 * D, 'money', 6, false,
    'Your water statement for the September quarter is attached.\n\nAmount due: $96.45\nDue: next Monday', ['statement-q3.pdf']);
  T('home', 'Sprout Insurance', 'renewals@sproutinsurance.example', 'Your contents cover renews tomorrow', 6 * D, 'money', 1, false,
    'Your contents insurance renews tomorrow at $31.20 a month, up from $28.90.\n\nYou do not need to do anything to stay covered. To change your cover or shop around, do it before the renewal date.');
  T('home', 'The Slow Sunday', 'letters@slowsunday.example', 'On doing less, on purpose', 3 * D, 'read', null, false,
    'This week: a short essay on why the best productivity system is a shorter list.\n\n"You do not need to get on top of everything. You need to decide what you are willing to be behind on."\n\nPlus three links worth your time and a recipe for lemon olive oil cake.');
  T('home', 'Kestrel Air', 'bookings@kestrelair.example', 'Booking confirmed: Melbourne to Hobart', 8 * D, 'keep', null, false,
    'Booking reference: K7QX2M\n\nMEL to HBA, Friday 19 December, departs 7:05am\nHBA to MEL, Monday 22 December, departs 6:40pm\n\n1 passenger, 1 checked bag.', ['itinerary.pdf']);

  // ───────── Studio ─────────
  var tMei = T('studio', 'Mei Lindqvist', 'mei@kilncoffee.example', 'Re: Logo round 2', 12, null, null, true, [
    ['me', 2 * D, 'Hi Mei, round 2 is attached. Three directions: the stamp, the steam mark and the plain wordmark. Keen to hear which way the team leans.'],
    ['them', 12, 'Sam, the team loved these.\n\nWe are going with the stamp. Two requests: can we see it in the darker green, and can the "est. 2019" line come off the small version?\n\nIf you can turn that around by Friday we can sign off before the menu goes to print.\n\nMei']
  ], ['kiln-round-2.pdf']);
  T('studio', 'Tomás Ibarra', 'tomas@fieldnotes.example', 'Can you look at the Otter deck before 3?', 50, null, null, true,
    'Slides 4 to 9 are the ones I am unsure about. Mostly the pricing page, it feels like a lot.\n\nNo need to edit, just tell me what to cut. Presenting at 3:30.');
  T('studio', 'Brightside Print', 'accounts@brightsideprint.example', 'Invoice 2291 is overdue', 70, null, null, true,
    'Hi Sam,\n\nOur records show invoice 2291 ($640.00, business cards and swing tags) is now 9 days overdue.\n\nCould you let us know when we can expect payment? If it has already gone through, ignore this.\n\nThanks,\nBrightside accounts', ['invoice-2291.pdf']);
  T('studio', 'Hannah Schultz', 'hannah@schultz.example', 'Intro: Sam, meet Devika', 3 * H, null, null, true,
    'Sam, Devika runs Marigold Yoga and is thinking about a rebrand before they open studio number two.\n\nDevika, Sam did the Kiln Coffee identity I showed you.\n\nI will let you two take it from here!');
  T('studio', 'Figma', 'notifications@figma.example', 'Tomás mentioned you in Otter pitch', 4 * H, null, null, false,
    'Tomás Ibarra mentioned you in a comment:\n\n"@Sam is this the right logo lockup?"');
  T('studio', 'Devika Rao', 'devika@marigoldyoga.example', 'Would love to chat about a rebrand', 6 * H, null, null, true,
    'Hi Sam,\n\nThanks to Hannah for the intro. We open our second studio in March and the current logo was made by my cousin in 2016, so it is time.\n\nDo you have 30 minutes next week? I am free Tuesday and Thursday mornings.\n\nDevika');
  T('studio', 'Calendar', 'calendar@fieldnotes.example', 'Invitation: Kiln Coffee review, Thursday 2pm', 22 * H, null, null, false,
    'Mei Lindqvist invited you to "Kiln Coffee review".\n\nThursday, 2:00 to 2:45pm\nKiln Coffee, 14 Foundry Lane\n\nAccept, maybe or decline.');
  T('studio', 'Noor Haddad', 'noor@haddadaccounting.example', 'BAS: two things I need from you', 28 * H, null, null, true,
    'Hi Sam,\n\nTo lodge this quarter I still need:\n\n1. The September bank statement for the studio account\n2. Confirmation of whether the laptop was 100% business use\n\nLodgement is due on the 21st, so this week would be ideal.\n\nNoor');

  var tOtter = T('studio', 'Callum Reyes', 'callum@otteroutdoors.example', 'Re: Proposal questions', 2 * D, 'reply', 0, false, [
    ['them', 2 * D, 'Thanks for the proposal, Sam. Two questions before we take it to the board:\n\n1. Does the fee include the packaging templates or only the identity?\n2. Could phase one start in January rather than February?\n\nCallum']
  ]);
  T('studio', 'Mei Lindqvist', 'mei@kilncoffee.example', 'Packaging timeline', 3 * D, 'reply', 1, false,
    'Quick one: the printer needs final packaging files by the 18th. Is that realistic on your side? If not, tell me now and I will push them.');
  T('studio', 'Ines Calloway', 'ines@designweek.example', 'Speaking at Design Week?', 6 * D, 'reply', null, false,
    'Hi Sam,\n\nWe are putting together the small studios panel for Design Week in March and your name came up twice. It is a 40 minute conversation, no slides.\n\nWould you be up for it?\n\nInes');
  T('studio', 'Noor Haddad', 'noor@haddadaccounting.example', 'Please sign: engagement letter', 8 * D, 'do', -2, false,
    'Attached is this year\'s engagement letter. Nothing has changed except the date. A signature on page 3 is all I need.', ['engagement-letter.pdf']);
  T('studio', 'Tomás Ibarra', 'tomas@fieldnotes.example', 'Export final assets for Kiln', 4 * D, 'do', 3, false,
    'When the stamp is signed off, can you export the full set (SVG, PNG at 1x and 2x, and the one-colour version) into the shared drive? I will build the handover page from there.');
  T('studio', 'Kiln Coffee', 'accounts@kilncoffee.example', 'Remittance advice: $2,400.00', 5 * D, 'money', null, false,
    'Payment of $2,400.00 has been made against invoice FN-0147 (identity, stage one). Funds should reach you in one to two business days.');
  T('studio', 'Foundry Lane Studios', 'leasing@foundrylane.example', 'December rent invoice', 6 * D, 'money', 5, false,
    'Please find attached the invoice for desk 12, December.\n\nAmount: $550.00\nDue: the 6th', ['rent-december.pdf']);
  T('studio', 'Dense Discovery', 'hello@densediscovery.example', 'Issue 312', 2 * D, 'read', null, false,
    'A weekly newsletter at the intersection of design, technology and culture.\n\nThis week: quieter software, a typeface drawn from tram signage, and an interview with a studio of two.');
  T('studio', 'Otter Outdoors', 'legal@otteroutdoors.example', 'Signed: services agreement', 12 * D, 'keep', null, false,
    'A fully signed copy of the services agreement between Otter Outdoors and Fieldnotes Studio is attached for your records.', ['otter-agreement-signed.pdf']);

  // ───────── Tiny Seeds ─────────
  T('seeds', 'App Review', 'no-reply@appreview.example', 'Submission update: Tiny Seeds 2.3', 25, null, null, true,
    'The status of your submission has changed to: In Review.\n\nMost reviews finish within 24 hours. You do not need to do anything right now.');
  T('seeds', 'Kofi Mensah', 'kofi.mensah@mail.example', 'Bug: reminders fire twice on Android', 2 * H, null, null, true,
    'Hi! Love the app. Since the last update every watering reminder arrives twice, about a minute apart. Pixel 8, Android 15.\n\nHappy to send logs if that helps.\n\nKofi');
  T('seeds', 'Paystream', 'payouts@paystream.example', 'A payout of $412.80 is on its way', 7 * H, null, null, false,
    'We have sent $412.80 to your bank account ending 4417. It should arrive within two business days.');
  T('seeds', 'Ayla Demir', 'ayla@demir.example', 'Feature request: shared gardens', 26 * H, null, null, true,
    'My partner and I both use Tiny Seeds for the same balcony and we keep double-watering the basil.\n\nAny plans for a shared garden so we can see what the other has done?\n\nAyla');
  T('seeds', 'Beatrix Vogel', 'beatrix@vogel.example', 'Refund request', 2 * D, 'reply', 0, false,
    'Hello, I bought the yearly plan by mistake, I meant to choose monthly. Could you refund the difference or switch me over? Order TS-88213.\n\nThank you,\nBeatrix');
  T('seeds', 'Play Console', 'no-reply@playconsole.example', 'Policy update: action needed by 15 December', 4 * D, 'do', 9, false,
    'Apps that schedule exact alarms must declare the new permission by 15 December. Apps that do not comply may be removed from the store.\n\nReview the declaration form in your console.');
  T('seeds', 'Postbox Mail', 'billing@postboxmail.example', 'Your plan renews in 7 days', 3 * D, 'money', 6, false,
    'Your Standard plan for tinyseeds.example renews in 7 days at $60.00 for the year. The card ending 4417 will be charged.');
  T('seeds', 'Maker Digest', 'digest@makerdigest.example', 'How a two-person app got to 10k users', 3 * D, 'read', null, false,
    'This week\'s top story: no ads, no growth hacks, one very good onboarding screen. Plus: pricing pages that convert, and a thread on handling refunds kindly.');

  window.REEMAIL_SEED_SAMPLE = {
    kind: 'sample',
    generatedAt: 1,
    accounts: ACCOUNTS,
    buckets: [
      { id: 'reply', name: 'Reply' },
      { id: 'do', name: 'Do' },
      { id: 'money', name: 'Money' },
      { id: 'read', name: 'Read' },
      { id: 'keep', name: 'Keep' }
    ],
    threads: threads,
    waiting: [
      { accountId: 'home', who: 'Jules Tan', email: 'jules@tan.example', note: 'Borrowing the tent', arrivedThreadId: tJules },
      { accountId: 'home', who: 'Passport Office', email: 'noreply@passports.example', note: 'New photo accepted', arrivedThreadId: null },
      { accountId: 'studio', who: 'Mei Lindqvist', email: 'mei@kilncoffee.example', note: 'Logo round 2 feedback', arrivedThreadId: tMei },
      { accountId: 'studio', who: 'Callum Reyes', email: 'callum@otteroutdoors.example', note: 'Board decision on the proposal', arrivedThreadId: null },
      { accountId: 'seeds', who: 'App Review', email: 'no-reply@appreview.example', note: 'Tiny Seeds 2.3 approved', arrivedThreadId: null }
    ]
  };
  void tLeo; void tOtter;
})();
