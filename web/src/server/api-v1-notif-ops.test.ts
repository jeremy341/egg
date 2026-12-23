import { describe, expect, it } from "vitest";
import { NOTIFICATION_ENDPOINTS } from "@/server/api-v1-notifications";
import { NOTIF_OPS_ENDPOINTS } from "@/server/api-v1-notif-ops";

describe("notification operation endpoints", () => {
  it("registers every notification channel, rule, delivery and replay operation in the shared list", () => {
    for (const entry of NOTIF_OPS_ENDPOINTS) {
      expect(NOTIFICATION_ENDPOINTS).toContain(entry);
    }
  });
});
