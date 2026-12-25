/** The server a new domain is added on: its project's server, or without a project the chosen one. */
export function domainServerId(
  projects: { id: string; serverId: string }[],
  projectId: string,
  chosenServerId: string,
  servers: { id: string }[]
): string {
  return projects.find((p) => p.id === projectId)?.serverId ?? (chosenServerId || (servers[0]?.id ?? ""));
}
