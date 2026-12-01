// Shared in-memory store for workspace-enabled models
// Used by both settings routes and generation routes

// Enabled models per workspace: Map<workspaceId, Set<modelId>>
export const enabledModelsStore = new Map<string, Set<string>>();
