CREATE TYPE "public"."animatic_status" AS ENUM('draft', 'generating', 'completed', 'failed');
CREATE TYPE "public"."asset_type" AS ENUM('image', 'video', 'reference', '3d_model');
CREATE TYPE "public"."call_sheet_entry_status" AS ENUM('expected', 'in', 'wrapped', 'cancelled');
CREATE TYPE "public"."call_sheet_status" AS ENUM('draft', 'published');
CREATE TYPE "public"."canvas_object_type" AS ENUM('image', 'sticky_note', 'text_label', 'group', 'video', 'freehand', 'arrow', 'shape', 'line', 'wormhole', 'audio');
CREATE TYPE "public"."change_source_type" AS ENUM('script', 'scene', 'character', 'location', 'prop', 'schedule');
CREATE TYPE "public"."change_type" AS ENUM('created', 'updated', 'deleted');
CREATE TYPE "public"."continuity_issue_severity" AS ENUM('error', 'warning', 'info');
CREATE TYPE "public"."continuity_issue_status" AS ENUM('open', 'resolved', 'dismissed');
CREATE TYPE "public"."continuity_issue_type" AS ENUM('costume', 'prop', 'location', 'timeline', 'custom');
CREATE TYPE "public"."crew_role" AS ENUM('producer', 'executive_producer', 'line_producer', 'director', 'ad_1st', 'ad_2nd', 'dp', 'camera_op', 'steadicam_op', 'focus_puller', 'dit', 'gaffer', 'best_boy_electric', 'key_grip', 'best_boy_grip', 'sound_mixer', 'boom_op', 'production_designer', 'art_director', 'set_decorator', 'costume_designer', 'wardrobe_supervisor', 'makeup_head', 'hair_stylist', 'sfx_makeup', 'prop_master', 'prop_buyer', 'location_manager', 'location_scout', 'vfx_supervisor', 'editor', 'colorist', 'composer', 'stunt_coordinator', 'transport_captain', 'craft_services', 'script_supervisor', 'pa', 'other');
CREATE TYPE "public"."department" AS ENUM('production', 'direction', 'camera', 'lighting', 'sound', 'art', 'costume', 'makeup', 'props', 'locations', 'vfx', 'editing', 'music', 'stunts', 'transport', 'catering');
CREATE TYPE "public"."entity_type" AS ENUM('character', 'location', 'prop');
CREATE TYPE "public"."project_role" AS ENUM('owner', 'editor', 'viewer');
CREATE TYPE "public"."propagation_status" AS ENUM('pending', 'reviewed', 'applied', 'dismissed');
CREATE TYPE "public"."radio_play_status" AS ENUM('draft', 'generating', 'completed', 'failed');
CREATE TYPE "public"."scout_report_status" AS ENUM('draft', 'submitted', 'approved', 'rejected');
CREATE TYPE "public"."shoot_day_status" AS ENUM('planned', 'confirmed', 'completed', 'cancelled');
CREATE TYPE "public"."shot_status" AS ENUM('none', 'in_progress', 'needs_review', 'approved', 'done');
CREATE TYPE "public"."shot_type" AS ENUM('wide', 'medium', 'close_up', 'extreme_close_up', 'over_shoulder', 'pov', 'aerial', 'custom');
CREATE TYPE "public"."workspace_role" AS ENUM('owner', 'admin', 'editor', 'viewer');
CREATE TABLE "activity_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" uuid,
	"metadata" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "animatics" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"scene_ids" jsonb DEFAULT '[]'::jsonb,
	"fps" integer DEFAULT 24 NOT NULL,
	"status" "animatic_status" DEFAULT 'draft' NOT NULL,
	"video_asset_id" uuid,
	"timeline" jsonb DEFAULT '[]'::jsonb,
	"radio_play_id" uuid,
	"created_by_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "asset_tags" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"asset_id" uuid NOT NULL,
	"tag" text NOT NULL,
	"category" text NOT NULL
);

CREATE TABLE "asset_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"asset_id" text NOT NULL,
	"version" integer NOT NULL,
	"url" text NOT NULL,
	"thumbnail_url" text,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"created_by" text
);

CREATE TABLE "assets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid,
	"type" "asset_type" NOT NULL,
	"url" text NOT NULL,
	"thumbnail_url" text,
	"filename" text NOT NULL,
	"mime_type" text NOT NULL,
	"file_size" integer NOT NULL,
	"width" integer,
	"height" integer,
	"metadata" jsonb,
	"created_by_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "async_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid,
	"user_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"progress" real,
	"provider" text,
	"provider_request_id" text,
	"result_url" text,
	"error" text,
	"metadata" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"completed_at" timestamp
);

