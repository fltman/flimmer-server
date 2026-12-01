import type { WorkflowInput, WorkflowResult, WorkflowStep } from './types.js';

const CAMERA_ANGLES = [
  { label: 'Wide Establishing', suffix: ', wide establishing shot, full scene visible, cinematic composition' },
  { label: 'Medium Shot', suffix: ', medium shot, waist up, balanced framing' },
  { label: 'Close Up', suffix: ', close-up shot, face detail, shallow depth of field' },
  { label: 'Over Shoulder', suffix: ', over the shoulder shot, depth, foreground bokeh' },
  { label: 'Low Angle', suffix: ', low angle shot, dramatic perspective, looking up' },
  { label: 'High Angle', suffix: ', high angle shot, bird\'s eye perspective, looking down' },
  { label: 'Dutch Angle', suffix: ', dutch angle, tilted frame, tension, dynamic composition' },
  { label: 'POV', suffix: ', point of view shot, first person perspective, immersive' },
];

const CHARACTER_ACTIONS = [
  { label: 'Standing', suffix: ', standing pose, full body, neutral expression' },
  { label: 'Walking', suffix: ', walking, mid-stride, natural movement' },
  { label: 'Sitting', suffix: ', sitting down, relaxed pose' },
  { label: 'Running', suffix: ', running, dynamic motion blur, action' },
  { label: 'Talking', suffix: ', talking, expressive gesture, mid-conversation' },
  { label: 'Emotional Close-up', suffix: ', extreme close-up, emotional expression, tears or laughter' },
];

const TIME_PERIODS = [
  { label: 'Dawn', suffix: ', golden hour dawn, soft warm light, early morning atmosphere' },
  { label: 'Midday', suffix: ', bright midday sun, harsh shadows, noon lighting' },
  { label: 'Sunset', suffix: ', sunset golden hour, warm orange light, long shadows' },
  { label: 'Night', suffix: ', nighttime, moonlight, blue tones, ambient city lights' },
  { label: 'Stormy', suffix: ', stormy weather, dark clouds, dramatic lightning, moody' },
  { label: 'Foggy', suffix: ', dense fog, mysterious atmosphere, limited visibility, ethereal' },
];

const BROLL_TYPES = [
  { label: 'Detail Insert', suffix: ', extreme close-up insert shot, texture detail, macro' },
  { label: 'Atmospheric', suffix: ', atmospheric b-roll, environment details, mood setting' },
  { label: 'Transition', suffix: ', transition shot, abstract movement, blurred motion' },
  { label: 'Establishing Wide', suffix: ', wide establishing b-roll, location context, sweeping view' },
  { label: 'Hands Detail', suffix: ', hands close-up, action detail, tactile' },
  { label: 'Reflection', suffix: ', reflection shot, mirror or water, artistic composition' },
];

const STORY_BEAT_TYPES = [
  { label: 'Introduction', suffix: ', character introduction, first appearance, establishing moment' },
  { label: 'Rising Action', suffix: ', tension building, stakes rising, conflict emerging' },
  { label: 'Confrontation', suffix: ', confrontation scene, face to face, dramatic tension' },
  { label: 'Climax', suffix: ', climactic moment, peak drama, decisive action' },
  { label: 'Resolution', suffix: ', resolution, calm after storm, emotional conclusion' },
  { label: 'Epilogue', suffix: ', epilogue moment, reflective, looking forward, hope' },
];

