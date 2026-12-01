/**
 * Automatic analysis of new images: the setting, and the one thing a client may say about it.
 *
 * It costs money and nobody is asked per picture, so it is the operator's explicit choice, off
 * by default: whoever runs the server sets AUTO_ANALYZE_UPLOADS=true. With it on, a new picture
 * in a project (an upload, a generated image) is sent to a vision model in the background (the
 * register's `vision` model at OpenRouter unless the workspace's `default_vision_model` names
 * another), paid with the SERVER's own key. A workspace's own key is used only when its owner or
 * an administrator turned on "Använd vår nyckel för automatisk bildanalys" (off by default);
 * with neither key nothing is analysed and nothing is charged (services/workspace-keys.ts rule
 * 4, services/vision-analyze.ts `autoAnalysisKey`). Analysis a user asks for ("Analysera",
 * `?analyze=1`) is not affected.
 *
 * No database and no provider call here: `/api/auth/me` and the tests read this without either
 * (the register is a JSON file).
 */
import { apiPrice, modelWithRole, service, type Price } from './model-registry.js';
import { envKey } from './provider-keys.js';

/** Whether the operator turned automatic analysis on. */
export function autoAnalyzeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.AUTO_ANALYZE_UPLOADS ?? '').trim().toLowerCase() === 'true';
}

/**
 * `autoAnalyze` on `POST /api/assets/upload` (query string or multipart field): `0` or `false`
 * means that this upload is not to be analysed automatically. A client sends it for what is a
 * new version of something that exists (a save from an editing app, a returned edit) and for
 * uploads nobody agreed to pay for (an agent without `allowPaid`).
 *
 * It can only turn the analysis off. Every other value (`1`, `true`, `yes`, an empty string)
 * and no value at all leave the server's setting in charge; when the parameter is repeated or
 * sent in both places, one `0` or `false` is enough.
 */
export function autoAnalyzeDeclined(...values: unknown[]): boolean {
  return values.flat(Infinity).some((v) => typeof v === 'string' && ['0', 'false'].includes(v.trim().toLowerCase()));
}

/**
 * Where the automatic analysis sends a picture, for the app's notices (`server.autoAnalyzeBy`):
 * the service and the model by name, and the register's price for one call, or null when it is
 * unknown (OpenRouter prices the model per token, so what one picture costs is not known before
 * the call). A workspace that set its own `default_vision_model` may use another model.
 *
 * `key` is whose key it runs on by default: `server` when the server has its own key for the
 * service, `none` when it has none (then nothing is analysed and nothing is charged, unless a
 * workspace chose its own). `ownKeyByChoice: true`: a workspace's owner or an administrator can
 * choose the workspace's own key instead (`autoAnalysis` in `GET /workspaces/:id/settings` says
 * what one workspace runs on).
 */
export interface AutoAnalyzeBy { serviceId: 'openrouter'; service: string; model: string; modelName: string; price: Price | null; key: 'server' | 'none'; ownKeyByChoice: true }

export function autoAnalyzeBy(env: NodeJS.ProcessEnv = process.env): AutoAnalyzeBy {
  const model = modelWithRole('vision', 'openrouter');
  return { serviceId: 'openrouter', service: service('openrouter').name, model: model.id, modelName: model.name, price: model.price ? apiPrice(model.price) : null,
    key: envKey('openrouter', env) ? 'server' : 'none', ownKeyByChoice: true };
}

/**
 * What a signed-in client is told about this server (`server` beside `data` in
 * `GET /api/auth/me`). Never in `GET /health`: that one answers anybody.
 *
 * `structureTrash`: `DELETE /api/stories/:id` and `/api/scenes/:id` put the story or scene in
 * the trash (services/structure-trash.ts) instead of deleting it for good. A client that does
 * not see the field is talking to a server from before the trash, where those deletes cannot
 * be undone, and must say so (and not offer what that server refuses).
 *
 * `projectTrash`: `DELETE /api/projects/:id` puts the whole project in the trash
 * (services/project-trash.ts), open sockets into it close with 4410, and `project:trashed` /
 * `project:restored` are sent. A client that does not see the field must not offer it: an
 * older server answers 404 to that delete.
 */