CREATE TABLE "audio_tracks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"scene_id" uuid,
	"linked_shot_id" uuid,
	"clip_relative_offset" real DEFAULT 0 NOT NULL,
	"filename" text NOT NULL,
	"original_name" text NOT NULL,
	"url" text NOT NULL,
	"duration" real DEFAULT 0 NOT NULL,
	"waveform" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"start_time" real DEFAULT 0 NOT NULL,
	"end_time" real DEFAULT 0 NOT NULL,
	"timeline_offset" real DEFAULT 0 NOT NULL,
	"volume" real DEFAULT 1 NOT NULL,
	"fade_in" real DEFAULT 0 NOT NULL,
	"fade_out" real DEFAULT 0 NOT NULL,
	"source_track_id" uuid,
	"track_id" uuid,
	"unlinked_from_shot_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "call_sheet_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"call_sheet_id" uuid NOT NULL,
	"crew_member_id" uuid,
	"character_id" uuid,
	"call_time" text,
	"on_set_time" text,
	"wrap_time" text,
	"notes" text,
	"status" "call_sheet_entry_status" DEFAULT 'expected' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "call_sheets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shoot_day_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"status" "call_sheet_status" DEFAULT 'draft' NOT NULL,
	"general_notes" text,
	"crew_call" text,
	"published_at" timestamp,
	"published_by_id" uuid,
	"data" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "canvas_objects" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"scene_id" uuid,
	"type" "canvas_object_type" NOT NULL,
	"x" real DEFAULT 0 NOT NULL,
	"y" real DEFAULT 0 NOT NULL,
	"width" real DEFAULT 200 NOT NULL,
	"height" real DEFAULT 200 NOT NULL,
	"rotation" real DEFAULT 0 NOT NULL,
	"z_index" integer DEFAULT 0 NOT NULL,
	"locked" boolean DEFAULT false NOT NULL,
	"group_id" text,
	"data" jsonb DEFAULT '{}'::jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "canvas_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scene_id" text NOT NULL,
	"name" text NOT NULL,
	"nodes" jsonb NOT NULL,
	"thumbnail" text,
	"node_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"created_by" text NOT NULL
);

CREATE TABLE "change_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"source_type" "change_source_type" NOT NULL,
	"source_id" uuid NOT NULL,
	"change_type" "change_type" NOT NULL,
	"change_summary" text NOT NULL,
	"affected_entities" jsonb DEFAULT '[]'::jsonb,
	"propagation_status" "propagation_status" DEFAULT 'pending' NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "characters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"reference_asset_ids" jsonb DEFAULT '[]'::jsonb,
	"default_costume" text,
	"notes" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "client_feedback" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"share_token" text NOT NULL,
	"project_id" text NOT NULL,
	"shot_id" text,
	"author_name" text NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "clips" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shot_id" uuid NOT NULL,
	"name" text,
	"duration" real,
	"clip_start_offset" real DEFAULT 0 NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"target_type" text NOT NULL,
	"target_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"content" text NOT NULL,
	"pin_x" real,
	"pin_y" real,
	"parent_id" uuid,
	"resolved" boolean DEFAULT false NOT NULL,
	"resolved_by_id" uuid,
	"resolved_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "continuity_issues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"type" "continuity_issue_type" NOT NULL,
	"severity" "continuity_issue_severity" DEFAULT 'warning' NOT NULL,
	"description" text NOT NULL,
	"scene_ids" jsonb DEFAULT '[]'::jsonb,
	"entity_type" text,
	"entity_id" uuid,
	"status" "continuity_issue_status" DEFAULT 'open' NOT NULL,
	"resolved_by_id" uuid,
	"resolved_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "copilot_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"content" text NOT NULL,
	"actions" jsonb,
	"executed_actions" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "crew_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" uuid,
	"name" text NOT NULL,
	"email" text,
	"phone" text,
	"department" "department" NOT NULL,
	"role" "crew_role" NOT NULL,
	"custom_role_title" text,
	"daily_rate" real,
	"notes" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "custom_models" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"model_id" text NOT NULL,
	"base_url" text NOT NULL,
	"api_key" text NOT NULL,
	"type" text DEFAULT 'image' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "entity_states" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entity_type" "entity_type" NOT NULL,
	"entity_id" uuid NOT NULL,
	"label" text NOT NULL,
	"description" text,
	"reference_asset_ids" jsonb DEFAULT '[]'::jsonb,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "export_presets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"format" text NOT NULL,
	"resolution" jsonb NOT NULL,
	"watermark" jsonb,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "generation_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"prompt" text NOT NULL,
	"negative_prompt" text,
	"seed" integer,
	"width" integer,
	"height" integer,
	"cost" real,
	"status" text DEFAULT 'pending' NOT NULL,
	"result_asset_ids" jsonb DEFAULT '[]'::jsonb,
	"error" text,
	"metadata" jsonb,
	"project_id" uuid,
	"style_reference_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"completed_at" timestamp
);

