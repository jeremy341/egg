import { v1Route } from "@/server/api-v1-http";

export const GET = v1Route("get_ingress");
export const PATCH = v1Route("update_ingress");
export const DELETE = v1Route("remove_domain");
