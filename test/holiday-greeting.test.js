const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const callIntent = require('../src/callIntent');
const callParties = require('../src/callParties');
const openaiClient = require('../src/openaiClient');
const roster = require('../src/roster');

// Representative lines from the 2026-11-25 through 2026-11-27 HeyMarket notes.
// The holiday name is not special-cased: a later closure uses a different date.

const STAFF_SPOKE = /answered by a team member|team member who informed|team member informed|team member (?:then )?stated|team member wished|holiday greeting from a team member|spoke with a team member|connected to a team member/i;

function transcript(lines) {
  return {
    results: lines.map(([seconds, channel, text]) => ({
      transcript: text,
      channel,
      startTimeMs: seconds * 1000,
    })),
  };
}

function leg(lines, extra = {}) {
  return {
    direction: extra.direction || 'INBOUND',
    csrChain: extra.csrChain || [],
    callCreated: extra.callCreated,
    recordingId: extra.recordingId,
    transcript: transcript(lines),
  };
}

function summaryFor(lines, extra = {}) {
  const record = leg(lines, extra);
  return openaiClient.buildSummaryMessages({
    legRecords: [record],
    csrPath: extra.csrPath || [],
    externalNumber: extra.externalNumber,
    externalName: extra.externalName,
    direction: record.direction,
    callCreated: record.callCreated,
    callEnded: extra.callEnded || record.callCreated,
    answered: Object.prototype.hasOwnProperty.call(extra, 'answered') ? extra.answered : null,
    reachedVoicemail: extra.reachedVoicemail,
  });
}

// (279) 253-7022, (209) 225-2476, (714) 296-8111: greeting, then the closure,
// then the leave-name prompt. Nobody answered. No caller message.
const THANKSGIVING_GREETING = [
  [0, 1, 'Thank you for calling Budget Blinds.'],
  [4, 1, 'The best in custom blinds, shades, shutters, drapes and more.'],
  [9, 1, 'Our customer service team is out of the office for Thanksgiving and will return on Monday, November 30th.'],
  [16, 1, 'Please leave your name, telephone number and zip code.'],
];

// A later holiday, with a sentence the phrase list has never seen.
const FUTURE_HOLIDAY = [
  [0, 1, 'Our office is closed for the holiday.'],
  [5, 1, 'The showroom lights are off until we reopen.'],
  [10, 1, 'We will return on Tuesday, December 26th.'],
  [16, 1, 'Leave your name, telephone number and zip code.'],
  [20, 1, 'Happy holidays.'],
];

// (206) 355-6117 Lisa Logan. She left a voicemail. The closer is still the recording.
const LISA = [
  [0, 1, 'Thank you for calling Budget Blinds.'],
  [6, 1, 'Our customer service team is out of the office and will return on Monday, November 30th.'],
  [12, 1, 'Please leave your name, telephone number and zip code.'],
  [18, 0, 'Hi, this is Lisa Logan. Please call me back about shades for the living room.'],
  [26, 1, 'Happy holidays.'],
];

// (916) 390-8378. The holiday line is the last thing on the recording channel.
const HOLIDAY_CLOSER = [
  [0, 1, 'Thank you for calling Budget Blinds.'],
  [5, 1, 'Please leave your name, telephone number and zip code.'],
  [12, 0, 'Hello, please call me back about an estimate.'],
  [18, 1, 'Happy holidays.'],
];

// (916) 701-5961. Reached the greeting and hung up. A bare hello is not a message.
const NO_MESSAGE = [
  [0, 1, 'Thank you for calling Budget Blinds.'],
  [6, 1, 'Our customer service team is out of the office for the holiday and will return on Monday, November 30th.'],
  [14, 1, 'Please leave your name, telephone number and zip code.'],
  [20, 0, 'Hello?'],
];

// (415) 808-9096 outbound. The carrier intercept was summarized as the customer.
const CARRIER = [
  [0, 1, "We're sorry. The number you have dialed is unable to accept calls at this time."],
  [6, 1, 'Please try your call again later.'],
  [8, 0, 'Hi, this is Joshua with Budget Blinds. I was calling you back.'],
];

