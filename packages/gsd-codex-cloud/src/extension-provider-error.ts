import { parseAuthInvalidSignal, parseUsageLimitSignal } from "./provider-signals.js";
import type { RotationOutcome, RotationResponse } from "./runtime-contract.js";

export interface ManagedCloudPoolProviderErrorOptions {
  isPoolActive: () => boolean;
  requestRotation: (type: RotationOutcome, message: string) => Promise<RotationResponse>;
}

export async function maybeRotateManagedCloudPoolProviderError(
  errorMessage: string,
  options: ManagedCloudPoolProviderErrorOptions,
): Promise<RotationOutcome | null> {
  if (!options.isPoolActive()) return null;

  try {
    const usageResponse = await options.requestRotation("usage_limited", errorMessage);
    if (usageResponse.rotated && parseUsageLimitSignal(errorMessage)) {
      return "usage_limited";
    }

    const authResponse = await options.requestRotation("auth_invalid", errorMessage);
    if (authResponse.rotated && parseAuthInvalidSignal(errorMessage)) {
      return "auth_invalid";
    }
  } catch (error) {
    process.stderr.write(
      `[gsd-cloud] Managed pool rotation failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }

  return null;
}
