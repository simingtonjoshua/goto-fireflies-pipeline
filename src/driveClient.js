// Archives call recordings AND transcript/summary Google Docs to Google Drive for
// indefinite long-term storage. Uses a single pre-authorized OAuth2 refresh token
// rather than a service account, because a service account has no storage quota of
// its own and cannot own files in a user's My Drive. The refresh token was obtained
// via Google's OAuth 2.0 Playground on 2026-07-20/21, authorizing as
// jsimington@budgetblinds.com with the minimal, non-sensitive `drive.file` scope (this
// app can only see/manage files it creates itself - it cannot browse or read the rest
// of that account's Drive). The top-level destination folder is named "Call Recordings &
// Transcriptions" (renamed 2026-07-21 from "Call Recordings" now that transcripts live
// here too). On 2026-11-13 that folder, with the Call Feedback Log and Call Intent
// Master spreadsheets, was moved into the shared drive 0AMp-dLExMKeuUk9PVA. The file
// ids did not change, and jsimington@budgetblinds.com is an organizer there.
// drive.file grants follow the file id, but Drive still hides shared-drive items unless
// every files.list sets supportsAllDrives and includeItemsFromAllDrives, and every
// files.create / files.update / upload sets supportsAllDrives. Without those flags,
// list returns nothing and create/upload/update return 404.
//
// As of 2026-07-21, each call gets its own subfolder (see buildCallFolderName /
// getOrCreateCallFolder below) containing both the audio recording and a transcript+
// summary Google Doc, so Heymarket only needs to link to ONE folder per call instead
// of two separate files (see src/interactions.js finalizeInteraction). Both files
// inside that subfolder are also named with the folder's own name as a prefix (see
// server.js archiveToDrive and interactions.js finalizeInteraction), so either file
// still carries its date/direction/phone context if it's ever viewed on its own.
//
// Env vars required: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN,
// GOOGLE_DRIVE_FOLDER_ID (the destination top-level folder, itself created by this same
// app/token so it's visible under the drive.file scope).

const fetch = require('node-fetch');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
// files.list must ask for shared-drive items. Create, update, and upload only need
// supportsAllDrives; includeItemsFromAllDrives is not a valid parameter on those methods.
const ALL_DRIVES_LIST_PARAMS = 'supportsAllDrives=true&includeItemsFromAllDrives=true';
const ALL_DRIVES_WRITE_PARAMS = 'supportsAllDrives=true';
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink&' + ALL_DRIVES_WRITE_PARAMS;
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const DOC_MIME = 'application/vnd.google-apps.document';

// Cached in-memory between calls so we don't refresh a new access token on every single
// recording upload - access tokens are valid for ~1 hour, refreshed a minute early here
// to leave margin for the upload itself.
let cachedToken = null; // { accessToken, expiresAt }

async function getAccessToken() {
        if (cachedToken && Date.now() < cachedToken.expiresAt - 60 * 1000) {
                  return cachedToken.accessToken;
        }

  const res = await fetch(TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                        client_id: process.env.GOOGLE_CLIENT_ID,
                        client_secret: process.env.GOOGLE_CLIENT_SECRET,
                        refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
                        grant_type: 'refresh_token',
            }),
  });
        if (!res.ok) {
                  throw new Error(`Failed to refresh Google Drive access token (${res.status}): ${await res.text()}`);
        }
        const data = await res.json();
        cachedToken = { accessToken: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
        return cachedToken.accessToken;
}

let driveRequest = fetch;
let driveTokenProvider = null;

function setDriveTransportForTests(transport = {}) {
        driveRequest = transport.fetch || fetch;
        driveTokenProvider = transport.tokenProvider || null;
}

function resetDriveTransportForTests() {
        driveRequest = fetch;
        driveTokenProvider = null;
        cachedToken = null;
        resetCallFolderCache();
}

async function currentAccessToken() {
        if (driveTokenProvider) return driveTokenProvider();
        return getAccessToken();
}

// Maps a recording's Content-Type to a sensible file extension for the Drive filename.
function extForContentType(contentType) {
        if (contentType.includes('wav')) return 'wav';
        if (contentType.includes('mp4') || contentType.includes('m4a')) return 'm4a';
        if (contentType.includes('ogg')) return 'ogg';
        return 'mp3';
}

