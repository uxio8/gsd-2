export type ManagedCloudPoolSession = {
  poolActive: boolean
  rotateOnUsageLimit: (message: string) => Promise<boolean>
  rotateOnAuthInvalid: (message: string) => Promise<boolean>
}

type CloudPoolGlobal = typeof globalThis & {
  __GSD_ACTIVE_CLOUD_POOL_SESSION?: ManagedCloudPoolSession
}

export function getManagedCloudPoolSession(
  target: typeof globalThis = globalThis,
): ManagedCloudPoolSession | null {
  return (target as CloudPoolGlobal).__GSD_ACTIVE_CLOUD_POOL_SESSION ?? null
}

export async function maybeRotateManagedCloudPoolProviderError(
  errorMessage: string,
  target: typeof globalThis = globalThis,
): Promise<'usage_limited' | 'auth_invalid' | null> {
  const cloudPoolSession = getManagedCloudPoolSession(target)
  if (!cloudPoolSession?.poolActive) return null

  try {
    if (await cloudPoolSession.rotateOnUsageLimit(errorMessage)) {
      return 'usage_limited'
    }

    if (await cloudPoolSession.rotateOnAuthInvalid(errorMessage)) {
      return 'auth_invalid'
    }
  } catch (error) {
    process.stderr.write(
      `[gsd] Managed cloud pool rotation failed: ${error instanceof Error ? error.message : String(error)}\n`,
    )
  }

  return null
}
