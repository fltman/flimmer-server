/**
 * What the Copilot is told it can do: the action types it may answer with (`routes/copilot.ts`
 * puts them in its system prompt). Only what the Flimmer app carries out (`CopilotAction` in
 * SparkKit): `navigate` and `auto_layout` (web client paths and layouts, which the app never
 * showed) and the Kanban view are no longer offered (2026-11-17). Every action that changes the
 * project takes `asked` (services/text/asked.ts).
 */

export interface CopilotActionKind {
  type: string;
  /** The line of the system prompt that describes the action. */
  line: string;
}

export const COPILOT_ACTIONS: CopilotActionKind[] = [
  { type: 'generate_image', line: '- { "type": "generate_image", "prompt": "..." }: fills the prompt bar; the user generates' },
  { type: 'generate_video', line: '- { "type": "generate_video", "prompt": "..." }: fills the prompt bar; the user generates' },
  { type: 'create_scene', line: '- { "type": "create_scene", "name": "...", "description": "...", "asked": "..." }' },
  { type: 'create_shot', line: '- { "type": "create_shot", "sceneId": "...", "description": "...", "shotType": "...", "asked": "..." }' },
  { type: 'add_sticky_note', line: '- { "type": "add_sticky_note", "text": "...", "color": "yellow|blue|green|pink|purple", "asked": "..." }' },
  { type: 'switch_view', line: '- { "type": "switch_view", "view": "canvas|storyboard|shotlist" }' },
  { type: 'open_panel', line: '- { "type": "open_panel", "panel": "script_writer|voiceover|palette|suggestions|search|export" }' },
  { type: 'extract_palette', line: '- { "type": "extract_palette", "imageUrl": "..." }' },
  { type: 'suggest_prompt', line: '- { "type": "suggest_prompt", "prompt": "..." }' },
  { type: 'analyze_storyboard', line: '- { "type": "analyze_storyboard" }: opens the AI shot suggestions' },
];

/** The lines of the system prompt's "Available action types". */
export function copilotActionLines(actions: CopilotActionKind[] = COPILOT_ACTIONS): string[] {
  return actions.map((a) => a.line);
}
