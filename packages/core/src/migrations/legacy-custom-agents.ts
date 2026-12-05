/** Resolve historical fields before the receiving product validates its current schema. */
export function resolveLegacyCustomAgents(
  input: Record<string, unknown>,
): unknown {
  const oldCustomRoots =
    input.customAgentRootPaths ?? input.customSkillScanPaths ?? [];
  if (!Array.isArray(oldCustomRoots))
    throw new Error("Invalid legacy custom Agent roots");
  if (
    Array.isArray(input.customAgentRootPaths) &&
    input.customAgentRootPaths.length === 0 &&
    Array.isArray(input.customSkillScanPaths) &&
    input.customSkillScanPaths.length > 0
  )
    throw new Error(
      "Agent configuration conflict: empty custom roots and historical Skill paths",
    );
  if (
    Array.isArray(input.customAgents) &&
    input.customAgents.length === 0 &&
    oldCustomRoots.length > 0
  ) {
    throw new Error(
      "Agent configuration conflict: empty customAgents and historical roots",
    );
  }
  return (
    input.customAgents ??
    [...new Set(oldCustomRoots)].map((rootPath, index) => ({
      id: `migrated_agent_${index}`,
      name: `Custom Agent ${index + 1}`,
      rootPath,
    }))
  );
}