export function sessionServerInfo(env: NodeJS.ProcessEnv = process.env): { autoAnalyze: boolean; autoAnalyzeBy?: AutoAnalyzeBy; structureTrash: true; projectTrash: true; audioClipMute: true; audioWavUpload: true; transcripts: true; jobCancel: true; redoIds: true; redoKeepsFiles: true; takeGroups: true; clonedVoice: true; relinkTakes: true; takeGroupBatch: true; workspaceScopedProjects: true; invites: true; audioAnalysisAsks: true; copilotClientTurnId: true; toolRunIds: true; radioPlayResume: true; libraryScriptName: true } {
  // audioClipMute: PATCH …/audio/:id takes `muted` (the clip's own shared mute).
  // audioWavUpload: POST …/audio/upload-wav takes a WAV as the body, streamed, up to 2 GB.
  // transcripts: GET/PUT/DELETE …/audio/:id/transcript.
  // jobCancel: DELETE /api/jobs/:jobId cancels a running generation, upscale or 3D world.
  // redoIds: POST …/audio/upload-wav takes `id` and POST …/timeline-tracks takes `id` (an
  // id not in use), so a redo puts a clip or track back with the id it had.
  // redoKeepsFiles: DELETE …/audio/:id?keepFile=true keeps the clip's file for a redo,
  // POST …/audio/:id/restore-kept puts the clip back from it with its id, DELETE …/audio/:id/kept
  // lets it go (services/redo-kept-audio.ts).
  // takeGroups: the clips' JSON has takeGroupId and takeActive, PUT …/take-groups/:id writes a
  // whole take group, PATCH …/audio/:id refuses muted:false on a take that is not active (409
  // take_not_active) (lib/take-groups.ts).
  // clonedVoice: the clips' JSON has clonedVoice for speech made with a cloned voice, PATCH
  // …/audio/:id sets it (never clears it), a take gets its original's (lib/cloned-voice.ts).
  // relinkTakes: POST …/audio/:id/relink-takes links takes to their original again (an undo of
  // the original's delete: its takes lost the link when it went).
  // takeGroupBatch: PUT …/take-groups writes several take groups in one transaction, each with its
  // own ifActiveId; one refused group (409 stale) and none is written.
  // autoAnalyzeBy: only when autoAnalyze is on, where each new picture goes and at what price
  // (`autoAnalyzeBy()` above), so that the app can say it where it says that the analysis is on.
  // workspaceScopedProjects: GET /workspaces/:id/projects lists the caller's projects in THAT
  // workspace only, and every read follows the project rule; a client that
  // does not see this (an older server listed every workspace's projects) filters the list itself.
  // invites: invite links (docs/api-reference.md "Invite links"): POST/GET/DELETE
  // /workspaces/:id/invites, POST /api/invites/preview and /accept, and register's inviteToken.
  // audioAnalysisAsks: the Copilot's listening (analyze_audio) stops the turn with an
  // `audio_analysis_request` and runs only on the app's {"decision":"run"}: the user is
  // asked before every call. A client that does not see it is talking to a server that listens at
  // once, says so, and sends `disableAudioAnalysis: true` with each Copilot request.
  // copilotClientTurnId: POST …/copilot/chat takes `clientTurnId`: the question is kept
  // with it before the model is called, the same id again runs nothing (the kept turn, or 409
  // turn_in_progress), and GET …/copilot/history gives the newest first with `order=newest` or
  // `before` and says `nextCursor`. A client that does not see it sends no id and reads the old order.
  // toolRunIds: the screenplay tools' routes take `clientRunId`, and GET …/screenplay/tool-runs?ids=
  // gives a run's saved answer (lib/tool-runs.ts). A client that does not see it sends no id.
  // radioPlayResume: a radio play saves each line as it is made, a play a stopped process left
  // `generating` goes back to `draft` with them, a second generate while one runs is 409
  // `generation_in_progress`, and POST /radio-plays/:id/cancel stops it before its next line
  // (lib/radio-play-runs.ts). A client that does not see it offers no Avbryt.
  // libraryScriptName: characters, locations and props have `scriptName`, the name the screenplay
  // uses for them (lib/script-name.ts, migration 0013), taken by their POST and PATCH and carried
  // by the project package. A client that does not see it sends no scriptName (an older server
  // refuses the field) and offers no "Name in the Screenplay".
  const on = autoAnalyzeEnabled(env);
  return { autoAnalyze: on, ...(on ? { autoAnalyzeBy: autoAnalyzeBy(env) } : {}), structureTrash: true, projectTrash: true, audioClipMute: true, audioWavUpload: true, transcripts: true, jobCancel: true, redoIds: true, redoKeepsFiles: true, takeGroups: true, clonedVoice: true, relinkTakes: true, takeGroupBatch: true, workspaceScopedProjects: true, invites: true, audioAnalysisAsks: true, copilotClientTurnId: true, toolRunIds: true, radioPlayResume: true, libraryScriptName: true };
}
