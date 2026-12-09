require('dotenv').config();
const express = require('express');

const {
        fetchRecordingContent,
        fetchTranscript,
        getAccountKey,
        createWebhookChannel,
        subscribeCallHistoryEvents,
        subscribeCallParkingEvents,
} = require('./gotoClient');
const driveClient = require('./driveClient');
const interactions = require('./interactions');
const cardRedact = require('./cardRedact');
const openaiClient = require('./openaiClient');
const heymarketClient = require('./heymarketClient');
const feedbackMonitor = require('./feedbackMonitor');
const callParties = require('./callParties');
const roster = require('./roster');
const { requireAdmin, warnIfAdminOpen } = require('./adminAuth');
const { healthPayload } = require('./health');
const { listAccountUsers } = require('./gotoClient');
const sheetsClient = require('./sheetsClient');
const callIntent = require('./callIntent');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/admin', requireAdmin);

// In-memory correlation state. This is intentionally ephemeral (lost on restart,
// redeploy, or the free-tier instance spinning down) - it only needs to survive the
// few seconds between a call's STARTING/ENDING events and its RECORDING_UPLOADED /
// RECORDING_TRANSCRIPT_UPLOADED notifications arriving. See README for options if this
// needs to be made durable (e.g. writing this map to a small database or KV store
// instead of memory).
const conversationMetadata = new Map(); // conversationSpaceId -> latest call metadata
const recordingMetadata = new Map(); // recordingId -> call metadata snapshot

// Observed on 2026-07-18: some calls generate TWO RECORDING_UPLOADED notifications with
// different recording_ids for what is the same physical recording (byte-identical),
// likely because the extension has multiple devices (desk phone + softphone clients)
// ringing simultaneously and each leg gets its own recording artifact. Only one of the
// two recording_ids typically shows up in the call-state events we track. Guard against
// archiving both copies to Drive by remembering recent upload byte-sizes (fallback
// safety net) and, more importantly, by batching notifications that land within a short
// window and preferring whichever recording_id we actually have call metadata for -
// otherwise the dedup logic can end up keeping the untracked/generic copy and discarding
// the one with real caller info, depending on arrival order (observed on 2026-07-18).
const recentUploadSizes = new Map(); // byteLength -> timestamp of last upload
const DUPLICATE_WINDOW_MS = 2 * 60 * 1000;

let pendingRecordingBatch = [];
let recordingBatchTimer = null;
const BATCH_WINDOW_MS = 1500;

function queueRecording(recordingId) {
        pendingRecordingBatch.push(recordingId);
        if (recordingBatchTimer) return;
        recordingBatchTimer = setTimeout(() => {
                  const batch = pendingRecordingBatch;
                  pendingRecordingBatch = [];
                  recordingBatchTimer = null;
                  processRecordingBatch(batch).catch((err) =>
                              console.error('Error processing recording batch:', err)
                                                         );
        }, BATCH_WINDOW_MS);
}

