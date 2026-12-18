import { describe, expect, it } from "vitest";
import { extractLinks } from "../src/links";
import { aliasesOf, analyze, hasTag, matchNote, parseQuery, plainMentions, tagsOf } from "../src/search";

describe("parseQuery", () => {
  it("splits words, phrases and exclusions", () => {
    expect(parseQuery('Mill "red door" -draft -"old notes" -')).toEqual({ terms: ["mill", "red door", "-"], exclude: ["draft", "old notes"] });
    expect(parseQuery("  ")).toEqual({ terms: [], exclude: [] });
    expect(parseQuery('"unclosed phrase')).toEqual({ terms: ["unclosed phrase"], exclude: [] });
  });
});

describe("analyze / tags / aliases", () => {
  const text = "---\ntags: [NPC/Villain, horror]\naliases:\n  - The Widow\n---\n# Nina\n\nShe is #cult-leader, not #123.\n```\n#notatag\n```\n## Stats\n`#code` and x#nope\n";
  const n = analyze(text);
  it("tracks frontmatter, fences and headings by file line", () => {
    expect(n.frontmatterLines).toBe(5);
    expect(n.heading[7]).toBe("Nina");
    expect(n.fenced[9]).toBe(true);
    expect(n.heading[12]).toBe("Stats");
  });
  it("collects frontmatter and inline tags, skipping code and number-only tags", () => {
    expect(tagsOf(n)).toEqual(["cult-leader", "horror", "npc/villain"]);
    expect(hasTag(tagsOf(n), "#npc")).toBe(true);
    expect(hasTag(tagsOf(n), "np")).toBe(false);
  });
  it("reads aliases", () => {
    expect(aliasesOf(n)).toEqual(["The Widow"]);
  });
});

describe("matchNote", () => {
  const note = (path: string, text: string, q: string) => matchNote(path, text, analyze(text), parseQuery(q));
  it("requires every word, anywhere, and honours exclusions", () => {
    expect(note("a.md", "the red mill\n\nbig door", "door mill")).not.toBeNull();
    expect(note("a.md", "the red mill", "door mill")).toBeNull();
    expect(note("a.md", "the red mill door", "mill -red")).toBeNull();
    expect(note("Mill.md", "nothing", "mill")).toMatchObject({ matched_in: ["name"], snippets: [] });
  });
  it("matches phrases exactly", () => {
    expect(note("a.md", "red barn door", '"red door"')).toBeNull();
    expect(note("a.md", "a red door", '"red door"')).not.toBeNull();
  });
  it("ranks a file-name match above body mentions", () => {
    const named = note("NPCs/Nina.md", "# Nina\nBio.", "nina")!;
    const mentioned = note("Session 3.md", "Nina Nina Nina Nina", "nina")!;
    expect(named.score).toBeGreaterThan(mentioned.score);
  });
  it("returns up to three snippets with line and heading, best lines first", () => {
    const text = "# A\nmill\n## B\nmill and door\n## C\nmill\nmill\ndoor";
    const m = note("x.md", text, "mill door")!;
    expect(m.snippets[1]).toEqual({ line: 4, heading: "B", text: "mill and door" });
    expect(m.snippets.length).toBe(3);
    expect(m.snippets.map((s) => s.line)).toEqual([2, 4, 6]);
  });
  it("clips long lines around the match", () => {
    const text = "x".repeat(500) + " needle " + "y".repeat(500);
    const s = note("x.md", text, "needle")!.snippets[0].text;
    expect(s).toContain("needle");
    expect(s.startsWith("…") && s.endsWith("…")).toBe(true);
    expect(s.length).toBeLessThan(260);
  });
});

describe("extractLinks", () => {
  it("finds wikilinks, embeds and markdown links, skipping code and URLs", () => {
    const text = [
      "---",
      'related: "[[Nina]]"',
      "---",
      "See [[Nina#Stats|her]] and ![[Map.png]] and [mill](../Plots/The%20Mill.md#Top).",
      "Not `[[Code]]`, not [site](https://example.com), and <[[Bare]]>.",
      "```",
      "[[Fenced]]",
      "```",
      "| [[Nina\\|alias]] |",
    ].join("\n");
    const links = extractLinks(text).map((l) => [l.line, l.kind, l.linkpath, l.sub, l.embed]);
    expect(links).toEqual([
      [2, "wikilink", "Nina", "", false],
      [4, "wikilink", "Nina", "#Stats", false],
      [4, "wikilink", "Map.png", "", true],
      [4, "markdown", "../Plots/The Mill.md", "#Top", false],
      [5, "wikilink", "Bare", "", false],
      [9, "wikilink", "Nina", "", false],
    ]);
  });
});

describe("plainMentions", () => {
  it("finds whole-word mentions outside links and code", () => {
    const n = analyze("# Notes\nMet nina today.\nSee [[Nina]].\nNinavailable\n`Nina`\nThe Widow returns.");
    expect(plainMentions(n, ["Nina", "The Widow"]).map((m) => m.line)).toEqual([2, 6]);
  });
});