describe('holiday and out-of-office greetings are recordings', () => {
  beforeEach(() => roster.resetRosterForTests());
  after(() => roster.resetRosterForTests());

  it('labels the Thanksgiving greeting as a recording when nobody answered', () => {
    const closure = THANKSGIVING_GREETING[2][2];
    assert.equal(callParties.isKnownPromptPhrase(closure, roster.getRoster()), false);
    assert.equal(callParties.isSystemRecordingUtterance(closure, roster.getRoster()), false);
    const rows = openaiClient.formatLegTranscript(leg(THANKSGIVING_GREETING, {
      callCreated: '2026-11-27T23:03:00.000Z',
    }));
    assert.deepEqual(rows.map((row) => row.label), rows.map(() => 'Recording'));
    assert.equal(rows.some((row) => row.label === 'Team Member'), false);
    assert.match(rows.map((row) => row.text).join('\n'), /out of the office/);
    assert.match(rows.map((row) => row.text).join('\n'), /will return on Monday/);

    const built = summaryFor(THANKSGIVING_GREETING, {
      externalNumber: '2792537022',
      callCreated: '2026-11-27T23:03:00.000Z',
      callEnded: '2026-11-27T23:04:00.000Z',
      answered: null,
    });
    assert.equal(built.voicemail, true);
    assert.equal(built.voicemailKind, 'greeting');
    assert.equal(built.messageLeft, false);
    assert.equal(callIntent.transcriptShowsLiveConversation(built.conversationText), false);
    assert.match(built.user, /did not leave a message/);
    assert.match(built.user, /out-of-office greeting/i);
    assert.match(built.user, /holiday greetings are recordings/i);
    assert.doesNotMatch(built.user, /Team Member:/);
    assert.doesNotMatch(built.user, /two-sided conversation/);
    assert.match(built.user, /Team member path \(in order, if transferred\/parked\): unknown/);
  });

  it('keeps a future holiday greeting, including a new sentence, on the recording', () => {
    const novel = 'The showroom lights are off until we reopen.';
    assert.equal(callParties.isKnownPromptPhrase(novel, roster.getRoster()), false);
    assert.equal(callParties.isClosureAnnouncement(novel, roster.getRoster()), false);
    const rows = openaiClient.formatLegTranscript(leg(FUTURE_HOLIDAY, {
      callCreated: '2026-12-24T20:00:00.000Z',
    }));
    assert.deepEqual(rows.map((row) => row.label), rows.map(() => 'Recording'));
    assert.match(rows.map((row) => row.text).join('\n'), /December 26th/);
    assert.match(rows.map((row) => row.text).join('\n'), /Happy holidays/);

    const built = summaryFor(FUTURE_HOLIDAY, {
      externalNumber: '2092252476',
      callCreated: '2026-12-24T20:00:00.000Z',
      callEnded: '2026-12-24T20:01:00.000Z',
      answered: false,
    });
    assert.equal(built.voicemailKind, 'greeting');
    assert.doesNotMatch(built.user, /Team Member:/);
  });

  it('does not describe the greeting as a team member who answered', () => {
    const samples = [
      'The call was answered by a team member who informed the caller that the customer service team was out of the office for Thanksgiving.',
      'The call was answered by a team member, but the customer service team was out of the office.',
      'A team member then stated that the customer service team is out of the office for Thanksgiving.',
      'The call ended with a holiday greeting from a team member.',
    ];
    for (const sample of samples) {
      const cleaned = openaiClient.guardVoicemailSummary(sample, { voicemail: true, messageLeft: false });
      assert.doesNotMatch(cleaned, STAFF_SPOKE, cleaned);
      assert.match(cleaned, /voicemail|recorded greeting|did not leave a message/i, cleaned);
    }

    const built = summaryFor(THANKSGIVING_GREETING, {
      externalNumber: '7142968111',
      callCreated: '2026-11-27T20:55:00.000Z',
      callEnded: '2026-11-27T20:56:00.000Z',
      answered: false,
    });
    const cleaned = openaiClient.guardVoicemailSummary(
      'The call was answered by a team member who informed the caller that the customer service team was out of the office.',
      { voicemail: built.voicemail, messageLeft: built.messageLeft },
    );
    const note = openaiClient.formatCallNote({
      summary: cleaned,
      folderLink: 'https://drive.google.com/drive/folders/holiday',
      headerLines: callIntent.headerRows({
        externalNumber: '7142968111',
        direction: 'INBOUND',
        csrPath: [],
        callTypeLabel: 'Customer',
        callCreated: '2026-11-27T20:55:00.000Z',
        callEnded: '2026-11-27T20:56:00.000Z',
        intent: 'No conversation or no transcript',
        outcome: 'no message',
        lead: 'Unknown',
      }),
    });
    assert.match(note, /Team Member\(s\): unknown/);
    assert.match(note, /\n\nSummary\n/);
    assert.match(note, /Call recording & transcript: https:\/\/drive\.google\.com\/drive\/folders\/holiday$/);
    assert.doesNotMatch(note, STAFF_SPOKE);
  });

  it('keeps a live team member who actually answered, including a holiday aside', () => {
    const rows = openaiClient.formatLegTranscript(leg([
      [0, 1, 'Thank you for calling Budget Blinds.'],
      [4, 1, 'Our customer service team is out of the office and will return on Monday, December 1st.'],
      [9, 1, 'This is Emily. How can I help you?'],
      [12, 0, 'I need shades for three windows.'],
      [16, 1, 'Happy holidays. I can book Thursday.'],
    ], {
      csrChain: [{ name: 'Emily Kingdon', extension: '00006', answered: true }],
      callCreated: '2026-11-30T18:00:00.000Z',
    }));
    assert.deepEqual(rows.map((row) => row.label), [
      'Recording',
      'Recording',
      'Emily Kingdon',
      'Customer',
      'Emily Kingdon',
    ]);

    const callerClosure = openaiClient.formatLegTranscript(leg([
      [0, 1, 'This is Emily. How can I help you?'],
      [4, 0, "I'll be out of the office Monday. Please call me back about the estimate."],
    ], {
      csrChain: [{ name: 'Emily Kingdon', extension: '00006', answered: true }],
    }));
    assert.deepEqual(callerClosure.map((row) => row.label), ['Emily Kingdon', 'Customer']);
  });
});

