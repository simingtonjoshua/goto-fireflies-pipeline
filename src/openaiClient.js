// Summarizes a finalized call interaction (see src/interactions.js) using OpenAI, for
// posting into Heymarket as a private note and for the transcript+summary Google Doc
// (src/driveClient.js createTranscriptDoc, wired up in interactions.js). Plain fetch,
// no SDK, to match the rest of this codebase's dependency-light style.
//
// CONFIRMED live on 2026-07-21 against a real transcript (an outbound call that went to
// voicemail, recordingId 81d444ef-8818-4458-becc-b1625ccfef4f): the shape is
// { version, results: [{ type: "utterances", transcript, final, startTimeMs, endTimeMs,
// channel, languageCode }] } - matches GoTo's documented schema. normalizeTranscript()
// below parses this plus a couple of defensive fallback shapes in case a future
// recording (e.g. a live two-way call rather than a voicemail) comes back slightly
// differently.
//
// Speaker-role heuristic (per Joshua, 2026-07-21, REVISED same day after a rapid-fire
// dialer burst - see below): GoTo's channel numbers aren't labeled by role. The
// ORIGINAL heuristic was: whichever side speaks FIRST on an inbound call is the team
// member (trained to greet the customer first), while on an outbound call the SECOND
// side to speak is the team member. That heuristic depends entirely on `direction`
// being reliably known - and a live burst of ~15 outbound dialer calls placed within a
// 20-minute window on 2026-07-21 showed several calls finalizing with `direction`
// completely missing (GoTo's call-state webhook never delivered metadata for that
// specific conversationSpaceId before the call's transcript/recording were ready and it
// finalized - see the metadata-race note in interactions.js). Falling back to the
// inbound assumption (first speaker = team member) for those calls got the labels
// EXACTLY BACKWARDS, since they were actually outbound calls: the real team member's
// own self-introduction ("Hi, this is Christine, calling on behalf of Budget Blinds")
// was labeled "Customer", and the actual customer's answers were labeled "Team Member".
//
// FIX: inferChannelRoles() now tries a content-based signal FIRST - a Budget Blinds
// team member making one of these calls always announces the business by name early on
// ("...on behalf of Budget Blinds" / "Emily with Budget Blinds" - speech-to-text
// sometimes mishears "Blinds" as "Lines"), and a real customer never does. Whichever
// channel says it is the team member, regardless of `direction`. The old
// direction+turn-order heuristic is now only a fallback for the rarer case where
// neither channel ever says the business name - and if direction itself isn't reliably
// INBOUND/OUTBOUND either, it deliberately gives up (returns no labels, falling
// through to generic "Channel N" tags) rather than guessing wrong.
//
// Follow-up fixes (per Joshua, 2026-07-21, after reviewing the first live Doc/summary):
// 1) Relabeled "CSR" to "Team Member" everywhere the transcript/summary shows it.
// 2) Transcript lines now show the team member's actual NAME directly (or "Team Member"
// if we don't have one on file) instead of repeating the literal word "CSR" on every
// line, and each line is tagged with its elapsed seconds into the call.
// 3) Stopped treating the phone company's caller-ID/line label (e.g. "Rancho Cordova /
// East Elk Grove (RC)" - a region label attached to a phone number, not a person) as
// if it were the customer's real name - the first live test call had exactly this
// happen. The customer is now referenced by phone number by default; a real name is
// only used if the customer states it themselves in the transcript, and the raw
// caller-ID label is only ever shown as a separate, clearly-labeled line (and only
// for inbound calls, where it's at least plausibly about the actual caller - on
// outbound calls the "caller ID" metadata is about US, not the customer, so it's
// dropped entirely).
// 4) Fixed a real bug: the first live summary said "There is no transcript text
// available for this call" despite a full transcript being attached and shown
// correctly in the Doc - it was a one-sided voicemail message (system prompt + the
// team member leaving a message, no customer speech), and the model incorrectly
// treated "nobody responded" as "no transcript text." The prompt now explicitly
// tells the model that a one-sided transcript is still a real transcript to
// summarize, and reserves "no transcript was available" strictly for the case where
// there is truly no transcript text at all.
// 5) Fixed a phone-number hallucination bug found in the same 2026-07-21 dialer burst:
// an earlier draft of these instructions used a real, specific-looking example
// phone number purely to illustrate a desired format - but on a call where the real
// customer number was unknown, the model would sometimes echo that literal example
// number back as if it were real data, even though it never appeared anywhere in
// that call's transcript. There's now an explicit instruction never to invent a
// phone number that isn't in the metadata or transcript.
// 6) Fixed a misclassification bug found on a real call (Raymond Padilla, 2026-07-21):
// he already had an installation appointment and called to ask if an earlier slot
// was available (it wasn't, so nothing changed) - the model described this as a
// fresh booking and invented a "Booked ..." line describing the unchanged
// appointment as if it had just been booked during this call. The instructions now
// explicitly call out that checking on/confirming/asking to move an existing
// appointment is not the same as booking a new one, and nothing should be described
// as booked unless it actually was during this call.
// 7) Fixed another misclassification bug found on a real call (510-566-3827,
// 2026-07-21): the customer called only to CANCEL an existing appointment (found
// another solution, nothing was broken). The model extracted the facts correctly
// but, back when summaries were forced into one of three rigid categories, filed
// this as a "service/support issue" since that was the closest of only three
// buckets and nothing told it a cancellation isn't a "problem" with a product.
// 8) Fixed two more bugs found on a real call (916-498-4568, 2026-07-21): a vendor
// (Natalie from Clear Channel Outdoor, an out-of-home advertising company) called
// trying to reach James/Amy to sell Budget Blinds on advertising - not a customer
// call at all. The summary called her "the customer," which is wrong framing (she's
// not asking about window treatments, she's soliciting US). Added an explicit
// instruction to identify vendor/solicitation calls as such by name/company rather
// than defaulting to "the customer." Separately, the same summary's actual text
// started with a literal category-name header even though the instructions already
// said not to add one - the model didn't reliably follow that instruction. Added a
// defensive code-level strip (see summarizeInteraction) that removes a leading
// label from the model's response if one slips through anyway, so a
// prompt-following slip can't leak into the posted summary.
// 9) FORMAT REDESIGN (added 2026-07-21, after real-call feedback on 916-846-4771 and
// others): the original design used three rigid categories (a new-booking template,
// a product-issue template, and a free-form catch-all), each with its own
// fill-in-the-blank shape. Even after several rounds of narrowing the category
// definitions (see items 6-8 above), real calls kept getting force-fit into the
// wrong bucket (a cancellation misfiled as a product issue, a vendor call mislabeled
// as a customer) - and the booking template's own placeholder syntax leaked into the
// output literally ("15\. Roller shades" instead of "15 windows, roller shades"),
// while its single {time} placeholder dropped a booked appointment's actual arrival
// WINDOW (e.g. "3:30-4:00 PM") down to just the start time. Per Joshua's direction,
// replaced all three rigid templates with one instruction: describe what actually
// happened on the call in plain language, keeping every specific detail the call
// actually contained (exact window/door counts, product names, full appointment
// date + arrival window, address, names, order/reference numbers) instead of
// compressing them into a fill-in-the-blank shape. Length is whatever the call
// actually needs - a one-line note for a quick callback, a fuller paragraph for a
// detailed booking - rather than a fixed template or number of sentences.
// 10) NO-TRANSCRIPT ATTRIBUTION + UTC-TIME FIX (added 2026-07-21, found on two real
// calls): 253-444-7157, an outbound call placed by Emily Kingdon that captured no
// transcript (likely no answer/short call), got summarized as "The call was made by
// the customer at (253) 444-7157" - backwards, since Emily's team placed this call
// TO that number, the customer didn't call in. A second real call, 415-786-7738 -
// this one WITH a full, unambiguous transcript of Kristine Vandervort placing an
// outbound call to Amber to book a consultation - still opened with "Amber called
// Budget Blinds," the same backwards framing, confirming this wasn't just a
// no-transcript edge case: the model needed to be told the call's direction
// explicitly rather than inferring it, even when the transcript content alone made
// it obvious to a person. The same 253-444-7157 summary also said the call
// "started ... at 8:10 PM" when it actually started at 1:10 PM Pacific - the model
// was handed the raw ISO UTC timestamp ("...T20:10:00.000Z") in the metadata context
// and simply read the UTC clock digits back as if they were correct, with nothing
// telling it otherwise. Two root causes, two fixes:
// a) `direction` (OUTBOUND/INBOUND) was never given to the model as its own labeled
// context line - it was only implied indirectly by whether a "Caller ID" line
// happened to be present. There's now an explicit "Call direction: ..." context
// line that also spells out what OUTBOUND/INBOUND means in plain terms, plus a
// matching IMPORTANT instruction in SYSTEM_PROMPT.
// b) `callCreated`/`callEnded` are now passed through driveClient.formatPacific()
// (the same helper already used for the Doc's own "Call started"/"Call ended"
// lines) before ever reaching the model, so it only ever sees the already-correct
// local time and never has to do (or botch) its own timezone conversion.
// A no-transcript call has no real conversation for a model to summarize anyway -
// it's pure metadata - so as a further safety net this class of call now skips the
// OpenAI call entirely: buildNoTranscriptSummary() below builds that one sentence
// directly from the same already-correct direction/name/time data, which guarantees
// both of these bugs can't recur for this case rather than just making them less
// likely.
// 11) SUPPLIER/VENDOR-SUPPORT-CALL + AUTOMATED-IVR FIX (added 2026-07-21, found on two
// real calls to 866-260-7521, Hunter Douglas's own vendor support line): a) An
// OUTBOUND call where Kristine Vandervort called Hunter Douglas's automated support
// line got its channel roles assigned exactly backwards: the automated recording
// said "You have reached the budget blinds dedicated support line" (describing the
// account the line supports), which matched the old SELF_ID_PATTERN on its own,
// wrongly labeling the ENTIRE automated recording "Kristine Vandervort" (team
// member) while Kristine's own real hold-time comments and stated name got labeled
// "Customer" - the summary then wrote "The customer, identified as Christine,
// confirmed her name," inventing a customer who was really just Kristine herself.
// SELF_ID_PATTERN alone was too loose - a real team member always frames the
// business name as part of their OWN introduction ("this is ___, calling on behalf
// of Budget Blinds"), while an automated system never does. inferChannelRoles() now
// also requires a nearby first-person self-introduction cue (hasSelfIntroduction()
// below) before treating a "Budget Blinds" mention as a team member self-ID, so an
// automated recording that merely references the business name no longer qualifies,
// and falls through to the direction+order fallback instead (which correctly puts
// Kristine's real channel on the team member side for this call). b) A second,
// separate bug on the same number: an INBOUND callback from Jackie (a support rep at
// Custom Browns Group / Hunter Douglas, calling Budget Blinds BACK about an order
// Budget Blinds itself placed with them) got summarized as "Jackie ... informed
// Christine that only the tensioners and tensioner brackets were received" - backwards
// from what the transcript actually shows (the Team Member line says "I only got the
// tensioners ... I didn't get any cords at all" - our OWN team member reported the
// problem to Jackie, not the other way around). This is the reverse of the ordinary
// customer-support pattern (Budget Blinds is the one being served here, not the one
// serving), and the model's usual assumption about which side has the complaint
// doesn't hold. Added an explicit instruction covering this supplier/vendor-support
// scenario. c) Call History's correlation never linked to this same inbound leg at
// all (confirmed in Render logs - the only two Call History events for this call
// referenced a different, unanswered ring-group leg for a different extension), so
// csrChain never got a name and the Doc showed "Team Member(s): unknown" - the model's
// only source for the team member's name was their own self-introduction in the
// transcript ("this is Christine"), which is GoTo's speech-to-text mishearing the
// same real name ("Kristine Vandervort") already seen correctly on the other call the
// same day - the same phenomenon documented above for "Budget Blinds"/"Budget Lines",
// just on a person's name instead. extractSelfStatedTeamMemberName() below now covers
// this specific, confirmed mishearing as a last-resort name source, used only when
// Call History supplied no name at all. Also added an instruction covering the more
// general case where the "Customer" channel is actually just an automated recording
// (menu options, hold-time announcements) rather than a live person, so future calls
// like the Kristine/Hunter-Douglas one describe it as an automated system rather than
// inventing a customer identity from it.
// 12) ROLE-SWAP + HOLD-TIME FIX (added 2026-07-23, found on two real calls to
// 916-410-1621 the same morning - an inbound call and the outbound callback right
// after it - where BOTH calls had Team Member and Customer completely swapped
// throughout, and the summaries read as if the customer were confirming pricing and
// the team member (Joshua Simington) were describing his own broken blinds). Two
// distinct causes of the swap, both in inferChannelRoles()'s fallback path, since
// neither call ever said "Budget Blinds" in a form the old SELF_ID_PATTERN covered:
// a) The inbound call's greeting was transcribed as "It's a great day here at Bunch
// of Lines, this is Christine" - a new speech-to-text mishearing of the business
// name ("Bunch of" instead of "Budget") that SELF_ID_PATTERN's "budget blinds/lines"
// wording didn't match at all, so self-ID never fired and the call fell to the
// order-of-first-utterance fallback - which guessed wrong because of a stray
// one-word fragment at [0s] ("to ask you") that happened to land on the customer's
// channel, making it look like the customer spoke first. b) The outbound callback
// never mentioned the business name at all (Joshua called back about a specific
// charger issue), so self-ID never fired there either, and the order+direction
// fallback assumed the customer speaks first on an outbound call - but Joshua, the
// one placing the call, opened the conversation himself as soon as it connected,
// breaking that assumption. Rather than lean further on speech order (now shown
// unreliable in both directions across three real calls), inferChannelRoles() adds
// two more content-based signals it tries before ever falling back to order: (i)
// GREETING_SCRIPT_PATTERN matches Budget Blinds' own standard phone greeting ("it's
// a great day here at ___") regardless of how the business name itself got
// transcribed, and (ii) SERVICE_REP_PATTERNS matches phrases a team member says that
// a real customer describing their own problem essentially never would ("may I
// place you on hold," "let me pull up your file," "direct ship order," "let me see
// if he's available"). Both matched correctly on these two real calls and would have
// produced the right labels. Separately, per Joshua's request: summaries should now
// note when someone was placed on hold and for how long. detectHoldPeriods() scans
// the labeled transcript for an explicit hold-related phrase (not just a pause -
// only a phrase that actually says so) and measures the gap until the next line as
// the hold's rough duration, and a SYSTEM_PROMPT instruction tells the model to
// mention it when present.
// 13) CALL TYPE (team and vendor calls were still written as customer calls). The
// prompt below stays the customer prompt. classifyCall (src/callType.js) picks
// internal or vendor only on a strong signal; everything else, including an
// unclear commerce word, keeps this prompt. The doc keeps a "Call type" line.
// Other/unknown from the model is written as Customer. The Heymarket note does
// not include that line.
// 14) TEAM CELL PHONES (2026-10-26). Designers and installers call in from personal
// cells and were summarized as "the customer". TEAM_MEMBER_PHONES maps those
// numbers to a name and role. That identity is a fixed fact in the prompt, the
// outside-party transcript lines are labeled with it, and the note stays
// summary + recording link only.
// 15) OFFICE GREETING AFTER THE BEEP (2026-12-03). The greeting span stopped at
// the first "please leave a message", and it never opened at all when the
// caller hung up before that prompt. Capitalized fragments of the same
// recording — "Thank you for your patience.", "Excluding holidays.",
// "Telephone" — fell through to the empty team channel and were labeled
// Team Member. A thank-you and "bye bye" on the other channel were labeled
// Customer. The model then said a team member answered, or that the customer
// expressed gratitude, and a greeting-only call was typed Customer. The span
// now keeps the unanswered office channel (and a courtesy-only other channel)
// as Recording until a person speaks. The summary guard still rewrites a model
// that narrates those lines as a person.

