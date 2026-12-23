import { api } from "@/components/api";

export type SecurityReportAvailability = "enabled" | "disabled" | "error";

export async function checkSecurityReportAvailability(): Promise<SecurityReportAvailability> {
  try {
    const { enabled } = await api<{ enabled: boolean }>("/api/security-reports");
    return enabled ? "enabled" : "disabled";
  } catch {
    return "error";
  }
}
