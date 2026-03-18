export type ApiKeyCredential = {
  type: "api_key";
  key: string;
};

export type OAuthCredential = {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  accountId: string;
};

export type AuthCredential = ApiKeyCredential | OAuthCredential;
export type AuthRecord = Record<string, AuthCredential>;

const pooledProviderId = "openai-codex";

export function buildRuntimeAuthData(
  baseAuth: AuthRecord,
  leasedCredential: OAuthCredential,
): AuthRecord {
  return {
    ...baseAuth,
    [pooledProviderId]: leasedCredential,
  };
}

export function mergePersistentAuthData(
  baseAuth: AuthRecord,
  runtimeAuth: AuthRecord,
): AuthRecord {
  const next: AuthRecord = {};

  for (const [provider, credential] of Object.entries(baseAuth)) {
    next[provider] = credential;
  }

  for (const [provider, credential] of Object.entries(runtimeAuth)) {
    if (provider === pooledProviderId) continue;
    next[provider] = credential;
  }

  return next;
}