CREATE TABLE "locations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"reference_asset_ids" jsonb DEFAULT '[]'::jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "mood_boards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"image_asset_ids" jsonb DEFAULT '[]'::jsonb,
	"visual_description" text,
	"edited_description" text,
	"analysis_status" text DEFAULT 'pending' NOT NULL,
	"created_by_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"type" text NOT NULL,
	"title" text NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"link" text,
	"read" boolean DEFAULT false NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "palettes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"colors" jsonb NOT NULL,
	"scene_id" text,
	"type" text DEFAULT 'custom' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "project_chat_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"content" text NOT NULL,
	"is_alert" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "project_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "project_role" DEFAULT 'editor' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "project_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"data" jsonb NOT NULL,
	"data_size" integer DEFAULT 0 NOT NULL,
	"table_row_counts" jsonb,
	"is_automatic" boolean DEFAULT false NOT NULL,
	"created_by_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"thumbnail_url" text,
	"created_by_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "prompt_history" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"project_id" uuid,
	"user_id" uuid NOT NULL,
	"prompt" text NOT NULL,
	"negative_prompt" text,
	"model" text NOT NULL,
	"provider" text NOT NULL,
	"dimensions" jsonb DEFAULT '{"width":1360,"height":768}'::jsonb NOT NULL,
	"result_url" text,
	"result_thumbnail" text,
	"favorited" boolean DEFAULT false NOT NULL,
	"rating" integer,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"usage_count" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "props" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"reference_asset_ids" jsonb DEFAULT '[]'::jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "radio_plays" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"scene_ids" jsonb DEFAULT '[]'::jsonb,
	"voice_assignments" jsonb DEFAULT '{}'::jsonb,
	"status" "radio_play_status" DEFAULT 'draft' NOT NULL,
	"audio_asset_id" uuid,
	"segments" jsonb DEFAULT '[]'::jsonb,
	"created_by_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "reference_pins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shot_id" text NOT NULL,
	"scene_id" text NOT NULL,
	"project_id" text NOT NULL,
	"type" text NOT NULL,
	"url" text,
	"thumbnail_url" text,
	"title" text NOT NULL,
	"description" text,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"color" text,
	"position" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"created_by" text
);

CREATE TABLE "scene_characters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scene_id" uuid NOT NULL,
	"character_id" uuid NOT NULL,
	"entity_state_id" uuid,
	"costume" text,
	"costume_asset_ids" jsonb DEFAULT '[]'::jsonb,
	"makeup" text,
	"notes" text,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "scene_locations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scene_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"entity_state_id" uuid,
	"set_dressing" text,
	"notes" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "scene_props" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scene_id" uuid NOT NULL,
	"prop_id" uuid NOT NULL,
	"entity_state_id" uuid,
	"quantity" integer DEFAULT 1 NOT NULL,
	"notes" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "scenes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"story_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"yjs_document" text,
	"int_ext" text,
	"time_of_day" text,
	"script_day" integer,
	"estimated_duration" real,
	"script_scene_index" integer,
	"act_number" integer,
	"clock_position" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "scout_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"location_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"scouted_by_id" uuid,
	"visit_date" timestamp,
	"address" text,
	"gps_coordinates" jsonb,
	"photo_asset_ids" jsonb DEFAULT '[]'::jsonb,
	"parking_notes" text,
	"power_notes" text,
	"sound_notes" text,
	"light_notes" text,
	"permit_required" boolean DEFAULT false,
	"permit_notes" text,
	"estimated_cost" real,
	"pros" text,
	"cons" text,
	"overall_rating" integer,
	"status" "scout_report_status" DEFAULT 'draft' NOT NULL,
	"approved_by_id" uuid,
	"approved_at" timestamp,
	"notes" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "script_branches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"script_id" uuid NOT NULL,
	"name" text NOT NULL,
	"content" text NOT NULL,
	"screenplay_json" jsonb,
	"parent_branch_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "script_breakdowns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"script_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"breakdown" jsonb,
	"status" text DEFAULT 'draft' NOT NULL,
	"applied_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "script_chat_attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"kind" text NOT NULL,
	"extracted_text" text DEFAULT '' NOT NULL,
	"storage_path" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "script_chat_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"content_json" jsonb,
	"tool_calls" jsonb,
	"tool_call_id" text,
	"tool_name" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "script_comments" (
	"id" text PRIMARY KEY NOT NULL,
	"script_id" uuid NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"quoted_text" text DEFAULT '' NOT NULL,
	"author" text DEFAULT 'Unknown' NOT NULL,
	"parent_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "script_stash" (
	"id" text PRIMARY KEY NOT NULL,
	"script_id" uuid NOT NULL,
	"text" text NOT NULL,
	"type" text DEFAULT 'note' NOT NULL,
	"scene_context" text DEFAULT '' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "script_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"script_id" uuid NOT NULL,
	"content" text NOT NULL,
	"screenplay_json" jsonb,
	"word_count" integer DEFAULT 0,
	"label" text,
	"revision_color" text,
	"is_revision" boolean DEFAULT false,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "scripts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"story_id" uuid,
	"name" text NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"format" text DEFAULT 'plain' NOT NULL,
	"screenplay_json" jsonb,
	"yjs_binary" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "share_links" (
	"token" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"created_by_id" text NOT NULL,
	"password" text,
	"expires_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "shoot_day_scenes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shoot_day_id" uuid NOT NULL,
	"scene_id" uuid NOT NULL,
	"estimated_minutes" integer,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"notes" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "shoot_days" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"date" timestamp,
	"day_number" integer NOT NULL,
	"unit" text DEFAULT 'main' NOT NULL,
	"call_time" text,
	"wrap_time" text,
	"location_id" uuid,
	"location_address" text,
	"weather" text,
	"notes" text,
	"status" "shoot_day_status" DEFAULT 'planned' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "shots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scene_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"dialogue" text,
	"status" "shot_status" DEFAULT 'none' NOT NULL,
	"shot_type" "shot_type",
	"camera_movement" text,
	"thumbnail_url" text,
	"duration" real,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"assignee_id" uuid,
	"due_date" timestamp,
	"priority" integer DEFAULT 0,
	"deleted_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "stories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"story_clock_data" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "style_references" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"mood_board_id" uuid,
	"name" text NOT NULL,
	"prompt_fragment" text NOT NULL,
	"structured" jsonb,
	"is_active" boolean DEFAULT false NOT NULL,
	"chain_started_at" timestamp,
	"created_by_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "takes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"shot_id" uuid NOT NULL,
	"clip_id" uuid,
	"asset_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"is_selected" boolean DEFAULT false NOT NULL,
	"notes" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "time_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"day" text NOT NULL,
	"seconds" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "timeline_tracks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"kind" text DEFAULT 'audio' NOT NULL,
	"name" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"muted" boolean DEFAULT false NOT NULL,
	"locked" boolean DEFAULT false NOT NULL,
	"volume" real DEFAULT 1 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"password_hash" text NOT NULL,
	"name" text NOT NULL,
	"avatar_url" text,
	"password_reset_token" text,
	"password_reset_expires" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email")
);

CREATE TABLE "voiceovers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" text NOT NULL,
	"url" text NOT NULL,
	"duration" real DEFAULT 0 NOT NULL,
	"text" text NOT NULL,
	"voice_id" text NOT NULL,
	"voice_name" text NOT NULL,
	"scene_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "workspace_enabled_models" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"model_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "workspace_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "workspace_role" DEFAULT 'editor' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "workspace_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "workspaces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"owner_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "workspaces_slug_unique" UNIQUE("slug")
);