describe('a holiday voicemail is not info given by a team member', () => {
  beforeEach(() => roster.resetRosterForTests());
  after(() => roster.resetRosterForTests());

  it('labels Lisa Logan\'s message as the caller and the holiday closer as a recording', () => {
    const rows = openaiClient.formatLegTranscript(leg(LISA, {
      callCreated: '2026-11-27T19:21:00.000Z',
    }));
    assert.deepEqual(rows.map((row) => row.label), [
      'Recording',
      'Recording',
      'Recording',
      'Customer',
      'Recording',
    ]);
    const built = summaryFor(LISA, {
      externalNumber: '2063556117',
      externalName: 'LISA LOGAN',
      callCreated: '2026-11-27T19:21:00.000Z',
      callEnded: '2026-11-27T19:22:00.000Z',
      answered: null,
      reachedVoicemail: true,
    });
    assert.equal(built.voicemailKind, 'message');
    assert.equal(built.messageLeft, true);
    assert.match(built.user, /left a voicemail|left a message/);
    assert.doesNotMatch(built.user, /Team Member:/);
    assert.match(built.conversationText, /\[18s\] Customer: Hi, this is Lisa Logan/);
    assert.match(built.conversationText, /\[26s\] Recording: Happy holidays/);
    assert.equal(callIntent.transcriptShowsLiveConversation(built.conversationText), false);

    const cleaned = openaiClient.guardVoicemailSummary(
      'Lisa Logan called and left a message about shades. The team member wished her happy holidays before the call ended.',
      { voicemail: true, messageLeft: true },
    );
    assert.doesNotMatch(cleaned, STAFF_SPOKE, cleaned);
    assert.match(cleaned, /recorded greeting wished her happy holidays/);
    assert.match(cleaned, /shades/);

    const tags = callIntent.finalizeTags({
      model: { intent: 'Product or general info', outcome: 'info given', routedAway: false, bookedConsultation: false },
      transcriptText: built.conversationText,
      summary: cleaned,
      hasTranscript: true,
      direction: 'INBOUND',
      answered: false,
      voicemail: true,
      callType: 'customer',
    });
    assert.equal(tags.outcome, 'voicemail left');
    assert.notEqual(tags.outcome, 'info given');
    assert.equal(tags.intent, 'Product or general info');
  });

  it('keeps the holiday closer at the end of an earlier voicemail as a recording', () => {
    const rows = openaiClient.formatLegTranscript(leg(HOLIDAY_CLOSER, {
      callCreated: '2026-11-26T02:37:00.000Z',
    }));
    assert.deepEqual(rows.map((row) => row.label), ['Recording', 'Recording', 'Customer', 'Recording']);
    const built = summaryFor(HOLIDAY_CLOSER, {
      externalNumber: '9163908378',
      callCreated: '2026-11-26T02:37:00.000Z',
      callEnded: '2026-11-26T02:38:00.000Z',
      answered: false,
    });
    assert.equal(built.messageLeft, true);
    assert.doesNotMatch(built.user, /Team Member:/);
    const cleaned = openaiClient.guardVoicemailSummary(
      'The caller left a message about an estimate. The call ended with a holiday greeting from a team member.',
      { voicemail: built.voicemail, messageLeft: true },
    );
    assert.doesNotMatch(cleaned, STAFF_SPOKE, cleaned);
    assert.match(cleaned, /recorded holiday greeting/);
  });
});

