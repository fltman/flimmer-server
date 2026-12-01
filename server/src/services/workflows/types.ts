export type WorkflowType =
  | 'scene_coverage'
  | 'character_action'
  | 'dialogue_coverage'
  | 'time_jump'
  | 'scene_jump'
  | 'story_beats'
  | 'broll_coverage'
  | 'character_creation';

export interface WorkflowInput {
  type: WorkflowType;
  sourceAssetUrl?: string;
  sourcePrompt?: string;
  characterName?: string;
  locationName?: string;
  additionalContext?: string;
  numVariants?: number;
}

export interface WorkflowStep {
  id: string;
  prompt: string;
  model: string;
  width: number;
  height: number;
  seed?: number;
  label: string;
  referenceImageUrls?: string[];
}

export interface WorkflowResult {
  workflowType: WorkflowType;
  steps: WorkflowStep[];
  groupLabel: string;
}
