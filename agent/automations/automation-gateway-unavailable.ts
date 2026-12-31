import { isGatewayTransportError } from 'openclaw/plugin-sdk/gateway-runtime';

/** recognize pre-request unavailability, never policy closures or uncertain dispatched requests. */
export default function automationGatewayUnavailable(error: unknown): boolean {
  if (!isGatewayTransportError(error)) return false;
  if (error.kind === 'timeout') return error.requestDispatched === false;
  // Older SDKs omit dispatch metadata for unreachable sockets.
  if (error.code === undefined)
    return error.requestDispatched === undefined || error.requestDispatched === false;
  return error.requestDispatched === false && [1006, 1012].includes(error.code);
}
