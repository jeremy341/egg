import { serviceProviderConfig } from "@/server/scim";
import { scimResponse } from "@/server/scim-http";

/** Discovery document. It holds no secret, so it needs no token. */
export function GET() {
  return scimResponse(serviceProviderConfig());
}
