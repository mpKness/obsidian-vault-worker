import { describe, expect, it } from "vitest";
import { compact, parseAuditLevel, summarizeArgs, summarizeResult, type AuditEntry } from "../src/audit";

describe("audit helpers", () => {
  it("parses the level", () => {
    expect(parseAuditLevel(undefined)).toBe("all");
    expect(parseAuditLevel("Writes")).toBe("writes");
    expect(parseAuditLevel("off")).toBe("off");
    expect(parseAuditLevel("nonsense")).toBe("all");
  });

  it("replaces note bodies with their size and clips long values", () => {
    const out = summarizeArgs({ path: "a.md", content: "héllo", target: "x".repeat(500), items: Array(70).fill("i"), value: { a: 1 }, overwrite: true, if_match: undefined });
    expect(out).toMatchObject({ path: "a.md", content_bytes: 6, overwrite: true, value: '{"a":1}' });
    expect(out!.content).toBeUndefined();
    expect("if_match" in out!).toBe(false);
    expect((out!.target as string).length).toBeLessThan(350);
    expect(out!.items as string[]).toHaveLength(61);
  });

  it("keeps only the useful parts of a write result", () => {
    const r = summarizeResult(JSON.stringify({ path: "a.md", etag: "e", changed: true, diff: "big diff", links: { updated: [{ path: "b.md", links: 2 }] } }));
    expect(r).toEqual({ path: "a.md", etag: "e", changed: true, links_updated: ["b.md"] });
    expect(summarizeResult("not json")).toBeUndefined();
  });

  it("fits entries into R2's custom metadata limit", () => {
    const entry: AuditEntry = {
      at: new Date().toISOString(),
      tool: "move_note",
      kind: "write",
      ok: true,
      args: { from: "a".repeat(300), to: "b".repeat(300), paths: Array(60).fill("c".repeat(100)) },
      result: { links_updated: Array(60).fill("d".repeat(100)) },
    };
    const s = compact(entry);
    expect(s.length).toBeLessThanOrEqual(1900);
    expect(JSON.parse(s)).toMatchObject({ tool: "move_note", ok: true });
  });
});
