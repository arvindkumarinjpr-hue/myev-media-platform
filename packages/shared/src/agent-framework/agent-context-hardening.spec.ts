import type { AgentContext } from "./agent-context";
import { AGENT_CONTEXT_MAX_COLLECTION_ITEMS, AGENT_CONTEXT_MAX_STRING_LENGTH, UNTRUSTED_CONTEXT_NOTICE, hardenAgentContext, withUntrustedContextNotice } from "./agent-context-hardening";

function context(overrides: Partial<AgentContext> = {}): AgentContext {
  return {
    workspaceId: "ws_1",
    knowledgePackVersionId: "kp_1",
    industryProfile: { niche: "EV" },
    publishingStrategy: {},
    trustedSources: [],
    promptTemplates: [],
    seoRules: [],
    brandGuidelines: [],
    keywords: [],
    competitors: [],
    ...overrides,
  } as AgentContext;
}

describe("agent context hardening", () => {
  it("leaves ordinary context unchanged", () => {
    const input = context({ brandGuidelines: [{ toneOfVoice: "friendly", terminology: { ev: "EV" }, ctaRules: "one CTA" }] as never });
    expect(hardenAgentContext(input)).toEqual(input);
  });

  it("truncates oversized strings anywhere in the workspace-authored context", () => {
    const huge = "x".repeat(AGENT_CONTEXT_MAX_STRING_LENGTH * 3);
    const out = hardenAgentContext(context({ industryProfile: { notes: huge }, brandGuidelines: [{ toneOfVoice: huge, terminology: {}, ctaRules: "" }] as never }));
    expect((out.industryProfile as { notes: string }).notes.length).toBeLessThan(AGENT_CONTEXT_MAX_STRING_LENGTH + 20);
    expect(JSON.stringify(out).length).toBeLessThan(AGENT_CONTEXT_MAX_STRING_LENGTH * 2 + 1_000);
  });

  it("caps collection sizes", () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ name: `set ${i}`, keywords: ["a"] }));
    const out = hardenAgentContext(context({ keywords: many as never }));
    expect(out.keywords).toHaveLength(AGENT_CONTEXT_MAX_COLLECTION_ITEMS);
  });

  it("never alters the identity fields", () => {
    const out = hardenAgentContext(context({ workspaceId: "w".repeat(9_000) }));
    expect(out.workspaceId).toHaveLength(9_000);
    expect(out.knowledgePackVersionId).toBe("kp_1");
  });

  it("appends the reference-data notice to system instructions", () => {
    expect(withUntrustedContextNotice("You are an agent.")).toBe(`You are an agent.\n\n${UNTRUSTED_CONTEXT_NOTICE}`);
    expect(withUntrustedContextNotice(undefined)).toBe(UNTRUSTED_CONTEXT_NOTICE);
  });
});
