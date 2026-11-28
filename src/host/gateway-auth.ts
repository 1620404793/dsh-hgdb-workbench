import type { IncomingMessage } from "node:http";

export interface GatewayPeer {
  principal: { kind: string };
  signal?: AbortSignal;
}

type AuthStatus = 401 | 403 | 503;

interface AdmissionService {
  admit(request: IncomingMessage):
    | { peer: GatewayPeer }
    | { rejection: 401 | 403 };
}

export function ownerRequestRejection(
  request: IncomingMessage,
  peer: GatewayPeer | undefined,
  connection: unknown,
): AuthStatus | undefined {
  let admitted = peer;
  if (!admitted) {
    const service = connection as Partial<AdmissionService> | undefined;
    if (typeof service?.admit !== "function") return 503;
    try {
      const admission = service.admit(request);
      if ("rejection" in admission) return admission.rejection;
      admitted = admission.peer;
    } catch {
      return 503;
    }
  }
  if (!admitted || admitted.signal?.aborted) return 401;
  return admitted.principal.kind === "owner" ? undefined : 403;
}