CREATE TABLE "world3d_models" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"filename" text NOT NULL,
	"original_name" text NOT NULL,
	"url" text NOT NULL,
	"format" text NOT NULL,
	"file_size" integer NOT NULL,
	"scene_data" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);

ALTER TABLE "activity_log" ADD CONSTRAINT "activity_log_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "activity_log" ADD CONSTRAINT "activity_log_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "animatics" ADD CONSTRAINT "animatics_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "animatics" ADD CONSTRAINT "animatics_video_asset_id_assets_id_fk" FOREIGN KEY ("video_asset_id") REFERENCES "public"."assets"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "animatics" ADD CONSTRAINT "animatics_radio_play_id_radio_plays_id_fk" FOREIGN KEY ("radio_play_id") REFERENCES "public"."radio_plays"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "animatics" ADD CONSTRAINT "animatics_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "asset_tags" ADD CONSTRAINT "asset_tags_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "assets" ADD CONSTRAINT "assets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "assets" ADD CONSTRAINT "assets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "assets" ADD CONSTRAINT "assets_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "async_jobs" ADD CONSTRAINT "async_jobs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "async_jobs" ADD CONSTRAINT "async_jobs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "async_jobs" ADD CONSTRAINT "async_jobs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "audio_tracks" ADD CONSTRAINT "audio_tracks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "audio_tracks" ADD CONSTRAINT "audio_tracks_scene_id_scenes_id_fk" FOREIGN KEY ("scene_id") REFERENCES "public"."scenes"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "audio_tracks" ADD CONSTRAINT "audio_tracks_linked_shot_id_shots_id_fk" FOREIGN KEY ("linked_shot_id") REFERENCES "public"."shots"("id") ON DELETE set null ON UPDATE no action;
ALTER TABLE "audio_tracks" ADD CONSTRAINT "audio_tracks_source_track_id_audio_tracks_id_fk" FOREIGN KEY ("source_track_id") REFERENCES "public"."audio_tracks"("id") ON DELETE set null ON UPDATE no action;
ALTER TABLE "audio_tracks" ADD CONSTRAINT "audio_tracks_track_id_timeline_tracks_id_fk" FOREIGN KEY ("track_id") REFERENCES "public"."timeline_tracks"("id") ON DELETE set null ON UPDATE no action;
ALTER TABLE "audio_tracks" ADD CONSTRAINT "audio_tracks_unlinked_from_shot_id_shots_id_fk" FOREIGN KEY ("unlinked_from_shot_id") REFERENCES "public"."shots"("id") ON DELETE set null ON UPDATE no action;
ALTER TABLE "call_sheet_entries" ADD CONSTRAINT "call_sheet_entries_call_sheet_id_call_sheets_id_fk" FOREIGN KEY ("call_sheet_id") REFERENCES "public"."call_sheets"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "call_sheet_entries" ADD CONSTRAINT "call_sheet_entries_crew_member_id_crew_members_id_fk" FOREIGN KEY ("crew_member_id") REFERENCES "public"."crew_members"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "call_sheet_entries" ADD CONSTRAINT "call_sheet_entries_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "call_sheets" ADD CONSTRAINT "call_sheets_shoot_day_id_shoot_days_id_fk" FOREIGN KEY ("shoot_day_id") REFERENCES "public"."shoot_days"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "call_sheets" ADD CONSTRAINT "call_sheets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "call_sheets" ADD CONSTRAINT "call_sheets_published_by_id_users_id_fk" FOREIGN KEY ("published_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "canvas_objects" ADD CONSTRAINT "canvas_objects_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "canvas_objects" ADD CONSTRAINT "canvas_objects_scene_id_scenes_id_fk" FOREIGN KEY ("scene_id") REFERENCES "public"."scenes"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "change_events" ADD CONSTRAINT "change_events_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "change_events" ADD CONSTRAINT "change_events_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "characters" ADD CONSTRAINT "characters_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "clips" ADD CONSTRAINT "clips_shot_id_shots_id_fk" FOREIGN KEY ("shot_id") REFERENCES "public"."shots"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "comments" ADD CONSTRAINT "comments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "comments" ADD CONSTRAINT "comments_resolved_by_id_users_id_fk" FOREIGN KEY ("resolved_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "continuity_issues" ADD CONSTRAINT "continuity_issues_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "continuity_issues" ADD CONSTRAINT "continuity_issues_resolved_by_id_users_id_fk" FOREIGN KEY ("resolved_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "copilot_messages" ADD CONSTRAINT "copilot_messages_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "copilot_messages" ADD CONSTRAINT "copilot_messages_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "crew_members" ADD CONSTRAINT "crew_members_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "crew_members" ADD CONSTRAINT "crew_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "generation_log" ADD CONSTRAINT "generation_log_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "generation_log" ADD CONSTRAINT "generation_log_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "generation_log" ADD CONSTRAINT "generation_log_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "generation_log" ADD CONSTRAINT "generation_log_style_reference_id_style_references_id_fk" FOREIGN KEY ("style_reference_id") REFERENCES "public"."style_references"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "locations" ADD CONSTRAINT "locations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "mood_boards" ADD CONSTRAINT "mood_boards_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "mood_boards" ADD CONSTRAINT "mood_boards_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "project_chat_messages" ADD CONSTRAINT "project_chat_messages_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "project_chat_messages" ADD CONSTRAINT "project_chat_messages_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "project_members" ADD CONSTRAINT "project_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "project_snapshots" ADD CONSTRAINT "project_snapshots_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "project_snapshots" ADD CONSTRAINT "project_snapshots_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "projects" ADD CONSTRAINT "projects_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "projects" ADD CONSTRAINT "projects_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "prompt_history" ADD CONSTRAINT "prompt_history_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "prompt_history" ADD CONSTRAINT "prompt_history_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;
ALTER TABLE "prompt_history" ADD CONSTRAINT "prompt_history_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "props" ADD CONSTRAINT "props_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "radio_plays" ADD CONSTRAINT "radio_plays_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "radio_plays" ADD CONSTRAINT "radio_plays_audio_asset_id_assets_id_fk" FOREIGN KEY ("audio_asset_id") REFERENCES "public"."assets"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "radio_plays" ADD CONSTRAINT "radio_plays_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "scene_characters" ADD CONSTRAINT "scene_characters_scene_id_scenes_id_fk" FOREIGN KEY ("scene_id") REFERENCES "public"."scenes"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "scene_characters" ADD CONSTRAINT "scene_characters_character_id_characters_id_fk" FOREIGN KEY ("character_id") REFERENCES "public"."characters"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "scene_characters" ADD CONSTRAINT "scene_characters_entity_state_id_entity_states_id_fk" FOREIGN KEY ("entity_state_id") REFERENCES "public"."entity_states"("id") ON DELETE set null ON UPDATE no action;
ALTER TABLE "scene_locations" ADD CONSTRAINT "scene_locations_scene_id_scenes_id_fk" FOREIGN KEY ("scene_id") REFERENCES "public"."scenes"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "scene_locations" ADD CONSTRAINT "scene_locations_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "scene_locations" ADD CONSTRAINT "scene_locations_entity_state_id_entity_states_id_fk" FOREIGN KEY ("entity_state_id") REFERENCES "public"."entity_states"("id") ON DELETE set null ON UPDATE no action;
ALTER TABLE "scene_props" ADD CONSTRAINT "scene_props_scene_id_scenes_id_fk" FOREIGN KEY ("scene_id") REFERENCES "public"."scenes"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "scene_props" ADD CONSTRAINT "scene_props_prop_id_props_id_fk" FOREIGN KEY ("prop_id") REFERENCES "public"."props"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "scene_props" ADD CONSTRAINT "scene_props_entity_state_id_entity_states_id_fk" FOREIGN KEY ("entity_state_id") REFERENCES "public"."entity_states"("id") ON DELETE set null ON UPDATE no action;
ALTER TABLE "scenes" ADD CONSTRAINT "scenes_story_id_stories_id_fk" FOREIGN KEY ("story_id") REFERENCES "public"."stories"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "scout_reports" ADD CONSTRAINT "scout_reports_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "scout_reports" ADD CONSTRAINT "scout_reports_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "scout_reports" ADD CONSTRAINT "scout_reports_scouted_by_id_users_id_fk" FOREIGN KEY ("scouted_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "scout_reports" ADD CONSTRAINT "scout_reports_approved_by_id_users_id_fk" FOREIGN KEY ("approved_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "script_branches" ADD CONSTRAINT "script_branches_script_id_scripts_id_fk" FOREIGN KEY ("script_id") REFERENCES "public"."scripts"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "script_breakdowns" ADD CONSTRAINT "script_breakdowns_script_id_scripts_id_fk" FOREIGN KEY ("script_id") REFERENCES "public"."scripts"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "script_breakdowns" ADD CONSTRAINT "script_breakdowns_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "script_chat_attachments" ADD CONSTRAINT "script_chat_attachments_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "script_chat_attachments" ADD CONSTRAINT "script_chat_attachments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "script_chat_messages" ADD CONSTRAINT "script_chat_messages_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "script_chat_messages" ADD CONSTRAINT "script_chat_messages_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "script_comments" ADD CONSTRAINT "script_comments_script_id_scripts_id_fk" FOREIGN KEY ("script_id") REFERENCES "public"."scripts"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "script_stash" ADD CONSTRAINT "script_stash_script_id_scripts_id_fk" FOREIGN KEY ("script_id") REFERENCES "public"."scripts"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "script_versions" ADD CONSTRAINT "script_versions_script_id_scripts_id_fk" FOREIGN KEY ("script_id") REFERENCES "public"."scripts"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "scripts" ADD CONSTRAINT "scripts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "scripts" ADD CONSTRAINT "scripts_story_id_stories_id_fk" FOREIGN KEY ("story_id") REFERENCES "public"."stories"("id") ON DELETE set null ON UPDATE no action;
ALTER TABLE "shoot_day_scenes" ADD CONSTRAINT "shoot_day_scenes_shoot_day_id_shoot_days_id_fk" FOREIGN KEY ("shoot_day_id") REFERENCES "public"."shoot_days"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "shoot_day_scenes" ADD CONSTRAINT "shoot_day_scenes_scene_id_scenes_id_fk" FOREIGN KEY ("scene_id") REFERENCES "public"."scenes"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "shoot_days" ADD CONSTRAINT "shoot_days_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "shoot_days" ADD CONSTRAINT "shoot_days_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "shots" ADD CONSTRAINT "shots_scene_id_scenes_id_fk" FOREIGN KEY ("scene_id") REFERENCES "public"."scenes"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "shots" ADD CONSTRAINT "shots_assignee_id_users_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "stories" ADD CONSTRAINT "stories_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "style_references" ADD CONSTRAINT "style_references_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "style_references" ADD CONSTRAINT "style_references_mood_board_id_mood_boards_id_fk" FOREIGN KEY ("mood_board_id") REFERENCES "public"."mood_boards"("id") ON DELETE set null ON UPDATE no action;
ALTER TABLE "style_references" ADD CONSTRAINT "style_references_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "takes" ADD CONSTRAINT "takes_shot_id_shots_id_fk" FOREIGN KEY ("shot_id") REFERENCES "public"."shots"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "takes" ADD CONSTRAINT "takes_clip_id_clips_id_fk" FOREIGN KEY ("clip_id") REFERENCES "public"."clips"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "takes" ADD CONSTRAINT "takes_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "timeline_tracks" ADD CONSTRAINT "timeline_tracks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "workspace_enabled_models" ADD CONSTRAINT "workspace_enabled_models_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
CREATE INDEX "activity_workspace_idx" ON "activity_log" USING btree ("workspace_id");
CREATE INDEX "activity_created_idx" ON "activity_log" USING btree ("created_at");
CREATE INDEX "activity_workspace_created_idx" ON "activity_log" USING btree ("workspace_id","created_at");
CREATE INDEX "activity_action_idx" ON "activity_log" USING btree ("action");
CREATE INDEX "animatic_project_idx" ON "animatics" USING btree ("project_id");
CREATE INDEX "asset_tag_asset_idx" ON "asset_tags" USING btree ("asset_id");
CREATE INDEX "asset_versions_asset_idx" ON "asset_versions" USING btree ("asset_id");
CREATE INDEX "asset_workspace_idx" ON "assets" USING btree ("workspace_id");
CREATE INDEX "asset_project_idx" ON "assets" USING btree ("project_id");
CREATE INDEX "asset_created_by_idx" ON "assets" USING btree ("created_by_id");
CREATE INDEX "async_jobs_user_project_idx" ON "async_jobs" USING btree ("user_id","project_id","status");
CREATE INDEX "async_jobs_status_idx" ON "async_jobs" USING btree ("status");
CREATE INDEX "audio_tracks_project_idx" ON "audio_tracks" USING btree ("project_id");
CREATE INDEX "audio_tracks_linked_shot_idx" ON "audio_tracks" USING btree ("linked_shot_id");
CREATE INDEX "audio_tracks_track_idx" ON "audio_tracks" USING btree ("track_id");
CREATE INDEX "cse_call_sheet_idx" ON "call_sheet_entries" USING btree ("call_sheet_id");
CREATE INDEX "call_sheet_shoot_day_idx" ON "call_sheets" USING btree ("shoot_day_id");
CREATE INDEX "call_sheet_project_idx" ON "call_sheets" USING btree ("project_id");
CREATE INDEX "canvas_obj_project_idx" ON "canvas_objects" USING btree ("project_id");
CREATE INDEX "canvas_versions_scene_idx" ON "canvas_versions" USING btree ("scene_id");
CREATE INDEX "change_event_project_idx" ON "change_events" USING btree ("project_id");
CREATE INDEX "change_event_status_idx" ON "change_events" USING btree ("propagation_status");
CREATE INDEX "character_project_idx" ON "characters" USING btree ("project_id");
CREATE INDEX "character_project_name_idx" ON "characters" USING btree ("project_id","name");
CREATE INDEX "client_feedback_token_idx" ON "client_feedback" USING btree ("share_token");
CREATE INDEX "client_feedback_project_idx" ON "client_feedback" USING btree ("project_id");
CREATE INDEX "clip_shot_idx" ON "clips" USING btree ("shot_id");
CREATE INDEX "comment_target_idx" ON "comments" USING btree ("target_type","target_id");
CREATE INDEX "comment_parent_idx" ON "comments" USING btree ("parent_id");
CREATE INDEX "comment_user_idx" ON "comments" USING btree ("user_id");
CREATE INDEX "continuity_project_idx" ON "continuity_issues" USING btree ("project_id");
CREATE INDEX "continuity_status_idx" ON "continuity_issues" USING btree ("status");
CREATE INDEX "copilot_msg_project_user_idx" ON "copilot_messages" USING btree ("project_id","user_id");
CREATE INDEX "crew_project_idx" ON "crew_members" USING btree ("project_id");
CREATE INDEX "crew_department_idx" ON "crew_members" USING btree ("department");
CREATE INDEX "custom_models_ws_idx" ON "custom_models" USING btree ("workspace_id");
CREATE INDEX "entity_state_entity_idx" ON "entity_states" USING btree ("entity_type","entity_id");
CREATE INDEX "export_presets_ws_idx" ON "export_presets" USING btree ("workspace_id");
CREATE INDEX "generation_workspace_idx" ON "generation_log" USING btree ("workspace_id");
CREATE INDEX "generation_user_idx" ON "generation_log" USING btree ("user_id");
CREATE INDEX "generation_project_idx" ON "generation_log" USING btree ("project_id");
CREATE INDEX "generation_workspace_created_idx" ON "generation_log" USING btree ("workspace_id","created_at");
CREATE INDEX "generation_status_idx" ON "generation_log" USING btree ("status");
CREATE INDEX "location_project_idx" ON "locations" USING btree ("project_id");
CREATE INDEX "location_project_name_idx" ON "locations" USING btree ("project_id","name");
CREATE INDEX "mood_board_project_idx" ON "mood_boards" USING btree ("project_id");
CREATE INDEX "notifications_user_ws_idx" ON "notifications" USING btree ("user_id","workspace_id","created_at");
CREATE INDEX "palettes_project_idx" ON "palettes" USING btree ("project_id");
CREATE INDEX "chat_project_idx" ON "project_chat_messages" USING btree ("project_id");
CREATE INDEX "chat_created_idx" ON "project_chat_messages" USING btree ("created_at");
CREATE INDEX "proj_member_project_idx" ON "project_members" USING btree ("project_id");
CREATE INDEX "proj_member_user_idx" ON "project_members" USING btree ("user_id");
CREATE INDEX "proj_member_composite_idx" ON "project_members" USING btree ("project_id","user_id");
CREATE INDEX "snapshot_project_idx" ON "project_snapshots" USING btree ("project_id");
CREATE INDEX "snapshot_created_idx" ON "project_snapshots" USING btree ("created_at");
CREATE INDEX "project_workspace_idx" ON "projects" USING btree ("workspace_id");
CREATE INDEX "prompt_history_workspace_idx" ON "prompt_history" USING btree ("workspace_id");
CREATE INDEX "prompt_history_created_idx" ON "prompt_history" USING btree ("created_at");
CREATE INDEX "prop_project_idx" ON "props" USING btree ("project_id");
CREATE INDEX "prop_project_name_idx" ON "props" USING btree ("project_id","name");
CREATE INDEX "radio_play_project_idx" ON "radio_plays" USING btree ("project_id");
CREATE INDEX "reference_pins_shot_idx" ON "reference_pins" USING btree ("shot_id");
CREATE INDEX "reference_pins_scene_idx" ON "reference_pins" USING btree ("scene_id");
CREATE INDEX "scene_char_scene_idx" ON "scene_characters" USING btree ("scene_id");
CREATE INDEX "scene_char_char_idx" ON "scene_characters" USING btree ("character_id");
CREATE INDEX "scene_loc_scene_idx" ON "scene_locations" USING btree ("scene_id");
CREATE INDEX "scene_loc_loc_idx" ON "scene_locations" USING btree ("location_id");
CREATE INDEX "scene_prop_scene_idx" ON "scene_props" USING btree ("scene_id");
CREATE INDEX "scene_prop_prop_idx" ON "scene_props" USING btree ("prop_id");
CREATE INDEX "scene_story_idx" ON "scenes" USING btree ("story_id");
CREATE INDEX "scene_story_sort_idx" ON "scenes" USING btree ("story_id","sort_order");
CREATE INDEX "scout_location_idx" ON "scout_reports" USING btree ("location_id");
CREATE INDEX "scout_project_idx" ON "scout_reports" USING btree ("project_id");
CREATE INDEX "script_branch_script_idx" ON "script_branches" USING btree ("script_id");
CREATE INDEX "breakdown_script_idx" ON "script_breakdowns" USING btree ("script_id");
CREATE INDEX "breakdown_project_idx" ON "script_breakdowns" USING btree ("project_id");
CREATE INDEX "script_chat_att_project_user_idx" ON "script_chat_attachments" USING btree ("project_id","user_id");
CREATE INDEX "script_chat_project_user_idx" ON "script_chat_messages" USING btree ("project_id","user_id");
CREATE INDEX "script_chat_project_user_created_idx" ON "script_chat_messages" USING btree ("project_id","user_id","created_at");
CREATE INDEX "script_comment_script_idx" ON "script_comments" USING btree ("script_id");
CREATE INDEX "script_stash_script_idx" ON "script_stash" USING btree ("script_id");
CREATE INDEX "script_version_script_idx" ON "script_versions" USING btree ("script_id");
CREATE INDEX "script_project_idx" ON "scripts" USING btree ("project_id");
CREATE INDEX "script_story_idx" ON "scripts" USING btree ("story_id");
CREATE INDEX "share_links_project_idx" ON "share_links" USING btree ("project_id");
CREATE INDEX "sds_shoot_day_idx" ON "shoot_day_scenes" USING btree ("shoot_day_id");
CREATE INDEX "sds_scene_idx" ON "shoot_day_scenes" USING btree ("scene_id");
CREATE INDEX "shoot_day_project_idx" ON "shoot_days" USING btree ("project_id");
CREATE INDEX "shot_scene_idx" ON "shots" USING btree ("scene_id");
CREATE INDEX "shot_scene_sort_idx" ON "shots" USING btree ("scene_id","sort_order");
CREATE INDEX "story_project_idx" ON "stories" USING btree ("project_id");
CREATE INDEX "story_project_sort_idx" ON "stories" USING btree ("project_id","sort_order");
CREATE INDEX "style_ref_project_idx" ON "style_references" USING btree ("project_id");
CREATE INDEX "take_shot_idx" ON "takes" USING btree ("shot_id");
CREATE INDEX "take_clip_idx" ON "takes" USING btree ("clip_id");
CREATE INDEX "take_asset_idx" ON "takes" USING btree ("asset_id");
CREATE INDEX "take_shot_clip_idx" ON "takes" USING btree ("shot_id","clip_id");
CREATE INDEX "time_entries_project_idx" ON "time_entries" USING btree ("project_id");
CREATE INDEX "time_entries_user_day_idx" ON "time_entries" USING btree ("user_id","day");
CREATE INDEX "time_entries_project_user_day_idx" ON "time_entries" USING btree ("project_id","user_id","day");
CREATE INDEX "timeline_tracks_project_idx" ON "timeline_tracks" USING btree ("project_id");
CREATE INDEX "voiceovers_project_idx" ON "voiceovers" USING btree ("project_id");
CREATE INDEX "ws_enabled_models_ws_idx" ON "workspace_enabled_models" USING btree ("workspace_id");
CREATE INDEX "ws_member_workspace_idx" ON "workspace_members" USING btree ("workspace_id");
CREATE INDEX "ws_member_user_idx" ON "workspace_members" USING btree ("user_id");
CREATE INDEX "ws_member_composite_idx" ON "workspace_members" USING btree ("workspace_id","user_id");
CREATE INDEX "ws_settings_ws_key_idx" ON "workspace_settings" USING btree ("workspace_id","key");
CREATE INDEX "workspace_owner_idx" ON "workspaces" USING btree ("owner_id");
CREATE INDEX "world3d_models_ws_idx" ON "world3d_models" USING btree ("workspace_id");