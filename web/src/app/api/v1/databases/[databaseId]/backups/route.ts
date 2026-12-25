import { v1Route } from "@/server/api-v1-http";

export const GET = v1Route("list_database_backups");
export const POST = v1Route("backup_database");