// BUG FIXED 2026-07-21 (found while investigating a rapid burst of ~15 back-to-back
// outbound dialer calls placed within a 20-minute window): this used to pick ONE
// "winner" recording out of the WHOLE batch and discard every other recording in it as
// a "duplicate leg recording of the same call" - which is only true for the
// multi-device case this batching exists for (see the comment above). Under heavy call
// volume, two recordings from two COMPLETELY DIFFERENT, unrelated calls can easily land
// in the same 1.5s batch window just by coincidence (confirmed live: an outbound call
// to one customer and an unrelated inbound call both had their RECORDING_UPLOADED
// notifications arrive within the same second) - the old code silently dropped one of
// those two customers' recordings entirely, keeping only whichever recording happened
// to have known call metadata.
//
// Fix: group the batch by each recording's own known conversationSpaceId first (via
// recordingMetadata) - only recordings that share the SAME conversationSpaceId are
// actual candidates for the multi-device dedup; every other conversationSpaceId (or
// unknown metadata) gets its own group and is never discarded as someone else's
// duplicate.
async function processRecordingBatch(batch) {
        if (batch.length === 1) {
                  return handleRecording(batch[0]);
        }

  const groups = new Map(); // groupKey -> recordingIds sharing that key
  for (const id of batch) {
            const meta = recordingMetadata.get(id);
            // Recordings with no known conversationSpaceId get their own unique group
          // (keyed by their own id) rather than being lumped together, since we have
          // no basis to believe they belong to the same call.
          const groupKey = meta && meta.conversationSpaceId ? meta.conversationSpaceId : `unknown:${id}`;
            if (!groups.has(groupKey)) groups.set(groupKey, []);
            groups.get(groupKey).push(id);
  }

  const winners = [];
        for (const [groupKey, ids] of groups) {
                  if (ids.length === 1) {
                              winners.push(ids[0]);
                              continue;
                  }
                  const withMeta = ids.find((id) => recordingMetadata.has(id));
                  const winner = withMeta || ids[0];
                  const skipped = ids.filter((id) => id !== winner);
                  console.log(
                              `Recording group ${groupKey} within batch ${JSON.stringify(batch)} - archiving only ${winner} (known metadata: ${!!withMeta}), skipping ${JSON.stringify(skipped)} as duplicate leg recordings of the same call.`
                            );
                  winners.push(winner);
        }

  await Promise.all(
            winners.map((id) =>
                        handleRecording(id).catch((err) => console.error(`Error handling recording ${id} from batch:`, err))
                            )
          );
}

// GoTo pings the webhook with an empty request (User-Agent: "GoTo Notifications")
// when the notification channel is first created, just to verify reachability.
app.get('/webhooks/goto', (req, res) => res.sendStatus(200));

app.post('/webhooks/goto', async (req, res) => {
        // Always ack fast; GoTo will retry if it doesn't get a timely response.
           res.sendStatus(200);

           const payload = req.body;
        console.log('GoTo notification received:', JSON.stringify(payload));

           try {
                     const notification = classifyNotification(payload);

          if (notification.kind === 'recording-uploaded') {
                      queueRecording(notification.recordingId);
                      return;
          }

          if (notification.kind === 'transcript-uploaded') {
                      handleTranscriptReady(notification.recordingId).catch((err) =>
                                    console.error(`Error handling transcript for recording ${notification.recordingId}:`, err)
                                                                                  );
                      return;
          }

          if (payload?.source === 'call-events' && payload?.type === 'call-state') {
                      trackCallState(payload);
                      return;
          }

          if (payload?.source === 'call-history') {
                      interactions.recordCallHistoryEvent(payload);
                      return;
          }

          if (payload?.source === 'call-parking') {
                      interactions.recordCallParkingEvent(payload);
                      return;
          }
           } catch (err) {
                     console.error('Error handling GoTo notification:', err);
           }
});

// GoTo's recording-service notifications come in two flavors, confirmed against live
// payloads on 2026-07-18 (RECORDING_UPLOADED) and 2026-07-20 (RECORDING_TRANSCRIPT_UPLOADED,
// once the Advanced Reporting & Analytics add-on was enabled):
// { source: "recording-service", type: "RECORDING_UPLOADED", content: { recording_id } }
// { source: "recording-service", type: "RECORDING_TRANSCRIPT_UPLOADED", content: { recording_id } }
// These must be told apart explicitly - a previous version of this function used a
// generic fallback (any payload with content.recording_id) that treated both the same,
// which meant every transcript-ready notification was silently re-triggering an
// unnecessary re-fetch/re-archive attempt of a recording we'd already processed (masked
// by the byte-size dedup, but wasteful and fragile - found while investigating the new
// transcript notification on 2026-07-20).
function classifyNotification(payload) {
        if (payload?.type === 'RECORDING_UPLOADED' && payload?.content?.recording_id) {
                  return { kind: 'recording-uploaded', recordingId: payload.content.recording_id };
        }
        if (payload?.type === 'RECORDING_TRANSCRIPT_UPLOADED' && payload?.content?.recording_id) {
                  return { kind: 'transcript-uploaded', recordingId: payload.content.recording_id };
        }
        return { kind: 'unknown' };
}

