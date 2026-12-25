import { v1Route } from "@/server/api-v1-http";

export const GET = v1Route("get_database");
export const PATCH = v1Route("update_database");
export const DELETE = v1Route("delete_database");
