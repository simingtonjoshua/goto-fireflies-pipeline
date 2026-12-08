const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const interactions = require('../src/interactions');

// 2026-12-07 2:08 PM PT and 2026-12-04 1:02 PM PT. December is Pacific Standard Time.
const EMILY_EMPTY = 'c70ca972-f0fc-315c-ba7f-c5f67639131a';
const EMILY_TRANSCRIPT = '40e47472-b488-3ee0-adb3-568e756746c1';
const EMILY_FOLDER = '1EHOQgSWdVVdMl0RevKjk_FHxACCW5aK5';
const QUEUE_FIRST = '42a035e0-0000-4000-8000-000000000001';
const QUEUE_SECOND = '13a6f0cb-0000-4000-8000-000000000002';
const QUEUE_FOLDER = '1rmDoMnzAbandonQueueFolder';

const CONVERSATION = {
  results: [
    { transcript: 'I wanted to reschedule the measure for Thursday afternoon.', channel: 1, startTimeMs: 0 },
    { transcript: 'We can do Thursday between noon and four. I will send the confirmation.', channel: 0, startTimeMs: 2500 },
  ],
};

function endedCall(id, fields) {
  interactions.recordLegState(id, {
    legId: `leg-${id}`,
    lines: fields.lines || [],
    direction: fields.direction,
    directionSource: 'metadata',
    externalNumber: fields.externalNumber,
    callCreated: fields.callCreated,
    callEnded: fields.callEnded,
  });
  if (fields.folderId) {
    interactions.recordRecordingLink(id, `rec-${id}`, 'https://drive.example/file', {
      id: fields.folderId,
      webViewLink: `https://drive.google.com/drive/folders/${fields.folderId}`,
    }, { schedule: false });
  }
  if (fields.transcript) interactions.recordTranscript(id, `rec-${id}`, fields.transcript);
}

function planSecond(firstId, secondId) {
  const first = interactions.describeForTests(firstId);
  interactions.rememberFinalizedForTests(firstId, first);
  const second = interactions.describeForTests(secondId);
  const plan = interactions.planForTests(secondId, second);
  return { first, second, plan };
}