// Tracks call-state events (STARTING/ACTIVE/ENDING) so that by the time a
// RECORDING_UPLOADED notification arrives for a given recordingId, we already know
// that call's direction, the outside phone number, and when it happened.
//
// Participant details are nested under `type` (confirmed 2026-07-18). Direction is
// metadata.direction when GoTo sends it. The external number is the customer, not
// our own DID, and is never copied from a different call that happened to reuse an id.
function trackCallState(payload) {
        const content = payload.content || {};
        const metadata = content.metadata || {};
        const state = content.state || {};
        const conversationSpaceId = metadata.conversationSpaceId;
        if (!conversationSpaceId) return;
        if (interactions.wasRecentlyFinalized(conversationSpaceId)) {
                  console.log(`Call-state for ${conversationSpaceId} arrived after finalize — not keeping it or any earlier number.`);
                  return;
        }

        const analysis = callParties.analyzeCallState(payload, roster.getRoster());
        const existing = conversationMetadata.get(conversationSpaceId) || {};
        const callCreated = analysis.callCreated || existing.callCreated;
        const sameCall = !existing.callCreated || !analysis.callCreated || existing.callCreated === analysis.callCreated;
        const chosen = callParties.chooseExternalNumber({
                  proposed: analysis.externalNumber,
                  existingNumber: existing.externalNumber,
                  existingCallCreated: existing.callCreated,
                  callCreated: analysis.callCreated,
                  direction: analysis.direction || existing.direction,
                  dialString: analysis.dialString || (sameCall ? existing.dialString : null),
                  roster: roster.getRoster(),
        });
        if (chosen.reusedPrevious) {
                  console.log(`REVIEW: conversation ${conversationSpaceId} has a new callCreated and no customer number. Not reusing the previous call's number.`);
        }
        const callDirection = analysis.direction || (sameCall ? existing.direction : null);
        const merged = {
                  conversationSpaceId,
                  direction: callDirection,
                  directionSource: analysis.direction ? 'metadata' : (sameCall ? existing.directionSource : null),
                  dialString: analysis.dialString || (sameCall ? existing.dialString : null),
                  callCreated,
                  accountKey: analysis.accountKey || (sameCall ? existing.accountKey : null),
                  externalNumber: chosen.number,
                  externalName: analysis.externalName || (sameCall ? existing.externalName : null),
                  callState: state.type || existing.callState,
                  callEnded: state.type === 'ENDING' ? state.timestamp : existing.callEnded,
                  callIdVersion: analysis.callIdVersion,
        };
        conversationMetadata.set(conversationSpaceId, merged);

  // On ENDING, GoTo tells us up front which recording ids are expected to produce a
  // transcript (state.transcripts[].id) - added 2026-07-21 after a real call (916-548-
  // 3966) showed the transcript arriving ~90s after call end, well past the 45s quiet
  // period interactions.js used to wait before finalizing. Forwarding these ids lets
  // interactions.js's recordLegState() track which transcripts are still pending and
  // extend its wait only when one hasn't shown up yet, instead of guessing with a flat
  // delay for every call (see the "SLOW-TRANSCRIPT FIX" note in interactions.js).
  const expectedTranscriptIds = (state.transcripts || []).map((t) => t.id).filter(Boolean);

  // Feeds the interaction-grouping/CSR-chain tracker (src/interactions.js) in parallel
  // with the conversationMetadata bookkeeping above.
  const primaryLeg = analysis.lines.find((line) => line.legId) || {};
        interactions.recordLegState(conversationSpaceId, {
            legId: primaryLeg.legId,
            lines: analysis.lines,
            participantLegIds: analysis.participantLegIds,
            recordingOwners: analysis.recordingOwners,
            externalConnected: analysis.externalConnected,
            externalName: merged.externalName,
            externalNumber: merged.externalNumber,
            originatorNumber: analysis.originatorNumber,
            direction: merged.direction,
            directionSource: merged.directionSource,
            dialString: merged.dialString,
            callCreated: merged.callCreated,
            callEnded: merged.callEnded,
            accountKey: merged.accountKey,
            callIdVersion: analysis.callIdVersion,
            expectedTranscriptIds,
  });

  // Whenever a recording id shows up (on a participant or on the state itself),
  // remember which call it belongs to so handleRecording() can look it up later.
  const recordingIds = new Set();
        for (const p of state.participants || []) {
                  for (const r of p.recordings || []) recordingIds.add(r.id);
                  for (const r of (p.type && p.type.recordings) || []) recordingIds.add(r.id);
        }
        for (const r of state.recordings || []) recordingIds.add(r.id);
        for (const id of recordingIds) {
                  recordingMetadata.set(id, merged);
                  if (interactions.attachParkedOrphan(id, conversationSpaceId)) {
                            console.log(`Call-state linked parked orphan recording ${id} to ${conversationSpaceId}.`);
                  }
        }

  const answered = analysis.lines.filter((line) => line.connected && !line.isSystem).map((line) => line.extension || line.name);
        console.log(
            `Call event: ${state.type} (conversationSpaceId=${conversationSpaceId}, direction=${merged.direction || 'missing'}, number=${merged.externalNumber || 'missing'}, callIdVersion=${analysis.callIdVersion || 'n/a'}, answeredExtensions=${answered.join(',') || 'none'})`
          );
        if (analysis.callIdVersion === '4' || !merged.direction) {
                  console.log(
                              `Call id note: version=${analysis.callIdVersion || 'non-uuid'} direction=${merged.direction || 'missing'} conversationSpaceId=${conversationSpaceId}. Version 4 ids were the unknown-direction rows; capture this STARTING payload to confirm which GoTo client sent it.`
                            );
        }
}