const fetch = require('node-fetch');

let completionOverride = null;

function setCompletionForTests(fn) {
  completionOverride = typeof fn === 'function' ? fn : null;
}

const driveClient = require('./driveClient');
const callParties = require('./callParties');
const roster = require('./roster');
const cardRedact = require('./cardRedact');
const callType = require('./callType');
const callIntent = require('./callIntent');

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';

function normalizeTranscript(raw) {
    if (!raw) return [];
    const items = Array.isArray(raw) ? raw : raw.results || raw.items || raw.transcriptions || [];
    if (!Array.isArray(items)) return [];

  return items
      .filter((item) => item && (item.transcript || item.text))
      .map((item) => ({
              channel: item.channel ?? 0,
              text: (item.transcript || item.text || '').trim(),
              startTimeMs: item.startTimeMs ?? item.start_time_ms ?? 0,
      }))
      .filter((item) => item.text)
      .sort((a, b) => a.startTimeMs - b.startTimeMs);
}

// A Budget Blinds team member making one of these calls always announces the business
// by name early on ("...calling on behalf of Budget Blinds" / "Emily with Budget
// Blinds"), and a real customer never does. Speech-to-text mishears "Blinds" in several
// different ways - "Lines" (confirmed live 2026-07-21), and "Minds" / "Binds" (confirmed
// 2026-07-30 on real calls from Gala Wilbur, e.g. "Budget Minds" and "Legit Blinds"/
// "Budget Binds"). Later calls also produced "Lions", "Blends", and singular "Blind".
// The alternation is shared with callParties.BUSINESS_NAME_ALT. The pattern also
// tolerates zero spaces between "Budget" and the second word (e.g. "BudgetLines"
// transcribed as one token on a real call), not just one-or-more.
const SELF_ID_PATTERN = new RegExp(`budget\\s*(?:${callParties.BUSINESS_NAME_ALT})\\b`, 'i');

