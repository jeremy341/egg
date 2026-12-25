import { v1Route } from "@/server/api-v1-http";

// A file of its own: the [projectId] route would otherwise take this path.
export const POST = v1Route("create_project_from_template");
