import { describe, expect, it } from "vitest";
import { LinkResolver, rewriteLinks } from "../src/links";

const NOTES = [
  "Degrees of Horror/NPC Wildcards/Nina.md",
  "Degrees of Horror/Plots/The Mill.md",
  "Degrees of Horror/Session Notes/Session 3.md",
  "Other Campaign/Nina.md",
  "Inbox.md",
];

function move(content: string, source: string, from: string, to: string, notes = NOTES) {
  const before = new LinkResolver(notes);
  const after = new LinkResolver(notes.filter((n) => n !== from).concat(to));
  return rewriteLinks(content, source, from, to, before, after);
}

describe("LinkResolver", () => {
  const r = new LinkResolver(NOTES);
  it("resolves full paths, with or without .md, ignoring case", () => {
    expect(r.resolve("Other Campaign/Nina", "Inbox.md")).toBe("Other Campaign/Nina.md");
    expect(r.resolve("other campaign/nina.md", "Inbox.md")).toBe("Other Campaign/Nina.md");
  });
  it("prefers the linking note's folder for a bare name, then the shortest path", () => {
    expect(r.resolve("Nina", "Other Campaign/Notes.md")).toBe("Other Campaign/Nina.md");
    expect(r.resolve("Nina", "Inbox.md")).toBe("Other Campaign/Nina.md");
    expect(r.resolve("Nina", "Degrees of Horror/NPC Wildcards/Bob.md")).toBe("Degrees of Horror/NPC Wildcards/Nina.md");
  });
  it("resolves partial paths and relative paths", () => {
    expect(r.resolve("NPC Wildcards/Nina", "Inbox.md")).toBe("Degrees of Horror/NPC Wildcards/Nina.md");
    expect(r.resolve("../Plots/The Mill", "Degrees of Horror/Session Notes/Session 3.md")).toBe("Degrees of Horror/Plots/The Mill.md");
    expect(r.resolve("Missing", "Inbox.md")).toBeNull();
  });
});

describe("rewriteLinks", () => {
  const MILL = "Degrees of Horror/Plots/The Mill.md";

  it("renames bare links, keeping headings, block refs, aliases and embeds", () => {
    const text = "See [[The Mill]], [[The Mill#Rooms]], [[The Mill#^abc|the mill]] and ![[The Mill]].\n";
    const out = move(text, "Inbox.md", MILL, "Degrees of Horror/Plots/The Old Mill.md");
    expect(out.count).toBe(4);
    expect(out.content).toBe("See [[The Old Mill]], [[The Old Mill#Rooms]], [[The Old Mill#^abc|the mill]] and ![[The Old Mill]].\n");
  });

  it("rewrites path links with the full new path, keeping .md", () => {
    const text = "[[Degrees of Horror/Plots/The Mill]] [[Plots/The Mill.md|x]]";
    const out = move(text, "Inbox.md", MILL, "Archive/The Mill.md");
    expect(out.content).toBe("[[Archive/The Mill]] [[Archive/The Mill.md|x]]");
  });

  it("leaves bare links alone when only the folder changed", () => {
    const out = move("[[The Mill]]", "Inbox.md", MILL, "Archive/The Mill.md");
    expect(out).toEqual({ content: "[[The Mill]]", count: 0 });
  });

  it("uses the full path when the new name isn't unique", () => {
    const out = move("[[The Mill]]", "Inbox.md", MILL, "Other Campaign/Inbox.md"); // Inbox.md exists at the root
    expect(out.content).toBe("[[Other Campaign/Inbox]]");
  });

  it("only touches links that resolve to the moved note", () => {
    const NINA = "Degrees of Horror/NPC Wildcards/Nina.md";
    // From the root, [[Nina]] means the shorter Other Campaign/Nina.md.
    const text = "[[Nina]] [[NPC Wildcards/Nina]]";
    const out = move(text, "Inbox.md", NINA, "Degrees of Horror/NPC Wildcards/Nina Blackwood.md");
    expect(out.content).toBe("[[Nina]] [[Degrees of Horror/NPC Wildcards/Nina Blackwood]]");
    // From inside the folder it means this one.
    const near = move("[[Nina]]", "Degrees of Horror/NPC Wildcards/Bob.md", NINA, "Degrees of Horror/NPC Wildcards/Nina Blackwood.md");
    expect(near.content).toBe("[[Nina Blackwood]]");
  });

  it("skips code fences and inline code, keeps table pipes escaped", () => {
    const text = "```\n[[The Mill]]\n```\n`[[The Mill]]` [[The Mill]]\n| a | [[The Mill\\|Mill]] |\n";
    const out = move(text, "Inbox.md", MILL, "Degrees of Horror/Plots/Mill.md");
    expect(out.content).toBe("```\n[[The Mill]]\n```\n`[[The Mill]]` [[Mill]]\n| a | [[Mill\\|Mill]] |\n");
    expect(out.count).toBe(2);
  });

  it("rewrites links in frontmatter too", () => {
    const text = "---\nlocation: \"[[The Mill]]\"\n---\nbody\n";
    expect(move(text, "Inbox.md", MILL, "Degrees of Horror/Plots/Mill.md").content).toBe("---\nlocation: \"[[Mill]]\"\n---\nbody\n");
  });
});
