const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const callIntent = require('../src/callIntent');
const openaiClient = require('../src/openaiClient');
const roster = require('../src/roster');

// Transcript lines are the labeled docs for the 2026-12-02 and 2026-12-03
// HeyMarket notes. Channel 1 is the office recording. Channel 0 is the other
// side. Team Member was unknown on every one of these calls.

const PERSON = /team member|answered by|the customer expressed|customer said goodbye|\bCustomer:/i;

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

// 12/3 9:30 AM, TSE,GARY. The patience line is after "please leave a message".
const GARY = [
  [0, 1, 'Thank you for calling BudgetBlind.'],
  [2, 1, 'Our entire team is currently in a company-wide training'],
  [5, 1, 'today, Thursday, December 3rd, as we bring to you'],
  [9, 1, 'the latest window-covering trends for 2027'],
  [12, 1, 'and customer experience enhancement.'],
  [14, 1, 'We will return to our desks later this afternoon'],
  [17, 1, 'around 1.30 PM.'],
  [19, 1, 'Please leave a message, and we will follow up'],
  [21, 1, 'as soon as we get back to our desks.'],
  [23, 1, 'Thank you for your patience.'],
];

const GARY_SUMMARY = 'Gary TSE called Budget Blinds on December 3, 2026, at 9:30 AM. The call was answered by a team member, who informed Gary that the entire team was currently in a company-wide training session and would return later that afternoon around 1:30 PM. The team member requested that Gary leave a message, assuring him that they would follow up as soon as they were back.';

// 12/3 10:07 AM, DYNATA. Same recording. The posted note already said a
// recording answered, then credited the patience line to a team member.
const DYNATA_SUMMARY = 'A call was made to Budget Blinds from the number (916) 581-2893. The call was answered by a recording that informed the caller that the entire team was in a company-wide training session and would return around 1:30 PM. The recording requested the caller to leave a message for a follow-up. The team member acknowledged the caller\'s patience before the call ended. No further details or messages were provided in the transcript.';

// 12/2 6:19 PM, DEL PASO PIPE S. The thank-you and goodbye were labeled Customer.
// "Telephone" is the start of "telephone number and zip code", after the prompt.
const DEL_PASO = [
  [0, 0, 'Thank you so much for your time.'],
  [1, 1, 'Thank you for calling Budget Blinds.'],
  [3, 1, 'Our normal business hours are Monday through Friday, 9am to 5pm, excluding holidays.'],
  [3, 0, 'Bye bye.'],
  [9, 1, 'If you have reached this message during normal business hours, we are likely on the other'],
  [13, 1, 'line assisting another customer.'],
  [16, 1, 'Please leave your name.'],
  [17, 1, 'Telephone'],
];

const DEL_PASO_SUMMARY = 'A call was received from a customer at the number (916) 525-5789. The customer expressed gratitude for the time spent on the call before saying goodbye. The call included several system recordings, including a greeting from Budget Blinds and messages indicating that the business was currently assisting other callers. The call ended shortly after the customer said goodbye, with no further conversation taking place.';

// 12/2 8:12 AM, ADKINS JONA. Hung up during the hours greeting. "Excluding
// holidays." was split into its own capitalized line, with no leave-a-message
// prompt after it.
const ADKINS = [
  [0, 1, 'Thank you for calling Budget Blinds.'],
  [2, 1, 'Our normal business hours are Monday through Friday, 9 a.m. to 5 p.m.'],
  [6, 1, 'Excluding holidays.'],
];

const ADKINS_SUMMARY = 'Jona Adkins called Budget Blinds on December 2, 2026, at 8:12 AM. The call began with a recording greeting and information about business hours. A team member then confirmed that the hours exclude holidays. The call ended shortly after.';

// A caller who actually left a message after the same training greeting.
const GRACE = [
  ...GARY,
  [31, 0, 'Hello, this is Grace Brett in Winters, California.'],
  [35, 0, 'The rod on my blinds has broken off and I need a repair.'],
  [69, 0, 'We\'d really love to hear from you. Thank you. Bye.'],
];