function refreshRoster() {
        const accountKey = process.env.GOTO_ACCOUNT_KEY;
        if (!accountKey) return;
        listAccountUsers(accountKey).then((items) => {
                  let linked = 0;
                  for (const user of items) {
                            if (roster.getRoster().indexApiUser(user)) linked += 1;
                  }
                  console.log(`Roster refresh: linked ${linked} GoTo user keys to configured extensions.`);
        }).catch((err) => {
                  console.error(`Roster refresh failed (extension config still in use): ${err.message}`);
        });
}
refreshRoster();
setInterval(refreshRoster, 15 * 60 * 1000).unref();

interactions.setOnFinalized((ids) => {
        for (const id of ids) conversationMetadata.delete(id);
});

// Fetches the actual transcript content from GoTo (Advanced Reporting & Analytics
// add-on) and hands it to interactions.js to be grouped with the rest of its
// interaction.
async function handleTranscriptReady(recordingId) {
        console.log(`Fetching transcript for recording ${recordingId} from GoTo...`);
        const transcript = await fetchTranscript(recordingId);

  const meta = recordingMetadata.get(recordingId);
        if (!meta || !meta.conversationSpaceId) {
                  interactions.parkOrphanTranscript(recordingId, transcript);
                  const started = Date.now();
                  const retry = (delay, finalAttempt) => {
                            const timer = setTimeout(() => {
                                      const later = recordingMetadata.get(recordingId);
                                      if (later && later.conversationSpaceId && interactions.attachParkedOrphan(recordingId, later.conversationSpaceId)) {
                                                return;
                                      }
                                      if (finalAttempt) interactions.abandonOrphan(recordingId);
                            }, delay);
                            if (timer.unref) timer.unref();
                  };
                  // Call-state sometimes names the recording after the transcript
                  // notification. Retry across the quiet period and the backstop,
                  // then log the open legs so the next audit can see why it was lost.
                  retry(45 * 1000, false);
                  retry(3 * 60 * 1000, false);
                  retry(10 * 60 * 1000, true);
                  console.log(`Orphan recording ${recordingId} parked at ${new Date(started).toISOString()}; will retry for 10 minutes.`);
                  return;
        }

  interactions.recordTranscript(meta.conversationSpaceId, recordingId, transcript);
}

