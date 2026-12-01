# Mockups

Browsable UI directions for reemail. Open `index.html` in a browser: no server, no build.
Each mockup is one self-contained `index.html` in its own folder and all of them share the
fake "backend" in `shared/`.

## The rule

**Avoid sensory and information overload. Do not show the user information unless it is
directly relevant to the exact task they are doing right now.** Every mockup is a different
answer to that one sentence. See `/CLAUDE.md`.

## Round two: spinoffs of Focus and Mono

The owner picked Focus and Mono from round one and asked for spinoffs, some bolder and some
more conservative, with different features. In the gallery these are keys 1 to 7, ordered
from the most conservative to the boldest.

| | Name | From | The idea | What it adds |
| --- | --- | --- | --- | --- |
| 8 | Quiet | Focus + Mono | The two, merged: serif for reading, one mono key line. | Suggested bucket on Enter, "same again" (`.`), ⌘K palette, light and dark. |
| 9 | Plain | Focus | Focus as a native Mac app. | Every action a labelled button; Later (snooze) with a Snoozed view; follows the OS theme. |
| 10 | Ink | Mono | Mono on an e-reader: two inks, no motion. | Pages instead of scrolling, four text sizes, night mode, patterned bucket squares. |
| 11 | Bundles | Focus | Twenty emails, five decisions. | Machine mail in stacks (one decision, one undo), then one card per person; "Always" rules that file future mail. |
| 12 | Three | Focus | Pick three. Do three. Stop. | Home is today, capped at three picks; three one-tap quick replies. |
| 13 | Prose | Focus, further | The app is a sentence. | Sort by finishing "I will ⟨reply⟩ ⟨by Friday⟩", pre-filled from a guess; typed dates; a home paragraph. |
| 14 | Prompt | Mono, further | One line. | A word grammar (`reply fri`, `find jules`, `wait for mei`), ghost completion, Enter takes the guess. |

## Round one

| | Name | The idea | How you sort |
| --- | --- | --- | --- |
| 1 | Focus | One email, one decision. | Number keys under a single card. |
| 2 | Compass | Sort by throwing. | Drag, flick or number-key the card at buckets docked round the edge. Dates never block. |
| 3 | Rooms | Every bucket is a room. | Send the card to a colour on a miniature of the board. Three cards per page inside a room. |
| 4 | Ritual | A pass with an end. | A guided session: arrived, new, due today, finished. Optional time box. |
| 5 | Mono | Keyboard, plain text. | Letter keys; one legend line shows only what works now. `:` command line. |
| 6 | Console | The ten-foot inbox. | D-pad focus carousel; arrow keys or a game controller. |
| 7 | Horizon | When, not where. | Asks "when?" first, then the bucket. Home is laid out by time. |

## What every mockup does

1. **Home** answers "what should I do now?" and nothing else.
2. **Accounts** live in a sidebar that is not on screen until you reach for it. It switches
   between accounts and an "Everything" view.
3. **Buckets** are large squares or cards. Mail is never shown as a long list.
4. **Triage**: go through new mail one decision at a time. File into a bucket with an
   optional due date, or Done, or Bin. Everything can be undone.
