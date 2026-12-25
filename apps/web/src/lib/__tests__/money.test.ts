import { describe, expect, it } from "vitest";
import {
  addMoney,
  compareMoney,
  convertToIdr,
  formatMinorToApiDecimal,
  formatMoney,
  isValidApiDecimal,
  isValidFxRate,
  normalizeApiDecimal,
  parseMoneyToMinor,
  parseUserFxRateInput,
  parseUserMoneyInput,
  subMoney,
  sumMoney,
  validateSplitSum,
} from "../money";

describe("BigInt decimal engine (money.ts)", () => {
  describe("canonical API parsing and validation", () => {
    it("accepts valid canonical money strings", () => {
      expect(isValidApiDecimal("0")).toBe(true);
      expect(isValidApiDecimal("0.00")).toBe(true);
      expect(isValidApiDecimal("1250000.00")).toBe(true);
      expect(isValidApiDecimal("-100000.00")).toBe(true);
      expect(isValidApiDecimal("100.5")).toBe(true);
      expect(parseMoneyToMinor("1250000.00")).toBe(125000000n);
      expect(parseMoneyToMinor("-100000.00")).toBe(-10000000n);
      expect(normalizeApiDecimal("100.5")).toBe("100.50");
      expect(normalizeApiDecimal("-0")).toBe("0.00");
      expect(normalizeApiDecimal("-0.00")).toBe("0.00");
    });

    it("rejects malformed canonical money strings", () => {
      const invalid = [
        "1e5",
        "100.000",
        "01.00",
        "00",
        "100_000.00",
        "+100.00",
        ".5",
        "5.",
        "abc",
        "",
      ];
      for (const sample of invalid) {
        expect(isValidApiDecimal(sample)).toBe(false);
        expect(() => parseMoneyToMinor(sample)).toThrow();
      }
    });

    it("formats large precision BigInt values without float drift", () => {
      expect(formatMinorToApiDecimal(99999999999999n)).toBe("999999999999.99");
      expect(addMoney("999999999999.99", "0.01")).toBe("1000000000000.00");
    });
  });

  describe("parseUserMoneyInput (Indonesian & international formats)", () => {
    it("parses Indonesian formats with currency prefixes and negatives", () => {
      expect(parseUserMoneyInput("1.250.000,50")).toEqual({
        ok: true,
        canonical: "1250000.50",
        minor: 125000050n,
      });
      expect(parseUserMoneyInput("Rp 1.250.000")).toEqual({
        ok: true,
        canonical: "1250000.00",
        minor: 125000000n,
      });
      expect(parseUserMoneyInput("-Rp 100.000,25")).toEqual({
        ok: true,
        canonical: "-100000.25",
        minor: -10000025n,
      });
      expect(parseUserMoneyInput("100.000")).toEqual({
        ok: true,
        canonical: "100000.00",
        minor: 10000000n,
      });
    });

    it("parses international formats", () => {
      expect(parseUserMoneyInput("1,250,000.50")).toEqual({
        ok: true,
        canonical: "1250000.50",
        minor: 125000050n,
      });
      expect(parseUserMoneyInput("$100.5")).toEqual({
        ok: true,
        canonical: "100.50",
        minor: 10050n,
      });
    });

    it("rejects scientific notation, underscores, and >2 decimals", () => {
      expect(parseUserMoneyInput("1e5").ok).toBe(false);
      expect(parseUserMoneyInput("100_000").ok).toBe(false);
      expect(parseUserMoneyInput("100.1234").ok).toBe(false);
      expect(parseUserMoneyInput("").ok).toBe(false);
    });

    it("rejects 3-decimal leading-zero inputs instead of misparsing as thousands", () => {
      expect(parseUserMoneyInput("0.125").ok).toBe(false);
      expect(parseUserMoneyInput("0,125").ok).toBe(false);
      expect(parseUserMoneyInput("000.123").ok).toBe(false);
      expect(parseUserMoneyInput("00.500").ok).toBe(false);

      expect(parseUserMoneyInput("1.000")).toEqual({
        ok: true,
        canonical: "1000.00",
        minor: 100000n,
      });
      expect(parseUserMoneyInput("1,000")).toEqual({
        ok: true,
        canonical: "1000.00",
        minor: 100000n,
      });
      expect(parseUserMoneyInput("100.000")).toEqual({
        ok: true,
        canonical: "100000.00",
        minor: 10000000n,
      });
      expect(parseUserMoneyInput("1.250.000")).toEqual({
        ok: true,
        canonical: "1250000.00",
        minor: 125000000n,
      });
    });
  });

  describe("FX rate validation and conversion", () => {
    it("validates 6-dp positive FX rates", () => {
      expect(isValidFxRate("16000.000000")).toBe(true);
      expect(isValidFxRate("1.000000")).toBe(true);
      expect(isValidFxRate("0.000000")).toBe(false);
      expect(isValidFxRate("-1.000000")).toBe(false);
      expect(isValidFxRate("1.1234567")).toBe(false);
      expect(parseUserFxRateInput("16250,5")).toEqual({
        ok: true,
        canonical: "16250.500000",
        micro: 16250500000n,
      });
    });

    it("converts to IDR using exact MidpointAwayFromZero rounding", () => {
      expect(convertToIdr("10.00", "16000.000000")).toBe("160000.00");
      // 1.00 * 0.005000 = 0.005 -> rounds away from zero to 0.01
      expect(convertToIdr("1.00", "0.005000")).toBe("0.01");
      expect(convertToIdr("-1.00", "0.005000")).toBe("-0.01");
      // 1.00 * 0.004999 = 0.004999 -> rounds toward zero to 0.00
      expect(convertToIdr("1.00", "0.004999")).toBe("0.00");
    });
  });

  describe("arithmetic & split validation", () => {
    it("avoids classic binary float traps", () => {
      expect(addMoney("0.10", "0.20")).toBe("0.30");
      expect(subMoney("0.30", "0.10")).toBe("0.20");
      expect(sumMoney(["33333.34", "33333.33", "33333.33"])).toBe("100000.00");
      expect(compareMoney("100.00", "99.99")).toBe(1);
      expect(compareMoney("100.00", "100.00")).toBe(0);
      expect(compareMoney("-100.00", "0.00")).toBe(-1);
    });

    it("validates split sums with exact cent accuracy", () => {
      const balanced = validateSplitSum("100000.00", [
        "33333.34",
        "33333.33",
        "33333.33",
      ]);
      expect(balanced.valid).toBe(true);
      expect(balanced.diffCanonical).toBe("0.00");

      const short = validateSplitSum("100000.00", ["50000.00", "49999.99"]);
      expect(short.valid).toBe(false);
      expect(short.diffCanonical).toBe("0.01");

      const over = validateSplitSum("100000.00", ["50000.00", "50000.01"]);
      expect(over.valid).toBe(false);
      expect(over.diffCanonical).toBe("-0.01");

      expect(validateSplitSum("100.00", []).valid).toBe(false);
      expect(validateSplitSum("100.00", ["100.00", "0.00"]).valid).toBe(false);

      const usdShort = validateSplitSum("100.00", ["60.00", "39.50"], "USD");
      expect(usdShort.valid).toBe(false);
      expect(usdShort.error).toContain("$0.50");

      const usdOver = validateSplitSum("100.00", ["60.00", "40.25"], "USD");
      expect(usdOver.valid).toBe(false);
      expect(usdOver.error).toContain("$0.25");
    });
  });

  describe("formatMoney", () => {
    it("formats IDR, USD, SGD, and JPY without losing precision", () => {
      expect(formatMoney("1250000.00", "IDR")).toBe("Rp 1.250.000,00");
      expect(formatMoney("-100000.00", "IDR")).toBe("-Rp 100.000,00");
      expect(formatMoney("1250000.00", "USD")).toBe("$1,250,000.00");
      expect(formatMoney("1250000.00", "SGD")).toBe("S$1,250,000.00");
      expect(formatMoney("1250000.00", "JPY")).toBe("¥1,250,000.00");
      expect(formatMoney("999999999999.99", "IDR")).toBe(
        "Rp 999.999.999.999,99",
      );
    });
  });
});