// Fetches the recording bytes from GoTo and archives them to Joshua's personal Google
// Drive (src/driveClient.js). This is the only thing this pipeline does with the raw
// audio now that GoTo's own Advanced Reporting & Analytics add-on produces transcripts
// directly - there's no separate transcription service to feed anymore.
async function handleRecording(recordingId) {
        console.log(`Fetching recording ${recordingId} from GoTo...`);
        const { buffer, contentType } = await fetchRecordingContent(recordingId);

  const now = Date.now();
        const lastSeen = recentUploadSizes.get(buffer.length);
        if (lastSeen && now - lastSeen < DUPLICATE_WINDOW_MS) {
                  console.log(
                              `Skipping recording ${recordingId} (${buffer.length} bytes) - matches a recording archived ${Math.round((now - lastSeen) / 1000)}s ago, likely a duplicate leg recording of the same call.`
                            );
                  return;
        }
        recentUploadSizes.set(buffer.length, now);

  const meta = recordingMetadata.get(recordingId) || {};
        const decision = interactions.audioArchiveDecision(meta.conversationSpaceId);
        if (decision === 'skip') {
                  console.log(`Skipping Drive audio archive for recording ${recordingId}: call flagged for card data.`);
                  return;
        }
        if (decision === 'hold') {
                  interactions.holdRecordingAudio(meta.conversationSpaceId, { recordingId, buffer, contentType, meta });
                  console.log(`Holding recording ${recordingId} until card-data check finishes.`);
                  return;
        }
        await archiveToDrive(recordingId, buffer, contentType, meta);
}

// Uploads a recording's bytes to Google Drive (into the per-call subfolder - see
// driveClient.buildCallFolderName/getOrCreateCallFolder) and records the resulting link
// against this call's interaction so it can be included in the Heymarket note. The
// filename itself carries the folder's own name as a prefix (per Joshua, 2026-07-21) so
// the file still shows its date/direction/phone context if it's ever viewed on its own.
async function archiveToDrive(recordingId, buffer, contentType, meta, options) {
        try {
                  const ext = driveClient.extForContentType(contentType);
                  const folderName = driveClient.buildCallFolderName({
                              callCreated: meta.callCreated,
                              direction: meta.direction,
                              externalNumber: meta.externalNumber || meta.dialString,
                  });
                  const topFolderId = process.env.GOOGLE_DRIVE_FOLDER_ID;
                  // Folder identity is this conversation / recording, not the display
                  // name. The number is often still unknown here, and every other
                  // call in this minute would otherwise find this folder by name.
                  const folder = await driveClient.getOrCreateCallFolder(topFolderId, folderName, {
                              conversationSpaceId: meta.conversationSpaceId,
                              recordingId,
                  });
                  const storedName = folder.name || folderName;
                  const filename = `${storedName} - Recording.${ext}`;

          const { webViewLink } = await driveClient.uploadRecording(buffer, contentType, filename, folder.id);
                  console.log(`Archived recording ${recordingId} to Google Drive folder "${storedName}": ${webViewLink}`);

          if (meta.conversationSpaceId) {
                      interactions.recordRecordingLink(meta.conversationSpaceId, recordingId, webViewLink, {
                                  id: folder.id,
                                  webViewLink: folder.webViewLink,
                                  name: storedName,
                      }, options);
          } else {
                      console.log(
                                    `Recording ${recordingId} archived to Drive but has no known conversationSpaceId yet - the link won't be attached to an interaction (same "orphan recording" case handleTranscriptReady logs).`
                                  );
          }
        } catch (err) {
                  console.error(`Error archiving recording ${recordingId} to Google Drive:`, err);
        }
}

interactions.setAudioUploader(async (pending) => {
        await archiveToDrive(pending.recordingId, pending.buffer, pending.contentType, pending.meta || {}, { schedule: false });
});

