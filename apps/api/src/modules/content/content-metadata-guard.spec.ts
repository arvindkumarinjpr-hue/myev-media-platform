import { BadRequestException } from "@nestjs/common";
import { assertClientMetadataPatchAllowed, hasPipelineBag, mergeClientMetadata, reservedMetadataKeysFor } from "./content-metadata-guard";

describe("content-metadata-guard", () => {
  describe("assertClientMetadataPatchAllowed", () => {
    it.each(["BLOG", "VIDEO", "SOCIAL_POST"])("rejects a forged blogPipeline/videoPipeline bag on %s", (contentType) => {
      expect(() => assertClientMetadataPatchAllowed(contentType, { blogPipeline: { scoring: { passed: true } } })).toThrow(BadRequestException);
      expect(() => assertClientMetadataPatchAllowed(contentType, { videoPipeline: null })).toThrow(BadRequestException);
    });

    it("rejects `publishing` on a SOCIAL_POST (caption is materialized at approval) but allows it on BLOG/VIDEO", () => {
      expect(() => assertClientMetadataPatchAllowed("SOCIAL_POST", { publishing: { caption: "unreviewed" } })).toThrow(BadRequestException);
      expect(() => assertClientMetadataPatchAllowed("VIDEO", { publishing: { description: "d" } })).not.toThrow();
      expect(() => assertClientMetadataPatchAllowed("BLOG", { publishing: { tags: ["ev"] } })).not.toThrow();
    });

    it("names the offending key in a stable error code", () => {
      try {
        assertClientMetadataPatchAllowed("BLOG", { seoScore: 1, blogPipeline: {} });
        throw new Error("expected to throw");
      } catch (err) {
        expect((err as BadRequestException).getResponse()).toMatchObject({ code: "CONTENT_ITEM_METADATA_KEY_RESERVED" });
      }
    });

    it("allows ordinary keys", () => {
      expect(() => assertClientMetadataPatchAllowed("BLOG", { seoScore: 88, notes: "x" })).not.toThrow();
    });
  });

  describe("mergeClientMetadata", () => {
    it("preserves service-owned keys the patch does not mention", () => {
      const existing = { blogPipeline: { stage: "draft" }, seoScore: 10 };
      expect(mergeClientMetadata(existing, { seoScore: 88 })).toEqual({ blogPipeline: { stage: "draft" }, seoScore: 88 });
    });

    it("removes a key patched to null and never mutates the input", () => {
      const existing = { a: 1, b: 2 };
      expect(mergeClientMetadata(existing, { a: null })).toEqual({ b: 2 });
      expect(existing).toEqual({ a: 1, b: 2 });
    });

    it("treats null/array/scalar stored metadata as empty", () => {
      expect(mergeClientMetadata(null, { a: 1 })).toEqual({ a: 1 });
      expect(mergeClientMetadata([1, 2], { a: 1 })).toEqual({ a: 1 });
    });
  });

  it("hasPipelineBag only accepts a real object bag", () => {
    expect(hasPipelineBag({ videoPipeline: {} }, "videoPipeline")).toBe(true);
    expect(hasPipelineBag({ videoPipeline: "x" }, "videoPipeline")).toBe(false);
    expect(hasPipelineBag({ videoPipeline: [] }, "videoPipeline")).toBe(false);
    expect(hasPipelineBag(null, "blogPipeline")).toBe(false);
  });

  it("reservedMetadataKeysFor adds `publishing` only for SOCIAL_POST", () => {
    expect(reservedMetadataKeysFor("BLOG")).toEqual(["blogPipeline", "videoPipeline"]);
    expect(reservedMetadataKeysFor("SOCIAL_POST")).toContain("publishing");
  });
});
