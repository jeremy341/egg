import { v1Route } from "@/server/api-v1-http";

export const GET = v1Route("list_database_offsite_copies");
export const POST = v1Route("copy_database_offsite");