// One-off admin route (added 2026-07-20): registers the new Call History + Call Parking
// subscriptions on the SAME notification channel setup.js already created, WITHOUT
// re-running setup.js itself (which would duplicate the call-events/recording
// subscriptions it also creates - see the "safe to re-run" caveat in setup.js). Render's
// free tier has no Shell access, so this is the practical way to trigger the equivalent
// of `npm run setup`'s new subscription calls against the live deployment: hit this route
// once after a deploy, check the JSON response, then it can be removed in a follow-up
// commit since running it again would register duplicate subscriptions.
//
// NOTE: GoTo's notification-channel endpoint only supports POST (confirmed live on
// 2026-07-20 - a GET attempt returned 405 METHOD_NOT_ALLOWED), not a GET-by-nickname
// lookup. So instead of looking up the existing channel, this re-POSTs to
// createWebhookChannel() with the SAME nickname + webhook URL setup.js originally used -
// since the nickname is the path identifier, this should upsert/return the same
// channelId rather than creating a second channel.
app.get('/admin/register-new-subscriptions', async (req, res) => {
        try {
                  const accountKey = process.env.GOTO_ACCOUNT_KEY || (await getAccountKey());
                  const webhookUrl = `${process.env.PUBLIC_BASE_URL.replace(/\/$/, '')}/webhooks/goto`;
                  const channelId = await createWebhookChannel(webhookUrl);
                  const result = { accountKey, channelId };

          try {
                      result.callHistory = await subscribeCallHistoryEvents(channelId, accountKey);
          } catch (err) {
                      result.callHistoryError = err.message;
          }

          try {
                      result.callParking = await subscribeCallParkingEvents(channelId, accountKey);
          } catch (err) {
                      result.callParkingError = err.message;
          }

          console.log('Admin: registered new subscriptions:', JSON.stringify(result));
                  res.json(result);
        } catch (err) {
                  console.error('Admin: failed to register new subscriptions:', err);
                  res.status(500).json({ error: err.message });
        }
});
// TEMPORARY debug route (added 2026-07-21, remove after use): fetches and returns the
// raw transcript JSON for a given recordingId, so we can see GoTo's actual transcript
// shape/format instead of guessing from the docs. Not auth-protected - fine for a
// short-lived debug aid, but should be deleted before this is left running long-term.
app.get('/admin/debug-transcript/:recordingId', async (req, res) => {
        try {
                  const fetched = await fetchTranscript(req.params.recordingId);
                  const redacted = cardRedact.redactTranscript(fetched);
                  if (redacted.masked) console.log(`Card data masked on recording ${req.params.recordingId}.`);
                  res.json(redacted.transcript);
        } catch (err) {
                  res.status(500).json({ error: err.message });
        }
});

// One-off admin route (added 2026-07-21): renames the top-level Drive destination
// folder from "Call Recordings" to "Call Recordings & Transcriptions" now that
// per-call transcript Docs live there too (see driveClient.js). Hit once, confirm the
// JSON response, then this can be removed in a follow-up commit.
app.get('/admin/rename-drive-folder', async (req, res) => {
        try {
                  const folder = await driveClient.renameFolder(process.env.GOOGLE_DRIVE_FOLDER_ID, 'Call Recordings & Transcriptions');
                  res.json(folder);
        } catch (err) {
                  res.status(500).json({ error: err.message });
        }
});