describe('custom office greetings are recordings', () => {
  beforeEach(() => {
    roster.resetRosterForTests();
    callIntent.setClassifierForTests(null);
    openaiClient.setCompletionForTests(null);
  });

  after(() => {
    roster.resetRosterForTests();
    callIntent.setClassifierForTests(null);
    openaiClient.setCompletionForTests(null);
  });

  it('labels the training announcement, including the patience line, as a recording', () => {
    const rows = openaiClient.formatLegTranscript(leg(GARY, {
      callCreated: '2026-12-03T17:30:00.000Z',
    }));
    assert.deepEqual(rows.map((row) => row.label), rows.map(() => 'Recording'));
    assert.match(rows.map((row) => row.text).join('\n'), /Thank you for your patience/);
    assert.match(rows.map((row) => row.text).join('\n'), /company-wide training/);
    assert.match(rows.map((row) => row.text).join('\n'), /window-covering trends/);

    const built = summaryFor(GARY, {
      externalNumber: '6507593382',
      externalName: 'TSE,GARY',
      callCreated: '2026-12-03T17:30:00.000Z',
      callEnded: '2026-12-03T17:31:00.000Z',
      answered: null,
    });
    assert.equal(built.voicemailKind, 'greeting');
    assert.equal(built.messageLeft, false);
    assert.equal(callIntent.transcriptShowsLiveConversation(built.conversationText), false);
    assert.match(built.user, /did not leave a message/);
    assert.match(built.user, /Do not say a team member answered/);
    assert.doesNotMatch(built.user, /Team Member:/);
    assert.doesNotMatch(built.user, /Customer:/);
    assert.match(built.conversationText, /\[23s\] Recording: Thank you for your patience/);

    const cleaned = openaiClient.guardVoicemailSummary(GARY_SUMMARY, {
      voicemail: built.voicemail,
      messageLeft: built.messageLeft,
    });
    assert.doesNotMatch(cleaned, PERSON);
    assert.match(cleaned, /recorded greeting/);
    assert.match(cleaned, /company-wide training/);
    assert.match(cleaned, /1:30 PM/);
  });

  it('does not credit the patience line to a team member when the note already says a recording answered', () => {
    const built = summaryFor(GARY, {
      externalNumber: '9165812893',
      externalName: 'DYNATA',
      callCreated: '2026-12-03T18:07:00.000Z',
      callEnded: '2026-12-03T18:08:00.000Z',
      answered: null,
    });
    assert.equal(built.voicemailKind, 'greeting');
    assert.doesNotMatch(built.conversationText, /Team Member:/);
    const cleaned = openaiClient.guardVoicemailSummary(DYNATA_SUMMARY, {
      voicemail: built.voicemail,
      messageLeft: built.messageLeft,
    });
    assert.doesNotMatch(cleaned, /team member/i);
    assert.match(cleaned, /recording/i);
    assert.match(cleaned, /recorded greeting said the caller's patience|patience/i);
    assert.match(cleaned, /\(916\) 581-2893|916-581-2893|581-2893/);
  });

  it('labels the hours fragment and does not say a team member confirmed the holidays line', () => {
    const rows = openaiClient.formatLegTranscript(leg(ADKINS, {
      callCreated: '2026-12-02T16:12:00.000Z',
    }));
    assert.deepEqual(rows.map((row) => row.label), ['Recording', 'Recording', 'Recording']);
    const built = summaryFor(ADKINS, {
      externalNumber: '9168970223',
      externalName: 'ADKINS JONA',
      callCreated: '2026-12-02T16:12:00.000Z',
      callEnded: '2026-12-02T16:12:30.000Z',
      answered: null,
    });
    assert.equal(built.voicemailKind, 'greeting');
    assert.equal(built.messageLeft, false);
    assert.match(built.conversationText, /\[6s\] Recording: Excluding holidays/);
    assert.doesNotMatch(built.user, /Team Member:/);
    assert.match(built.user, /did not leave a message/);

    const cleaned = openaiClient.guardVoicemailSummary(ADKINS_SUMMARY, {
      voicemail: built.voicemail,
      messageLeft: built.messageLeft,
    });
    assert.doesNotMatch(cleaned, /team member/i);
    assert.match(cleaned, /recorded greeting/);
    assert.match(cleaned, /holidays/);
  });

  it('attributes the thank-you and goodbye to the recording and does not type the call as Customer', async () => {
    const rows = openaiClient.formatLegTranscript(leg(DEL_PASO, {
      callCreated: '2026-12-03T02:19:00.000Z',
    }));
    assert.deepEqual(rows.map((row) => row.label), rows.map(() => 'Recording'));
    assert.equal(rows.some((row) => row.label === 'Customer'), false);
    assert.equal(rows.some((row) => row.label === 'Team Member'), false);

    const built = summaryFor(DEL_PASO, {
      externalNumber: '9165255789',
      externalName: 'DEL PASO PIPE S',
      callCreated: '2026-12-03T02:19:00.000Z',
      callEnded: '2026-12-03T02:19:30.000Z',
      answered: null,
    });
    assert.equal(built.voicemailKind, 'greeting');
    assert.equal(built.messageLeft, false);
    assert.doesNotMatch(built.conversationText, /Customer:/);
    assert.doesNotMatch(built.conversationText, /Team Member:/);
    assert.match(built.conversationText, /Recording: Thank you so much for your time/);
    assert.match(built.conversationText, /Recording: Bye bye/);
    assert.match(built.conversationText, /Recording: Telephone/);

    const cleaned = openaiClient.guardVoicemailSummary(DEL_PASO_SUMMARY, {
      voicemail: built.voicemail,
      messageLeft: built.messageLeft,
    });
    assert.doesNotMatch(cleaned, /customer expressed gratitude|customer said goodbye|team member/i);
    assert.match(cleaned, /recorded greeting|recording/i);
    assert.match(cleaned, /assisting other callers/);

    callIntent.setClassifierForTests(() => ({
      intent: 'Product or general info',
      outcome: 'info given',
      routedAway: false,
      bookedConsultation: false,
    }));
    openaiClient.setCompletionForTests(async () => DEL_PASO_SUMMARY);
    const posted = await openaiClient.summarizeInteraction({
      legRecords: [leg(DEL_PASO, { callCreated: '2026-12-03T02:19:00.000Z' })],
      csrPath: [],
      externalNumber: '9165255789',
      externalName: 'DEL PASO PIPE S',
      direction: 'INBOUND',
      callCreated: '2026-12-03T02:19:00.000Z',
      callEnded: '2026-12-03T02:19:30.000Z',
      answered: null,
    });
    assert.equal(posted.callType, 'other');
    assert.equal(posted.callTypeLabel, 'Other');
    assert.equal(posted.intent, 'No conversation or no transcript');
    assert.equal(posted.outcome, 'no message');
    assert.doesNotMatch(posted.summary, PERSON);
    const note = openaiClient.formatCallNote({
      summary: posted.summary,
      folderLink: 'https://drive.google.com/drive/folders/delpaso',
      headerLines: callIntent.headerRows({
        externalNumber: '9165255789',
        externalName: 'DEL PASO PIPE S',
        direction: 'INBOUND',
        csrPath: [],
        callTypeLabel: posted.callTypeLabel,
        callCreated: '2026-12-03T02:19:00.000Z',
        callEnded: '2026-12-03T02:19:30.000Z',
        intent: posted.intent,
        outcome: posted.outcome,
        lead: posted.lead,
      }),
    });
    assert.match(note, /Call type: Other/);
    assert.match(note, /Team Member\(s\): unknown/);
    assert.match(note, /\n\nSummary\n/);
    assert.match(note, /Call recording & transcript: https:\/\/drive\.google\.com\/drive\/folders\/delpaso$/);
    assert.doesNotMatch(note, /Call type: Customer/);
  });

  it('keeps a real voicemail after the training greeting as the caller', () => {
    const rows = openaiClient.formatLegTranscript(leg(GRACE, {
      callCreated: '2026-12-03T18:24:00.000Z',
    }));
    const office = rows.filter((row) => row.seconds < 31);
    const caller = rows.filter((row) => row.seconds >= 31);
    assert.deepEqual(office.map((row) => row.label), office.map(() => 'Recording'));
    assert.deepEqual(caller.map((row) => row.label), ['Customer', 'Customer', 'Customer']);
    const built = summaryFor(GRACE, {
      externalNumber: '9167081645',
      callCreated: '2026-12-03T18:24:00.000Z',
      callEnded: '2026-12-03T18:26:00.000Z',
      answered: null,
    });
    assert.equal(built.voicemailKind, 'message');
    assert.equal(built.messageLeft, true);
    assert.match(built.conversationText, /Customer: Hello, this is Grace Brett/);
    const tags = callIntent.finalizeTags({
      model: { intent: 'Service or post-install support', outcome: 'info given' },
      transcriptText: built.conversationText,
      summary: 'Grace Brett left a voicemail about a broken rod.',
      hasTranscript: true,
      direction: 'INBOUND',
      voicemail: true,
      callType: 'customer',
    });
    assert.equal(tags.callType, 'customer');
    assert.equal(tags.intent, 'Service or post-install support');
    assert.equal(tags.outcome, 'voicemail left');
  });

  it('keeps an ad-hoc announcement on the recording when nobody answered, and a live answer separate', () => {
    const adHoc = openaiClient.formatLegTranscript(leg([
      [0, 1, 'Thank you for calling Budget Blinds.'],
      [4, 1, 'The showroom is hosting a private event until noon and the phones are off.'],
      [10, 1, 'Please leave your name and telephone number.'],
    ]));
    assert.deepEqual(adHoc.map((row) => row.label), ['Recording', 'Recording', 'Recording']);

    const live = openaiClient.formatLegTranscript(leg([
      [0, 1, 'Thank you for calling Budget Blinds.'],
      [4, 1, 'This is Jessica.'],
      [8, 0, 'I need shades for the living room.'],
      [12, 1, 'I can book Thursday.'],
    ]));
    assert.deepEqual(live.map((row) => row.label), [
      'Recording',
      'Team Member',
      'Customer',
      'Team Member',
    ]);
  });

  it('mocks the model for the Gary note and posts a recording summary', async () => {
    callIntent.setClassifierForTests(() => ({
      intent: 'No conversation or no transcript',
      outcome: 'info given',
      routedAway: false,
      bookedConsultation: false,
    }));
    openaiClient.setCompletionForTests(async () => GARY_SUMMARY);
    const posted = await openaiClient.summarizeInteraction({
      legRecords: [leg(GARY, { callCreated: '2026-12-03T17:30:00.000Z' })],
      csrPath: [],
      externalNumber: '6507593382',
      externalName: 'TSE,GARY',
      direction: 'INBOUND',
      callCreated: '2026-12-03T17:30:00.000Z',
      callEnded: '2026-12-03T17:31:00.000Z',
      answered: null,
    });
    assert.equal(posted.callType, 'other');
    assert.equal(posted.outcome, 'no message');
    assert.doesNotMatch(posted.summary, /team member|was answered by/i);
    assert.match(posted.summary, /recorded greeting/);
    assert.match(posted.summary, /Gary/);
  });
});
