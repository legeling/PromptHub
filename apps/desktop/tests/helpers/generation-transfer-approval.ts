import {
  generationTransferTarget,
  type GenerationTransferProvider,
} from "@prompthub/shared/utils/generation-transfer-scope";

/** Model explicit consent for one configured destination in an isolated test profile. */
export function approveGenerationTransfer(
  provider: GenerationTransferProvider,
  settings: Parameters<typeof generationTransferTarget>[1],
) {
  const target = generationTransferTarget(provider, settings);
  if (!target) throw new Error(`Invalid test destination for ${provider}`);
  return { generationTransferApprovals: { [provider]: target.token } };
}