describe('duplicate call notes', () => {
  beforeEach(() => interactions.resetForTests());
  afterEach(() => interactions.resetForTests());

  it('normalizes the Calls phone column to 11-digit E.164', () => {
    assert.equal(interactions.callsSheetPhone('5307565903'), '15307565903');
    assert.equal(interactions.callsSheetPhone('15307565903'), '15307565903');
    assert.equal(interactions.callsSheetPhone('+1 (408) 426-6145'), '14084266145');
    assert.equal(interactions.callsSheetPhone('+15307565903'), '15307565903');
    assert.equal(interactions.normalizeNumberForDedup('5307565903'), interactions.normalizeNumberForDedup('15307565903'));
    assert.equal(interactions.callsSheetPhone(null), 'unknown');
    assert.equal(interactions.callsSheetPhone(''), 'unknown');
  });

  it('posts the richer transcript for the 2026-12-07 Emily Kingdon call and skips a second Call ID', () => {
    // Same Drive folder, phones with and without the leading 1, call windows that
    // do not overlap and start more than two minutes apart. The no-transcript
    // note already went out.
    endedCall(EMILY_EMPTY, {
      direction: 'OUTBOUND',
      externalNumber: '15307565903',
      callCreated: '2026-12-07T22:06:00.000Z',
      callEnded: '2026-12-07T22:08:00.000Z',
      folderId: EMILY_FOLDER,
    });
    endedCall(EMILY_TRANSCRIPT, {
      direction: 'OUTBOUND',
      externalNumber: '5307565903',
      callCreated: '2026-12-07T22:08:20.000Z',
      callEnded: '2026-12-07T22:10:00.000Z',
      folderId: EMILY_FOLDER,
      transcript: CONVERSATION,
    });

    const { first, second, plan } = planSecond(EMILY_EMPTY, EMILY_TRANSCRIPT);
    assert.equal(first.folderId, EMILY_FOLDER);
    assert.equal(second.folderId, EMILY_FOLDER);
    assert.equal(first.hasTranscript, false);
    assert.equal(second.hasTranscript, true);
    assert.equal(second.substantive, true);
    assert.notEqual(first.folderName, second.folderName);
    assert.equal(plan.action, 'post');
    assert.equal(plan.dedupOf, EMILY_EMPTY);
    assert.equal(plan.skipCallsRow, true);
    assert.equal(interactions.includeCallsRow(plan), false);
    assert.equal(interactions.callsSheetPhone(second.externalNumber), '15307565903');
    assert.match(
      interactions.dedupLogLine(EMILY_TRANSCRIPT, plan, second.externalNumber),
      /DEDUP: interaction 40e47472-b488-3ee0-adb3-568e756746c1 matches already-posted c70ca972-f0fc-315c-ba7f-c5f67639131a for 15307565903 .*Posting the richer transcript note/,
    );
  });

  it('skips the second no-conversation note for the 2026-12-04 abandoned queue call', () => {
    endedCall(QUEUE_FIRST, {
      direction: 'INBOUND',
      externalNumber: '14084266145',
      callCreated: '2026-12-04T21:02:00.000Z',
      callEnded: '2026-12-04T21:02:30.000Z',
      folderId: QUEUE_FOLDER,
    });
    endedCall(QUEUE_SECOND, {
      direction: 'INBOUND',
      externalNumber: '4084266145',
      callCreated: '2026-12-04T21:04:40.000Z',
      callEnded: '2026-12-04T21:05:00.000Z',
      folderId: QUEUE_FOLDER,
    });

    const { first, second, plan } = planSecond(QUEUE_FIRST, QUEUE_SECOND);
    assert.equal(first.hasTranscript, false);
    assert.equal(second.hasTranscript, false);
    assert.equal(second.substantive, false);
    assert.equal(plan.action, 'suppress');
    assert.equal(plan.skipArtifacts, true);
    assert.equal(plan.dedupOf, QUEUE_FIRST);
    assert.equal(interactions.includeCallsRow(plan), false);
    assert.equal(interactions.callsSheetPhone(second.externalNumber), '14084266145');
    assert.match(
      interactions.dedupLogLine(QUEUE_SECOND, plan, second.externalNumber),
      /Not posting a second note/,
    );
  });

  it('still posts a later call to the same number when the folder and the call window are different', () => {
    const firstId = 'legit-first-call';
    const secondId = 'legit-second-call';
    endedCall(firstId, {
      direction: 'OUTBOUND',
      externalNumber: '15307565903',
      callCreated: '2026-12-07T22:00:00.000Z',
      callEnded: '2026-12-07T22:03:00.000Z',
      folderId: 'folder-first-call',
      transcript: CONVERSATION,
    });
    endedCall(secondId, {
      direction: 'OUTBOUND',
      externalNumber: '5307565903',
      callCreated: '2026-12-07T22:07:00.000Z',
      callEnded: '2026-12-07T22:10:00.000Z',
      folderId: 'folder-second-call',
      transcript: CONVERSATION,
    });

    const { first, second, plan } = planSecond(firstId, secondId);
    assert.notEqual(first.folderId, second.folderId);
    assert.notEqual(first.folderName, second.folderName);
    assert.equal(plan.action, 'post');
    assert.equal(plan.dedupOf, undefined);
    assert.equal(plan.skipCallsRow, undefined);
    assert.equal(interactions.includeCallsRow(plan), true);
    assert.equal(interactions.callsSheetPhone(second.externalNumber), '15307565903');
    assert.equal(interactions.dedupLogLine(secondId, plan, second.externalNumber), null);
  });

  it('keeps a transfer on one interaction and one E.164 number', () => {
    interactions.recordLegState('conv-xfer-emily', {
      legId: 'leg-xfer-emily',
      lines: [{
        legId: 'leg-xfer-emily',
        extension: '00006',
        name: 'Emily Kingdon',
        connected: true,
        answerTime: '2026-12-07T22:08:05.000Z',
      }],
      direction: 'INBOUND',
      directionSource: 'metadata',
      externalNumber: '15307565903',
      callCreated: '2026-12-07T22:08:00.000Z',
    });
    interactions.recordLegState('conv-xfer-kristine', {
      legId: 'leg-xfer-kristine',
      lines: [{
        legId: 'leg-xfer-kristine',
        extension: '00007',
        name: 'Kristine Vandervort',
        connected: true,
        answerTime: '2026-12-07T22:10:00.000Z',
      }],
      direction: 'INBOUND',
      directionSource: 'metadata',
      externalNumber: '5307565903',
      callCreated: '2026-12-07T22:08:00.000Z',
    });
    interactions.recordCallHistoryEvent({
      content: {
        originatorId: 'orig-xfer',
        legId: 'leg-xfer-emily',
        direction: 'INBOUND',
        caller: { number: '15307565903', name: 'Riley' },
        callee: { number: '00006', name: 'Emily Kingdon' },
      },
    });
    interactions.recordCallHistoryEvent({
      content: {
        originatorId: 'orig-xfer',
        legId: 'leg-xfer-kristine',
        direction: 'INBOUND',
        caller: { number: '5307565903', name: 'Riley' },
        callee: { number: '00007', name: 'Kristine Vandervort' },
      },
    });

    const described = interactions.describeForTests('orig-xfer');
    assert.equal(described.conversationSpaceIds.length, 2);
    assert.deepEqual(described.csrPath, ['Emily Kingdon (00006)', 'Kristine Vandervort (00007)']);
    assert.equal(interactions.callsSheetPhone(described.externalNumber), '15307565903');
    assert.equal(described.externalConflict, false);
  });
});
