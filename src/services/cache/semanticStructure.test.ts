import { describe, expect, it } from "bun:test";
import {
  extractStructure,
  isInformational,
  structuresMatch,
} from "./semanticStructure.js";

describe("extractStructure", () => {
  it("detects Indonesian question type", () => {
    const s = extractStructure("Apa itu Node.js?");
    expect(s.language).toBe("id");
    expect(s.questionType).toBe("what");
  });

  it("detects English question type", () => {
    const s = extractStructure("What is Node.js?");
    expect(s.language).toBe("en");
    expect(s.questionType).toBe("what");
  });

  it("strips 'jelaskan' and reclassifies as what", () => {
    const s = extractStructure("Tolong jelaskan apa itu Node.js?");
    expect(s.language).toBe("id");
    expect(s.questionType).toBe("what");
  });

  it("extracts negation tokens", () => {
    const s = extractStructure("What is not Node.js?");
    expect(s.negationSet).toEqual(["not"]);
  });

  it("extracts Indonesian negation tokens", () => {
    const s = extractStructure("Apa itu bukan Node.js?");
    expect(s.negationSet).toEqual(["bukan"]);
  });

  it("extracts numbers", () => {
    const s = extractStructure("How many apples in 5 boxes?");
    expect(s.numberSet).toEqual(["5"]);
  });

  it("extracts dates", () => {
    const s = extractStructure("What happened in 2020?");
    expect(s.dateSet).toEqual(["2020"]);
  });

  it("extracts ranges via numbers", () => {
    const s = extractStructure("What happened between 2019 and 2020?");
    expect(s.numberSet).toEqual(["2019", "2020"]);
    expect(s.dateSet).toEqual(["2019", "2020"]);
  });

  it("marks time-sensitive prompts", () => {
    expect(
      extractStructure("What is the latest Python version?").timeSensitive,
    ).toBe(true);
    expect(extractStructure("Apa itu Node.js?").timeSensitive).toBe(false);
  });
});

describe("structuresMatch", () => {
  it("matches identical structures", () => {
    const a = extractStructure("Apa itu Node.js?");
    const b = extractStructure("Apa itu Node.js?");
    expect(structuresMatch(a, b)).toBe(true);
  });

  it("fails on negation mismatch", () => {
    const a = extractStructure("What is Node.js?");
    const b = extractStructure("What is not Node.js?");
    expect(structuresMatch(a, b)).toBe(false);
  });

  it("fails on number mismatch", () => {
    const a = extractStructure("How many apples in 5 boxes?");
    const b = extractStructure("How many apples in 6 boxes?");
    expect(structuresMatch(a, b)).toBe(false);
  });

  it("fails on period mismatch", () => {
    const a = extractStructure("What happened in 2020?");
    const b = extractStructure("What happened in 2021?");
    expect(structuresMatch(a, b)).toBe(false);
  });

  it("fails on question type mismatch", () => {
    const a = extractStructure("What is Node.js?");
    const b = extractStructure("Why is Node.js popular?");
    expect(structuresMatch(a, b)).toBe(false);
  });
});

describe("isInformational", () => {
  it("accepts English question", () => {
    expect(isInformational("What is Node.js?")).toBe(true);
  });

  it("accepts Indonesian question", () => {
    expect(isInformational("Apa itu Node.js?")).toBe(true);
  });

  it("rejects imperative action", () => {
    expect(isInformational("Create a new file for me please")).toBe(false);
    expect(isInformational("Buatkan skrip Python untuk saya")).toBe(false);
  });

  it("accepts explain form", () => {
    expect(isInformational("Jelaskan apa itu REST API")).toBe(true);
  });
});
