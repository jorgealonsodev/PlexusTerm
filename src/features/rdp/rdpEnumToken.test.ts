/**
 * The enum-token rule of RDP settings (R3a; T2 review R3-001, R3-002): every value this version
 * writes is spelled as an enum token, so an older version keeps a session that uses it hidden
 * instead of refusing the whole file; and the token's limits, checked through `checkRdpFields`.
 */
import { describe, expect, it } from "vitest";
import { checkRdpFields, ENUM_TOKEN, RDP_ENUMS } from "./rdpTarget";

const withPerformance = (performance: string) => checkRdpFields({ host: "win", performance });

describe("RDP enum values (R3a)", () => {
  it("spells every value this version writes as an enum token, so older versions keep its sessions", () => {
    const values = [...RDP_ENUMS.flatMap(([, known]) => known), "fit"];
    expect(values.length).toBeGreaterThan(0);
    for (const value of values) expect(ENUM_TOKEN.test(value), value).toBe(true);
  });

  it("lists every enumerated setting of an RDP session", () => {
    expect(RDP_ENUMS.map(([field]) => field)).toEqual(["mode", "performance"]);
  });
});

describe("ENUM_TOKEN limits, through checkRdpFields (R3a)", () => {
  it("takes 32 characters as a newer value and refuses 33", () => {
    expect(withPerformance(`a${"b".repeat(31)}`)).toBe("newer");
    expect(withPerformance(`a${"b".repeat(32)}`)).toBe("invalid");
  });

  it("takes a lowercase letter followed by letters, digits and hyphens", () => {
    expect(withPerformance("w")).toBe("newer");
    expect(withPerformance("wan-2G")).toBe("newer");
  });

  it("refuses a leading digit, a leading hyphen, an uppercase start and an underscore", () => {
    for (const value of ["2wan", "-wan", "Wan", "wan_2", "", "wan ", "wän"]) {
      expect(withPerformance(value), JSON.stringify(value)).toBe("invalid");
    }
  });
});
