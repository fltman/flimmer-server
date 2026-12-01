# The project package (`.flimmerproject`)

One project, from one Flimmer to another: from a server to Flimmer on a Mac alone, from a Mac
to a server, or between two servers. The code is `server/src/services/project-package/`
(`format.ts` is the format, `export.ts` and `import.ts` the two directions) and
`server/src/routes/project-package.ts`; the app's side is described in the app's manual
("Moving a project").

## What a package is

A zip archive (stored entries, no ZIP64, so under 4 GiB) with these entries and no others:

| Entry | What it is |
|---|---|
| `manifest.json` | `format` (`"flimmer.project"`), `formatVersion` (1), `versions` (`server`: the server's version; `schema`: its newest migration), `projectSha256` (SHA-256 of `project.json`), `project.name`, `counts` (stories, scenes, shots, clips, takes, assets, canvas nodes, scripts, timeline tracks, audio clips, export presets, characters, locations, props, media files; the three library counts since 2026-12-01, absent in an older package), `omitted` (what the project had that the package does not carry, counted), and `media`: every media file with `file`, `size`, `sha256` and `contentType` |
| `project.json` | the project (below) |
| `media/<sha256>.<ext>` | each media file once, named by its content |

The file's uniform type is `com.brattoo.flimmer.project` (the app declares it), its media type
`application/vnd.brattoo.flimmer.project+zip`.

### What `project.json` carries

- `project`: name, description, thumbnail, the frame rate as an exact rational
  (`frameRate: {num, den}`) and the frame size (`frameSize: {width, height}`);
- `stories`, `scenes` (with each scene's Yjs document as stored), `shots`, `clips`, `takes`;
- `assets`: the metadata of the project's assets (kind, file, thumbnail, name, type, size,
  dimensions, and of the asset's own metadata only what describes the content: prompt, model,
  seed and the like; nothing of where it came from);
- `canvas`: `nodes` (place, size, rotation, stacking, lock, group, scene, and the node's own
  data) and `edges` (`derivedFrom`: a generation and its source; `upscaledFrom`: an upscale and
  its original);
- `scripts`: the screenplays, with their Yjs documents as stored (`yjsBinary`), their text and
  their structure;
- `timelineTracks` and `audioClips` (with their track, scene, linked shot and the clip a new
  take was made from; `muted: true` on a clip that is muted with its own flag, an optional
  field since 2026-11-17 that is written only when true, so formatVersion stays 1: an older
  reader leaves it out and names it, `audioClips.*.muted`, and the clip sounds there;
  `clonedVoice` (optional, since 2026-11-19) on a clip made with a cloned voice, the voice it
  was made with, `{"voiceName", "provider", "model"}` (the provider rules; written
  only on a marked clip, so formatVersion stays 1: an older reader leaves it out and names it,
  `audioClips.*.clonedVoice`, and the clip is then unmarked there); `takeGroup` (optional,
  since 2026-11-19) for a clip in a take group (collapsed takes), a package-local label
  (`takegroup-1`, `takegroup-2`…) written only for a group with two or more clips in the package,
  and `takeActive: true` on its active take (written only when true). The import gives each label
  a new group id and makes the group again with the same active take; a package with an active
  take in no group, a group of one or two active takes in one group is refused (`reference`). The
  sound does not depend on them (every member that is not active is muted, and `muted` travels),
  so formatVersion stays 1: an older reader leaves them out and names them, and the clips are
  then in no group there;
- `transcripts` (optional, since 2026-11-17, written only when a clip has one): each audio
  clip's transcript, by the clip's local id (`audio`), with its words in the clip's file time,
  its speakers, its `source` (who made it, and whether the sound left the Mac and to which
  provider), `edited` and the file length it was made for. An optional field: **formatVersion
  stays 1**, and an older reader leaves it out and names it (`transcripts`). A transcript is
  never on the share page (v1);
- `filmTranscripts` (optional, since 2026-11-17): the same for a film's own sound,
  by the film asset's local id (`asset`), times in the film's file. Optional as well: formatVersion
  stays 1, and an older reader leaves it out and names it;
- `exportPresets`: the workspace's own export presets;
- `library` (optional, since 2026-12-01; written only when the project has one):
  the project's `characters`, `locations` and `props`, each with `id` (`character-1`,
  `location-1`, `prop-1` …), `name`, `description`, `references` (its reference pictures, by the
  local id of an asset in the package: `["asset-3", "asset-7"]`) and `states` (its looks: `id`
  `state-1` … unique across the library, `label`, `description`, `sortOrder`, `references`); a
  character also has `defaultCostume` and `notes`. An entry with a name in the screenplay has
  `scriptName` (since 2026-12-01: the character's cue or the location's place
  in the scene heading, as the library's routes store it: trimmed, 1 to 200 characters, one
  line); it is written only when the entry has one (one that was only an account's address is
  left out, the entry travels without it) and the import restores it. An entry without it, as in
  every package from before, is imported without one; an older reader leaves the field out and
  names it (`library.characters.*.scriptName`) and imports the entry. A `scriptName` that is not
  what the format says (empty, too long, more than one line) makes the entry one the import
  cannot restore, like a missing name. A picture is carried as an asset, so one that
  is also a take, on the canvas or in another entry's references travels once; a workspace asset
  that only the library names travels too. A reference to an asset that does not travel (in the
  trash, of another workspace, without its file) is left out and counted under
  `omitted.references`; the entry travels without it. An optional field: **formatVersion stays
  1**. An older reader leaves it out and names it (`library`), and the project then has no
  library there; a package without it (from before) imports as a project without a library.
  The import reads it entry by entry and look by look, gives each a new id and its references
  the imported assets' new ids. An entry or a look it cannot restore (not what the format says,
  such as a missing name or label, or an id used twice) is skipped, and a reference to an asset
  that is not in the package is left out of its entry; neither refuses the package. The import's
  answer and its job's result say it: `library` (`characters`, `locations`, `props`, `states`
  restored, `skipped`: `[{kind, id, name, reason}]` with `reason` `schema` or `duplicate_id`,
  and `droppedReferences`). Which characters, locations and props a scene has (the breakdown's
  links, with costume and set dressing) is not carried yet: counted as `sceneLibraryLinks`.

