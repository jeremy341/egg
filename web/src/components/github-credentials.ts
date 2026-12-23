import { api } from "@/components/api";
import { errorMessage } from "@/components/github-setup-steps";

export type CredentialInfo = {
  configured: boolean;
  credentials: { scope: string; createdAt: string; expiresAt: string; expired: boolean }[];
};

export type CredentialRead =
  | { status: "ready"; credentials: CredentialInfo }
  | { status: "error"; message: string };

export async function readBuildCredentials(projectId: string): Promise<CredentialRead> {
  try {
    const credentials = await api<CredentialInfo>(`/api/projects/${projectId}/build-credentials`);
    return { status: "ready", credentials };
  } catch (error) {
    return { status: "error", message: errorMessage(error, "Could not check build credentials.") };
  }
}