// First-person self-introduction cues that make a nearby "Budget Blinds" mention
// trustworthy as a team member self-ID (see header comment item 11 - a plain mention
// of the business name on its own isn't enough, since an automated third-party IVR can
// say it too, e.g. "you have reached the budget blinds dedicated support line").
const SELF_ID_CUE = /\b(this is|i'm|i am|my name is|calling on behalf of|giving(?: you)? a call on behalf of|giving(?: you)? a call from|reaching out on behalf of|calling from|speaking with|on behalf of)\b/i;

// True if `text` contains a "Budget Blinds"/"Budget Lines" mention that reads as the
// speaker's OWN introduction rather than a third party merely referencing the business
// name (see header comment item 11, found on a real call to 866-260-7521 where an
// automated vendor-support recording's own script - "you have reached the budget
// blinds dedicated support line" - matched the old pattern on its own and got the
// entire automated recording mislabeled as the team member). Requires a first-person
// cue (SELF_ID_CUE) within a short window of the mention, or the narrower "___ with
// Budget Blinds" self-intro form (e.g. "Emily with Budget Blinds") immediately before
// it - "with" alone is a much weaker signal than the other cues, so it's only trusted
// right up against the mention rather than anywhere in the wider window.
function hasSelfIntroduction(text) {
    if (!text) return false;
    const mentionPattern = new RegExp(SELF_ID_PATTERN.source, 'gi');
    let match;
    while ((match = mentionPattern.exec(text))) {
          const windowStart = Math.max(0, match.index - 60);
          const windowEnd = Math.min(text.length, match.index + match[0].length + 60);
          if (SELF_ID_CUE.test(text.slice(windowStart, windowEnd))) return true;

      const immediatelyBefore = text.slice(Math.max(0, match.index - 15), match.index);
          if (/\bwith\s*$/i.test(immediatelyBefore)) return true;
    }
    return false;
}

// Budget Blinds' own standard phone greeting ("It's a great day here at Budget
// Blinds, this is ___") matched independent of how the business name itself gets
// transcribed (see header comment item 12 - GoTo's speech-to-text rendered it as
// "Bunch of Lines" on one real call, which SELF_ID_PATTERN's "budget blinds/lines"
// wording doesn't cover at all, but the surrounding script phrasing is a reliable
// team-member signal on its own).
const GREETING_SCRIPT_PATTERN = /\bit'?s a (great|good) day here at\b/i;

// Phrases a Budget Blinds team member says that a real customer describing their own
// problem essentially never would - checking an account/order/file, placing someone
// on hold, or arranging a shipment (see header comment item 12, confirmed on two real
// calls, 916-410-1621, where neither call ever said the business name at all and the
// order-of-speech fallback guessed backwards on both).
const SERVICE_REP_PATTERNS = [
    /\bmay i (place|put) you on hold\b/i,
    /\blet me see if (he|she|they)'?s? available\b/i,
    /\blet me (pull up|take a look at|look at|check) (your|that|the) (file|account|order)\b/i,
    /\bdirect ship order\b/i,
    /\bcall me back if\b/i,
  ];

// True if `text` contains a reliable signal that this channel is the Budget Blinds
// team member: their own self-introduction (hasSelfIntroduction), the standard
// greeting script regardless of business-name mishearing (GREETING_SCRIPT_PATTERN),
// or one of the service-rep-only phrases (SERVICE_REP_PATTERNS). Tried before ever
// falling back to the less reliable order-of-first-utterance heuristic in
// inferChannelRoles below.
function hasTeamMemberSignal(text) {
    if (!text) return false;
    if (hasSelfIntroduction(text)) return true;
    if (GREETING_SCRIPT_PATTERN.test(text)) return true;
    return SERVICE_REP_PATTERNS.some((pattern) => pattern.test(text));
}

// Labels each channel number as a team member or "Customer" for one leg's transcript.
// Tries the content-based signals FIRST (see header comment above - far more reliable
// than direction, and works even when `direction` metadata never arrived), falling
// back to the order-of-first-utterance + call-direction heuristic only when neither
// channel matches any of them. Returns {} (no labels) if there's only one channel with
// any speech at all, or if roles genuinely can't be inferred - callers should fall
// back to generic "Channel N" labels in that case rather than guessing.
// Labels no longer use this. Speaker roles come from GoTo channel and
// participant data in callParties.channelRole. Talk order is not a role.
function inferChannelRoles(utterances, direction) {
    const channelsInOrder = [];
    for (const u of utterances) {
          if (!channelsInOrder.includes(u.channel)) channelsInOrder.push(u.channel);
          if (channelsInOrder.length >= 2) break;
    }
    if (channelsInOrder.length < 2) return {};

  const [first, second] = channelsInOrder;

  const textByChannel = {};
    for (const u of utterances) {
          textByChannel[u.channel] = `${textByChannel[u.channel] || ''} ${u.text}`;
    }
    const signalChannels = channelsInOrder.filter((c) => hasTeamMemberSignal(textByChannel[c] || ''));
    if (signalChannels.length === 1) {
          const teamMemberChannel = signalChannels[0];
          const customerChannel = teamMemberChannel === first ? second : first;
          return { [teamMemberChannel]: 'TeamMember', [customerChannel]: 'Customer' };
    }

  // Fallback: order-of-first-utterance + call-direction heuristic. Only trustworthy
  // when direction is definitively known, and even then has now been seen to guess
  // wrong on real calls in both directions (see header comment item 12) - kept only
  // as a last resort for calls with no other signal at all, and still skipped
  // entirely rather than guessing when direction itself isn't reliably known.
  if (direction !== 'OUTBOUND' && direction !== 'INBOUND') return {};
    const teamMemberChannel = direction === 'OUTBOUND' ? second : first;
    const customerChannel = teamMemberChannel === first ? second : first;
    return { [teamMemberChannel]: 'TeamMember', [customerChannel]: 'Customer' };
}

// Known GoTo speech-to-text mishearings of a real team member's name, confirmed
// against real calls (2026-07-21) - the same phenomenon documented above for "Budget
// Blinds" being misheard as "Budget Lines," just on a person's name instead. Only used
// as a last-resort name source (see extractSelfStatedTeamMemberName below) when Call
// History never backfilled a confirmed name for this leg at all - if we already have a
// name from Call History, that's always used instead and this never runs.
const KNOWN_NAME_MISHEARINGS = { christine: 'Kristine', gaila: 'Gala', gayla: 'Gala' };

// Looks for the team member's own self-introduction ("this is ___" / "my name is
// ___") in their labeled channel's speech, as a last-resort name source when Call
// History never supplied one for this leg (see header comment item 11 - found on a
// real call, 866-260-7521, where Call History's correlation never linked to this leg
// at all, leaving nothing to correct GoTo's mis-transcribed "Christine" against).
// Returns null if no self-introduction phrase is found.
function extractSelfStatedTeamMemberName(utterances, roles) {
    const teamMemberChannelKey = Object.keys(roles).find((ch) => roles[ch] === 'TeamMember');
    if (teamMemberChannelKey === undefined) return null;
    const text = utterances
      .filter((u) => String(u.channel) === teamMemberChannelKey)
      .map((u) => u.text)
      .join(' ');
    // Case-insensitive (fixed 2026-07-23: a capitalized "This is Christine." at the
  // start of a new sentence - e.g. "...How can I help you? This is Christine." split
  // across two sentences - was missed by an earlier case-sensitive version of this
  // regex, which only matched a lowercase mid-sentence "this is").
  const match = text.match(/\bthis is ([A-Za-z][a-zA-Z']+)\b/i) || text.match(/\bmy name is ([A-Za-z][a-zA-Z']+)\b/i);
    if (!match) return null;
    const stated = match[1];
    return KNOWN_NAME_MISHEARINGS[stated.toLowerCase()] || stated;
}

// Formats one leg's transcript as an array of { seconds, label, text } rows. seconds is
// elapsed time since the FIRST utterance in this leg (so it resets to 0 per leg of a
// transferred/parked call, rather than being a raw/meaningless timestamp). label is the
// team member's actual name (falling back to a self-stated name from the transcript,
// then to "Team Member", if we don't have one on file for this leg), "Customer", or
// "Channel N" when we can't infer roles at all (see inferChannelRoles). Shared by
// buildConversationText (what gets sent to the model) and formatTranscriptForDoc (what
// gets written into the Google Doc), so both always show the exact same labeling.
function chainInTimeOrder(csrChain) {
  return [...(csrChain || [])].sort((a, b) => String(a.enteredAt || '').localeCompare(String(b.enteredAt || '')));
}

function enteredAtMs(entry) {
  if (!entry || !entry.enteredAt) return null;
  const ms = new Date(entry.enteredAt).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function legStartMsOf(leg) {
  if (!leg || !leg.callCreated) return null;
  const ms = new Date(leg.callCreated).getTime();
  return Number.isFinite(ms) ? ms : null;
}

// Picks the team member name active at one utterance's moment in time.
// Inbound: walk enteredAt. A warm transfer inside one leg pushes another csrChain
// entry instead of overwriting, and a line is attributed to the last member who
// had already joined. One entry, or a missing callCreated, uses the last entry.
// Outbound is different. The dialer is the earliest chain entry (the first name
// on the team-member path). A later name that GoTo listed before anyone on the
// team side had spoken is not a handoff — 2026-10-30, Emily Kingdon -> Joshua
// Simington, both already on the chain when Emily said "my name is Emily", and
// the old walk labeled every team line with the chain tail. A later member is
// used only once their enteredAt is after that first team utterance.
function outboundTeamMemberName(csrChain, leg, utterance, firstTeamAbsMs) {
  const ordered = chainInTimeOrder(csrChain);
  const dialer = ordered[0];
  if (!dialer) return null;
  const legStartMs = legStartMsOf(leg);
  if (legStartMs == null) return dialer.name;
  const utteranceAbsMs = legStartMs + (Number(utterance.startTimeMs) || 0);
  let active = dialer;
  for (const entry of ordered.slice(1)) {
    const enteredMs = enteredAtMs(entry);
    if (enteredMs == null || firstTeamAbsMs == null) continue;
    if (!(enteredMs > firstTeamAbsMs)) continue;
    if (enteredMs <= utteranceAbsMs) active = entry;
  }
  return active.name;
}

// A self-introduction beats chain order. It stays in effect until a later chain
// member joins after that sentence (a real handoff) or a newer introduction.
function nameAfterOutboundIntro(csrChain, leg, utterance, introName, introAbsMs) {
  if (!introName) return null;
  const legStartMs = legStartMsOf(leg);
  const utteranceAbsMs = legStartMs == null ? null : legStartMs + (Number(utterance.startTimeMs) || 0);
  if (legStartMs == null || introAbsMs == null || utteranceAbsMs == null) return introName;
  let handoff = null;
  for (const entry of chainInTimeOrder(csrChain).slice(1)) {
    const enteredMs = enteredAtMs(entry);
    if (enteredMs == null || !(enteredMs > introAbsMs)) continue;
    if (enteredMs <= utteranceAbsMs) handoff = entry;
  }
  return handoff ? handoff.name : introName;
}

function teamMemberNameForUtterance(csrChain, leg, utterance, firstTeamAbsMs) {
  if (!csrChain.length) return null;
  if ((leg && leg.direction) === 'OUTBOUND' && csrChain.length > 1) {
    return outboundTeamMemberName(csrChain, leg, utterance, firstTeamAbsMs);
  }
  if (csrChain.length === 1) return csrChain[0].name;

  const legStartMs = legStartMsOf(leg);
  if (legStartMs == null) return csrChain[csrChain.length - 1].name;

  const utteranceAbsMs = legStartMs + (utterance.startTimeMs || 0);
  let active = csrChain[0];
  for (const entry of csrChain) {
    const enteredMs = enteredAtMs(entry);
    if (enteredMs != null && enteredMs <= utteranceAbsMs) active = entry;
  }
  return active.name;
}

// "Josh?" on a vendor menu is the person who placed the outbound call, not a customer.
function chainClaimsSpokenName(csrChain, text) {
  const spoken = String(text || '').trim().replace(/[?.!,]+$/g, '').toLowerCase();
  if (!spoken || /\s/.test(spoken)) return false;
  return (csrChain || []).some((entry) => {
    const first = String(entry.name || '').trim().split(/\s+/)[0].toLowerCase();
    if (!first) return false;
    if (first === spoken) return true;
    return first === 'joshua' && spoken === 'josh';
  });
}

function roleOnChannel(assignment, channel, leg) {
  return Object.prototype.hasOwnProperty.call(assignment.roles, Number(channel))
    ? assignment.roles[Number(channel)]
    : callParties.channelRole(channel, leg);
}

// Known prompts stay Recording. A continuation of the prompt on that same
// channel (lowercase fragment, or "line assisting another customer") inherits
// Recording. Once a live team member has spoken on the channel, only a known
// prompt is relabeled — "you have reached the wrong franchise" stays theirs.
function nextUtteranceOnChannel(utterances) {
  const next = new Map();
  const lastIndex = new Map();
  utterances.forEach((utterance, index) => {
    const channel = Number(utterance.channel);
    if (lastIndex.has(channel)) next.set(lastIndex.get(channel), index);
    lastIndex.set(channel, index);
  });
  return next;
}

const RECORDING_CLOSER = /^\s*(?:thanks|thank you)[.!]?\s*$/i;

function recordingIndexesFor(utterances, assignment, book, leg, closerIndexes) {
  const recording = new Set();
  const live = new Set();
  const last = new Map();
  const nextOnChannel = nextUtteranceOnChannel(utterances);
  const greetingSpan = callParties.preBeepGreetingIndexes(utterances, book, leg);
  utterances.forEach((utterance, index) => {
    const channel = Number(utterance.channel);
    const role = roleOnChannel(assignment, channel, leg);
    const known = callParties.isKnownPromptPhrase(utterance.text, book)
      || callParties.isTranscriptRecordingPhrase(utterance.text);
    const system = callParties.isSystemRecordingUtterance(utterance.text, book);
    const closure = callParties.isOfficeClosureLine(
      utterance.text,
      book,
      leg,
      role,
      live.has(channel),
    );
    const previous = last.get(channel);
    const nextIndex = nextOnChannel.get(index);
    const splitMenu = callParties.isSplitMenuFragment(
      utterance,
      nextIndex == null ? null : utterances[nextIndex],
      book,
    );
    const continues = Boolean(previous
      && previous.recording
      && callParties.continuesRecordingPrompt(previous.utterance, utterance, book));
    // "Thank you." right after a queue or voicemail prompt is the prompt closing,
    // even when an earlier fragment on this channel was mistaken for a person.
    const closesVoicemailPrompt = continues
      && callParties.isQueueOrVoicemailCue(previous.utterance.text)
      && RECORDING_CLOSER.test(utterance.text);
    const continuation = continues && (!live.has(channel) || closesVoicemailPrompt);
    const carrierFollowup = Boolean(previous
      && callParties.continuesCarrierIntercept(previous.utterance, utterance));
    const asRecording = known
      || closure
      || splitMenu
      || closerIndexes.has(index)
      || greetingSpan.has(index)
      || role === 'system'
      || (!live.has(channel) && system)
      || continuation
      || carrierFollowup;
    if (asRecording) {
      recording.add(index);
      last.set(channel, { recording: true, utterance });
      return;
    }
    last.set(channel, { recording: false, utterance });
    if (role === 'team') live.add(channel);
  });
  return recording;
}

// Labels start from GoTo's channel and participant data (callParties.channelRole).
// A team self-introduction that contradicts that map corrects the whole channel
// (callParties.channelRolesForLeg). Talk order is not a role. A known greeting,
// hold message, or voicemail greeting is "Recording" even when it says a name.
function formatLegTranscript(leg) {
  const utterances = normalizeTranscript(leg.transcript);
  if (!utterances.length) return [];

  const book = roster.getRoster();
  const csrChain = leg.csrChain || [];
  const startMs = utterances[0].startTimeMs || 0;
  const assignment = callParties.channelRolesForLeg(utterances, leg, book);
  if (assignment.corrected) {
    const why = assignment.reason === 'external-greeting' ? 'an external business greeting' : 'a team self-introduction';
    console.log(
      `Speaker channels corrected from ${why} on channel ${assignment.teamChannel}`
      + ` (direction ${leg.direction || 'unknown'}, recording ${leg.recordingId || 'n/a'}).`,
    );
  }
  const closerIndexes = inboundRecordingCloserIndexes(utterances, assignment.roles, book, leg.direction);
  const recordingIndexes = recordingIndexesFor(utterances, assignment, book, leg, closerIndexes);
  const legStartMs = legStartMsOf(leg);
  let firstTeamAbsMs = null;
  if (leg.direction === 'OUTBOUND' && legStartMs != null) {
    utterances.forEach((utterance, index) => {
      if (recordingIndexes.has(index)) return;
      const role = roleOnChannel(assignment, utterance.channel, leg);
      const loneName = role === 'customer' && chainClaimsSpokenName(csrChain, utterance.text);
      if (role !== 'team' && !loneName) return;
      const abs = legStartMs + (Number(utterance.startTimeMs) || 0);
      if (firstTeamAbsMs == null || abs < firstTeamAbsMs) firstTeamAbsMs = abs;
    });
  }
  let introName = null;
  let introAbsMs = null;

  return utterances.map((u, index) => {
    const seconds = Math.max(0, Math.round((u.startTimeMs - startMs) / 1000));
    if (recordingIndexes.has(index)) {
      return { seconds, label: 'Recording', text: u.text };
    }
    const role = roleOnChannel(assignment, u.channel, leg);
    let label;
    const loneName = role === 'customer'
      && leg.direction === 'OUTBOUND'
      && chainClaimsSpokenName(csrChain, u.text);
    if (role === 'team' || loneName) {
      const chainName = teamMemberNameForUtterance(csrChain, leg, u, firstTeamAbsMs);
      if (leg.direction === 'OUTBOUND') {
        const spoken = callParties.speakerFromSelfIntroduction(u.text, book);
        const abs = legStartMs == null ? null : legStartMs + (Number(u.startTimeMs) || 0);
        if (spoken && spoken.name && chainName) {
          introName = spoken.name;
          introAbsMs = abs;
        }
        const introduced = nameAfterOutboundIntro(csrChain, leg, u, introName, introAbsMs);
        label = introduced || chainName || 'Team Member';
      } else {
        label = chainName || 'Team Member';
      }
    } else if (role === 'customer') {
      label = 'Customer';
    } else if (role === 'system') {
      label = 'Recording';
    } else {
      label = `Channel ${u.channel}`;
    }
    return { seconds, label, text: u.text };
  });
}

// Concatenates every leg's transcript rows, in chronological order by the leg's own
// callCreated timestamp, across the whole interaction.
function allTranscriptRows(legRecords) {
    const ordered = [...legRecords].sort((a, b) =>
          (a.callCreated || '').localeCompare(b.callCreated || '')
                                           );
    const rows = [];
    for (const leg of ordered) {
          for (const row of formatLegTranscript(leg)) rows.push(row);
    }
    return rows;
}

// Plain-text "[Ns] Label: text" lines, one per transcript row, for the model.
function buildConversationText(rows) {
    return rows.map((r) => `[${r.seconds}s] ${r.label}: ${r.text}`).join('\n');
}

// Same rows as buildConversationText, but HTML-escaped and wrapped as <p> tags for
// direct inclusion in the transcript+summary Google Doc (see
// driveClient.createTranscriptDoc / interactions.js finalizeInteraction).
function escapeHtml(text) {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
}

// Re-runs masking so a path that did not go through recordTranscript (admin reprocess)
// still cannot send or store raw card text. Nothing is ever withheld.
function applyCardGuard(legRecords) {
    let review = false;
    const guarded = (legRecords || []).map((leg) => {
          const result = cardRedact.redactTranscript(leg && leg.transcript);
          const legMasked = Boolean(result.masked || (leg && leg.cardMasked));
          return { ...leg, transcript: result.transcript, cardReview: false, cardMasked: legMasked, cardFlagged: legMasked };
    });
    return { legRecords: guarded, review };
}

function formatTranscriptForDoc(legRecords) {
    const guard = applyCardGuard(legRecords);
    const rows = allTranscriptRows(guard.legRecords);
    if (!rows.length) return '<p><i>No transcript was available for this call.</i></p>';

  return rows
      .map((r) => `<p><b>[${r.seconds}s] ${escapeHtml(r.label)}:</b> ${escapeHtml(r.text)}</p>`)
      .join('\n');
}

// Matches an explicit hold-related phrase - NOT just a pause or a short "let me
// check" moment, only a line that actually says someone is being placed on hold (see
// header comment item 12, per Joshua's request that summaries note hold time). A
// normal brief silence while someone looks something up is not reported as a hold;
// only this kind of explicit phrase triggers detectHoldPeriods below.
const HOLD_REQUEST_PATTERN = /\b(may i (place|put) you on hold|please hold|(can|could) you hold|hold (on|please|for a (moment|second|minute))|(one|just a) (moment|second|minute)(,| )please|bear with me)\b/i;

// Scans the labeled transcript rows for an explicit hold request and estimates how
// long the hold lasted. The actual silence usually doesn't start on the very next
// line (a quick "okay" or "thank you" often follows before the line actually goes
// quiet), so this looks a few rows ahead of the hold-request line for the first real
// gap of at least 10 seconds between consecutive rows, and reports that as the hold's
// duration. Returns [] if no hold was detected.
const HOLD_MIN_GAP_SECONDS = 10;
const HOLD_LOOKAHEAD_ROWS = 6;
function detectHoldPeriods(rows) {
    const holds = [];
    for (let i = 0; i < rows.length; i++) {
          if (!HOLD_REQUEST_PATTERN.test(rows[i].text)) continue;
          const searchLimit = Math.min(rows.length - 1, i + HOLD_LOOKAHEAD_ROWS);
          for (let j = i; j < searchLimit; j++) {
                  const durationSeconds = rows[j + 1].seconds - rows[j].seconds;
                  if (durationSeconds >= HOLD_MIN_GAP_SECONDS) {
                            holds.push({ startSeconds: rows[j].seconds, durationSeconds });
                            break;
                  }
          }
    }
    return holds;
}

// Builds the "Hold periods detected: ..." context line for the model from
// detectHoldPeriods' output, or null if there were none (in which case no hold-related
// line is added to the context at all, and the SYSTEM_PROMPT instruction tells the
// model not to mention holds when this is absent).
function formatHoldContextLine(holds) {
    if (!holds.length) return null;
    const parts = holds.map(
          (h) => `placed on hold for about ${h.durationSeconds}s starting at ${h.startSeconds}s into the call`
        );
    return `Hold periods detected: ${parts.join('; ')}.`;
}

// Inbound only. The first chain member's only live lines are a hold request, and
// a later member is on the chain. Post-hold work (often only on the customer
// channel after the transfer) belongs to the later member. Outbound dialer
// rules are untouched: this returns null for OUTBOUND.
function holdHandoffCredit(rows, csrPath, direction) {
  if (direction === 'OUTBOUND') return null;
  const names = [];
  for (const entry of csrPath || []) {
    const name = pathName([entry], 'first');
    if (!name) continue;
    if (names.some((existing) => existing.toLowerCase() === name.toLowerCase())) continue;
    names.push(name);
  }
  if (names.length < 2) return null;
  const teamLabels = new Set(names.map((name) => name.toLowerCase()));
  teamLabels.add('team member');
  const teamRows = (rows || []).filter((row) => (
    row && teamLabels.has(String(row.label || '').toLowerCase()) && String(row.text || '').trim()
  ));
  if (!teamRows.length) return null;
  if (!teamRows.every((row) => HOLD_REQUEST_PATTERN.test(row.text))) return null;
  const holdAt = Math.max(...teamRows.map((row) => Number(row.seconds) || 0));
  const customerAfter = (rows || []).some((row) => (
    row && row.label === 'Customer' && (Number(row.seconds) || 0) > holdAt && String(row.text || '').trim()
  ));
  if (!customerAfter) return null;
  return { from: names[0], to: names[names.length - 1] };
}

function formatHoldHandoffLine(handoff) {
  if (!handoff) return null;
  return `Post-hold credit: ${handoff.from} only asked the caller to hold. ${handoff.to} is the team member who joined after the hold. Attribute scheduling and everything after the hold to ${handoff.to}. Do not credit that work to ${handoff.from}.`;
}

// Free-form call summary instructions (see header comment item 9 - FORMAT REDESIGN,
// 2026-07-21). Replaced the earlier three-rigid-category design: rather than picking
// between fixed templates, the model just describes what happened, as accurately and
// completely as the call warrants.
// Spellings only. Do not put a sample call in the prompt — a concrete example has
// been copied into real summaries before (see header item 5).
const KNOWN_TEAM_NAME_RULE = 'Known team-member spellings, used only when Caller identity or the transcript identifies that same person (never rename a different speaker to one of these): Joshua Simington, Emily Kingdon, Will Maldonado, Heather Ubaldo, Jodi Grace, James Bullock. When this team\'s James is identified, his name is James Bullock.';

const SYSTEM_PROMPT = `You summarize customer phone calls for a Budget Blinds franchise CRM. You will be given call metadata and a speaker-labeled transcript. Speaker labels are already assigned from the phone system's channel and participant data: a team member's name or "Team Member", "Customer", "Recording" (a known system greeting, hold message, or voicemail greeting), or "Channel N" when the phone system did not identify that side. Do not swap labels based on who spoke first, and do not rename a speaker from a word in the transcript. A "Recording" line is never a live person, even if the recording says someone's name.

Do not assume the outside party is a customer. Use a Caller identity line when one is present: that name and role are who is on the phone, and you must not call them the customer. If no Caller identity is present, call the outside party the customer only when the call is actually a customer or prospect. A coworker (designer, installer, or office staff) calling from a customer's house is that coworker. The homeowner they mention is a third party who is not on the phone.

The metadata includes fixed facts: direction, whether the call was answered, the team member names, and the customer phone number. Do not change those facts. If the Answered fact says no representative joined the call, describe the queue or voicemail and any message the caller left, including what they asked for and any callback number. Do not describe a live conversation with staff. If the Answered fact says the transcript is a two-sided conversation, describe that conversation and do not write that the call was not answered. If Answered is unknown, do not claim that the call was not answered.

Treat the speaker labels as ground truth. Do not swap who did something because of who talked first, or because a line sounds like the other role, and do not rename a labeled speaker from a word in the transcript. Attribute each action to the labeled speaker who said they would do it. Do not invent a role-reversed commercial relationship: the labeled team member (Budget Blinds) sends the service order and warranty paperwork, and the customer signs it and pays. Never write that the customer will send a service order for a team member to sign or pay. Never describe the team member as the person whose product failed when the Customer lines are the ones describing that problem.

Each transcript line is prefixed with "[Ns]" - the number of seconds into the call that line started.

Write a plain-language summary of what actually happened on this call - not a fixed template, just an accurate account of the conversation. Use as many or as few sentences as the call actually needs (a single short sentence is fine for a quick callback; a fuller paragraph is fine for a detailed booking or a complicated issue). Do not force the call into a category, and do not add a header or label announcing what "type" of call this was - just describe it. Do not open the summary with a raw transcript fragment or a quote of the first line. Start with a sentence about who called whom and what happened.

Do not invent details, quotes, prices, products, addresses, appointments, or phone numbers that are not in the metadata or the transcript. Attribute each statement to the speaker who said it. Use a personal name only when the metadata or the transcript gives it.

Never invent a team member's name from the company name. "Budget Blinds" and mishearings of it (Lines, Lions, Blends, Blind) are the business, not a person. If Team Member(s) is unknown, say "a team member" only when a live person on the team side spoke. A line labeled Recording is not that person. An out-of-office, holiday, training, hours, or other recorded office greeting, and a carrier intercept, are recordings. A fragment of that greeting, a patience or thank-you line, and a goodbye in the recording are the recording. Do not say a team member answered, informed, confirmed, or acknowledged the caller, and do not say the customer expressed gratitude or said goodbye, when no live team member spoke.

Keep every concrete detail the call actually contained, stated plainly and exactly rather than rounded off or compressed:
- The exact number of windows/doors mentioned and the product(s) discussed together in one clause (e.g. "15 windows, roller shades" - never split the count off on its own like "15.").
- If an appointment was booked, confirmed, moved, or cancelled: the exact date, and the FULL time window discussed (e.g. "3:30-4:00 PM arrival", not just the start time), and who the designer/installer is, if named. If nothing was actually booked or changed (e.g. the customer just checked on an existing appointment and nothing moved), say that plainly rather than describing it as a new booking.
- The address/location, if given.
- Any order, product, or reference number mentioned, and what the customer said was broken or not working, if this was a product issue - plus whether photos/video were requested and whether anything was escalated (and to whom).
- Lead source (how they heard about Budget Blinds), if mentioned.
- Any follow-up action that's still needed.

If a detail wasn't mentioned, simply leave it out rather than writing "Not mentioned" as filler - only call out something as missing if the absence itself matters (e.g. the customer never gave a callback number and clearly should have).

IMPORTANT - identifying the customer: never treat a city, region, or business Caller ID (e.g. "Rancho Cordova / East Elk Grove (RC)") as the customer's real name. Only use a real personal name for the customer when the caller states it or confirms it. If the team member asks whether the caller is a specific person ("is this Rick?") and the caller confirms ("yes it is", "yes"), that confirmed name is the customer, even when an earlier unclear line sounded like someone else. A Caller ID that is itself a personal name (RICHARD BROWN) may corroborate that confirmation. Rick and Richard are the same person when the call confirms it. If no real name was stated or confirmed, refer to the customer by their phone number instead of guessing. Someone the caller says they are meeting, or who will visit them, is not the caller: a designer such as Heather, "appointment with Heather", or "meeting with her" is that other person. When a team member confirms they are the person the caller asked for ("that would be me", "it's me", "yes it is") and a name comes right after that confirmation ("that would be me, Karen"), that name is the customer's, not the team member's. Do not rename the team member to it.

IMPORTANT - never invent a phone number: only ever write a phone number that appears EXACTLY as given in the "Customer phone number" metadata line, or that the customer explicitly states themselves in the transcript. If the metadata says the number is unknown and no number was ever spoken in the transcript, just don't include a number - never reuse a callback number the team member recites for someone else, or any other unrelated number, as if it were the customer's own.

IMPORTANT - a one-sided transcript is still a transcript: if the transcript is just an automated voicemail greeting followed by the team member leaving a message (no customer speech at all), that is NOT "no transcript available" - summarize what the team member said in the message (who they were trying to reach, what it was about, any callback info given). Only say a transcript was unavailable if the transcript section given to you is truly empty (no lines at all).

IMPORTANT - vendor/solicitation calls are not customer calls: if the caller is clearly a vendor, salesperson, recruiter, advertiser, or other outside business calling to sell or pitch something TO Budget Blinds (rather than asking about window treatments themselves), do not refer to them as "the customer" anywhere in the summary. Identify the caller by their actual name and company if stated (e.g. "Natalie from Clear Channel Outdoor"), and describe plainly what they were soliciting and what was said - do not frame it as a customer inquiry.

IMPORTANT - who called whom: the metadata includes this call's direction. OUTBOUND means a Budget Blinds team member placed this call to the other party's number - never describe an outbound call as something the other party initiated (e.g. never say "the customer called" for an outbound call). The first person in the team member path is the one who placed an outbound call. Later names are later hops, not the person who dialed. INBOUND means the outside party called Budget Blinds. Call that person the customer only when they are a customer or prospect, not when Caller identity names a team member. Also always use the times exactly as given in the metadata (they're already in the correct local time) - never do your own timezone conversion or restate a time differently than given.

IMPORTANT - supplier/vendor support calls (the reverse case): sometimes this call is Budget Blinds contacting - or being contacted back by - an outside supplier or vendor's OWN support/order line about a problem with an order Budget Blinds placed with them (e.g. missing or incorrect parts in a shipment). In this scenario Budget Blinds is the one being served, not the customer described elsewhere in these instructions. Identify the external party by their real name and company if stated (e.g. "Jackie from Custom Browns Group"), describe the order/shipment problem as Budget Blinds' own issue rather than a customer's, and read the transcript literally to determine which side actually reported the problem - do not assume the external party is the one with the complaint just because that's the more common pattern; a Budget Blinds team member can be the one describing what's wrong with a shipment they received.

IMPORTANT - automated systems are not customers: if the "Customer"-labeled channel is clearly an automated phone system, IVR menu, or hold-queue recording (menu options, "press one," hold-time announcements, a scripted greeting) rather than a live person, describe it as such (e.g. "an automated support line" or "the hold system") rather than treating it as a customer. This is common when a Budget Blinds team member calls an outside vendor's own support line, and there may be no real third-party "customer" on the call at all. Lines labeled Recording — "thank you for calling", "press one", "estimated wait time", "save your place in line", "welcome to Bright", "when you have finished recording, you may hang up" — are never the customer. A call that is a team member waiting on a vendor menu or hold queue is a hold call: say they were on hold, and do not say the customer explained the menu, the portal, or the wait time. Words the team member says to someone who is not on the phone, while that hold is playing, are still the team member on a hold call.

IMPORTANT - hold time: if the metadata includes a "Hold periods detected" line, mention in the summary that the caller was placed on hold and roughly how long it lasted (e.g. "the customer was placed on hold for about 45 seconds while ___ checked on availability"). If that line is absent, don't mention holds at all - don't guess at a hold happening just because there was a pause in the transcript.

IMPORTANT - post-hold credit: if the metadata includes a "Post-hold credit" line, follow it. The team member who only asked the caller to hold did not do the scheduling or other work after the hold. Attribute that later work to the team member named on the Post-hold credit line.

${KNOWN_TEAM_NAME_RULE}`;

// Used when the other party is a coworker. The customer prompt above is not sent.
const INTERNAL_SYSTEM_PROMPT = `You summarize internal phone calls for a Budget Blinds franchise. The other party is a team member (designer, installer, or office staff), not a customer. Speaker labels are already assigned: a team member's name, the other party's name and role when known, otherwise "Customer" (on this call that label is a coworker, so never call them the customer), "Recording", or "Channel N". Do not swap labels based on who spoke first. A "Recording" line is never a live person.

The metadata includes fixed facts: this is an internal team call, the direction, whether it was answered, the team member path, and the Caller identity (name and role) when known. Do not change those facts. Use the Caller identity name and role. If their name is unknown, say "a team member". Never invent a name from "Budget Blinds". When a role is present, include it the first time you name that person, in the form "Name (role)".

Write a plain-language summary of the conversation between coworkers. Use as many or as few sentences as the call needs. Do not open with a transcript quote. Start with who called whom and what they decided or discussed. Do not add a "Call type" line or any other header or label.

Do not frame this as a customer call. Do not say "the customer's needs", "the customer called", or give the person on the phone customer next steps. If they discuss a customer, that customer is a third party who is not on the call: name that person and what the team agreed to do for them. Appointments, measurements, installs, invoices, and paperwork can come up; attribute them to the person the call says they belong to, not to the coworker on the phone unless the coworker is that person.

Do not invent details, quotes, prices, products, addresses, or appointments that were not said. Attribute each statement to the speaker who said it. Keep every concrete detail the call contained (dates, arrival windows, addresses, order or reference numbers, dollar amounts, product names). If a detail was not mentioned, leave it out. Only write a phone number that appears in the metadata or was spoken in the transcript. OUTBOUND means the first person in the team member path placed the call; do not describe it as the other party calling in. Use the times exactly as given.

A one-sided transcript is still a transcript: summarize the message that was left. Only say a transcript was unavailable if there are no lines at all. If a "Hold periods detected" line is present, mention the hold and about how long it lasted. If that line is absent, do not mention a hold.

${KNOWN_TEAM_NAME_RULE}`;

// Used when the other party is a vendor, supplier, or someone selling to the office.
const VENDOR_SYSTEM_PROMPT = `You summarize vendor and supplier phone calls for a Budget Blinds franchise. The other party is a manufacturer, fabricator, sales rep, finance company, or other business — not a customer or prospect asking for window treatments. Speaker labels are already assigned: a team member's name, "Customer" (that label is the outside party — call them by name and company, never "the customer"), "Recording", or "Channel N". Do not swap labels. A "Recording" line is never a live person. A vendor menu, hold queue, or "dedicated support line" is the vendor's phone system.

The metadata call type is fixed. Do not change it. Do not add a "Call type" line.

Write a plain-language summary of the vendor conversation: orders, pricing, backorders, shipments, accounts, invoices, or what they were pitching. Name the person and company when stated. Budget Blinds is the customer of this vendor, so a missing or wrong shipment is Budget Blinds' issue with the vendor. Do not invent a homeowner, a consultation, or customer next steps unless a specific end customer was actually discussed as a third party.

Keep every concrete detail (PO numbers, order numbers, dates, amounts, ETAs, product names). Do not invent a phone number or any other detail that was not said. Attribute each statement to the speaker who said it. OUTBOUND means the team member placed the call to the vendor. Use the times exactly as given. A one-sided transcript, including a team member waiting on a vendor menu, is still a transcript: say they were on hold or left a message, and do not pretend the recording explained the order. A language menu, branch greeting ("you've reached"), or holiday closure is the other party's phone system, not the team member who dialed. The person who answers that greeting is the outside party. A carrier intercept ("unable to accept calls", "the number you have dialed") is a phone-company recording, not the customer, and it did not apologize or explain anything. If a "Hold periods detected" line is present, mention it. If it is absent, do not invent a hold.

${KNOWN_TEAM_NAME_RULE}`;

const UNKNOWN_TYPE_RULES = `Decide the call type before you summarize. The first line of your reply must be exactly one of these four lines:
Call type: Customer
Call type: Internal team
Call type: Vendor
Call type: Other

Customer includes a prospect asking about window treatments, and it is the default when the other party is not clearly a coworker or a vendor. Internal team means the other party works with Budget Blinds (designer, installer, office); do not call that person the customer, and if a customer is discussed they are a third party. Vendor means a manufacturer, supplier, sales rep, finance company, or someone selling to Budget Blinds; frame the summary around orders, pricing, backorders, shipments, accounts, or the pitch. Other means none of those is clear.

If you choose Customer, follow every customer-framing rule below and write the summary the way you would for a customer call. If you choose Internal team or Vendor, ignore instructions below that call the other party "the customer" or that describe a customer booking, and frame the summary as that call type. Still keep concrete details, the call direction, and the rule against inventing phone numbers. After the first line, do not add another type header.

`;

const UNKNOWN_SYSTEM_PROMPT = `${UNKNOWN_TYPE_RULES}${SYSTEM_PROMPT.replace(
  'Do not force the call into a category, and do not add a header or label announcing what "type" of call this was - just describe it.',
  'The call type was declared on your first line. Do not add a second type header.',
)}`;

// Builds the summary directly, without calling OpenAI at all, for a call with no
// transcript text whatsoever (see header comment item 10 - NO-TRANSCRIPT ATTRIBUTION +
// UTC-TIME FIX). There's no real conversation content for a model to summarize in this
// case anyway - it's pure metadata - so this generates the one sentence that's actually
// knowable directly from data that's already correct, rather than asking the model to
// guess at it (which produced two real bugs: describing an outbound call as something
// the customer did, and restating a raw UTC timestamp as if it were the correct local
// time).

// "Thank you." at the end of a queue script is not a person joining the call.
// The same words after a live team member has already spoken stay theirs,
// unless they close a queue or voicemail prompt (see recordingIndexesFor).
function inboundRecordingCloserIndexes(utterances, roles, book, direction) {
  if (direction === 'OUTBOUND') return new Set();
  const system = utterances.map((utterance) => callParties.isSystemRecordingUtterance(utterance.text, book));
  const closer = new Set();
  const channels = [];
  for (const utterance of utterances) {
    const channel = Number(utterance.channel);
    if (!channels.includes(channel)) channels.push(channel);
  }
  for (const channel of channels) {
    if (roles[channel] === 'customer') continue;
    let seenSystem = false;
    let seenLive = false;
    utterances.forEach((utterance, index) => {
      if (Number(utterance.channel) !== channel) return;
      if (system[index]) {
        seenSystem = true;
        return;
      }
      if (!seenLive && seenSystem && RECORDING_CLOSER.test(utterance.text)) {
        closer.add(index);
        return;
      }
      seenLive = true;
    });
  }
  return closer;
}

function rowsAreTwoSidedConversation(rows) {
    const substantive = (rows || []).filter((row) => (
          row && row.label && row.label !== 'Recording' && String(row.text || '').trim()
          && !String(row.label).startsWith('Channel ')
          && !(row.label !== 'Customer' && RECORDING_CLOSER.test(row.text))
    ));
    const customer = substantive.some((row) => row.label === 'Customer');
    const team = substantive.some((row) => row.label !== 'Customer');
    return customer && team;
}

function customerSpokeIn(rows) {
  return (rows || []).some((row) => row && row.label === 'Customer' && String(row.text || '').trim());
}

function customerLeftVoicemail(rows) {
  return (rows || []).some((row) => (
    row && row.label === 'Customer' && callParties.isSubstantiveCallerUtterance(row.text)
  ));
}

function hasLiveTeamSpeech(rows) {
  return (rows || []).some((row) => (
    row
    && row.label
    && row.label !== 'Recording'
    && row.label !== 'Customer'
    && !String(row.label).startsWith('Channel ')
    && String(row.text || '').trim()
    && !RECORDING_CLOSER.test(row.text)
  ));
}

// Inbound queue then voicemail: recordings plus the caller's message, and no
// live staff speech. A real two-sided conversation is not this, and a call the
// phone system says was answered is not this.
function inboundVoicemailKind({ rows, direction, answered, reachedVoicemail }) {
  if (answered === true || direction === 'OUTBOUND') return null;
  if (rowsAreTwoSidedConversation(rows)) return null;
  if (hasLiveTeamSpeech(rows)) return null;
  const customerSpoke = customerLeftVoicemail(rows);
  const book = roster.getRoster();
  const cued = (rows || []).some((row) => (
    row && row.label === 'Recording' && (
      callParties.isQueueOrVoicemailCue(row.text)
      || callParties.isClosureAnnouncement(row.text, book)
      || callParties.isCarrierIntercept(row.text)
      || callParties.isGreetingAnchor(row.text, book)
    )
  ));
  // A holiday or queue greeting with nobody on the line is still unanswered
  // when GoTo never raised a voicemail event.
  if (!(reachedVoicemail || cued)) return null;
  return customerSpoke ? 'message' : 'greeting';
}

function carrierInterceptCall(rows, direction) {
  if (direction !== 'OUTBOUND') return false;
  const carrier = (rows || []).some((row) => row && callParties.isCarrierIntercept(row.text));
  if (!carrier) return false;
  return !customerLeftVoicemail(rows);
}

function answeredFactLine(answered, twoSided, voicemailKind) {
    if (voicemailKind === 'message') {
          return 'Answered: no. No representative joined this call. The caller reached the queue and voicemail and left a message. Say that they left a voicemail, including what they asked for and any callback number they gave. Do not claim that anyone from the office joined the call. An out-of-office or holiday greeting is a recording, not a team member who answered or wished the caller well.';
    }
    if (voicemailKind === 'greeting') {
          return 'Answered: no. No representative joined this call. The caller reached the queue, voicemail, or an out-of-office greeting and did not leave a message. Do not describe a live conversation with staff. Do not say a team member answered, spoke, informed, confirmed, or acknowledged the caller. Do not say the customer expressed gratitude or said goodbye. A training announcement, a business-hours line, and any thank-you in the recording are the recording.';
    }
    if (twoSided) {
          return 'Answered: the transcript is a two-sided conversation. Describe what was said. Do not write that the call was not answered.';
    }
    if (answered === true) return 'Answered: yes';
    if (answered === false) {
          return 'Answered: no. The phone system shows no representative joined this call, and there is no two-sided conversation. Do not describe a live conversation with staff.';
    }
    return 'Answered: unknown. The phone system did not say whether the call was answered. Do not claim that the call was not answered.';
}

function pathName(csrPath, which) {
    if (!csrPath || !csrPath.length) return null;
    const raw = which === 'first' ? csrPath[0] : csrPath[csrPath.length - 1];
    const name = String(raw).replace(/\s*\([^)]*\)\s*$/, '').trim();
    if (!name || /^unknown$/i.test(name)) return null;
    return name;
}

function namedParty(partyName, partyRole, fallback) {
  if (!partyName) return fallback;
  return partyRole ? `${partyName} (${partyRole})` : partyName;
}

function recordingCaptured(hasRecording) {
  return Boolean(hasRecording);
}

function answeredAudioSentence(hasRecording) {
  if (recordingCaptured(hasRecording)) {
    return 'No transcript was available; the recording is in the Drive folder.';
  }
  return null;
}

function buildKnownPartyNoTranscriptSummary({
  csrPath, externalNumber, direction, callCreated, answered, callType, partyName, partyRole, hasRecording,
}) {
  const displayNumber = driveClient.formatPhoneForDisplay(externalNumber);
  const when = driveClient.formatPacific(callCreated);
  const lastTeamMember = pathName(csrPath, 'last');
  const originator = pathName(csrPath, 'first');
  const wasAnswered = answered === true;
  const answerUnknown = answered !== true && answered !== false;
  const other = callType === 'internal'
    ? namedParty(partyName, partyRole, 'another team member')
    : (partyName || 'a vendor');
  const phrase = callType === 'internal' ? 'an internal call' : 'a vendor call';

  if (direction === 'OUTBOUND') {
    const who = originator || 'A Budget Blinds team member';
    const placed = `${who} placed ${phrase} to ${other} at ${displayNumber} on ${when}`;
    if (wasAnswered) {
      const audio = answeredAudioSentence(hasRecording);
      if (audio) {
        return `No transcript was available for this call. ${placed}, and the phone system shows the call was answered. ${audio}`;
      }
      return `No transcript was available for this call. ${placed}, and the phone system shows the call was answered, but no conversation audio or transcript was captured.`;
    }
    if (answerUnknown) {
      return `No transcript was available for this call. ${placed}. The phone system did not say whether the call was answered.`;
    }
    return `No transcript was available for this call. ${placed}. The phone system does not show that the call was answered (no answer, a greeting, or voicemail).`;
  }
  if (direction === 'INBOUND') {
    const caller = namedParty(partyName, partyRole, callType === 'internal' ? 'A team member' : 'A vendor');
    if (wasAnswered && lastTeamMember) {
      const audio = answeredAudioSentence(hasRecording);
      if (audio) {
        return `No transcript was available for this call. ${caller} called Budget Blinds on ${when} and the call was answered by ${lastTeamMember}. ${audio}`;
      }
      return `No transcript was available for this call. ${caller} called Budget Blinds on ${when} and the call was answered by ${lastTeamMember}, but no conversation audio or transcript was captured.`;
    }
    if (answerUnknown) {
      return `No transcript was available for this call. ${caller} called Budget Blinds on ${when}. The phone system did not say whether a team member answered.`;
    }
    return `No transcript was available for this call. ${caller} called Budget Blinds on ${when}. The phone system does not show that a team member answered (missed call, greeting, or voicemail).`;
  }
  return `No transcript was available for this call with ${other} at ${displayNumber} on ${when}.`;
}

function buildNoTranscriptSummary({ csrPath, externalNumber, direction, callCreated, answered, callType, partyName, partyRole, hasRecording }) {
    if (callType === 'internal' || callType === 'vendor') {
      return buildKnownPartyNoTranscriptSummary({
        csrPath, externalNumber, direction, callCreated, answered, callType, partyName, partyRole, hasRecording,
      });
    }
    const displayNumber = driveClient.formatPhoneForDisplay(externalNumber);
    const when = driveClient.formatPacific(callCreated);
    const lastTeamMember = pathName(csrPath, 'last');
    const originator = pathName(csrPath, 'first');
    const wasAnswered = answered === true;
    const answerUnknown = answered !== true && answered !== false;

  if (direction === 'OUTBOUND') {
        const who = originator || 'A Budget Blinds team member';
        if (wasAnswered) {
              const audio = answeredAudioSentence(hasRecording);
              if (audio) {
                    return `No transcript was available for this call. ${who} placed an outbound call to ${displayNumber} on ${when}, and the phone system shows the call was answered. ${audio}`;
              }
              return `No transcript was available for this call. ${who} placed an outbound call to ${displayNumber} on ${when}, and the phone system shows the call was answered, but no conversation audio or transcript was captured.`;
        }
        if (answerUnknown) {
              return `No transcript was available for this call. ${who} placed an outbound call to ${displayNumber} on ${when}. The phone system did not say whether the call was answered.`;
        }
        return `No transcript was available for this call. ${who} placed an outbound call to ${displayNumber} on ${when}. The phone system does not show that the call was answered (no answer, a greeting, or voicemail).`;
  }
    if (direction === 'INBOUND') {
          if (wasAnswered && lastTeamMember) {
                const audio = answeredAudioSentence(hasRecording);
                if (audio) {
                      return `No transcript was available for this call. ${displayNumber} called Budget Blinds on ${when} and the call was answered by ${lastTeamMember}. ${audio}`;
                }
                return `No transcript was available for this call. ${displayNumber} called Budget Blinds on ${when} and the call was answered by ${lastTeamMember}, but no conversation audio or transcript was captured.`;
          }
          if (answerUnknown) {
                return `No transcript was available for this call. ${displayNumber} called Budget Blinds on ${when}. The phone system did not say whether a team member answered.`;
          }
          return `No transcript was available for this call. ${displayNumber} called Budget Blinds on ${when}. The phone system does not show that a team member answered (missed call, greeting, or voicemail).`;
    }
    return `No transcript was available for this call involving ${displayNumber} on ${when}.`;
}

function systemPromptFor(type) {
  if (type === 'internal') return INTERNAL_SYSTEM_PROMPT;
  if (type === 'vendor') return VENDOR_SYSTEM_PROMPT;
  if (type === 'unknown') return UNKNOWN_SYSTEM_PROMPT;
  return SYSTEM_PROMPT;
}

function routedAwayFact(routedAway) {
  if (!routedAway) return null;
  return 'Other franchise: the person who answered is not on our roster. Say the call was answered by another Budget Blinds location. Do not say our team booked a consultation. This call was routed away and is not our lead.';
}

function carrierFactLine(carrier) {
  if (!carrier) return null;
  return 'Far end: a carrier intercept recording (for example "unable to accept calls" or "the number you have dialed"). That recording is not the customer. Do not say the customer spoke, apologized, or expressed anything.';
}

function customerContextLines({ direction, answered, twoSided, voicemailKind, csrPath, externalNumber, externalName, callCreated, callEnded, rows, holdHandoff, routedAway, carrier }) {
  return [
    'Fixed facts (do not change these):',
    `Call direction: ${direction || 'unknown'} (OUTBOUND = a Budget Blinds team member placed this call to the customer; INBOUND = the outside party called Budget Blinds. Do not call them the customer when they are a coworker. Never describe an outbound call as something the customer did)`,
    answeredFactLine(answered, twoSided, voicemailKind),
    carrierFactLine(carrier),
    routedAwayFact(routedAway),
    `Team member path (in order, if transferred/parked): ${(csrPath || []).join(' -> ') || 'unknown'}`,
    formatHoldHandoffLine(holdHandoff),
    'Commercial roles (do not reverse): the team member sends any service order or warranty paperwork; the customer signs it and pays.',
    `Customer phone number: ${driveClient.formatPhoneForDisplay(externalNumber)}`,
    callParties.systemRecordingPromptLine(),
    direction !== 'OUTBOUND' && externalName
      ? `Caller ID on file for this number (a carrier/line label, not necessarily a person's name - see instructions above): ${externalName}`
      : null,
    `Call started: ${driveClient.formatPacific(callCreated)}`,
    `Call ended: ${driveClient.formatPacific(callEnded)}`,
    formatHoldContextLine(detectHoldPeriods(rows)),
  ].filter(Boolean);
}

function partyIdentity(classified) {
  if (!classified || !classified.partyName) return null;
  if (classified.type === 'internal' && classified.partyRole) {
    return `${classified.partyName} (${classified.partyRole})`;
  }
  return classified.partyName;
}

function typedContextLines({ classified, direction, answered, twoSided, voicemailKind, csrPath, externalNumber, externalName, callCreated, callEnded, rows, holdHandoff, routedAway, carrier }) {
  const identity = partyIdentity(classified);
  const who = identity || (classified.type === 'vendor' ? 'the vendor' : 'the other team member');
  const directionLine = classified.type === 'unknown'
    ? `Call direction: ${direction || 'unknown'}. OUTBOUND means a Budget Blinds team member placed this call. INBOUND means the other party called Budget Blinds.`
    : `Call direction: ${direction || 'unknown'} (OUTBOUND = a Budget Blinds team member placed this call to ${who}; INBOUND = ${who} called Budget Blinds). Never describe an outbound call as something the other party initiated.`;
  const partyLine = classified.type === 'internal'
    ? `Other party: ${identity || 'a Budget Blinds team member (name unknown)'}. Fixed call type: Internal team. Do not call them the customer.`
    : classified.type === 'vendor'
      ? `Other party: ${classified.partyName || 'a vendor or supplier'}. Fixed call type: Vendor. Do not call them the customer.`
      : 'Call type: not yet determined. Choose it from the transcript and put it on the first line.';
  const callerIdentityLine = classified.type === 'internal' && identity
    ? `Caller identity: ${identity}. The outside party is this person, not a customer. Use this name${classified.partyRole ? ' and role' : ''}. A speech-to-text mishearing does not change it.`
    : null;
  return [
    'Fixed facts (do not change these):',
    callerIdentityLine,
    partyLine,
    directionLine,
    answeredFactLine(answered, twoSided, voicemailKind),
    carrierFactLine(carrier),
    routedAwayFact(routedAway),
    `Team member path (in order, if transferred/parked): ${(csrPath || []).join(' -> ') || 'unknown'}`,
    formatHoldHandoffLine(holdHandoff),
    `Phone number: ${driveClient.formatPhoneForDisplay(externalNumber)}`,
    callParties.systemRecordingPromptLine(),
    direction !== 'OUTBOUND' && externalName
      ? `Caller ID on file for this number (a carrier/line label, not necessarily a person's name): ${externalName}`
      : null,
    `Call started: ${driveClient.formatPacific(callCreated)}`,
    `Call ended: ${driveClient.formatPacific(callEnded)}`,
    formatHoldContextLine(detectHoldPeriods(rows)),
  ].filter(Boolean);
}

// The phone system still tags the outside party "Customer". Once we know that
// party is a teammate or a named vendor, the lines the model reads use that
// identity so it does not narrate them as the customer.
function rowsForModel(rows, classified) {
  const label = partyIdentity(classified);
  if (!label || (classified.type !== 'internal' && classified.type !== 'vendor')) return rows;
  return (rows || []).map((row) => (
    row && row.label === 'Customer' ? { ...row, label } : row
  ));
}

function buildSummaryMessages({
  legRecords, csrPath, externalName, externalNumber, direction, callCreated, callEnded, answered, reachedVoicemail, contactName, otherParty,
}) {
    const guard = applyCardGuard(legRecords);
    const rows = allTranscriptRows(guard.legRecords);
    const twoSided = rowsAreTwoSidedConversation(rows);
    const voicemailKind = inboundVoicemailKind({ rows, direction, answered, reachedVoicemail });
    const carrier = carrierInterceptCall(rows, direction);
    const classified = callType.classifyCall({
      rows,
      legRecords: guard.legRecords,
      externalNumber,
      externalName,
      contactName,
      otherParty,
      csrPath,
      roster: roster.getRoster(),
    });
    const modelRows = rowsForModel(rows, classified);
    const conversationText = buildConversationText(modelRows);
    const holdHandoff = holdHandoffCredit(rows, csrPath, direction);
    const routedAway = callIntent.transcriptShowsOtherFranchise(conversationText, direction);
    const contextLines = classified.type === 'customer'
      ? customerContextLines({
        direction, answered, twoSided, voicemailKind, csrPath, externalNumber, externalName, callCreated, callEnded, rows, holdHandoff, routedAway, carrier,
      })
      : typedContextLines({
        classified, direction, answered, twoSided, voicemailKind, csrPath, externalNumber, externalName, callCreated, callEnded, rows, holdHandoff, routedAway, carrier,
      });
    return {
          system: systemPromptFor(classified.type),
          user: `${contextLines.join('\n')}\n\nTranscript:\n${conversationText}`,
          conversationText,
          callType: classified.type,
          callTypeLabel: classified.label,
          partyName: classified.partyName,
          partyRole: classified.partyRole || null,
          callTypeSource: classified.source,
          voicemail: Boolean(voicemailKind),
          voicemailKind,
          messageLeft: voicemailKind === 'message',
          carrier,
          holdHandoff,
          routedAway,
    };
}

// Last-resort rewrite when the model still describes a queue or voicemail as a
// live conversation. Answered calls are left unchanged.
function guardVoicemailSummary(summary, options = {}) {
  if (!options.voicemail) return String(summary || '').trim();
  let text = String(summary || '').trim();
  text = text.replace(/\b(?:was|were|got|been)\s+connected to (?:a |the )?(?:budget blinds )?team member\b/gi, 'reached the voicemail');
  text = text.replace(/\bconnected to (?:a |the )?(?:budget blinds )?team member\b/gi, 'reached the voicemail');
  text = text.replace(
    /\bwas answered by (?:a |the )?(?:budget blinds )?team member,?\s+who\b/gi,
    'reached a recorded greeting that',
  );
  text = text.replace(/\banswered by (?:a |the )?(?:budget blinds )?team member\b/gi, 'reached the voicemail');
  text = text.replace(/\bspoke with (?:a |the )?(?:budget blinds )?team member\b/gi, 'left a voicemail');
  text = text.replace(/\bspeaking with (?:a |the )?(?:budget blinds )?team member\b/gi, 'leaving a voicemail');
  text = text.replace(/\bthe team member then started to respond\b/gi, 'the recording continued');
  text = text.replace(/\b(?:a|the) team member's message\b/gi, 'the recorded greeting');
  text = text.replace(/\b([A-Z][a-z]+(?: [A-Z][a-z]+)?) from Budget Blinds answered(?: the call)?\b/g, 'The caller reached the voicemail');
  text = text.replace(/\breached (?:a |the )?(?:budget blinds )?team member\b/gi, 'reached the voicemail');
  text = text.replace(/\b(?:a|the) team member (?:who )?informed\b/gi, 'the recorded greeting informed');
  text = text.replace(/\bholiday greeting from (?:a|the) team member\b/gi, 'recorded holiday greeting');
  text = text.replace(/\b(?:a|the) team member (?:then )?wished\b/gi, 'the recorded greeting wished');
  text = text.replace(/\b(?:a|the) team member (?:then )?(?:acknowledged|confirmed|requested|assured|asked|stated|said|told|explained|mentioned|noted|added)\b/gi, 'the recorded greeting said');
  text = text.replace(/\bwas reached the voicemail\b/gi, 'reached the voicemail');
  if (options.messageLeft === false) {
    text = text.replace(/\bleft (?:a )?(?:voicemail|message)\b/gi, 'did not leave a message');
    text = text.replace(/[^.?!]*\b(?:the )?customer expressed gratitude\b[^.?!]*[.?!]?/gi, 'The recorded greeting included a thank-you.');
    text = text.replace(/\b(?:the )?customer said goodbye\b/gi, 'the recording ended');
    text = text.replace(/\bbefore saying goodbye\b/gi, '');
  }
  if (!/\b(voicemail|left a message|did not leave a message|no message|reached the queue|recorded greeting)\b/i.test(text)) {
    if (options.messageLeft === false) {
      text = `The caller reached a recorded greeting and did not leave a message. ${text}`.trim();
    } else {
      text = `The caller reached the queue and voicemail and left a message. ${text}`.trim();
    }
  }
  return text;
}

// A carrier intercept is not the customer apologizing. Used when the far end
// never actually spoke.
function guardCarrierSummary(summary, options = {}) {
  if (!options.carrier) return String(summary || '').trim();
  let text = String(summary || '').trim();
  text = text.replace(
    /\b(?:the )?customer expressed (?:their |an )?apolog(?:y|ies)\b/gi,
    'a carrier recording played',
  );
  text = text.replace(/\b(?:the )?customer (?:apologized|apologised)\b/gi, 'a carrier recording played');
  text = text.replace(
    /\b(?:a|the) customer (?:then )?(?:stated|said|informed|explained|mentioned|told)\b/gi,
    'the carrier recording said',
  );
  if (!/\b(carrier|unable to accept|intercept|recording)\b/i.test(text)) {
    text = `A carrier recording answered the call. ${text}`.trim();
  }
  return text;
}

// Last-resort rewrite when a zip-routed call is still narrated as our booking.
function guardRoutedAwaySummary(summary, options = {}) {
  if (!options.routedAway) return String(summary || '').trim();
  let text = String(summary || '').trim();
  text = text.replace(/\b(?:a|the) team member\b/gi, 'the other Budget Blinds location');
  if (!/budget blinds location/i.test(text)) {
    text = `The call was answered by another Budget Blinds location. ${text}`.trim();
  }
  return text;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// When the first chain member only asked the caller to hold, summaries still
// credited that person with the booking. Rewrite work sentences onto the later
// member. A sentence that only mentions the hold keeps the first name.
function guardHoldHandoffSummary(summary, handoff) {
  if (!handoff || !handoff.from || !handoff.to) return String(summary || '').trim();
  const from = handoff.from;
  const to = handoff.to;
  const fromPattern = new RegExp(escapeRegExp(from), 'gi');
  const first = from.split(/\s+/)[0];
  const firstPattern = first && first.toLowerCase() !== from.toLowerCase()
    ? new RegExp(`\\b${escapeRegExp(first)}\\b`, 'gi')
    : null;
  const workPattern = /\b(schedul\w*|book\w*|assist\w*|help\w*|set up|appointment)\b/i;
  const sentences = String(summary || '').trim().split(/(?<=[.!?])\s+/);
  return sentences.map((sentence) => {
    const mentionsFrom = fromPattern.test(sentence) || (firstPattern && firstPattern.test(sentence));
    fromPattern.lastIndex = 0;
    if (firstPattern) firstPattern.lastIndex = 0;
    if (!mentionsFrom) return sentence;
    if (!workPattern.test(sentence)) return sentence;
    if (/\bhold\b/i.test(sentence)) {
      const parts = sentence.split(/\s+\band\b\s+/i);
      if (parts.length > 1) {
        return parts.map((part) => creditWorkClause(part, { fromPattern, firstPattern, to, workPattern })).join(' and ');
      }
    }
    return creditWorkClause(sentence, { fromPattern, firstPattern, to, workPattern });
  }).join(' ');
}

function creditWorkClause(part, { fromPattern, firstPattern, to, workPattern }) {
  fromPattern.lastIndex = 0;
  if (firstPattern) firstPattern.lastIndex = 0;
  const work = workPattern.test(part);
  const hold = /\bhold\b/i.test(part);
  if (!work || hold) return part;
  let next = part.replace(fromPattern, to);
  if (firstPattern) {
    next = next.replace(firstPattern, (match) => (to.toLowerCase().startsWith(match.toLowerCase()) ? match : to));
  }
  if (new RegExp(escapeRegExp(to), 'i').test(next)) return next;
  const stripped = next.replace(/^\s*then\s+/i, '');
  const body = stripped.charAt(0).toLowerCase() + stripped.slice(1);
  return `${to} ${body}`;
}

// Heymarket POST /v1/contact/get returns HTTP 400 for these numbers, and logging
// that failure on every call drowned out real errors. Coworker names already come
// from the GoTo caller-id name, a roster phone or extension, or a contact name
// the caller passes in. This does not call Heymarket.
async function lookupContactName() {
  return null;
}

function summaryResult(summary, callTypeName, extra = {}) {
  const type = callTypeName || 'customer';
  return {
    summary,
    callType: type,
    callTypeLabel: extra.callTypeLabel || callType.labelFor(type),
    partyName: extra.partyName || null,
    partyRole: extra.partyRole || null,
    intent: extra.intent || null,
    outcome: extra.outcome || null,
    lead: extra.lead || null,
    routedAway: Boolean(extra.routedAway),
    bookedConsultation: Boolean(extra.bookedConsultation),
    hasTranscript: Boolean(extra.hasTranscript),
    pipedriveDeal: extra.pipedriveDeal || null,
    transcriptText: extra.transcriptText || extra.conversationText || null,
  };
}

function tagsFor(built, summary, context, model, rawSummary) {
  const preliminaryType = callType.callTypeForNote(built.callType, rawSummary == null ? summary : rawSummary);
  return callIntent.finalizeTags({
    model,
    summary,
    transcriptText: built.conversationText,
    direction: context.direction,
    answered: context.answered,
    reachedVoicemail: context.reachedVoicemail,
    voicemail: built.voicemail,
    callType: preliminaryType,
    hasTranscript: Boolean(built.conversationText),
  });
}

// Sends the assembled call context to OpenAI and returns { summary, callType, callTypeLabel }.
// Throws on failure - the caller (src/interactions.js) catches and logs so a
// summarization failure never crashes the webhook handler.
async function summarizeInteraction({
  legRecords, csrPath, externalName, externalNumber, direction, callCreated, callEnded, answered, reachedVoicemail, contactName, otherParty,
}) {
    const guard = applyCardGuard(legRecords);
    const namedContact = contactName || await lookupContactName(externalNumber);

    const built = buildSummaryMessages({
          legRecords: guard.legRecords,
          csrPath,
          externalName,
          externalNumber,
          direction,
          callCreated,
          callEnded,
          answered,
          reachedVoicemail,
          contactName: namedContact,
          otherParty,
    });

  // A call with genuinely no transcript text has no real content for a model to
  // summarize - see buildNoTranscriptSummary above and header comment item 10 for why
  // this is built directly in code instead of asking OpenAI to describe it.
  if (!built.conversationText) {
        const hasRecording = (guard.legRecords || []).some((leg) => leg && (leg.driveLink || leg.recordingId));
        const summary = buildNoTranscriptSummary({
          csrPath, externalNumber, direction, callCreated, answered,
          callType: built.callType,
          partyName: built.partyName,
          partyRole: built.partyRole,
          hasRecording,
        });
        const model = await callIntent.interpret({
          conversationText: '',
          direction,
          answered,
          reachedVoicemail,
          voicemail: built.voicemail,
          callType: built.callType,
        });
        const tags = tagsFor(built, summary, { direction, answered, reachedVoicemail }, model);
        return summaryResult(summary, tags.callType, { ...built, ...tags });
  }

  const interpretation = callIntent.interpret({
    conversationText: built.conversationText,
    direction,
    answered,
    reachedVoicemail,
    voicemail: built.voicemail,
    callType: built.callType,
  });

  const userPrompt = built.user;

  let summary;
  if (completionOverride) {
    summary = String(await completionOverride(built) || '').trim();
  } else {
    const res = await fetch(OPENAI_URL, {
          method: 'POST',
          headers: {
                  Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
                  'Content-Type': 'application/json',
          },
          body: JSON.stringify({
                  model: MODEL,
                  temperature: 0.2,
                  messages: [
                    { role: 'system', content: built.system },
                    { role: 'user', content: userPrompt },
                          ],
          }),
    });

    if (!res.ok) {
          throw new Error(`OpenAI summarization failed (${res.status}): ${await res.text()}`);
    }

    const data = await res.json();
    summary = data.choices?.[0]?.message?.content?.trim();
  }
  if (!summary) {
        throw new Error('OpenAI response had no summary content');
  }

  // Defensive strip (added 2026-07-21, see header comment item 8): kept as a safety net
  // even after the item-9 format redesign removed the three rigid categories - in case
  // old habits make the model still open with a label like this, it gets stripped
  // before ever reaching Heymarket or the Doc.
  summary = summary.replace(/^\s*(CONSULTATION BOOKING|SERVICE\/SUPPORT ISSUE|GENERAL INQUIRY)\s*[-:]\s*/i, '');

  const model = await interpretation;
  const rawSummary = summary;
  summary = callType.stripSummaryHeaders(summary);
  summary = guardVoicemailSummary(summary, { voicemail: built.voicemail, messageLeft: built.messageLeft });
  summary = guardCarrierSummary(summary, { carrier: built.carrier });
  summary = guardHoldHandoffSummary(summary, built.holdHandoff);
  summary = guardRoutedAwaySummary(summary, { routedAway: built.routedAway });
  const tags = tagsFor(built, summary, { direction, answered, reachedVoicemail }, model, rawSummary);

  return summaryResult(summary, tags.callType, { ...built, ...tags });
}

module.exports = {
  summarizeInteraction,
  formatTranscriptForDoc,
  formatLegTranscript,
  buildNoTranscriptSummary,
  buildSummaryMessages,
  guardVoicemailSummary,
  guardCarrierSummary,
  guardHoldHandoffSummary,
  guardRoutedAwaySummary,
  lookupContactName,
  setCompletionForTests,
  formatCallNote: callType.formatCallNote,
};