// Reusable admin route (added 2026-07-23, per Joshua): manually replays the
// summarize -> transcript Doc -> Heymarket-post steps for one call, given its
// recordingId plus the call's known metadata. Exists for exactly the failure mode
// found on 2026-07-23 (outbound call to 916-704-0736): a fast run of back-to-back
// deploys of THIS pipeline's own code landed in the narrow window between that call
// ending and its 45-second quiet-period finalize timer (see interactions.js) firing.
// Render's deploy cutover replaces the old process with a new one once the new one is
// healthy - a clean handoff, not a crash - so nothing was ever logged as an error, but
// every in-memory timer on the old process (including that call's pending finalize)
// was lost with it. The call's recording and transcript had both already been fetched
// successfully and the recording archived to its Drive folder by that point; only the
// summarize+post step never got to run. This route replays that last step by hand
// using data already visible in the Render logs for the affected call (the recordingId
// GoTo assigned it, plus the metadata from its own call-state log lines), reusing the
// exact same openaiClient.summarizeInteraction / driveClient.createTranscriptDoc /
// heymarketClient.postPrivateNote pipeline finalizeInteraction() itself calls - nothing
// about the summary/Doc/note is built differently here. Not wired up to
// interactions.js's automatic finalize/dedup bookkeeping (recentlyFinalizedConversation
// SpaceIds etc.) since it's meant for exactly this rare, already-diagnosed case, not
// for routine use - existing safeguards elsewhere still apply to the automatic path.
app.post('/admin/reprocess-call', async (req, res) => {
        try {
                  const {
                              recordingId,
                              externalNumber,
                              externalName,
                              direction,
                              callCreated,
                              callEnded,
                              csrChain,
                              folderId,
                              answered,
                  } = req.body || {};

          if (!recordingId || !externalNumber || !direction) {
                      return res.status(400).json({ error: 'recordingId, externalNumber, and direction are required' });
          }

          console.log(`Admin: reprocessing call for recording ${recordingId} (${externalNumber}, ${direction})...`);
                  const transcript = await fetchTranscript(recordingId);

          const legRecords = [{
                      conversationSpaceId: 'admin-reprocess',
                      legId: recordingId,
                      recordingId,
                      transcript,
                      direction,
                      callCreated,
                      csrChain: csrChain || [],
          }];
                  const csrPath = (csrChain || []).map((c) => roster.formatTeamMember(c));

          const summaryResult = await openaiClient.summarizeInteraction({
                      legRecords,
                      csrPath,
                      externalName,
                      externalNumber,
                      direction,
                      callCreated,
                      callEnded,
                      answered: answered === true ? true : answered === false ? false : null,
          });
          const tagged = await callIntent.applyPipedrive(summaryResult, {
                      externalNumber,
                      direction,
                      answered: answered === true ? true : answered === false ? false : null,
          });
          const summaryText = tagged.summary;

          const topFolderId = process.env.GOOGLE_DRIVE_FOLDER_ID;
                  const folderName = driveClient.buildCallFolderName({ callCreated, direction, externalNumber });
                  const folder = folderId
                    ? { id: folderId, webViewLink: `https://drive.google.com/drive/folders/${folderId}` }
                              : await driveClient.getOrCreateCallFolder(topFolderId, folderName);

          const headerFields = {
                      externalName,
                      externalNumber,
                      direction,
                      csrPath,
                      callCreated,
                      callEnded,
                      callTypeLabel: tagged.callTypeLabel,
                      partyName: tagged.partyName,
                      partyRole: tagged.partyRole,
                      intent: tagged.intent,
                      outcome: tagged.outcome,
                      lead: tagged.lead,
                      pipedriveDeal: tagged.pipedriveDeal,
          };
                  const docHtml = interactions.buildTranscriptDocHtml({
                      ...headerFields,
                      summaryText,
                      legRecords,
                  });

          const createdDoc = await driveClient.createTranscriptDoc(folder.id, `${folderName} - Call Summary & Transcript`, docHtml);
                  console.log(`Admin: created transcript Doc for reprocessed call in folder ${folder.id}.`);

          const noteText = openaiClient.formatCallNote({
                      summary: summaryText,
                      folderLink: folder.webViewLink,
                      headerLines: callIntent.headerRows(headerFields),
          });
                  await heymarketClient.postPrivateNote(externalNumber, noteText, direction);
                  console.log(`Admin: posted Heymarket private note for reprocessed call (${externalNumber}).`);

          res.json({
                      ok: true,
                      folderLink: folder.webViewLink,
                      transcriptLink: createdDoc && (createdDoc.webViewLink || null),
                      summary: summaryText,
                      intent: tagged.intent,
                      outcome: tagged.outcome,
                      lead: tagged.lead,
                      pipedriveDeal: tagged.pipedriveDeal,
          });
        } catch (err) {
                  console.error('Admin: failed to reprocess call:', err);
                  res.status(500).json({ error: err.message });
        }
});