5. **Working through a bucket.** Rounds one and two: one card at a time. Quiet, Plain, Ink and
   Bundles (after the owner's feedback): a list of everything in the bucket, sorted by action
   date or received date, where nothing opens until you pick it.
6. **Reading**: the latest message first. Older messages, addresses, exact times and
   attachments stay behind a disclosure.
7. **Reply** (fake send), then: wait for their reply / done / keep it.
8. **Waiting on**: say who you are waiting on (and optionally about what). When their mail
   arrives it is put front and centre.
9. **Finished states**: every flow has an end.

## Data

| File | What |
| --- | --- |
| `shared/seed.sample.js` | Invented mail for three accounts. Safe to commit and publish. |
| `shared/seed.local.js` | Your real mail, imported from Mailspring by `uv run tools/import_mailspring.py`. **Gitignored.** Used automatically when present. |
| `shared/core.js` | State, selectors, actions, undo and persistence (`window.RE`). No UI. |
| `shared/demo.js` | The faint "demo" dot in the corner of every mockup. |

Add `?seed=sample` or `?seed=local` to a mockup URL to force a data set, or use the demo dot.
Each mockup saves its own state in `localStorage`, so sorting mail in one does not affect another.

### The demo dot

A corner of every mockup (bottom-right unless the mockup moved it). It drives the fake world:

- **A new email arrives**: lands in the current account, untriaged. It cycles through six
  invented senders, so the seventh delivery is the first sender again (handy for Bundles' rules).
- **The email I am waiting on arrives**: delivers mail from the oldest pending "waiting on"
  in the current account, so you can see the front-and-centre behaviour.
- **Snoozed mail comes back**: only shown when something is snoozed.
- **Switch between real and invented mail.**
- **Reset this mockup.**

## `window.RE` in one screen

```js
RE.init({ mockup: 'focus' })            // call once; optional demoCorner: 'br' | 'bl' | 'tr' | 'tl'
RE.on(fn)                               // fn(evt) after every change; evt.type: change | arrival | account | undo

// read (all respect the active account; 'all' is the unified view)
RE.accounts()  RE.account()  RE.allAccount()  RE.accountOf(threadOrWait)  RE.scope()
RE.summary()                            // { untriaged, dueToday, overdue, arrived, waiting }
RE.untriaged('newest' | 'oldest')       // threads not yet sorted
RE.buckets()  RE.bucket(id)             // { id, name, hue, count, dueToday, overdue, nextDue }
RE.inBucket(id, by?)  RE.filed()  RE.dueWithin(days, by?)  RE.thread(id)
RE.SORTS  RE.sortThreads(threads, by)   // by: 'action' (default: action date, then newest) | 'newest' | 'oldest'
RE.fmt.group(thread, by)                // quiet list heading: 'Carried over' | 'Today' | ... | 'No date', or by received date
RE.waiting()                            // still waiting
RE.arrived()                            // [{ wait, thread }] arrived and not yet acknowledged

// write (each is one undo step)
RE.setAccount(id | 'all')
RE.triage(threadId, bucketId, due?)     // due: 'YYYY-MM-DD' or null
RE.setDue(threadId, due | null)
RE.done(threadId)  RE.trash(threadId)  RE.untriage(threadId)  RE.markRead(threadId)
RE.reply(threadId, text)
RE.addWaiting({ who, note?, email? })  RE.waitOnThread(threadId)  RE.removeWaiting(id)  RE.ackArrival(waitId)
RE.addBucket(name)  RE.renameBucket(id, name)
RE.undo()  RE.canUndo()  RE.undoLabel()
RE.batch(label, fn)                     // several actions as ONE undo step and one change event

// snooze: the thread leaves and comes back as new mail (t.returnedAt is then set)
RE.snooze(threadId, ms | 'YYYY-MM-DD')  RE.snoozed()  RE.wake(threadId)
RE.fmt.snoozeChoices()                  // [{ key, label, sub, at }]   RE.fmt.wake(ms) -> "5pm" | "tomorrow" | "Friday"

// picked for today: a short ordered set; the mockup decides the limit
RE.pin(threadId)  RE.unpin(threadId)  RE.pinned()  RE.clearPins()

// guesses (keyword stand-ins for what a real client would learn)
RE.suggest(threadId)                    // { bucketId | null, kind: person | newsletter | receipt | notice, why | null }
RE.quickReplies(threadId)               // three one-tap replies: [{ label, text }]
RE.find(query, limit = 3)               // threads in scope by sender or subject, for jumping, not listing
RE.parseDate('fri' | 'tomorrow' | '+3' | '24 dec' | ...)   // -> 'YYYY-MM-DD', or null when not understood

// helpers
RE.fmt.when(ms)  RE.fmt.full(ms)  RE.fmt.due(date)  RE.fmt.dueChoices()  RE.fmt.initials(name)  RE.fmt.first(name)
RE.fmt.count(n, 'email')  RE.fmt.words(n)                  // "3 emails"   "fourteen"
RE.today()  RE.addDays(n)  RE.daysUntil(date)
RE.esc(str)  RE.bodyHtml(text)  RE.h(html)  RE.keys(handler)
RE.store.get(key)  RE.store.set(key, value)   // a mockup's own small preferences; safe when storage is blocked
RE.demo.deliverNew()  RE.demo.deliverWaited(waitId?)  RE.demo.wakeSnoozed()  RE.demo.reset()
```

A thread: `{ id, accountId, subject, from: { name, email }, date, snippet, attachments[],
messages[{ from, to[], date, mine, body }], unread,
status: 'inbox' | 'bucket' | 'done' | 'trash' | 'snoozed', bucketId, due, wake, returnedAt, pin }`.

## Adding a mockup

Copy the script tags from any existing mockup, call `RE.init({ mockup: '<id>' })`, render from
the selectors, re-render in `RE.on(...)`. Leave the bottom-right corner free for the demo dot.