// Formats an ISO timestamp as "Jul 21, 2026 9:32 PM" in Pacific time, matching the
// franchise's local timezone regardless of where this Render instance's clock is set.
// Used for the human-readable "Call started"/"Call ended" lines in the transcript Doc.
function formatPacific(isoString) {
        const d = isoString ? new Date(isoString) : new Date();
        const date = d.toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: '2-digit', year: 'numeric' });
        const time = d.toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' });
        return `${date} ${time}`;
}

// Formats an ISO timestamp as "2026-07-21" (YYYY-MM-DD, Pacific time) - used for the
// per-call folder/file naming convention instead of formatPacific's "Jul 21, 2026" style
// (per Joshua, 2026-07-21: YYYY-MM-DD sorts correctly and scans faster in a file list).
function formatDateForFilename(isoString) {
        const d = isoString ? new Date(isoString) : new Date();
        // en-CA's locale date format is YYYY-MM-DD - a reliable built-in way to get this
  // without hand-rolling zero-padding.
  return d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}

// Formats a raw phone number (however GoTo/Heymarket happened to send it - with or
// without a leading "+1") as "(916) 390-8378" for filenames/folder names that are
// meant to be read by a person, not parsed by a machine.
function formatPhoneForDisplay(number) {
        const digits = (number || '').replace(/\D/g, '');
        const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
        if (ten.length !== 10) return number || 'unknown number';
        return `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`;
}

// Builds the per-call subfolder name shared by both server.js (uploads the audio the
// moment RECORDING_UPLOADED fires) and interactions.js (creates the transcript+summary
// Doc once the interaction is finalized). The display name is not the folder's
// identity. Two calls in the same minute both archive before the outside number is
// known, so both names are "<time> - Inbound - unknown number". Looking that name up
// handed the second call the first call's folder, and a later rename stamped the
// shared folder with one of the numbers (2026-12-08 11:04 AM PT). Identity is the
// conversationSpaceId / recording id remembered below. A name lookup runs only for a
// real phone number, so two legs of one call that already know the number can still
// meet in one folder. An unknown number always creates a new folder.
function buildCallFolderName({ callCreated, direction, externalNumber }) {
        const date = formatDateForFilename(callCreated);
        const time = (callCreated ? new Date(callCreated) : new Date()).toLocaleTimeString('en-US', {
                  timeZone: 'America/Los_Angeles',
                  hour: 'numeric',
                  minute: '2-digit',
        });
        const dir = direction === 'OUTBOUND' ? 'Outbound' : direction === 'INBOUND' ? 'Inbound' : 'Call';
        const phone = formatPhoneForDisplay(externalNumber);
        return `${date} ${time} - ${dir} - ${phone}`;
}

// conversationSpaceId / recordingId -> { id, webViewLink, name }. The recording
// upload and the transcript Doc for one interaction must reuse this folder even
// after the display name changes. A second interaction must not find it by name
// while the number is still unknown.
const foldersByConversation = new Map();
const foldersByRecording = new Map();

function nameIsUnknownNumber(folderName) {
        return /(?:^| - )unknown number(?:\s|$)/i.test(String(folderName || ''));
}

function unknownFolderSuffix(identity = {}) {
        const raw = identity.conversationSpaceId || identity.recordingId || '';
        const compact = String(raw).replace(/[^a-z0-9]/gi, '');
        if (compact) return compact.slice(0, 8);
        return Math.random().toString(16).slice(2, 10);
}

function folderForIdentity(identity = {}) {
        if (identity.conversationSpaceId && foldersByConversation.has(identity.conversationSpaceId)) {
                  return foldersByConversation.get(identity.conversationSpaceId);
        }
        if (identity.recordingId && foldersByRecording.has(identity.recordingId)) {
                  return foldersByRecording.get(identity.recordingId);
        }
        return null;
}

function rememberFolderIdentity(folder, identity = {}) {
        if (!folder || !folder.id) return;
        const stored = {
                  id: folder.id,
                  webViewLink: folder.webViewLink || `https://drive.google.com/drive/folders/${folder.id}`,
                  name: folder.name || '',
        };
        if (identity.conversationSpaceId) foldersByConversation.set(identity.conversationSpaceId, stored);
        if (identity.recordingId) foldersByRecording.set(identity.recordingId, stored);
}

