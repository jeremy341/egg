import { v1Route } from "@/server/api-v1-http";

export const GET = v1Route("get_build_credentials");
export const POST = v1Route("create_build_credentials");
export const DELETE = v1Route("revoke_build_credentials");

