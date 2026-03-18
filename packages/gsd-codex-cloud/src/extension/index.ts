import type { ExtensionAPI, ExtensionContext } from "@gsd/pi-coding-agent";
import { maybeRotateManagedCloudPoolProviderError } from "../extension-provider-error.js";
import {
  createRotationRequest,
  getRecoveryTracePath,
  readRotationResponse,
  type RotationOutcome,
  type RotationResponse,
} from "../runtime-contract.js";

function trimString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function getRuntimeDir(): string | null {
  const runtimeDir = trimString(process.env.GSD_CLOUD_POOL_STATE_DIR);
  return runtimeDir || null;
}

function isPoolActive(): boolean {
  return trimString(process.env.GSD_CLOUD_POOL_ACTIVE) === "1" && getRuntimeDir() !== null;
}

function shouldAutoContinue(ctx: ExtensionContext): boolean {
  return trimString(process.env.GSD_CLOUD_AUTO_CONTINUE) === "1" || !ctx.hasUI;
}

async function requestRotation(type: RotationOutcome, message: string): Promise<RotationResponse> {
  const runtimeDir = getRuntimeDir();
  if (!runtimeDir) {
    return {
      id: "missing-runtime-dir",
      rotated: false,
      outcome: type,
      error: "missing GSD_CLOUD_POOL_STATE_DIR",
    };
  }

  const request = createRotationRequest(runtimeDir, type, message);
  return await readRotationResponse(runtimeDir, request.id);
}

function getProviderErrorMessage(lastMessage: unknown): string {
  if (!lastMessage || typeof lastMessage !== "object") return "";
  if (!("errorMessage" in lastMessage)) return "";
  return trimString((lastMessage as { errorMessage?: unknown }).errorMessage);
}

function isProviderErrorStop(lastMessage: unknown): boolean {
  return !!lastMessage
    && typeof lastMessage === "object"
    && "stopReason" in lastMessage
    && (lastMessage as { stopReason?: unknown }).stopReason === "error";
}

export default function gsdCloudPoolExtension(pi: ExtensionAPI): void {
  pi.on("agent_end", async (event, ctx) => {
    const lastMessage = event.messages[event.messages.length - 1];
    if (!isProviderErrorStop(lastMessage)) return;

    const errorMessage = getProviderErrorMessage(lastMessage);
    if (!errorMessage) return;

    const lastResponseRef: { current: RotationResponse | null } = { current: null };
    const outcome = await maybeRotateManagedCloudPoolProviderError(errorMessage, {
      isPoolActive,
      requestRotation: async (type, message) => {
        const response = await requestRotation(type, message);
        lastResponseRef.current = response;
        return response;
      },
    });

    if (!outcome) {
      const tracePath = lastResponseRef.current?.tracePath;
      if (tracePath && ctx.hasUI) {
        ctx.ui.notify(
          `La recuperación del pool no pudo rotar la cuenta. Revisa ${tracePath}`,
          "warning",
        );
      }
      return;
    }

    const recoveryMessage = outcome === "usage_limited"
      ? "Cuenta del pool rotada tras agotar el límite de uso."
      : "Cuenta del pool rotada tras detectar credencial inválida.";

    if (ctx.hasUI) {
      ctx.ui.notify(recoveryMessage, "warning");
    }

    if (shouldAutoContinue(ctx)) {
      pi.sendMessage(
        {
          customType: "gsd-cloud-pool-recovery",
          content: "Continue execution.",
          display: false,
          details: {
            outcome,
            tracePath: lastResponseRef.current?.tracePath ?? getRecoveryTracePath(ctx.cwd),
          },
        },
        { triggerTurn: true },
      );
    }
  });
}
