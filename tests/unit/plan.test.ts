import { afterEach, describe, expect, test } from "bun:test";
import { env } from "../../src/config/env.js";
import { resolveGenerationPlan } from "../../src/services/generation/plan.js";

const initialMedia = env.MEDIA_ENABLED;
afterEach(() => { env.MEDIA_ENABLED = initialMedia; });

describe("resolveGenerationPlan", () => {
  test("auto defaults and reference images", () => {
    const plan = resolveGenerationPlan(undefined, ["img-a"]);
    expect(plan.mode).toBe("auto");
    expect(plan.videoEngine).toBe("auto");
    expect(plan.videoAspect).toBe("16:9");
    expect(plan.referenceImageIds).toEqual(["img-a"]);
  });

  test("image requests use the supported Flux model", () => {
    const plan = resolveGenerationPlan({ mode: "image", imageModel: "flux3-klein" }, []);
    expect(plan.imageModel).toBe("flux2-klein");
    expect(plan.mode).toBe("image");
  });

  test("preserves requested aspect", () => {
    const plan = resolveGenerationPlan({ mode: "auto", video: { engine: "python", aspect: "9:16" } }, []);
    expect(plan.videoAspect).toBe("9:16");
    expect(plan.videoEngine).toBe("auto");
  });

  test("video mode is disabled", () => {
    expect(() => resolveGenerationPlan({ mode: "video" }, [])).toThrow(
      /video sedang dijeda/i,
    );
  });

  test("enabled media exposes image generation only", () => {
    env.MEDIA_ENABLED = true;
    expect([...resolveGenerationPlan(undefined, []).allowedMediaTools]).toEqual(["generate_image"]);
  });

  test("disabled media exposes no media tools", () => {
    env.MEDIA_ENABLED = false;
    expect(resolveGenerationPlan(undefined, []).allowedMediaTools.size).toBe(0);
  });
});