// Remembers a folder this interaction already archived into, so a later rename
// updates that folder instead of looking up the new display name.
function rememberCallFolder(folder, identity = {}) {
        rememberFolderIdentity(folder, identity);
}

function resetCallFolderCache() {
        foldersByConversation.clear();
        foldersByRecording.clear();
}

async function createCallFolder(parentId, folderName) {
        const accessToken = await currentAccessToken();
        const createRes = await driveRequest(`${DRIVE_FILES_URL}?fields=id,webViewLink&${ALL_DRIVES_WRITE_PARAMS}`, {
                  method: 'POST',
                  headers: {
                              Authorization: `Bearer ${accessToken}`,
                              'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({ name: folderName, mimeType: FOLDER_MIME, parents: [parentId] }),
        });
        if (!createRes.ok) {
                  throw new Error(`Failed to create call folder "${folderName}" (${createRes.status}): ${await createRes.text()}`);
        }
        const created = await createRes.json();
        return { id: created.id, webViewLink: created.webViewLink, name: folderName };
}

async function findCallFolderByName(parentId, folderName) {
        const accessToken = await currentAccessToken();
        const escapedName = folderName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        const q = `'${parentId}' in parents and name = '${escapedName}' and mimeType = '${FOLDER_MIME}' and trashed = false`;
        const listRes = await driveRequest(`${DRIVE_FILES_URL}?q=${encodeURIComponent(q)}&fields=files(id,webViewLink)&${ALL_DRIVES_LIST_PARAMS}`, {
                  headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!listRes.ok) return null;
        const listData = await listRes.json();
        const found = listData.files && listData.files[0];
        if (!found) return null;
        return { id: found.id, webViewLink: found.webViewLink, name: folderName };
}

// Returns the folder for this interaction. A conversationSpaceId or recordingId
// that already has a folder always gets that folder back (renamed in place when
// the outside number is now known). An unknown number never searches by name:
// the display name is shared by every call in that minute, so a search would
// attach this call to someone else's folder. A known number may still find the
// folder another leg of the same call created under that exact name.
async function getOrCreateCallFolder(parentId, folderName, identity = {}) {
        const cached = folderForIdentity(identity);
        if (cached) {
                  if (folderName && cached.name && cached.name !== folderName && !nameIsUnknownNumber(folderName)) {
                              try {
                                          const renamed = await renameFolder(cached.id, folderName);
                                          cached.name = (renamed && renamed.name) || folderName;
                                          if (renamed && renamed.webViewLink) cached.webViewLink = renamed.webViewLink;
                              } catch (err) {
                                          // The recording is already in this folder. A failed rename must
                                          // not send the transcript into a different call's folder.
                              }
                  }
                  rememberFolderIdentity(cached, identity);
                  return { id: cached.id, webViewLink: cached.webViewLink, name: cached.name };
        }

        if (nameIsUnknownNumber(folderName)) {
                  const uniqueName = `${folderName} (${unknownFolderSuffix(identity)})`;
                  const created = await createCallFolder(parentId, uniqueName);
                  rememberFolderIdentity(created, identity);
                  return created;
        }

        const existing = await findCallFolderByName(parentId, folderName);
        if (existing) {
                  rememberFolderIdentity(existing, identity);
                  return existing;
        }
        const created = await createCallFolder(parentId, folderName);
        rememberFolderIdentity(created, identity);
        return created;
}

// Renames the top-level destination folder. One-off helper for the 2026-07-21 rename
// from "Call Recordings" to "Call Recordings & Transcriptions" - exposed via the
// /admin/rename-drive-folder route in server.js since Render's free tier has no Shell
// access to run a one-off script directly.
async function renameFolder(folderId, newName) {
        const accessToken = await currentAccessToken();
        const res = await driveRequest(`${DRIVE_FILES_URL}/${folderId}?fields=id,name,webViewLink&${ALL_DRIVES_WRITE_PARAMS}`, {
                  method: 'PATCH',
                  headers: {
                              Authorization: `Bearer ${accessToken}`,
                              'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({ name: newName }),
        });
        if (!res.ok) {
                  throw new Error(`Failed to rename folder ${folderId} to "${newName}" (${res.status}): ${await res.text()}`);
        }
        return res.json();
}

// Uploads a recording buffer into the given Drive folder (the per-call subfolder as of
// 2026-07-21 - see buildCallFolderName/getOrCreateCallFolder) and returns its Drive file
// id + a webViewLink. Files land with Drive's default sharing (private to the
// authorizing account, i.e. Joshua) - nothing here makes them public.
async function uploadRecording(buffer, contentType, filename, folderId) {
        const accessToken = await currentAccessToken();
        const targetFolderId = folderId || process.env.GOOGLE_DRIVE_FOLDER_ID;

  const boundary = `goto_drive_upload_${Date.now()}_${Math.random().toString(16).slice(2)}`;
        const metadata = {
                  name: filename,
                  parents: targetFolderId ? [targetFolderId] : undefined,
        };

  const preamble =
            `--${boundary}\r\n` +
            `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
            `${JSON.stringify(metadata)}\r\n` +
            `--${boundary}\r\n` +
            `Content-Type: ${contentType}\r\n\r\n`;
        const closing = `\r\n--${boundary}--`;

  const body = Buffer.concat([Buffer.from(preamble, 'utf8'), buffer, Buffer.from(closing, 'utf8')]);

  const res = await driveRequest(UPLOAD_URL, {
            method: 'POST',
            headers: {
                        Authorization: `Bearer ${accessToken}`,
                        'Content-Type': `multipart/related; boundary=${boundary}`,
                        'Content-Length': String(body.length),
            },
            body,
  });

  if (!res.ok) {
            throw new Error(`Failed to upload recording "${filename}" to Google Drive (${res.status}): ${await res.text()}`);
  }

  const data = await res.json();
        return { id: data.id, webViewLink: data.webViewLink };
}

// Creates a Google Doc from HTML content inside the given folder, using Drive's
// on-the-fly import conversion (uploading a text/html source with a target mimeType of
// application/vnd.google-apps.document makes Drive convert it into a real, editable
// Google Doc rather than just storing raw HTML). This is how interactions.js's
// finalizeInteraction turns the assembled transcript + summary + metadata into a
// document that lives alongside the audio recording in the same per-call subfolder.
async function createTranscriptDoc(folderId, title, htmlContent) {
        const accessToken = await currentAccessToken();

  const boundary = `goto_drive_doc_${Date.now()}_${Math.random().toString(16).slice(2)}`;
        const metadata = {
                  name: title,
                  mimeType: DOC_MIME,
                  parents: folderId ? [folderId] : undefined,
        };

  const preamble =
            `--${boundary}\r\n` +
            `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
            `${JSON.stringify(metadata)}\r\n` +
            `--${boundary}\r\n` +
            `Content-Type: text/html; charset=UTF-8\r\n\r\n`;
        const closing = `\r\n--${boundary}--`;

  const body = Buffer.concat([
            Buffer.from(preamble, 'utf8'),
            Buffer.from(htmlContent, 'utf8'),
            Buffer.from(closing, 'utf8'),
          ]);

  const res = await driveRequest(UPLOAD_URL, {
            method: 'POST',
            headers: {
                        Authorization: `Bearer ${accessToken}`,
                        'Content-Type': `multipart/related; boundary=${boundary}`,
                        'Content-Length': String(body.length),
            },
            body,
  });

  if (!res.ok) {
            throw new Error(`Failed to create transcript Doc "${title}" (${res.status}): ${await res.text()}`);
  }

  const data = await res.json();
        return { id: data.id, webViewLink: data.webViewLink };
}

module.exports = {
        uploadRecording,
        extForContentType,
        buildCallFolderName,
        getOrCreateCallFolder,
        rememberCallFolder,
        resetCallFolderCache,
        nameIsUnknownNumber,
        createTranscriptDoc,
        renameFolder,
        formatPacific,
        formatDateForFilename,
        formatPhoneForDisplay,
        getAccessToken,
        ALL_DRIVES_LIST_PARAMS,
        ALL_DRIVES_WRITE_PARAMS,
        UPLOAD_URL,
        setDriveTransportForTests,
        resetDriveTransportForTests,
};