Every reference inside the package is to something in the package: a row by its local id
(`story-1`, `shot-3`, `node-12`, `audio-2` …, numbered in the project's own order), a file by
its entry name (`media/<sha256>.png`). No database id, no absolute path, no server address.

### What a package never carries

Members and every other person (ids, names, e-mail addresses; the address of an account of the
workspace is also taken out of the texts), shot assignees, comments (also their anchors in a
screenplay's text), team chat, share links, API keys and every other setting, what is in the
trash, the generation history and every provider's ids and addresses, script versions and
branches, a scene's links to the library (`sceneLibraryLinks`), and media of a kind the package
does not carry. What the project had of each is counted under `omitted` in the manifest, so nothing is
lost without a word: `members`, `assignees`, `comments`, `screenplayComments`, `chatMessages`,
`shareLinks`, `generationHistory`, `screenplayVersions`, `trashedStories`, `trashedScenes`,
`trashedAssets`, `libraryEntries` (before 2026-12-01 every entry of the library; now an entry or
a look whose name is empty, which cannot be one in a package), `sceneLibraryLinks`,
`externalUrls`, `references` (a link to something the package does not carry), `missingMedia` (a file the server no longer has) and
`unsupportedMedia`.

The media a package carries: PNG, JPEG, GIF, WebP; MP4, M4V, QuickTime, WebM; WAV, MP3, M4A,
AAC, FLAC, Ogg, AIFF; GLB, glTF, PLY, USDZ (`MEDIA_TYPES` in `format.ts`). A file's first bytes
must be what its extension says, on export and on import.

## Exporting

`POST /api/projects/:id/package` (no body; owners and editors of the project, never a reader)
answers 202 with a job, `GET /api/project-packages/:jobId` follows it, and
`GET /api/project-packages/:jobId/file` gives the package once the job is `done` (it is kept
for 30 minutes). The free space is checked before the package is written: a job fails with
`not_enough_space` (`needed`, `available`) when the server's disk has less than the package
plus 256 MB.

## Importing

`POST /api/projects/import-package?workspaceId=…` with the package as the body
(`application/zip`; owners, administrators and editors of the workspace). The upload goes to
the staging folder, never into `uploads/`, and the package is checked before anything runs:

- only the entries above: any other name (`../x`, `/Users/…`, `media/../x`) is refused, so
  nothing can land outside its place; symbolic links, ZIP64, encryption, overlapping entries,
  a duplicate name and other compression methods than stored and deflate are refused;
- the limits: the package's size (under 4 GiB; `PACKAGE_MAX_BYTES` lowers it), 20 000 media
  files (`PACKAGE_MAX_MEDIA`), 256 MB for each JSON entry (`PACKAGE_MAX_JSON_BYTES`);
- the format: `format`, `formatVersion` (a newer one: 400 `package_newer_format`), the
  manifest's and `project.json`'s schemas (a wrong type or value is refused; a field this
  server does not know is left out and named, see "Changing the format"),
  `projectSha256`, and every reference (to a row, to a media file);
- the media list against the zip: every listed file there with its size, nothing unlisted.

A refused package is 400 `package_invalid` with a `reason` (`not_zip`, `entry_name`,
`symlink`, `duplicate_entry`, `too_many_entries`, `too_large`, `no_manifest`, `not_a_package`,
`manifest`, `schema`, `project_checksum`, `reference`, `duplicate_id`, `media_missing`,
`media_unlisted`, `media_type`, `media_size` …) and nothing is kept. Then, as a job: the free
space (twice the media, on the staging folder's and on the uploads' volume), every media file
out of the zip with its SHA-256, size and content type checked against the manifest (a job
that finds one that is not what the manifest says fails with `package_media_mismatch`), the
files moved into `uploads/imported/` and `uploads/audio/` under new names, and every row
written in ONE transaction. The import makes a NEW project, with new ids, owned by the one who
imported it, and writes over nothing; an export preset of a name and format the workspace
already has is not added again. `DELETE /api/project-packages/:jobId` cancels it (`canceled`);
a canceled or failed import leaves no row and no file.

On Flimmer on a Mac alone the app sends the package to its helper, which imports it the same
way. The imported files are under the helper's `uploads/`, so they are in the next backup's
media store and in the check for missing files like every other file.

The jobs are in the server's memory: a server that restarts forgets them and removes what they
left in the staging folder (`package-staging` in the data folder, or `PACKAGE_STAGING_DIR`).

## Changing the format

`formatVersion` says what a reader must understand. It stays 1 for:

- a new **optional** field, anywhere: a package without it must mean what it meant before
  the field existed. An older reader imports what it knows and leaves out a field it does not
  know, and says which (`ignoredFields` in the import's answer and in the job's result, by path
  with `*` for an index: `shots.*.lens`); the app shows it. Add the field to `format.ts`
  (optional, nullable or with a default), to the export and to the import together, and to
  this file;
- a new entry in `omitted` or `counts` (the manifest's records are open for that);
- a new kind of media, as long as it is optional for the reader (an older reader refuses a
  package that has it, with `media_type`, so say so in the release notes).

It becomes 2 for: a field that is removed, renamed or gets another type or meaning; a new
required field; another way of naming media or rows; a new kind of entry in the zip; and
anything an older reader would read wrongly instead of refusing. A reader refuses a newer
version by name (`package_newer_format`) and keeps reading every older one it knows.
