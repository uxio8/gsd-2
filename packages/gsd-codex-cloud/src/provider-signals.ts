type UsageLimitSignal = {
  message: string;
  retryAt: Date | null;
};

type AuthInvalidSignal = {
  message: string;
};

function trimString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseRetryDelay(message: string, unit: "second" | "minute" | "hour" | "day"): number | null {
  const aliases: Record<typeof unit, string> = {
    second: "seconds?|secs?|s",
    minute: "minutes?|mins?|m",
    hour: "hours?|hrs?|h",
    day: "days?|d",
  };
  const match = message.match(new RegExp(`try again in\\s*~?(\\d+)\\s*(?:${aliases[unit]})\\b`, "i"));
  if (!match) return null;
  const amount = Number(match[1]);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

function parseRetryClock(message: string, now: Date): Date | null {
  const match = message.match(/try again at\s+(\d{1,2}):(\d{2})(?:\s*([ap]m))?/i);
  if (!match) return null;

  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const suffix = match[3]?.toLowerCase();
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59) return null;

  if (suffix === "pm" && hour < 12) hour += 12;
  if (suffix === "am" && hour === 12) hour = 0;
  if (!suffix && hour > 23) return null;

  const retryAt = new Date(now);
  retryAt.setSeconds(0, 0);
  retryAt.setHours(hour, minute, 0, 0);
  if (retryAt.getTime() <= now.getTime()) {
    retryAt.setDate(retryAt.getDate() + 1);
  }
  return retryAt;
}

export function parseUsageLimitSignal(message: string, now = new Date()): UsageLimitSignal | null {
  const trimmed = trimString(message);
  if (!trimmed) return null;

  const normalized = trimmed.toLowerCase();
  const looksLikeUsageLimit = normalized.includes("chatgpt usage limit")
    || normalized.includes("hit your usage limit")
    || normalized.includes("you've hit your usage limit");

  if (!looksLikeUsageLimit) return null;

  const minutes = parseRetryDelay(trimmed, "minute");
  const hours = minutes == null ? parseRetryDelay(trimmed, "hour") : null;
  const days = minutes == null && hours == null ? parseRetryDelay(trimmed, "day") : null;
  const seconds = minutes == null && hours == null && days == null ? parseRetryDelay(trimmed, "second") : null;

  let retryAt: Date | null = null;
  if (minutes != null) retryAt = new Date(now.getTime() + minutes * 60_000);
  else if (hours != null) retryAt = new Date(now.getTime() + hours * 60 * 60_000);
  else if (days != null) retryAt = new Date(now.getTime() + days * 24 * 60 * 60_000);
  else if (seconds != null) retryAt = new Date(now.getTime() + seconds * 1_000);
  else retryAt = parseRetryClock(trimmed, now);

  return { message: trimmed, retryAt };
}

export function parseAuthInvalidSignal(message: string): AuthInvalidSignal | null {
  const trimmed = trimString(message);
  if (!trimmed) return null;

  const normalized = trimmed.toLowerCase();
  const looksLikeAuthInvalid = normalized.includes("deactivated_workspace")
    || normalized.includes("refresh_token_reused")
    || normalized.includes("invalid_grant")
    || normalized.includes("invalid refresh token");

  if (!looksLikeAuthInvalid) return null;
  return { message: trimmed };
}