// Lightweight admin route (added 2026-07-23, per Joshua): posts an ALREADY-KNOWN
// summary straight to Heymarket, with no re-fetching, re-summarizing, or Doc creation.
// Exists alongside /admin/reprocess-call for the narrower case where a call's
// transcript Doc already exists in Drive (created normally by the automatic pipeline)
// but its Heymarket post was skipped or lost for some other reason - re-running
// /admin/reprocess-call for that case would create a redundant second Doc in the same
// folder. Found useful the same day as /admin/reprocess-call itself: a real call
// (916-216-5726) had its Heymarket post wrongly suppressed by the DUPLICATE-LEG dedup
// safety net (see interactions.js's DUPLICATE-LEG DEDUP FALSE POSITIVE FIX) even though
// its transcript Doc had already been created correctly - this route posts the summary
// that was already generated (visible in the Render logs) without touching Drive again.
app.post('/admin/post-note', async (req, res) => {
        try {
                  const { externalNumber, direction, summaryText, folderLink } = req.body || {};
                  if (!externalNumber || !summaryText) {
                              return res.status(400).json({ error: 'externalNumber and summaryText are required' });
                  }
                  // Same body as the automatic pipeline: summary narrative, then the
                  // recording link. A leading "Call type:" line is not posted.
                  const noteText = openaiClient.formatCallNote({ summary: summaryText, folderLink });
                  await heymarketClient.postPrivateNote(externalNumber, noteText, direction);
                  console.log(`Admin: posted Heymarket private note for ${externalNumber} (no Doc created).`);
                  res.json({ ok: true });
        } catch (err) {
                  console.error('Admin: failed to post note:', err);
                  res.status(500).json({ error: err.message });
        }
});

// Polls Heymarket contact notes for "@transcript" team feedback flags (added
// 2026-07-30, per Joshua - see src/feedbackMonitor.js for why this is a poll rather
// than a webhook - Heymarket only allows one webhook URL per team, and this account's
// is already committed elsewhere, plus there's no webhook event for contact-note
// changes anyway). Every cycle just re-checks contact notes for any phone number with
// a recent call (see src/interactions.js's Calls-sheet logging).
const FEEDBACK_POLL_INTERVAL_MS = 5 * 60 * 1000;
setInterval(() => {
feedbackMonitor.pollFeedback().catch((err) => console.error('Error polling Heymarket feedback:', err));
}, FEEDBACK_POLL_INTERVAL_MS);
// Also run once shortly after startup instead of waiting a full interval.
setTimeout(() => {
feedbackMonitor.pollFeedback().catch((err) => console.error('Error polling Heymarket feedback:', err));
}, 15 * 1000);

// Manual trigger for the feedback poll (added 2026-07-30) - forces an immediate check
// instead of waiting up to FEEDBACK_POLL_INTERVAL_MS, same pattern as the other
// /admin/* routes in this file.
app.get('/admin/poll-feedback', async (req, res) => {
try {
const result = await feedbackMonitor.pollFeedback();
res.json({ ok: true, ...result });
} catch (err) {
console.error('Admin: failed to poll feedback:', err);
res.status(500).json({ error: err.message });
}
});

// Where the Call Intent Master sheet lives. Creates it on first use if needed.
app.get('/admin/intent-sheet', async (req, res) => {
        try {
                  const sheet = await sheetsClient.getOrCreateIntentSheet();
                  res.json({
                            title: sheetsClient.INTENT_SHEET_NAME,
                            tab: sheetsClient.INTENT_TAB,
                            spreadsheetId: sheet.id,
                            url: sheet.url,
                            created: sheet.created,
                  });
        } catch (err) {
                  console.error('Admin: Call Intent Master sheet is unavailable:', err);
                  res.status(500).json({ error: err.message });
        }
});

app.get('/healthz', (req, res) => res.json(healthPayload()));

const port = process.env.PORT || 3001;
app.listen(port, () => {
  const book = roster.getRoster();
  const extensions = book.byExtension ? book.byExtension.size : 0;
  const source = process.env.TEAM_ROSTER_JSON
    ? 'TEAM_ROSTER_JSON'
    : (process.env.TEAM_ROSTER_PATH || 'config/team-roster.json');
  console.log(`GoTo Call Notes listening on :${port}`);
  const teamCells = book.byPhone ? book.byPhone.size : 0;
  console.log(`Roster: ${extensions} extensions from ${source}. Team cell numbers: ${teamCells}.`);
  if (!extensions) {
    console.error('Roster is empty. A transcript introduction cannot be matched to a team member, so inbound Team Member(s) stays unknown.');
  }
  warnIfAdminOpen();
  sheetsClient.announceIntentSheet().catch((err) => {
    console.error(`Call Intent Master sheet is unavailable (Docs and HeyMarket notes will still post): ${err.message}`);
  });
});
