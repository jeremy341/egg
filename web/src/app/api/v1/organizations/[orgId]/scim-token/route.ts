import { v1Route } from "@/server/api-v1-http";

export const GET = v1Route("get_org_scim_token");
export const PUT = v1Route("set_org_scim_token");
export const DELETE = v1Route("revoke_org_scim_token");