export function buildWorkflow(input: WorkflowInput): WorkflowResult {
  const basePrompt = input.sourcePrompt || 'A cinematic scene';
  const model = 'fal-ai/flux/dev'; // Default model
  const numVariants = input.numVariants || 6;
  const refUrls = input.sourceAssetUrl ? [input.sourceAssetUrl] : undefined;

  switch (input.type) {
    case 'scene_coverage': {
      const angles = CAMERA_ANGLES.slice(0, numVariants);
      return {
        workflowType: 'scene_coverage',
        groupLabel: 'Scene Coverage',
        steps: angles.map((angle, i) => ({
          id: `sc-${i}`,
          prompt: basePrompt + angle.suffix,
          model,
          width: 1344,
          height: 768,
          label: angle.label,
          referenceImageUrls: refUrls,
        })),
      };
    }

    case 'character_action': {
      const name = input.characterName || 'the character';
      const actions = CHARACTER_ACTIONS.slice(0, numVariants);
      return {
        workflowType: 'character_action',
        groupLabel: `${name} - Actions`,
        steps: actions.map((action, i) => ({
          id: `ca-${i}`,
          prompt: `${name} ${action.suffix}, ${basePrompt}`,
          model,
          width: 1024,
          height: 1024,
          label: action.label,
          referenceImageUrls: refUrls,
        })),
      };
    }

    case 'dialogue_coverage': {
      const dialogueAngles = [
        { label: 'Speaker A - Medium', suffix: ', medium shot of speaker, frontal, talking' },
        { label: 'Speaker B - Medium', suffix: ', medium shot of listener, reaction, attentive' },
        { label: 'Two-Shot', suffix: ', two-shot, both characters, conversation framing' },
        { label: 'Over Shoulder A→B', suffix: ', over shoulder shot, speaker\'s perspective' },
        { label: 'Over Shoulder B→A', suffix: ', reverse over shoulder, listener responding' },
        { label: 'Insert Reaction', suffix: ', close-up reaction shot, emotional response' },
      ];
      return {
        workflowType: 'dialogue_coverage',
        groupLabel: 'Dialogue Coverage',
        steps: dialogueAngles.slice(0, numVariants).map((angle, i) => ({
          id: `dc-${i}`,
          prompt: basePrompt + angle.suffix,
          model,
          width: 1344,
          height: 768,
          label: angle.label,
          referenceImageUrls: refUrls,
        })),
      };
    }

    case 'time_jump': {
      const times = TIME_PERIODS.slice(0, numVariants);
      return {
        workflowType: 'time_jump',
        groupLabel: 'Time Jump',
        steps: times.map((time, i) => ({
          id: `tj-${i}`,
          prompt: basePrompt + time.suffix,
          model,
          width: 1344,
          height: 768,
          label: time.label,
          referenceImageUrls: refUrls,
        })),
      };
    }

    case 'scene_jump': {
      const locations = [
        { label: 'Interior', suffix: ', interior setting, indoor environment, warm lighting' },
        { label: 'Exterior', suffix: ', exterior setting, outdoor environment, natural light' },
        { label: 'Urban', suffix: ', urban cityscape, modern architecture, busy streets' },
        { label: 'Nature', suffix: ', natural landscape, open sky, organic environment' },
        { label: 'Industrial', suffix: ', industrial setting, factories, gritty atmosphere' },
        { label: 'Intimate Space', suffix: ', small intimate room, personal space, cozy' },
      ];
      return {
        workflowType: 'scene_jump',
        groupLabel: 'Scene Jump',
        steps: locations.slice(0, numVariants).map((loc, i) => ({
          id: `sj-${i}`,
          prompt: basePrompt + loc.suffix,
          model,
          width: 1344,
          height: 768,
          label: loc.label,
          referenceImageUrls: refUrls,
        })),
      };
    }

    case 'story_beats': {
      const beats = STORY_BEAT_TYPES.slice(0, numVariants);
      return {
        workflowType: 'story_beats',
        groupLabel: 'Story Beats',
        steps: beats.map((beat, i) => ({
          id: `sb-${i}`,
          prompt: basePrompt + beat.suffix,
          model,
          width: 1344,
          height: 768,
          label: beat.label,
          referenceImageUrls: refUrls,
        })),
      };
    }

    case 'broll_coverage': {
      const broll = BROLL_TYPES.slice(0, numVariants);
      return {
        workflowType: 'broll_coverage',
        groupLabel: 'B-Roll Coverage',
        steps: broll.map((b, i) => ({
          id: `br-${i}`,
          prompt: basePrompt + b.suffix,
          model,
          width: 1344,
          height: 768,
          label: b.label,
          referenceImageUrls: refUrls,
        })),
      };
    }

    case 'character_creation': {
      const name = input.characterName || 'a character';
      const variants = [
        { label: 'Front View', suffix: `, front view portrait of ${name}, neutral expression, character design` },
        { label: '3/4 View', suffix: `, three-quarter view of ${name}, slight turn, character reference` },
        { label: 'Profile', suffix: `, side profile of ${name}, clean silhouette, character reference` },
        { label: 'Full Body', suffix: `, full body view of ${name}, standing, character turnaround` },
        { label: 'Expression Sheet', suffix: `, expression sheet of ${name}, multiple emotions, character design` },
        { label: 'Action Pose', suffix: `, ${name} in dynamic action pose, character showcase` },
      ];
      return {
        workflowType: 'character_creation',
        groupLabel: `${name} - Character Sheet`,
        steps: variants.slice(0, numVariants).map((v, i) => ({
          id: `cc-${i}`,
          prompt: v.suffix,
          model,
          width: 1024,
          height: 1024,
          label: v.label,
          referenceImageUrls: refUrls,
        })),
      };
    }

    default:
      throw new Error(`Unknown workflow type: ${input.type}`);
  }
}
