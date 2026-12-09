const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const interactions = require('../src/interactions');
const driveClient = require('../src/driveClient');
const openaiClient = require('../src/openaiClient');
const heymarketClient = require('../src/heymarketClient');
const sheetsClient = require('../src/sheetsClient');
const pipedriveClient = require('../src/pipedriveClient');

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

  it('does not treat a shared folder as the same call when the E.164 numbers differ', () => {
    const shared = '1b5zx9L8DCMsGp9yLIz9aYAe98qKALgJ5';
    endedCall('will-916', {
      direction: 'INBOUND',
      externalNumber: '9164582709',
      callCreated: '2026-12-08T19:04:10.000Z',
      callEnded: '2026-12-08T19:04:40.000Z',
      folderId: shared,
      transcript: CONVERSATION,
    });
    endedCall('plumas-707', {
      direction: 'INBOUND',
      externalNumber: '7073447357',
      callCreated: '2026-12-08T19:04:20.000Z',
      callEnded: '2026-12-08T19:05:10.000Z',
      folderId: shared,
      transcript: CONVERSATION,
    });

    const { first, second, plan } = planSecond('will-916', 'plumas-707');
    assert.equal(first.folderId, shared);
    assert.equal(second.folderId, shared);
    assert.notEqual(interactions.callsSheetPhone(first.externalNumber), interactions.callsSheetPhone(second.externalNumber));
    assert.equal(plan.action, 'post');
    assert.equal(plan.dedupOf, undefined);
    assert.equal(plan.skipCallsRow, undefined);
    assert.equal(interactions.includeCallsRow(plan), true);
    assert.equal(interactions.dedupLogLine('plumas-707', plan, second.externalNumber), null);
  });

  it('gives the 2026-12-08 11:04 AM callers two folders, two notes, and two Calls rows', async () => {
    // Both recordings archive before either outside number is known, so both
    // display names are "11:04 AM - Inbound - unknown number". The second call
    // must not find the first call's folder by that name. Will's call is
    // answered by Emily. The Plumas Lake call's recording sits on Kristine's
    // line; the call events report never marks her CONNECTED.
    const willId = 'will-maldonado-9164582709';
    const plumasId = 'plumas-lake-7073447357';
    const started = '2026-12-08T19:04:10.000Z';
    const unknownName = driveClient.buildCallFolderName({
      callCreated: started,
      direction: 'INBOUND',
      externalNumber: null,
    });
    assert.match(unknownName, /unknown number$/);

    const driveCalls = [];
    let created = 0;
    driveClient.resetDriveTransportForTests();
    driveClient.setDriveTransportForTests({
      tokenProvider: async () => 'token',
      fetch: async (url, options = {}) => {
        const method = options.method || 'GET';
        const body = options.body ? String(options.body) : '';
        driveCalls.push({ url: String(url), method, body });
        if (method === 'GET') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ files: [{ id: 'name-lookup-hit', webViewLink: 'https://drive.google.com/drive/folders/name-lookup-hit' }] }),
            text: async () => '',
          };
        }
        if (method === 'PATCH') {
          const id = String(url).match(/\/files\/([^?]+)/)[1];
          const name = JSON.parse(body).name;
          return {
            ok: true,
            status: 200,
            json: async () => ({ id, name, webViewLink: `https://drive.google.com/drive/folders/${id}` }),
            text: async () => '',
          };
        }
        if (String(url).includes('uploadType=multipart')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ id: 'doc', webViewLink: 'https://docs.google.com/document/d/doc/edit' }),
            text: async () => '',
          };
        }
        created += 1;
        const id = created === 1 ? 'folder-will' : 'folder-plumas';
        return {
          ok: true,
          status: 200,
          json: async () => ({ id, webViewLink: `https://drive.google.com/drive/folders/${id}` }),
          text: async () => '',
        };
      },
    });

    const original = {
      summarize: openaiClient.summarizeInteraction,
      post: heymarketClient.postPrivateNote,
      append: sheetsClient.appendRow,
      feedback: sheetsClient.getOrCreateFeedbackSheet,
      intent: sheetsClient.appendIntentCall,
      deals: pipedriveClient.findDealsByPhone,
      folder: process.env.GOOGLE_DRIVE_FOLDER_ID,
    };
    const notes = [];
    const callsRows = [];
    openaiClient.summarizeInteraction = async () => ({
      summary: 'The caller asked about measuring blinds.',
      intent: 'Product or general info',
      outcome: 'info given',
      callType: 'customer',
      hasTranscript: true,
      transcriptText: 'We can do Thursday between noon and four.',
    });
    heymarketClient.postPrivateNote = async (phone, text, direction) => {
      notes.push({ phone, text, direction });
    };
    sheetsClient.getOrCreateFeedbackSheet = async () => 'sheet-1';
    sheetsClient.appendRow = async (spreadsheetId, tab, row) => {
      if (tab === 'Calls') callsRows.push(row);
    };
    sheetsClient.appendIntentCall = async () => ({ ok: true });
    pipedriveClient.findDealsByPhone = async () => [];
    process.env.GOOGLE_DRIVE_FOLDER_ID = 'parent-recordings';
    interactions.setCallReportFetcherForTests(async () => null);

    try {
      const folderWill = await driveClient.getOrCreateCallFolder('parent-recordings', unknownName, {
        conversationSpaceId: willId,
        recordingId: 'rec-will',
      });
      const folderPlumas = await driveClient.getOrCreateCallFolder('parent-recordings', unknownName, {
        conversationSpaceId: plumasId,
        recordingId: 'rec-plumas',
      });
      assert.equal(folderWill.id, 'folder-will');
      assert.equal(folderPlumas.id, 'folder-plumas');
      assert.notEqual(folderWill.id, folderPlumas.id);
      assert.notEqual(folderWill.name, folderPlumas.name);
      assert.match(folderWill.name, /unknown number \(/);
      assert.match(folderPlumas.name, /unknown number \(/);
      assert.equal(driveCalls.some((call) => call.method === 'GET'), false);

      interactions.recordLegState(willId, {
        legId: 'leg-will',
        lines: [{
          legId: 'leg-will',
          extension: '00006',
          name: 'Emily Kingdon',
          connected: true,
          answerTime: '2026-12-08T19:04:12.000Z',
        }],
        direction: 'INBOUND',
        directionSource: 'metadata',
        externalNumber: '9164582709',
        callCreated: started,
        callEnded: '2026-12-08T19:04:50.000Z',
      });
      interactions.recordRecordingLink(willId, 'rec-will', 'https://drive.example/will', {
        id: folderWill.id,
        webViewLink: folderWill.webViewLink,
        name: folderWill.name,
      }, { schedule: false });
      interactions.recordTranscript(willId, 'rec-will', CONVERSATION);

      interactions.recordLegState(plumasId, {
        legId: 'leg-plumas',
        lines: [],
        recordingOwners: {
          'rec-plumas': { role: 'team', name: 'Kristine Vandervort', extension: '00007' },
        },
        direction: 'INBOUND',
        directionSource: 'metadata',
        externalNumber: '7073447357',
        callCreated: '2026-12-08T19:04:20.000Z',
        callEnded: '2026-12-08T19:05:20.000Z',
      });
      interactions.recordRecordingLink(plumasId, 'rec-plumas', 'https://drive.example/plumas', {
        id: folderPlumas.id,
        webViewLink: folderPlumas.webViewLink,
        name: folderPlumas.name,
      }, { schedule: false });
      interactions.recordTranscript(plumasId, 'rec-plumas', CONVERSATION);

      await interactions.finalizeForTests(willId);
      await interactions.finalizeForTests(plumasId);

      assert.equal(notes.length, 2);
      assert.equal(callsRows.length, 2);
      const willNote = notes.find((note) => note.text.includes('(916) 458-2709'));
      const plumasNote = notes.find((note) => note.text.includes('(707) 344-7357'));
      assert.ok(willNote);
      assert.ok(plumasNote);
      assert.match(willNote.text, /Team Member\(s\): Emily Kingdon \(00006\)/);
      assert.match(plumasNote.text, /Team Member\(s\): Kristine Vandervort \(00007\)/);
      assert.match(willNote.text, /Summary\n/);
      assert.match(plumasNote.text, /Summary\n/);
      assert.match(willNote.text, /Call recording & transcript: https:\/\/drive\.google\.com\/drive\/folders\/folder-will/);
      assert.match(plumasNote.text, /Call recording & transcript: https:\/\/drive\.google\.com\/drive\/folders\/folder-plumas/);
      assert.equal(willNote.text.includes('(707) 344-7357'), false);
      assert.equal(plumasNote.text.includes('(916) 458-2709'), false);
      assert.equal(willNote.direction, 'INBOUND');
      assert.equal(plumasNote.direction, 'INBOUND');

      const willRow = callsRows.find((row) => row[3] === '19164582709');
      const plumasRow = callsRows.find((row) => row[3] === '17073447357');
      assert.ok(willRow);
      assert.ok(plumasRow);
      assert.equal(willRow[0], willId);
      assert.equal(plumasRow[0], plumasId);
      assert.equal(willRow[2], 'INBOUND');
      assert.equal(plumasRow[2], 'INBOUND');
      assert.equal(willRow[4], 'Emily Kingdon (00006)');
      assert.equal(plumasRow[4], 'Kristine Vandervort (00007)');
      assert.match(willRow[5], /\/folder-will$/);
      assert.match(plumasRow[5], /\/folder-plumas$/);
      assert.notEqual(willRow[5], plumasRow[5]);

      const renames = driveCalls.filter((call) => call.method === 'PATCH').map((call) => JSON.parse(call.body).name);
      const willFolderName = driveClient.buildCallFolderName({
        callCreated: started,
        direction: 'INBOUND',
        externalNumber: '9164582709',
      });
      const plumasFolderName = driveClient.buildCallFolderName({
        callCreated: '2026-12-08T19:04:20.000Z',
        direction: 'INBOUND',
        externalNumber: '7073447357',
      });
      assert.ok(renames.includes(willFolderName));
      assert.ok(renames.includes(plumasFolderName));
      assert.equal(driveCalls.some((call) => call.method === 'GET'), false);
      assert.equal(driveCalls.some((call) => call.url.includes('name-lookup-hit')), false);
    } finally {
      openaiClient.summarizeInteraction = original.summarize;
      heymarketClient.postPrivateNote = original.post;
      sheetsClient.appendRow = original.append;
      sheetsClient.getOrCreateFeedbackSheet = original.feedback;
      sheetsClient.appendIntentCall = original.intent;
      pipedriveClient.findDealsByPhone = original.deals;
      if (original.folder === undefined) delete process.env.GOOGLE_DRIVE_FOLDER_ID;
      else process.env.GOOGLE_DRIVE_FOLDER_ID = original.folder;
      driveClient.resetDriveTransportForTests();
      interactions.resetForTests();
    }
  });
});