describe('no message is not voicemail left', () => {
  beforeEach(() => roster.resetRosterForTests());
  after(() => roster.resetRosterForTests());

  it('uses no message when the caller hung up on the greeting', () => {
    const built = summaryFor(NO_MESSAGE, {
      externalNumber: '9167015961',
      callCreated: '2026-11-28T00:04:00.000Z',
      callEnded: '2026-11-28T00:04:30.000Z',
      answered: false,
      reachedVoicemail: true,
    });
    assert.equal(built.voicemailKind, 'greeting');
    assert.equal(built.messageLeft, false);
    assert.match(built.user, /did not leave a message/);
    assert.doesNotMatch(built.conversationText, /Team Member:/);

    const summary = 'The caller reached the greeting and no message was left.';
    const cleaned = openaiClient.guardVoicemailSummary(
      'The caller left a voicemail. The caller reached the greeting and no message was left.',
      { voicemail: true, messageLeft: false },
    );
    assert.match(cleaned, /did not leave a message/);
    assert.doesNotMatch(cleaned, /\bleft a voicemail\b/i);

    const fromSummary = callIntent.finalizeTags({
      model: { intent: 'Product or general info', outcome: 'voicemail left' },
      transcriptText: built.conversationText,
      summary,
      hasTranscript: true,
      direction: 'INBOUND',
      voicemail: true,
      callType: 'customer',
    });
    assert.equal(fromSummary.outcome, 'no message');

    const fromTranscript = callIntent.finalizeTags({
      model: { intent: 'No conversation or no transcript', outcome: 'voicemail left' },
      transcriptText: summaryFor(THANKSGIVING_GREETING, {
        externalNumber: '2792537022',
        callCreated: '2026-11-27T23:03:00.000Z',
      }).conversationText,
      summary: 'The caller heard the greeting.',
      hasTranscript: true,
      direction: 'INBOUND',
      voicemail: true,
      callType: 'customer',
    });
    assert.equal(fromTranscript.outcome, 'no message');

    const alreadyAbandoned = callIntent.finalizeTags({
      model: { intent: 'No conversation or no transcript', outcome: 'abandoned' },
      transcriptText: built.conversationText,
      summary,
      hasTranscript: true,
      direction: 'INBOUND',
      voicemail: true,
      callType: 'customer',
    });
    assert.equal(alreadyAbandoned.outcome, 'abandoned');
  });
});

describe('carrier intercepts are not the customer', () => {
  beforeEach(() => roster.resetRosterForTests());
  after(() => roster.resetRosterForTests());

  it('labels the unable-to-accept recording as a recording on an outbound call', () => {
    const intercept = CARRIER[0][2];
    assert.equal(callParties.isKnownPromptPhrase(intercept, roster.getRoster()), false);
    assert.equal(callParties.isSystemRecordingUtterance(intercept, roster.getRoster()), false);
    const rows = openaiClient.formatLegTranscript(leg(CARRIER, {
      direction: 'OUTBOUND',
      csrChain: [{ name: 'Joshua Simington', extension: '00003', answered: true }],
      callCreated: '2026-11-26T01:13:00.000Z',
    }));
    assert.deepEqual(rows.map((row) => row.label), [
      'Recording',
      'Recording',
      'Joshua Simington',
    ]);
    assert.equal(rows.some((row) => row.label === 'Customer'), false);

    const built = summaryFor(CARRIER, {
      direction: 'OUTBOUND',
      csrPath: ['Joshua Simington (00003)'],
      csrChain: [{ name: 'Joshua Simington', extension: '00003', answered: true }],
      externalNumber: '4158089096',
      callCreated: '2026-11-26T01:13:00.000Z',
      callEnded: '2026-11-26T01:14:00.000Z',
      answered: false,
    });
    assert.equal(built.carrier, true);
    assert.equal(built.voicemail, false);
    assert.match(built.user, /carrier intercept recording/);
    assert.match(built.user, /not the customer/);
    assert.doesNotMatch(built.user, /Customer:/);
    assert.match(built.conversationText, /Recording: We're sorry/);

    const cleaned = openaiClient.guardCarrierSummary(
      'Joshua called and the customer expressed apologies because the number was unable to accept calls.',
      { carrier: true },
    );
    assert.doesNotMatch(cleaned, /customer expressed apologies|customer apologized/i);
    assert.match(cleaned, /carrier recording/);
    assert.match(cleaned, /Joshua called/);
    assert.equal(
      openaiClient.guardCarrierSummary('The customer apologized.', { carrier: false }),
      'The customer apologized.',
    );
  });
});
