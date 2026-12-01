// ============================================
// Core Entity Types
// ============================================

export interface User {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Workspace {
  id: string;
  name: string;
  slug: string;
  ownerId: string;
  createdAt: string;
  updatedAt: string;
}

export type WorkspaceRole = 'owner' | 'admin' | 'editor' | 'viewer';

export interface WorkspaceMember {
  id: string;
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  user?: User;
  createdAt: string;
}

export interface Project {
  id: string;
  workspaceId: string;
  name: string;
  description?: string;
  thumbnailUrl?: string;
  /** The frame rate as an exact rational (24000/1001 for 23.976). Default 24/1. */
  fpsNum?: number;
  fpsDen?: number;
  /** The frame size in pixels. Default 1920×1080. */
  frameWidth?: number;
  frameHeight?: number;
  createdById: string;
  createdAt: string;
  updatedAt: string;
}

export interface Story {
  id: string;
  projectId: string;
  name: string;
  description?: string;
  sortOrder: number;
  storyClockData?: StoryClockData;
  createdAt: string;
  updatedAt: string;
}

export interface Scene {
  id: string;
  storyId: string;
  name: string;
  description?: string;
  sortOrder: number;
  canvasData?: string; // Yjs document reference
  actNumber?: number; // 1-4, Story Clock act
  clockPosition?: number; // 0-7, Story Clock beat position
  createdAt: string;
  updatedAt: string;
}

// ============================================
// Story Clock
// ============================================

export interface StoryClockBeat {
  position: number; // 0-7
  label: string;
  description: string;
  sceneId?: string;
  sceneName?: string;
  sceneIndex?: number;
  act: number; // 1-4
}

export interface StoryClockSymmetryPair {
  posA: number;
  posB: number;
  relationship: string; // how the two beats mirror each other
}

export interface StoryClockData {
  beats: StoryClockBeat[];
  balance: { act1: number; act2: number; act3: number; act4: number }; // percentages
  symmetryPairs: StoryClockSymmetryPair[];
  suggestions: string[];
}

// ============================================
// Space Lens — Visual Narrative Analysis
// ============================================

export type ProximityLevel = 'claustrophobic' | 'intimate' | 'neutral' | 'distant' | 'isolated';
export type LightGeography = 'light' | 'shadow' | 'contrast' | 'neutral';
export type MovementAxis = 'toward' | 'away' | 'static' | 'parallel' | 'circling';

export interface SpaceLensScene {
  sceneIndex: number;
  sceneName: string;
  proximity: ProximityLevel;
  verticality: {
    hasLevels: boolean;
    highGround?: string; // character name who holds power position
    description: string;
  };
  barriers: {
    object: string; // e.g. "desk", "glass wall", "kitchen island"
    symbolism: string; // what it represents relationally
  }[];
  thresholds: {
    description: string; // e.g. "doorway between hallway and office"
    crossed: boolean; // did a character cross it (commitment)?
    crossedBy?: string; // character name
  }[];
  lightGeography: LightGeography;
  movement: MovementAxis;
  spatialEnergy: number; // 1-10, overall visual dynamism
  subtextNote: string; // how space contradicts or amplifies dialogue
}

export interface VisualCallback {
  motif: string; // e.g. "broken mirror", "closed door"
  scenes: { sceneIndex: number; sceneName: string; variation: string }[];
  clockPositions?: number[]; // links to Story Clock beats if applicable
}

export interface SpaceLensData {
  scenes: SpaceLensScene[];
  visualCallbacks: VisualCallback[];
  actSpatialProfile: {
    act: number;
    profile: string; // e.g. "Confined and familiar — claustrophobic domestic spaces"
    dominantProximity: ProximityLevel;
  }[];
  diagnostics: {
    severity: 'warning' | 'suggestion' | 'praise';
    message: string;
    affectedScenes?: number[];
  }[];
}

export type ShotStatus = 'none' | 'in_progress' | 'needs_review' | 'approved' | 'done';
export type ShotType = 'wide' | 'medium' | 'close_up' | 'extreme_close_up' | 'over_shoulder' | 'pov' | 'aerial' | 'custom';

export interface Shot {
  id: string;
  sceneId: string;
  name: string;
  description?: string;
  dialogue?: string;
  status: ShotStatus;
  shotType?: ShotType;
  cameraMovement?: string;
  thumbnailUrl?: string;
  videoUrl?: string;
  duration?: number;
  sortOrder: number;
  assigneeId?: string;
  dueDate?: string;
  priority?: number;
  clips?: Clip[];
  takes?: TakeWithAsset[];
  createdAt: string;
  updatedAt: string;
}

export interface Clip {
  id: string;
  shotId: string;
  name?: string;
  duration?: number;
  clipStartOffset?: number;
  sortOrder: number;
  takes?: TakeWithAsset[];
  createdAt: string;
  updatedAt: string;
}

export interface Take {
  id: string;
  shotId: string;
  clipId?: string;
  assetId: string;
  version: number;
  isSelected: boolean;
  notes?: string;
  createdAt: string;
}

export interface TakeWithAsset extends Take {
  asset: Asset;
}

// ============================================
// Assets
// ============================================

export type AssetType = 'image' | 'video' | 'reference' | '3d_model';

export interface Asset {
  id: string;
  workspaceId: string;
  projectId?: string;
  type: AssetType;
  url: string;
  thumbnailUrl?: string;
  filename: string;
  mimeType: string;
  fileSize: number;
  width?: number;
  height?: number;
  metadata?: Record<string, unknown>;
  createdById: string;
  createdAt: string;
  updatedAt: string;
}

export interface AssetTag {
  id: string;
  assetId: string;
  tag: string;
  category: 'character' | 'location' | 'prop' | 'custom';
}

// ============================================
// Libraries
// ============================================

export interface Character {
  id: string;
  projectId: string;
  name: string;
  description?: string;
  referenceAssetIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface Location {
  id: string;
  projectId: string;
  name: string;
  description?: string;
  referenceAssetIds: string[];
  createdAt: string;
  updatedAt: string;
}

// ============================================
// Canvas
// ============================================

export type CanvasObjectType = 'image' | 'sticky_note' | 'text_label' | 'group';

export interface CanvasObject {
  id: string;
  sceneId: string;
  type: CanvasObjectType;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  zIndex: number;
  locked: boolean;
  groupId?: string;
  data: Record<string, unknown>; // type-specific data (assetId, text, color, etc.)
}

// ============================================
// Comments
// ============================================

export interface Comment {
  id: string;
  targetType: 'asset' | 'shot' | 'scene';
  targetId: string;
  userId: string;
  user?: Pick<User, 'name' | 'email' | 'avatarUrl'>;
  content: string;
  pinX?: number | null;
  pinY?: number | null;
  parentId?: string | null;
  resolved: boolean;
  resolvedById?: string | null;
  resolvedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

// ============================================
// References (Shot Reference Board)
// ============================================

export interface ReferencePin {
  id: string;
  shotId: string;
  sceneId: string;
  projectId: string;
  type: 'image' | 'url' | 'note';
  url?: string;
  thumbnailUrl?: string;
  title: string;
  description?: string;
  tags: string[];
  color?: string;
  position: { column: number; order: number };
  createdAt: string;
  createdBy?: string;
}

// ============================================
// AI Generation
// ============================================

export type AIProviderName = 'fal' | 'openai' | 'replicate';

export interface GenerationRequest {
  prompt: string;
  negativePrompt?: string;
  model: string;
  provider: AIProviderName;
  width: number;
  height: number;
  seed?: number;
  numImages: number;
  referenceAssetIds?: string[];
  stylePreset?: string;
  cameraSettings?: CameraSettings;
}

export interface CameraSettings {
  cameraType: string;
  lens: string;
  aperture?: number;
  focalLength?: number;
}

export interface GenerationResult {
  id: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  prompt: string;
  model: string;
  provider: AIProviderName;
  seed?: number;
  cost?: number;
  assets: Asset[];
  error?: string;
  createdById: string;
  createdAt: string;
  completedAt?: string;
}

// ============================================
// API Types
// ============================================

export interface ApiResponse<T = unknown> {
  data?: T;
  error?: string;
  message?: string;
}

export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface RegisterRequest {
  email: string;
  password: string;
  name: string;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

export interface AuthResponse {
  user: User;
  tokens: AuthTokens;
}

// ============================================
// WebSocket Events
// ============================================

export type WSEventType =
  | 'generation:started'
  | 'generation:progress'
  | 'generation:completed'
  | 'generation:failed'
  | 'canvas:update'
  | 'comment:new'
  | 'user:joined'
  | 'user:left';

export interface WSEvent<T = unknown> {
  type: WSEventType;
  payload: T;
  timestamp: string;
}
