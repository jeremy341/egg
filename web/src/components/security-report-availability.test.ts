import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/components/api";
import { checkSecurityReportAvailability } from "./security-report-availability";

vi.mock("@/components/api", () => ({ api: vi.fn() }));

const request = vi.mocked(api);

describe("security report availability", () => {
  beforeEach(() => vi.resetAllMocks());

  it("keeps a failed check distinct from a disabled inbox", async () => {
    request.mockRejectedValueOnce(new Error("Request failed"));

    await expect(checkSecurityReportAvailability()).resolves.toBe("error");
  });

  it("reports a disabled inbox when the operator disabled it", async () => {
    request.mockResolvedValueOnce({ enabled: false });
    await expect(checkSecurityReportAvailability()).resolves.toBe("disabled");
  });

  it("reports an enabled inbox when the operator enabled it", async () => {
    request.mockResolvedValueOnce({ enabled: true });
    await expect(checkSecurityReportAvailability()).resolves.toBe("enabled");
  });
});
