import { pgTable, text, timestamp, integer, boolean, jsonb, real, uuid, pgEnum, index, uniqueIndex, check, doublePrecision, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';

/** The cloned voice a clip was made with (audio_tracks.cloned_voice, lib/cloned-voice.ts). */
export interface ClonedVoice { voiceName: string; provider: string; model: string | null }

// ============================================
// Enums
// ============================================

export const workspaceRoleEnum = pgEnum('workspace_role', ['owner', 'admin', 'editor', 'viewer']);
export const projectRoleEnum = pgEnum('project_role', ['owner', 'editor', 'viewer']);
export const assetTypeEnum = pgEnum('asset_type', ['image', 'video', 'reference', '3d_model']);
export const shotStatusEnum = pgEnum('shot_status', ['none', 'in_progress', 'needs_review', 'approved', 'done']);
export const shotTypeEnum = pgEnum('shot_type', ['wide', 'medium', 'close_up', 'extreme_close_up', 'over_shoulder', 'pov', 'aerial', 'custom']);
export const canvasObjectTypeEnum = pgEnum('canvas_object_type', ['image', 'sticky_note', 'text_label', 'group', 'video', 'freehand', 'arrow', 'shape', 'line', 'wormhole', 'audio']);

// Production management enums
export const continuityIssueTypeEnum = pgEnum('continuity_issue_type', ['costume', 'prop', 'location', 'timeline', 'custom']);
export const continuityIssueSeverityEnum = pgEnum('continuity_issue_severity', ['error', 'warning', 'info']);
export const continuityIssueStatusEnum = pgEnum('continuity_issue_status', ['open', 'resolved', 'dismissed']);
export const departmentEnum = pgEnum('department', [
  'production', 'direction', 'camera', 'lighting', 'sound', 'art',
  'costume', 'makeup', 'props', 'locations', 'vfx', 'editing', 'music', 'stunts', 'transport', 'catering',
]);
export const crewRoleEnum = pgEnum('crew_role', [
  'producer', 'executive_producer', 'line_producer', 'director', 'ad_1st', 'ad_2nd',
  'dp', 'camera_op', 'steadicam_op', 'focus_puller', 'dit',
  'gaffer', 'best_boy_electric', 'key_grip', 'best_boy_grip',
  'sound_mixer', 'boom_op',
  'production_designer', 'art_director', 'set_decorator',
  'costume_designer', 'wardrobe_supervisor', 'makeup_head', 'hair_stylist', 'sfx_makeup',
  'prop_master', 'prop_buyer',
  'location_manager', 'location_scout',
  'vfx_supervisor', 'editor', 'colorist', 'composer',
  'stunt_coordinator', 'transport_captain', 'craft_services',
  'script_supervisor', 'pa', 'other',
]);
export const shootDayStatusEnum = pgEnum('shoot_day_status', ['planned', 'confirmed', 'completed', 'cancelled']);
export const callSheetStatusEnum = pgEnum('call_sheet_status', ['draft', 'published']);
export const callSheetEntryStatusEnum = pgEnum('call_sheet_entry_status', ['expected', 'in', 'wrapped', 'cancelled']);
export const changeSourceTypeEnum = pgEnum('change_source_type', ['script', 'scene', 'character', 'location', 'prop', 'schedule']);
export const changeTypeEnum = pgEnum('change_type', ['created', 'updated', 'deleted']);
export const propagationStatusEnum = pgEnum('propagation_status', ['pending', 'reviewed', 'applied', 'dismissed']);
export const scoutReportStatusEnum = pgEnum('scout_report_status', ['draft', 'submitted', 'approved', 'rejected']);
export const radioPlayStatusEnum = pgEnum('radio_play_status', ['draft', 'generating', 'completed', 'failed']);
export const animaticStatusEnum = pgEnum('animatic_status', ['draft', 'generating', 'completed', 'failed']);
export const entityTypeEnum = pgEnum('entity_type', ['character', 'location', 'prop']);

// ============================================
// Users
// ============================================

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  name: text('name').notNull(),
  avatarUrl: text('avatar_url'),
  /** From before 17 November 2026: the reset token in plain text. Never written or read any more (migration 0006 empties it). */
  passwordResetToken: text('password_reset_token'),
  /** The SHA-256 (hex) of the reset token; the token itself is only in the mail (routes/auth.ts). */
  passwordResetTokenHash: text('password_reset_token_hash'),
  passwordResetExpires: timestamp('password_reset_expires'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// ============================================
// Workspaces
// ============================================

export const workspaces = pgTable('workspaces', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  ownerId: uuid('owner_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('workspace_owner_idx').on(table.ownerId),
]);

export const workspaceMembers = pgTable('workspace_members', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  role: workspaceRoleEnum('role').notNull().default('editor'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('ws_member_workspace_idx').on(table.workspaceId),
  index('ws_member_user_idx').on(table.userId),
  index('ws_member_composite_idx').on(table.workspaceId, table.userId),
]);

/**
 * An invite link to a workspace (lib/invites.ts, docs/api-reference.md "Invite links"). Only the
 * token's SHA-256 (hex) is stored: the token itself is in the answer that made the invite and
 * nowhere else. One use: `used_at` is set in the same transaction that makes the membership
 * (`UPDATE … WHERE used_at IS NULL RETURNING`). A revoked invite keeps its row (`revoked_at`).
 * The role is never owner or admin (the CHECK). Migration 0011.
 */
export const workspaceInvites = pgTable('workspace_invites', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull(),
  role: workspaceRoleEnum('role').notNull(),
  /** A locked address, in lower case: only an account with it may use the invite. Null: anybody with the link. */
  email: text('email'),
  createdById: uuid('created_by_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  usedAt: timestamp('used_at'),
  usedById: uuid('used_by_id').references(() => users.id, { onDelete: 'set null' }),
  revokedAt: timestamp('revoked_at'),
  revokedById: uuid('revoked_by_id').references(() => users.id, { onDelete: 'set null' }),
}, (t) => [
  uniqueIndex('workspace_invites_token_hash_idx').on(t.tokenHash),
  index('workspace_invites_workspace_idx').on(t.workspaceId),
  check('workspace_invites_role_not_admin', sql`${t.role} IN ('editor', 'viewer')`),
]);

// ============================================
// Projects
// ============================================

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description'),
  thumbnailUrl: text('thumbnail_url'),
  // The project's format (sql/2026-11-add-project-format.sql). The frame rate is an exact
  // rational (24000/1001 for 23.976), never a decimal; see lib/frame-rate.ts.
  fpsNum: integer('fps_num').notNull().default(24),
  fpsDen: integer('fps_den').notNull().default(1),
  frameWidth: integer('frame_width').notNull().default(1920),
  frameHeight: integer('frame_height').notNull().default(1080),
  createdById: uuid('created_by_id').notNull().references(() => users.id),
  /** In the trash since (`DELETE /api/projects/:id`); `POST /api/projects/:id/restore` brings
   * it back as it was. While set, the access layer resolves nothing in the project
   * (services/access.ts) and no list shows it (services/project-trash.ts). Never purged. */
  deletedAt: timestamp('deleted_at'),
  /** Who put it in the trash (no foreign key: the mark must survive that account). */
  deletedById: uuid('deleted_by_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('project_workspace_idx').on(table.workspaceId),
]);

export const projectMembers = pgTable('project_members', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  role: projectRoleEnum('role').notNull().default('editor'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('proj_member_project_idx').on(table.projectId),
  index('proj_member_user_idx').on(table.userId),
  index('proj_member_composite_idx').on(table.projectId, table.userId),
]);

// ============================================
// Stories
// ============================================

export const stories = pgTable('stories', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description'),
  sortOrder: integer('sort_order').notNull().default(0),
  storyClockData: jsonb('story_clock_data'), // Story Clock analysis + manual adjustments
  /** In the trash since (`DELETE /api/stories/:id`); `POST /api/stories/:id/restore` brings it
   * back with its scenes and shots. Every query that reads stories goes through `activeStory`
   * in db/active.ts. Never purged automatically. */
  deletedAt: timestamp('deleted_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('story_project_idx').on(table.projectId),
  index('story_project_sort_idx').on(table.projectId, table.sortOrder),
]);

// ============================================
// Scenes
// ============================================

export const scenes = pgTable('scenes', {
  id: uuid('id').primaryKey().defaultRandom(),
  storyId: uuid('story_id').notNull().references(() => stories.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description'),
  sortOrder: integer('sort_order').notNull().default(0),
  yjsDocument: text('yjs_document'), // Base64-encoded Yjs state
  intExt: text('int_ext'), // INT, EXT, INT/EXT
  timeOfDay: text('time_of_day'), // DAY, NIGHT, DAWN, DUSK, etc.
  scriptDay: integer('script_day'),
  estimatedDuration: real('estimated_duration'), // in minutes
  scriptSceneIndex: integer('script_scene_index'), // position in screenplay
  actNumber: integer('act_number'), // 1-4, Story Clock act assignment
  clockPosition: integer('clock_position'), // 0-7, Story Clock beat position
  /** In the trash since: deleted itself (`DELETE /api/scenes/:id`), or with its story. Every
   * query that reads scenes goes through `activeScene` in db/active.ts. */
  deletedAt: timestamp('deleted_at'),
  /** The story this scene went to the trash with (null: it was deleted on its own). Restoring
   * that story restores exactly the scenes that carry its id. */
  deletedWith: uuid('deleted_with'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('scene_story_idx').on(table.storyId),
  index('scene_story_sort_idx').on(table.storyId, table.sortOrder),
]);

// ============================================
// Shots
// ============================================

export const shots = pgTable('shots', {
  id: uuid('id').primaryKey().defaultRandom(),
  sceneId: uuid('scene_id').notNull().references(() => scenes.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description'),
  dialogue: text('dialogue'),
  status: shotStatusEnum('status').notNull().default('none'),
  shotType: shotTypeEnum('shot_type'),
  cameraMovement: text('camera_movement'),
  thumbnailUrl: text('thumbnail_url'),
  duration: real('duration'),
  sortOrder: integer('sort_order').notNull().default(0),
  assigneeId: uuid('assignee_id').references(() => users.id),
  dueDate: timestamp('due_date'),
  priority: integer('priority').default(0),
  /** Soft delete: set when the shot is deleted (it can be restored; nothing is purged).
   * Every query that reads shots goes through `activeShot` in db/active.ts. */
  deletedAt: timestamp('deleted_at'),
  /** The scene or story this shot went to the trash with (null: it was deleted on its own).
   * Restoring that scene or story restores exactly the shots that carry its id. */
  deletedWith: uuid('deleted_with'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('shot_scene_idx').on(table.sceneId),
  index('shot_scene_sort_idx').on(table.sceneId, table.sortOrder),
]);

// ============================================
// Clips (sequential segments within a shot)
// ============================================

export const clips = pgTable('clips', {
  id: uuid('id').primaryKey().defaultRandom(),
  shotId: uuid('shot_id').notNull().references(() => shots.id, { onDelete: 'cascade' }),
  name: text('name'),
  duration: real('duration'),
  clipStartOffset: real('clip_start_offset').notNull().default(0),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('clip_shot_idx').on(table.shotId),
]);

// ============================================
// Takes
// ============================================

export const takes = pgTable('takes', {
  id: uuid('id').primaryKey().defaultRandom(),
  shotId: uuid('shot_id').notNull().references(() => shots.id, { onDelete: 'cascade' }),
  clipId: uuid('clip_id').references(() => clips.id, { onDelete: 'cascade' }),
  assetId: uuid('asset_id').notNull().references(() => assets.id),
  version: integer('version').notNull(),
  isSelected: boolean('is_selected').notNull().default(false),
  notes: text('notes'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('take_shot_idx').on(table.shotId),
  index('take_clip_idx').on(table.clipId),
  index('take_asset_idx').on(table.assetId),
  index('take_shot_clip_idx').on(table.shotId, table.clipId),
]);

// ============================================
// Assets
// ============================================

export const assets = pgTable('assets', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').references(() => projects.id),
  type: assetTypeEnum('type').notNull(),
  url: text('url').notNull(),
  thumbnailUrl: text('thumbnail_url'),
  filename: text('filename').notNull(),
  mimeType: text('mime_type').notNull(),
  fileSize: integer('file_size').notNull(),
  width: integer('width'),
  height: integer('height'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>(),
  createdById: uuid('created_by_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  /** In the trash since (`DELETE /api/assets/:id`); restorable until `npm run purge:assets`
   * removes it. Every query that reads assets goes through `activeAsset` in db/active.ts. */
  deletedAt: timestamp('deleted_at'),
}, (table) => [
  index('asset_workspace_idx').on(table.workspaceId),
  index('asset_project_idx').on(table.projectId),
  index('asset_created_by_idx').on(table.createdById),
  index('asset_deleted_idx').on(table.deletedAt),
]);

export const assetTags = pgTable('asset_tags', {
  id: uuid('id').primaryKey().defaultRandom(),
  assetId: uuid('asset_id').notNull().references(() => assets.id, { onDelete: 'cascade' }),
  tag: text('tag').notNull(),
  category: text('category').notNull(), // 'character' | 'location' | 'prop' | 'custom'
}, (table) => [
  index('asset_tag_asset_idx').on(table.assetId),
]);

// ============================================
// Libraries (Characters, Locations, Props)
// ============================================

export const characters = pgTable('characters', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  // The name the screenplay uses for it (a cue, a scene heading's place); null when none. Migration 0013.
  scriptName: text('script_name'),
  description: text('description'),
  referenceAssetIds: jsonb('reference_asset_ids').$type<string[]>().default([]),
  defaultCostume: text('default_costume'),
  notes: text('notes'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('character_project_idx').on(table.projectId),
  index('character_project_name_idx').on(table.projectId, table.name),
]);

export const locations = pgTable('locations', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  // The name the screenplay uses for it (a cue, a scene heading's place); null when none. Migration 0013.
  scriptName: text('script_name'),
  description: text('description'),
  referenceAssetIds: jsonb('reference_asset_ids').$type<string[]>().default([]),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('location_project_idx').on(table.projectId),
  index('location_project_name_idx').on(table.projectId, table.name),
]);

export const props = pgTable('props', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  // The name the screenplay uses for it (a cue, a scene heading's place); null when none. Migration 0013.
  scriptName: text('script_name'),
  description: text('description'),
  referenceAssetIds: jsonb('reference_asset_ids').$type<string[]>().default([]),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('prop_project_idx').on(table.projectId),
  index('prop_project_name_idx').on(table.projectId, table.name),
]);

// ============================================
// Entity States (visual variants for characters, locations, props)
// ============================================

export const entityStates = pgTable('entity_states', {
  id: uuid('id').primaryKey().defaultRandom(),
  entityType: entityTypeEnum('entity_type').notNull(),
  entityId: uuid('entity_id').notNull(),
  label: text('label').notNull(),
  description: text('description'),
  referenceAssetIds: jsonb('reference_asset_ids').$type<string[]>().default([]),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('entity_state_entity_idx').on(table.entityType, table.entityId),
]);

// ============================================
// Canvas Objects
// ============================================

export const canvasObjects = pgTable('canvas_objects', {
  id: text('id').primaryKey(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  sceneId: uuid('scene_id').references(() => scenes.id, { onDelete: 'cascade' }),
  type: canvasObjectTypeEnum('type').notNull(),
  x: real('x').notNull().default(0),
  y: real('y').notNull().default(0),
  width: real('width').notNull().default(200),
  height: real('height').notNull().default(200),
  rotation: real('rotation').notNull().default(0),
  zIndex: integer('z_index').notNull().default(0),
  locked: boolean('locked').notNull().default(false),
  groupId: text('group_id'),
  data: jsonb('data').$type<Record<string, unknown>>().default({}),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('canvas_obj_project_idx').on(table.projectId),
]);

// ============================================
// Comments
// ============================================

export const comments = pgTable('comments', {
  id: uuid('id').primaryKey().defaultRandom(),
  targetType: text('target_type').notNull(), // 'asset' | 'shot' | 'scene'
  targetId: uuid('target_id').notNull(),
  userId: uuid('user_id').notNull().references(() => users.id),
  content: text('content').notNull(),
  pinX: real('pin_x'),
  pinY: real('pin_y'),
  parentId: uuid('parent_id'),
  resolved: boolean('resolved').notNull().default(false),
  resolvedById: uuid('resolved_by_id').references(() => users.id),
  resolvedAt: timestamp('resolved_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('comment_target_idx').on(table.targetType, table.targetId),
  index('comment_parent_idx').on(table.parentId),
  index('comment_user_idx').on(table.userId),
]);

// ============================================
// Activity & Generation Logs
// ============================================

export const activityLog = pgTable('activity_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  action: text('action').notNull(),
  targetType: text('target_type'),
  targetId: uuid('target_id'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('activity_workspace_idx').on(table.workspaceId),
  index('activity_created_idx').on(table.createdAt),
  index('activity_workspace_created_idx').on(table.workspaceId, table.createdAt),
  index('activity_action_idx').on(table.action),
]);

export const generationLog = pgTable('generation_log', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  prompt: text('prompt').notNull(),
  negativePrompt: text('negative_prompt'),
  seed: integer('seed'),
  width: integer('width'),
  height: integer('height'),
  cost: real('cost'),
  status: text('status').notNull().default('pending'),
  resultAssetIds: jsonb('result_asset_ids').$type<string[]>().default([]),
  error: text('error'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>(),
  projectId: uuid('project_id').references(() => projects.id),
  styleReferenceId: uuid('style_reference_id').references(() => styleReferences.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  completedAt: timestamp('completed_at'),
}, (table) => [
  index('generation_workspace_idx').on(table.workspaceId),
  index('generation_user_idx').on(table.userId),
  index('generation_project_idx').on(table.projectId),
  index('generation_workspace_created_idx').on(table.workspaceId, table.createdAt),
  index('generation_status_idx').on(table.status),
]);

// ============================================
// Mood Boards
// ============================================

export const moodBoards = pgTable('mood_boards', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  imageAssetIds: jsonb('image_asset_ids').$type<string[]>().default([]),
  visualDescription: text('visual_description'),
  editedDescription: text('edited_description'),
  analysisStatus: text('analysis_status').notNull().default('pending'),
  createdById: uuid('created_by_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('mood_board_project_idx').on(table.projectId),
]);

// ============================================
// Style References
// ============================================

export const styleReferences = pgTable('style_references', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  moodBoardId: uuid('mood_board_id').references(() => moodBoards.id, { onDelete: 'set null' }),
  name: text('name').notNull(),
  promptFragment: text('prompt_fragment').notNull(),
  structured: jsonb('structured').$type<{
    colorPalette?: string;
    lighting?: string;
    textures?: string;
    composition?: string;
    mood?: string;
    additionalNotes?: string;
  }>(),
  isActive: boolean('is_active').notNull().default(false),
  chainStartedAt: timestamp('chain_started_at'),
  createdById: uuid('created_by_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('style_ref_project_idx').on(table.projectId),
]);

// ============================================
// Scripts & Script Breakdowns
// ============================================

export const scripts = pgTable('scripts', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  storyId: uuid('story_id').references(() => stories.id, { onDelete: 'set null' }),
  name: text('name').notNull(),
  content: text('content').notNull().default(''),
  format: text('format').notNull().default('plain'),
  screenplayJson: jsonb('screenplay_json'),
  yjsBinary: text('yjs_binary'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('script_project_idx').on(table.projectId),
  index('script_story_idx').on(table.storyId),
]);

export const scriptVersions = pgTable('script_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  scriptId: uuid('script_id').notNull().references(() => scripts.id, { onDelete: 'cascade' }),
  content: text('content').notNull(),
  screenplayJson: jsonb('screenplay_json'),
  wordCount: integer('word_count').default(0),
  label: text('label'), // optional user label like "Before rewrite"
  revisionColor: text('revision_color'), // blue, pink, yellow, green, goldenrod, salmon, lavender, buff
  isRevision: boolean('is_revision').default(false), // true = named production revision
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('script_version_script_idx').on(table.scriptId),
]);

export const scriptBranches = pgTable('script_branches', {
  id: uuid('id').primaryKey().defaultRandom(),
  scriptId: uuid('script_id').notNull().references(() => scripts.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  content: text('content').notNull(),
  screenplayJson: jsonb('screenplay_json'),
  parentBranchId: uuid('parent_branch_id'), // null = branched from main
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('script_branch_script_idx').on(table.scriptId),
]);

export const scriptStash = pgTable('script_stash', {
  id: text('id').primaryKey(),
  scriptId: uuid('script_id').notNull().references(() => scripts.id, { onDelete: 'cascade' }),
  text: text('text').notNull(),
  type: text('type').notNull().default('note'), // scene, dialogue, action, note
  sceneContext: text('scene_context').notNull().default(''),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('script_stash_script_idx').on(table.scriptId),
]);

export const scriptComments = pgTable('script_comments', {
  id: text('id').primaryKey(), // matches the commentId in the TipTap mark
  scriptId: uuid('script_id').notNull().references(() => scripts.id, { onDelete: 'cascade' }),
  text: text('text').notNull().default(''),
  quotedText: text('quoted_text').notNull().default(''),
  author: text('author').notNull().default('Unknown'),
  parentId: text('parent_id'), // for replies — references another scriptComment.id
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('script_comment_script_idx').on(table.scriptId),
]);

export const scriptBreakdowns = pgTable('script_breakdowns', {
  id: uuid('id').primaryKey().defaultRandom(),
  scriptId: uuid('script_id').notNull().references(() => scripts.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  breakdown: jsonb('breakdown').$type<{
    characters: { name: string; description: string; sceneAppearances: number[] }[];
    locations: { name: string; description: string; timeOfDay?: string; sceneAppearances: number[] }[];
    props: { name: string; description: string; sceneAppearances: number[] }[];
    scenes: {
      heading: string;
      description: string;
      locationName: string;
      timeOfDay?: string;
      charactersPresent: string[];
      dialogue: { character: string; line: string; direction?: string }[];
      actionNotes?: string;
    }[];
  }>(),
  status: text('status').notNull().default('draft'),
  appliedAt: timestamp('applied_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('breakdown_script_idx').on(table.scriptId),
  index('breakdown_project_idx').on(table.projectId),
]);

// ============================================
// Scene-Entity Linking (Phase 1)
// ============================================

export const sceneCharacters = pgTable('scene_characters', {
  id: uuid('id').primaryKey().defaultRandom(),
  sceneId: uuid('scene_id').notNull().references(() => scenes.id, { onDelete: 'cascade' }),
  characterId: uuid('character_id').notNull().references(() => characters.id, { onDelete: 'cascade' }),
  entityStateId: uuid('entity_state_id').references(() => entityStates.id, { onDelete: 'set null' }),
  costume: text('costume'),
  costumeAssetIds: jsonb('costume_asset_ids').$type<string[]>().default([]),
  makeup: text('makeup'),
  notes: text('notes'),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('scene_char_scene_idx').on(table.sceneId),
  index('scene_char_char_idx').on(table.characterId),
]);

export const sceneLocations = pgTable('scene_locations', {
  id: uuid('id').primaryKey().defaultRandom(),
  sceneId: uuid('scene_id').notNull().references(() => scenes.id, { onDelete: 'cascade' }),
  locationId: uuid('location_id').notNull().references(() => locations.id, { onDelete: 'cascade' }),
  entityStateId: uuid('entity_state_id').references(() => entityStates.id, { onDelete: 'set null' }),
  setDressing: text('set_dressing'),
  notes: text('notes'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('scene_loc_scene_idx').on(table.sceneId),
  index('scene_loc_loc_idx').on(table.locationId),
]);

export const sceneProps = pgTable('scene_props', {
  id: uuid('id').primaryKey().defaultRandom(),
  sceneId: uuid('scene_id').notNull().references(() => scenes.id, { onDelete: 'cascade' }),
  propId: uuid('prop_id').notNull().references(() => props.id, { onDelete: 'cascade' }),
  entityStateId: uuid('entity_state_id').references(() => entityStates.id, { onDelete: 'set null' }),
  quantity: integer('quantity').notNull().default(1),
  notes: text('notes'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('scene_prop_scene_idx').on(table.sceneId),
  index('scene_prop_prop_idx').on(table.propId),
]);

export const continuityIssues = pgTable('continuity_issues', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  type: continuityIssueTypeEnum('type').notNull(),
  severity: continuityIssueSeverityEnum('severity').notNull().default('warning'),
  description: text('description').notNull(),
  sceneIds: jsonb('scene_ids').$type<string[]>().default([]),
  entityType: text('entity_type'), // 'character' | 'location' | 'prop'
  entityId: uuid('entity_id'),
  status: continuityIssueStatusEnum('status').notNull().default('open'),
  resolvedById: uuid('resolved_by_id').references(() => users.id),
  resolvedAt: timestamp('resolved_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('continuity_project_idx').on(table.projectId),
  index('continuity_status_idx').on(table.status),
]);

// ============================================
// Crew Members (Phase 2)
// ============================================

export const crewMembers = pgTable('crew_members', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').references(() => users.id),
  name: text('name').notNull(),
  email: text('email'),
  phone: text('phone'),
  department: departmentEnum('department').notNull(),
  role: crewRoleEnum('role').notNull(),
  customRoleTitle: text('custom_role_title'),
  dailyRate: real('daily_rate'),
  notes: text('notes'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('crew_project_idx').on(table.projectId),
  index('crew_department_idx').on(table.department),
]);

// ============================================
// Scheduling & Call Sheets (Phase 3)
// ============================================

export const shootDays = pgTable('shoot_days', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  date: timestamp('date'),
  dayNumber: integer('day_number').notNull(),
  unit: text('unit').notNull().default('main'), // 'main' | '2nd'
  callTime: text('call_time'), // e.g. '06:00'
  wrapTime: text('wrap_time'),
  locationId: uuid('location_id').references(() => locations.id),
  locationAddress: text('location_address'),
  weather: text('weather'),
  notes: text('notes'),
  status: shootDayStatusEnum('status').notNull().default('planned'),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('shoot_day_project_idx').on(table.projectId),
]);

export const shootDayScenes = pgTable('shoot_day_scenes', {
  id: uuid('id').primaryKey().defaultRandom(),
  shootDayId: uuid('shoot_day_id').notNull().references(() => shootDays.id, { onDelete: 'cascade' }),
  sceneId: uuid('scene_id').notNull().references(() => scenes.id, { onDelete: 'cascade' }),
  estimatedMinutes: integer('estimated_minutes'),
  sortOrder: integer('sort_order').notNull().default(0),
  notes: text('notes'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('sds_shoot_day_idx').on(table.shootDayId),
  index('sds_scene_idx').on(table.sceneId),
]);

export const callSheets = pgTable('call_sheets', {
  id: uuid('id').primaryKey().defaultRandom(),
  shootDayId: uuid('shoot_day_id').notNull().references(() => shootDays.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  status: callSheetStatusEnum('status').notNull().default('draft'),
  generalNotes: text('general_notes'),
  crewCall: text('crew_call'), // default call time
  publishedAt: timestamp('published_at'),
  publishedById: uuid('published_by_id').references(() => users.id),
  data: jsonb('data').$type<Record<string, unknown>>(), // rendered snapshot
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('call_sheet_shoot_day_idx').on(table.shootDayId),
  index('call_sheet_project_idx').on(table.projectId),
]);

export const callSheetEntries = pgTable('call_sheet_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  callSheetId: uuid('call_sheet_id').notNull().references(() => callSheets.id, { onDelete: 'cascade' }),
  crewMemberId: uuid('crew_member_id').references(() => crewMembers.id),
  characterId: uuid('character_id').references(() => characters.id),
  callTime: text('call_time'),
  onSetTime: text('on_set_time'),
  wrapTime: text('wrap_time'),
  notes: text('notes'),
  status: callSheetEntryStatusEnum('status').notNull().default('expected'),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => [
  index('cse_call_sheet_idx').on(table.callSheetId),
]);

// ============================================
// Change Propagation (Phase 4)
// ============================================

export const changeEvents = pgTable('change_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  sourceType: changeSourceTypeEnum('source_type').notNull(),
  sourceId: uuid('source_id').notNull(),
  changeType: changeTypeEnum('change_type').notNull(),
  changeSummary: text('change_summary').notNull(),
  affectedEntities: jsonb('affected_entities').$type<{ type: string; id: string; name: string }[]>().default([]),
  propagationStatus: propagationStatusEnum('propagation_status').notNull().default('pending'),
  createdById: uuid('created_by_id').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('change_event_project_idx').on(table.projectId),
  index('change_event_status_idx').on(table.propagationStatus),
]);

export const scoutReports = pgTable('scout_reports', {
  id: uuid('id').primaryKey().defaultRandom(),
  locationId: uuid('location_id').notNull().references(() => locations.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  scoutedById: uuid('scouted_by_id').references(() => users.id),
  visitDate: timestamp('visit_date'),
  address: text('address'),
  gpsCoordinates: jsonb('gps_coordinates').$type<{ lat: number; lng: number }>(),
  photoAssetIds: jsonb('photo_asset_ids').$type<string[]>().default([]),
  parkingNotes: text('parking_notes'),
  powerNotes: text('power_notes'),
  soundNotes: text('sound_notes'),
  lightNotes: text('light_notes'),
  permitRequired: boolean('permit_required').default(false),
  permitNotes: text('permit_notes'),
  estimatedCost: real('estimated_cost'),
  pros: text('pros'),
  cons: text('cons'),
  overallRating: integer('overall_rating'), // 1-5
  status: scoutReportStatusEnum('status').notNull().default('draft'),
  approvedById: uuid('approved_by_id').references(() => users.id),
  approvedAt: timestamp('approved_at'),
  notes: text('notes'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('scout_location_idx').on(table.locationId),
  index('scout_project_idx').on(table.projectId),
]);

// ============================================
// Radio Plays & Animatics (Phase 5)
// ============================================

export const radioPlays = pgTable('radio_plays', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  sceneIds: jsonb('scene_ids').$type<string[]>().default([]),
  voiceAssignments: jsonb('voice_assignments').$type<Record<string, string>>().default({}), // characterName -> voiceId
  status: radioPlayStatusEnum('status').notNull().default('draft'),
  audioAssetId: uuid('audio_asset_id').references(() => assets.id),
  segments: jsonb('segments').$type<{
    characterName: string;
    line: string;
    audioUrl?: string;
    duration?: number;
    voiceId?: string; // voice the audio was generated with
    voiceCloned?: boolean; // that voice is one of the user's own cloned voices (rule 9)
    voiceName?: string; // its name, as the voice list said
    voiceModel?: string; // the voice model the line was made in
    audioLine?: string; // the text the sound was made from (a changed line is made again)
    voiceSettings?: { stability: number; similarity: number }; // the settings it was made with
  }[]>().default([]),
  createdById: uuid('created_by_id').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('radio_play_project_idx').on(table.projectId),
]);

export const animatics = pgTable('animatics', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  sceneIds: jsonb('scene_ids').$type<string[]>().default([]),
  fps: integer('fps').notNull().default(24),
  status: animaticStatusEnum('status').notNull().default('draft'),
  videoAssetId: uuid('video_asset_id').references(() => assets.id),
  timeline: jsonb('timeline').$type<{
    shotId: string;
    thumbnailUrl?: string;
    duration: number;
    transition?: string;
  }[]>().default([]),
  radioPlayId: uuid('radio_play_id').references(() => radioPlays.id),
  createdById: uuid('created_by_id').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => [
  index('animatic_project_idx').on(table.projectId),
]);

// ============================================
// Relations
// ============================================

export const usersRelations = relations(users, ({ many }) => ({
  workspaces: many(workspaceMembers),
  ownedWorkspaces: many(workspaces),
}));

export const workspacesRelations = relations(workspaces, ({ one, many }) => ({
  owner: one(users, { fields: [workspaces.ownerId], references: [users.id] }),
  members: many(workspaceMembers),
  projects: many(projects),
}));

export const workspaceMembersRelations = relations(workspaceMembers, ({ one }) => ({
  workspace: one(workspaces, { fields: [workspaceMembers.workspaceId], references: [workspaces.id] }),
  user: one(users, { fields: [workspaceMembers.userId], references: [users.id] }),
}));

export const projectsRelations = relations(projects, ({ one, many }) => ({
  workspace: one(workspaces, { fields: [projects.workspaceId], references: [workspaces.id] }),
  createdBy: one(users, { fields: [projects.createdById], references: [users.id] }),
  members: many(projectMembers),
  stories: many(stories),
  characters: many(characters),
  locations: many(locations),
  canvasObjects: many(canvasObjects),
}));

export const projectMembersRelations = relations(projectMembers, ({ one }) => ({
  project: one(projects, { fields: [projectMembers.projectId], references: [projects.id] }),
  user: one(users, { fields: [projectMembers.userId], references: [users.id] }),
}));

export const storiesRelations = relations(stories, ({ one, many }) => ({
  project: one(projects, { fields: [stories.projectId], references: [projects.id] }),
  scenes: many(scenes),
}));

export const scenesRelations = relations(scenes, ({ one, many }) => ({
  story: one(stories, { fields: [scenes.storyId], references: [stories.id] }),
  shots: many(shots),
  sceneCharacters: many(sceneCharacters),
  sceneLocations: many(sceneLocations),
  sceneProps: many(sceneProps),
}));

export const shotsRelations = relations(shots, ({ one, many }) => ({
  scene: one(scenes, { fields: [shots.sceneId], references: [scenes.id] }),
  assignee: one(users, { fields: [shots.assigneeId], references: [users.id] }),
  clips: many(clips),
  takes: many(takes),
}));

export const clipsRelations = relations(clips, ({ one, many }) => ({
  shot: one(shots, { fields: [clips.shotId], references: [shots.id] }),
  takes: many(takes),
}));

export const takesRelations = relations(takes, ({ one }) => ({
  shot: one(shots, { fields: [takes.shotId], references: [shots.id] }),
  clip: one(clips, { fields: [takes.clipId], references: [clips.id] }),
  asset: one(assets, { fields: [takes.assetId], references: [assets.id] }),
}));

export const commentsRelations = relations(comments, ({ one }) => ({
  user: one(users, { fields: [comments.userId], references: [users.id] }),
  resolvedBy: one(users, { fields: [comments.resolvedById], references: [users.id] }),
}));

export const moodBoardsRelations = relations(moodBoards, ({ one, many }) => ({
  project: one(projects, { fields: [moodBoards.projectId], references: [projects.id] }),
  createdBy: one(users, { fields: [moodBoards.createdById], references: [users.id] }),
  styleReferences: many(styleReferences),
}));

export const styleReferencesRelations = relations(styleReferences, ({ one }) => ({
  project: one(projects, { fields: [styleReferences.projectId], references: [projects.id] }),
  moodBoard: one(moodBoards, { fields: [styleReferences.moodBoardId], references: [moodBoards.id] }),
  createdBy: one(users, { fields: [styleReferences.createdById], references: [users.id] }),
}));

export const scriptsRelations = relations(scripts, ({ one, many }) => ({
  project: one(projects, { fields: [scripts.projectId], references: [projects.id] }),
  breakdowns: many(scriptBreakdowns),
}));

export const scriptBreakdownsRelations = relations(scriptBreakdowns, ({ one }) => ({
  script: one(scripts, { fields: [scriptBreakdowns.scriptId], references: [scripts.id] }),
  project: one(projects, { fields: [scriptBreakdowns.projectId], references: [projects.id] }),
}));

export const entityStatesRelations = relations(entityStates, ({ }) => ({
}));

export const sceneCharactersRelations = relations(sceneCharacters, ({ one }) => ({
  scene: one(scenes, { fields: [sceneCharacters.sceneId], references: [scenes.id] }),
  character: one(characters, { fields: [sceneCharacters.characterId], references: [characters.id] }),
  entityState: one(entityStates, { fields: [sceneCharacters.entityStateId], references: [entityStates.id] }),
}));

export const sceneLocationsRelations = relations(sceneLocations, ({ one }) => ({
  scene: one(scenes, { fields: [sceneLocations.sceneId], references: [scenes.id] }),
  location: one(locations, { fields: [sceneLocations.locationId], references: [locations.id] }),
  entityState: one(entityStates, { fields: [sceneLocations.entityStateId], references: [entityStates.id] }),
}));

export const scenePropsRelations = relations(sceneProps, ({ one }) => ({
  scene: one(scenes, { fields: [sceneProps.sceneId], references: [scenes.id] }),
  prop: one(props, { fields: [sceneProps.propId], references: [props.id] }),
  entityState: one(entityStates, { fields: [sceneProps.entityStateId], references: [entityStates.id] }),
}));

export const continuityIssuesRelations = relations(continuityIssues, ({ one }) => ({
  project: one(projects, { fields: [continuityIssues.projectId], references: [projects.id] }),
  resolvedBy: one(users, { fields: [continuityIssues.resolvedById], references: [users.id] }),
}));

export const crewMembersRelations = relations(crewMembers, ({ one }) => ({
  project: one(projects, { fields: [crewMembers.projectId], references: [projects.id] }),
  user: one(users, { fields: [crewMembers.userId], references: [users.id] }),
}));

export const shootDaysRelations = relations(shootDays, ({ one, many }) => ({
  project: one(projects, { fields: [shootDays.projectId], references: [projects.id] }),
  location: one(locations, { fields: [shootDays.locationId], references: [locations.id] }),
  shootDayScenes: many(shootDayScenes),
  callSheets: many(callSheets),
}));

export const shootDayScenesRelations = relations(shootDayScenes, ({ one }) => ({
  shootDay: one(shootDays, { fields: [shootDayScenes.shootDayId], references: [shootDays.id] }),
  scene: one(scenes, { fields: [shootDayScenes.sceneId], references: [scenes.id] }),
}));

export const callSheetsRelations = relations(callSheets, ({ one, many }) => ({
  shootDay: one(shootDays, { fields: [callSheets.shootDayId], references: [shootDays.id] }),
  project: one(projects, { fields: [callSheets.projectId], references: [projects.id] }),
  publishedBy: one(users, { fields: [callSheets.publishedById], references: [users.id] }),
  entries: many(callSheetEntries),
}));

export const callSheetEntriesRelations = relations(callSheetEntries, ({ one }) => ({
  callSheet: one(callSheets, { fields: [callSheetEntries.callSheetId], references: [callSheets.id] }),
  crewMember: one(crewMembers, { fields: [callSheetEntries.crewMemberId], references: [crewMembers.id] }),
  character: one(characters, { fields: [callSheetEntries.characterId], references: [characters.id] }),
}));

export const changeEventsRelations = relations(changeEvents, ({ one }) => ({
  project: one(projects, { fields: [changeEvents.projectId], references: [projects.id] }),
  createdBy: one(users, { fields: [changeEvents.createdById], references: [users.id] }),
}));

export const scoutReportsRelations = relations(scoutReports, ({ one }) => ({
  location: one(locations, { fields: [scoutReports.locationId], references: [locations.id] }),
  project: one(projects, { fields: [scoutReports.projectId], references: [projects.id] }),
  scoutedBy: one(users, { fields: [scoutReports.scoutedById], references: [users.id] }),
  approvedBy: one(users, { fields: [scoutReports.approvedById], references: [users.id] }),
}));

export const radioPlaysRelations = relations(radioPlays, ({ one }) => ({
  project: one(projects, { fields: [radioPlays.projectId], references: [projects.id] }),
  audioAsset: one(assets, { fields: [radioPlays.audioAssetId], references: [assets.id] }),
  createdBy: one(users, { fields: [radioPlays.createdById], references: [users.id] }),
}));

export const animaticsRelations = relations(animatics, ({ one }) => ({
  project: one(projects, { fields: [animatics.projectId], references: [projects.id] }),
  videoAsset: one(assets, { fields: [animatics.videoAssetId], references: [assets.id] }),
  radioPlay: one(radioPlays, { fields: [animatics.radioPlayId], references: [radioPlays.id] }),
  createdBy: one(users, { fields: [animatics.createdById], references: [users.id] }),
}));

// ============================================
// Project Chat Messages
// ============================================

export const projectChatMessages = pgTable('project_chat_messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  content: text('content').notNull(),
  isAlert: boolean('is_alert').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('chat_project_idx').on(t.projectId),
  index('chat_created_idx').on(t.createdAt),
]);

export const projectChatMessagesRelations = relations(projectChatMessages, ({ one }) => ({
  project: one(projects, { fields: [projectChatMessages.projectId], references: [projects.id] }),
  user: one(users, { fields: [projectChatMessages.userId], references: [users.id] }),
}));

// ============================================
// Project Snapshots (backup & restore)
// ============================================

export const projectSnapshots = pgTable('project_snapshots', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description'),
  data: jsonb('data').notNull(),
  dataSize: integer('data_size').notNull().default(0),
  tableRowCounts: jsonb('table_row_counts'),
  isAutomatic: boolean('is_automatic').notNull().default(false),
  createdById: uuid('created_by_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('snapshot_project_idx').on(t.projectId),
  index('snapshot_created_idx').on(t.createdAt),
]);

export const projectSnapshotsRelations = relations(projectSnapshots, ({ one }) => ({
  project: one(projects, { fields: [projectSnapshots.projectId], references: [projects.id] }),
  createdBy: one(users, { fields: [projectSnapshots.createdById], references: [users.id] }),
}));

// ============================================
// Workspace Settings (API keys, default model, etc.)
// ============================================

export const workspaceSettings = pgTable('workspace_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),         // e.g. 'api_key:fal', 'api_key:openrouter', 'default_model'
  // A model ID, a setting, or (rows named after a provider's key) a provider's API key: SEALED
  // (`enc:v1:…`) when the server has SETTINGS_ENCRYPTION_KEY, in plain text without it or from
  // before. Those rows are read and written ONLY by services/secret-store.ts (docs/SECRETS.md).
  value: text('value').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => [
  index('ws_settings_ws_key_idx').on(t.workspaceId, t.key),
]);

// ============================================
// Timeline tracks (the rows audio clips sit in)
// ============================================

/** A track on the project's timeline ("Ljud 1"…). Mute, lock and volume are shared by
 * everyone and apply to the render; solo is local to each user and never stored. */
export const timelineTracks = pgTable('timeline_tracks', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull().default('audio'),
  name: text('name').notNull(),
  position: integer('position').notNull().default(0),
  muted: boolean('muted').notNull().default(false),
  locked: boolean('locked').notNull().default(false),
  volume: real('volume').notNull().default(1),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('timeline_tracks_project_idx').on(t.projectId),
]);

// ============================================
// Audio Tracks (really audio clips; `trackId` is the timeline track they sit in)
// ============================================

export const audioTracks = pgTable('audio_tracks', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  sceneId: uuid('scene_id').references(() => scenes.id),
  linkedShotId: uuid('linked_shot_id').references(() => shots.id, { onDelete: 'set null' }),
  clipRelativeOffset: real('clip_relative_offset').notNull().default(0),
  filename: text('filename').notNull(),
  originalName: text('original_name').notNull(),
  url: text('url').notNull(),
  duration: real('duration').notNull().default(0),
  waveform: jsonb('waveform').notNull().default([]),
  startTime: real('start_time').notNull().default(0),
  endTime: real('end_time').notNull().default(0),
  timelineOffset: real('timeline_offset').notNull().default(0),
  volume: real('volume').notNull().default(1),
  /** Silent for everyone and in the render, with its volume, fades and trim kept (a sibling
   * take's original). Exports write it disabled. */
  muted: boolean('muted').notNull().default(false),
  fadeIn: real('fade_in').notNull().default(0),
  fadeOut: real('fade_out').notNull().default(0),
  /** The track this one was made from (a new take from a sibling app such as Jämmer). */
  sourceTrackId: uuid('source_track_id').references((): AnyPgColumn => audioTracks.id, { onDelete: 'set null' }),
  /** The timeline track the clip sits in (null until `ensureAudioTracks` places it). */
  trackId: uuid('track_id').references(() => timelineTracks.id, { onDelete: 'set null' }),
  /** The shot the clip followed before that shot was deleted; restoring the shot links it again. */
  unlinkedFromShotId: uuid('unlinked_from_shot_id').references(() => shots.id, { onDelete: 'set null' }),
  /** The scene the clip belonged to before that scene went to the trash and the clip moved to
   * another scene of the story (to stay on its timeline); restoring the scene moves it back. */
  movedFromSceneId: uuid('moved_from_scene_id'),
  /** The take group the clip is in (collapsed takes, PUT …/take-groups/:id), null when in none.
   * An opaque label, no foreign key: the group outlives its original. */
  takeGroupId: uuid('take_group_id'),
  /** The group's active take (at most one per group). Only `muted` decides what is heard: every
   * member that is not active is muted, and the render, the exports' sound and the preview never
   * read this. */
  takeActive: boolean('take_active').notNull().default(false),
  /** Made with a cloned voice: the voice, null when not. Set by
   * PATCH, never cleared by it; a take (`sourceTrackId`) gets its original's. Exports write it
   * as metadata (lib/timeline-export.ts). Migration 0010. */
  clonedVoice: jsonb('cloned_voice').$type<ClonedVoice>(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('audio_tracks_project_idx').on(t.projectId),
  index('audio_tracks_linked_shot_idx').on(t.linkedShotId),
  index('audio_tracks_track_idx').on(t.trackId),
  index('audio_tracks_take_group_idx').on(t.takeGroupId),
  uniqueIndex('audio_tracks_one_active_take').on(t.takeGroupId).where(sql`${t.takeActive}`),
  check('audio_tracks_take_active_in_group', sql`NOT ${t.takeActive} OR ${t.takeGroupId} IS NOT NULL`),
]);

// ============================================
// Transcripts (the words spoken in one media file, in that file's time)
// ============================================

/**
 * One transcript per media file: an audio clip's file (`audio_track_id`), or later a video's
 * sound (`asset_id`); exactly one is set. Times are seconds IN THE FILE, never on the timeline.
 * `source` says who made it and whether the sound left the Mac, and to which provider. `edited`:
 * a person corrected it (a machine transcript never silently replaces it). `media_duration`
 * and `media_bytes` are the file it was made from: the check that it still matches.
 */
export const transcripts = pgTable('transcripts', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  audioTrackId: uuid('audio_track_id').references(() => audioTracks.id, { onDelete: 'cascade' }),
  assetId: uuid('asset_id').references(() => assets.id, { onDelete: 'cascade' }),
  language: text('language'),
  text: text('text').notNull().default(''),
  words: jsonb('words').notNull().default([]),
  speakers: jsonb('speakers').notNull().default([]),
  source: jsonb('source').notNull().default({}),
  edited: boolean('edited').notNull().default(false),
  mediaDuration: doublePrecision('media_duration'),
  mediaBytes: doublePrecision('media_bytes'),
  schema: integer('schema').notNull().default(1),
  createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => [
  uniqueIndex('transcripts_audio_track_idx').on(t.audioTrackId),
  uniqueIndex('transcripts_asset_idx').on(t.assetId),
  index('transcripts_project_idx').on(t.projectId),
  check('transcripts_one_owner', sql`(${t.audioTrackId} IS NULL) <> (${t.assetId} IS NULL)`),
]);

// ============================================
// Prompt History
// ============================================

export const promptHistory = pgTable('prompt_history', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),
  userId: uuid('user_id').notNull().references(() => users.id),
  prompt: text('prompt').notNull(),
  negativePrompt: text('negative_prompt'),
  model: text('model').notNull(),
  provider: text('provider').notNull(),
  dimensions: jsonb('dimensions').notNull().default({ width: 1360, height: 768 }),
  resultUrl: text('result_url'),
  resultThumbnail: text('result_thumbnail'),
  favorited: boolean('favorited').notNull().default(false),
  rating: integer('rating'),
  tags: jsonb('tags').notNull().default([]),
  usageCount: integer('usage_count').notNull().default(1),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('prompt_history_workspace_idx').on(t.workspaceId),
  index('prompt_history_created_idx').on(t.createdAt),
]);

export const promptHistoryRelations = relations(promptHistory, ({ one }) => ({
  workspace: one(workspaces, { fields: [promptHistory.workspaceId], references: [workspaces.id] }),
  user: one(users, { fields: [promptHistory.userId], references: [users.id] }),
}));

// ============================================
// Workspace Enabled Models
// ============================================

// ============================================
// Copilot Chat Messages
// ============================================

export const copilotMessages = pgTable('copilot_messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  role: text('role').notNull(), // 'user' | 'assistant'
  content: text('content').notNull(),
  actions: jsonb('actions'), // CopilotAction[] for assistant messages
  executedActions: jsonb('executed_actions'), // number[] of executed action indices
  createdAt: timestamp('created_at').defaultNow().notNull(),
  /** The app's id for the turn (`clientTurnId`), on the user's turn and its reply (migration 0012). */
  clientTurnId: text('client_turn_id'),
}, (t) => [
  index('copilot_msg_project_user_idx').on(t.projectId, t.userId),
  // One user turn and one reply per conversation with the same client turn id.
  uniqueIndex('copilot_msg_client_turn_idx').on(t.projectId, t.userId, t.role, t.clientTurnId).where(sql`${t.clientTurnId} IS NOT NULL`),
]);

// ============================================
// Screenplay tool runs (migration 0012)
// ============================================
// One paid run of a screenplay tool (routes/screenplay/analysis.ts) that the app gave an id
// (`clientRunId`): `running` before the model is called, `done` with the route's answer or
// `failed` with its error answer, written BEFORE the answer is sent (lib/tool-runs.ts).
export const screenplayToolRuns = pgTable('screenplay_tool_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  clientRunId: text('client_run_id').notNull(),
  status: text('status').notNull().default('running'),
  /** `{ status, body }`: the HTTP status and the JSON the route answered with. */
  result: jsonb('result'),
  /** `{ status, body }`: the error answer (`{ error, code, … }`). */
  error: jsonb('error'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  finishedAt: timestamp('finished_at'),
}, (t) => [
  uniqueIndex('screenplay_tool_runs_client_run_idx').on(t.clientRunId, t.userId),
  index('screenplay_tool_runs_project_idx').on(t.projectId),
  check('screenplay_tool_runs_status', sql`${t.status} IN ('running', 'done', 'failed')`),
]);

// ============================================
// Script Chat Attachments
// ============================================
// Documents/images a user has attached to their script-writing chat in a project.
// The LLM doesn't see these automatically — it calls list_attachments and
// read_attachment tools to pull them into context on demand.
export const scriptChatAttachments = pgTable('script_chat_attachments', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(), // original filename
  mimeType: text('mime_type').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  kind: text('kind').notNull(), // 'text' | 'pdf' | 'docx' | 'rtf' | 'image'
  /**
   * Extracted plaintext content. For text/PDF/DOCX/RTF this is the raw document
   * text. For images this is a vision-model-generated description of the image.
   */
  extractedText: text('extracted_text').notNull().default(''),
  /** Relative path on disk where the original file is stored (only set for images in v1). */
  storagePath: text('storage_path'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('script_chat_att_project_user_idx').on(t.projectId, t.userId),
]);

// ============================================
// Script Chat Messages
// ============================================
// Conversation log for the AI Script Writer chat. Distinct from copilot_messages
// because this is an iterative, structured script-writing thread that needs
// full OpenAI-style tool_calls/tool_call_id persistence so the full multi-turn
// history (assistant → tool → assistant → ...) can be replayed back to the LLM.
export const scriptChatMessages = pgTable('script_chat_messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  role: text('role').notNull(), // 'user' | 'assistant' | 'tool'
  content: text('content').notNull().default(''),
  /**
   * OpenAI-style content parts. When set, takes precedence over `content` for
   * LLM replay. Used to include images as image_url parts alongside the
   * user's text so the model sees actual pixels, not just a description.
   */
  contentJson: jsonb('content_json'),
  // OpenAI-format tool_calls array set when the assistant requested tools in this turn
  toolCalls: jsonb('tool_calls'),
  // Set on role='tool' messages to link the result back to the assistant's tool_call
  toolCallId: text('tool_call_id'),
  // Free-form name tag for role='tool' messages (the tool name) — useful for debugging
  toolName: text('tool_name'),
  /** On the answer that ends a turn: what the turn's tools changed, and the deletions that were
   * refused (`{ changes, refused }`, see routes/script-chat.ts). Null for turns before this
   * existed and for every other row. Never sent to the model. `interrupted: true` on the row
   * that stands for a turn that failed or was cancelled after it had changed something. */
  turnLog: jsonb('turn_log').$type<{ changes: unknown[]; refused: unknown[]; interrupted?: boolean; proposals?: unknown[]; withheld?: unknown; summaryWithheld?: boolean }>(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('script_chat_project_user_idx').on(t.projectId, t.userId),
  index('script_chat_project_user_created_idx').on(t.projectId, t.userId, t.createdAt),
]);

export const workspaceEnabledModels = pgTable('workspace_enabled_models', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  modelId: text('model_id').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('ws_enabled_models_ws_idx').on(t.workspaceId),
]);

// ============================================
// Reference pins (reference boards, per shot/scene)
// ============================================
export const referencePins = pgTable('reference_pins', {
  id: uuid('id').primaryKey().defaultRandom(),
  shotId: text('shot_id').notNull(),
  sceneId: text('scene_id').notNull(),
  projectId: text('project_id').notNull(),
  type: text('type').notNull(), // 'image' | 'url' | 'note'
  url: text('url'),
  thumbnailUrl: text('thumbnail_url'),
  title: text('title').notNull(),
  description: text('description'),
  tags: jsonb('tags').$type<string[]>().notNull().default([]),
  color: text('color'),
  position: jsonb('position').$type<{ column: number; order: number }>().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  createdBy: text('created_by'),
}, (t) => [
  index('reference_pins_shot_idx').on(t.shotId),
  index('reference_pins_scene_idx').on(t.sceneId),
]);

// ============================================
// Saved color palettes (per project)
// ============================================
export const palettes = pgTable('palettes', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: text('project_id').notNull(),
  name: text('name').notNull(),
  colors: jsonb('colors').$type<string[]>().notNull(),
  sceneId: text('scene_id'),
  type: text('type').notNull().default('custom'), // 'mood' | 'extracted' | 'custom'
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('palettes_project_idx').on(t.projectId),
]);

// ============================================
// Asset versions (image version history, per asset)
// ============================================
export const assetVersions = pgTable('asset_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  assetId: text('asset_id').notNull(),
  version: integer('version').notNull(),
  url: text('url').notNull(),
  thumbnailUrl: text('thumbnail_url'),
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  status: text('status').notNull().default('active'), // 'active' | 'promoted' | 'archived'
  createdAt: timestamp('created_at').defaultNow().notNull(),
  createdBy: text('created_by'),
}, (t) => [
  index('asset_versions_asset_idx').on(t.assetId),
]);

// ============================================
// Canvas versions (scene snapshots, per scene)
// ============================================
export const canvasVersions = pgTable('canvas_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  sceneId: text('scene_id').notNull(),
  name: text('name').notNull(),
  nodes: jsonb('nodes').$type<unknown[]>().notNull(),
  thumbnail: text('thumbnail'),
  nodeCount: integer('node_count').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  createdBy: text('created_by').notNull(),
}, (t) => [
  index('canvas_versions_scene_idx').on(t.sceneId),
]);

// ============================================
// Custom export presets (per workspace; built-ins are code-defined)
// ============================================
export const exportPresets = pgTable('export_presets', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: text('workspace_id').notNull(),
  name: text('name').notNull(),
  format: text('format').notNull(),
  resolution: jsonb('resolution').$type<{ width: number; height: number; label: string }>().notNull(),
  watermark: jsonb('watermark'),
  settings: jsonb('settings').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('export_presets_ws_idx').on(t.workspaceId),
]);

// ============================================
// Share links + client feedback (public sharing)
// ============================================
export const shareLinks = pgTable('share_links', {
  token: text('token').primaryKey(),
  projectId: text('project_id').notNull(),
  createdById: text('created_by_id').notNull(),
  /** From before 17 November 2026: the link's password in plain text. Never written any more; read once and then hashed (lib/share-password.ts). */
  password: text('password'),
  /** The bcrypt hash of the link's password. */
  passwordHash: text('password_hash'),
  expiresAt: timestamp('expires_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('share_links_project_idx').on(t.projectId),
]);

export const clientFeedback = pgTable('client_feedback', {
  id: uuid('id').primaryKey().defaultRandom(),
  shareToken: text('share_token').notNull(),
  projectId: text('project_id').notNull(),
  shotId: text('shot_id'),
  authorName: text('author_name').notNull(),
  content: text('content').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('client_feedback_token_idx').on(t.shareToken),
  index('client_feedback_project_idx').on(t.projectId),
]);

// ============================================
// Uploaded 3D models (per workspace; jobs stay transient in memory)
// ============================================
export const world3dModels = pgTable('world3d_models', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  filename: text('filename').notNull(),
  originalName: text('original_name').notNull(),
  url: text('url').notNull(),
  format: text('format').notNull(),
  fileSize: integer('file_size').notNull(),
  sceneData: jsonb('scene_data'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('world3d_models_ws_idx').on(t.workspaceId),
]);

// ============================================
// Custom (BYOK) models — workspace-registered OpenAI-compatible endpoints
// ============================================
export const customModels = pgTable('custom_models', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull(),
  name: text('name').notNull(),
  modelId: text('model_id').notNull(), // the model name sent to the endpoint
  baseUrl: text('base_url').notNull(), // OpenAI-compatible base, e.g. https://api.example.com/v1
  // The model's key: sealed or plain as above on a server; '' in local mode (the app's Keychain
  // has it). Read and written ONLY by services/secret-store.ts.
  apiKey: text('api_key').notNull(),
  type: text('type').notNull().default('image'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('custom_models_ws_idx').on(t.workspaceId),
]);

// ============================================
// Active time tracking (per user, per project, per day)
// ============================================
export const timeEntries = pgTable('time_entries', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: text('project_id').notNull(),
  userId: uuid('user_id').notNull(),
  day: text('day').notNull(), // YYYY-MM-DD (server-local date)
  seconds: integer('seconds').notNull().default(0),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => [
  index('time_entries_project_idx').on(t.projectId),
  index('time_entries_user_day_idx').on(t.userId, t.day),
  index('time_entries_project_user_day_idx').on(t.projectId, t.userId, t.day),
]);

// ============================================
// Generated voice-overs (per project)
// ============================================
export const voiceovers = pgTable('voiceovers', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: text('project_id').notNull(),
  url: text('url').notNull(),
  duration: real('duration').notNull().default(0),
  text: text('text').notNull(),
  voiceId: text('voice_id').notNull(),
  voiceName: text('voice_name').notNull(),
  sceneId: text('scene_id'),
  /** Made with one of the user's own cloned voices (the voice list's `cloned`). Migration 0010. */
  voiceCloned: boolean('voice_cloned').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('voiceovers_project_idx').on(t.projectId),
]);

// ============================================
// Long-running provider jobs (upscale, world3d) — survive a restart. Never holds API keys.
// Created on startup by services/jobs.ts (ensureJobsTable).
// ============================================
export const asyncJobs = pgTable('async_jobs', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(), // 'upscale' | 'world3d'
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  status: text('status').notNull().default('pending'), // pending | processing | completed | failed
  progress: real('progress'),
  provider: text('provider'),
  providerRequestId: text('provider_request_id'),
  resultUrl: text('result_url'),
  error: text('error'),
  metadata: jsonb('metadata'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  completedAt: timestamp('completed_at'),
}, (t) => [
  index('async_jobs_user_project_idx').on(t.userId, t.projectId, t.status),
  index('async_jobs_status_idx').on(t.status),
]);

// ============================================
// Notifications (persisted; created by comments, mentions and generations)
// ============================================

export const notifications = pgTable('notifications', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  title: text('title').notNull(),
  message: text('message').notNull().default(''),
  link: text('link'),
  read: boolean('read').notNull().default(false),
  metadata: jsonb('metadata'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => [
  index('notifications_user_ws_idx').on(t.userId, t.workspaceId, t.createdAt),
]);
