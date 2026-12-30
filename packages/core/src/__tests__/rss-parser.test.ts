// ============================================================
// Tests for src/tools/rss/parser.ts - reading feeds
// ============================================================
import { describe, it, expect } from "vitest";
import { parseFeed } from "../tools/rss/parser.js";

const rss = (items: string, channel = "") => `<rss version="2.0"><channel><title>Blog</title>${channel}${items}</channel></rss>`;
const atom = (entry: string) => `<feed xmlns="http://www.w3.org/2005/Atom"><entry>${entry}</entry></feed>`;
const firstItem = (inner: string) => parseFeed(rss(`<item>${inner}</item>`)).items[0];

describe("feed formats", () => {
  it("reads RSS 2.0", () => {
    const feed = parseFeed(rss(
      `<item><guid isPermaLink="false">1</guid><title>First</title><link>https://a.example/1</link>
       <description>Short</description><content:encoded><![CDATA[<p>Long</p>]]></content:encoded>
       <dc:creator>Ada</dc:creator><pubDate>Fri, 02 Jan 2026 10:00:00 GMT</pubDate></item>
       <item><title>Second</title></item>`,
      "<link>https://a.example</link><description>About</description><image><url>https://a.example/i.png</url></image>"
    ));
    expect(feed).toMatchObject({ title: "Blog", description: "About", site_url: "https://a.example", icon_url: "https://a.example/i.png" });
    expect(feed.items[0]).toMatchObject({
      guid: "1", title: "First", link: "https://a.example/1", summary: "Short", content: "<p>Long</p>", author: "Ada",
      published_at: "2026-01-02T10:00:00.000Z",
    });
    expect(feed.items[1]).toMatchObject({ guid: "Second", title: "Second" });
  });

  it("reads Atom, preferring the article link", () => {
    const feed = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title><link rel="alternate" href="https://b.example/"/>
      <entry><id>e1</id><title type="text">One</title><link rel="edit" href="https://b.example/edit"/>
      <link rel="alternate" href="https://b.example/1"/><summary>Sum</summary><author><name>Bo</name></author>
      <updated>2026-01-03T00:00:00Z</updated></entry></feed>`);
    expect(feed).toMatchObject({ title: "Atom", site_url: "https://b.example/" });
    expect(feed.items).toHaveLength(1);
    expect(feed.items[0]).toMatchObject({ guid: "e1", title: "One", link: "https://b.example/1", summary: "Sum", author: "Bo" });
  });

  it("reads JSON Feed", () => {
    const feed = parseFeed(JSON.stringify({
      version: "https://jsonfeed.org/version/1.1", title: "J", items: [{ id: "1", title: "A &amp; B", url: "https://c.example/1" }],
    }));
    // JSON has no XML codes, so the text stays as written.
    expect(feed.items[0]).toMatchObject({ guid: "1", title: "A &amp; B", link: "https://c.example/1" });
  });

  it("reads RSS 1.0", () => {
    const feed = parseFeed(`<rdf:RDF><channel rdf:about="https://d.example"><title>R</title></channel>
      <item rdf:about="https://d.example/1"><title>One</title><link>https://d.example/1</link></item></rdf:RDF>`);
    expect(feed.title).toBe("R");
    expect(feed.items[0]).toMatchObject({ guid: "https://d.example/1", title: "One" });
  });
});

describe("codes in text and links", () => {
  it("decodes titles", () => {
    expect(firstItem("<title>Q&amp;A: &lt;b&gt; &quot;x&quot; it&apos;s &#8217; &#x2014;</title>").title)
      .toBe(`Q&A: <b> "x" it's \u2019 \u2014`);
  });

  it("decodes links, in elements and attributes", () => {
    expect(firstItem("<link>https://a.example/?a=1&amp;b=2</link>").link).toBe("https://a.example/?a=1&b=2");
    const feed = parseFeed(atom(`<id>1</id><link href="https://a.example/?a=1&amp;b=2"/>`));
    expect(feed.items[0].link).toBe("https://a.example/?a=1&b=2");
    expect(parseFeed(rss("", "<link>https://a.example/?a=1&amp;b=2</link>")).site_url).toBe("https://a.example/?a=1&b=2");
  });

  it("decodes only once", () => {
    expect(firstItem("<title>&amp;lt;b&amp;gt;</title>").title).toBe("&lt;b&gt;");
  });

  it("leaves CDATA as written, also next to plain text", () => {
    expect(firstItem("<title><![CDATA[Tom &amp; Jerry]]></title>").title).toBe("Tom &amp; Jerry");
    expect(firstItem("<title>A &amp; <![CDATA[B &amp; C]]></title>").title).toBe("A & B &amp; C");
  });

  it("leaves codes it does not know, and invalid numbers", () => {
    expect(firstItem("<title>&hellip; &#0; &#xD800; &#9999999;</title>").title).toBe("&hellip; &#0; &#xD800; &#9999999;");
  });
});

describe("broken feeds", () => {
  const MB = 1024 * 1024;
  const fill = (text: string) => text.repeat(Math.ceil((2 * MB) / text.length));
  // Reading time used to grow with the square of the size: minutes for these.
  it.each([
    ["items that never close", rss(fill("<item><title>x"))],
    ["tags that never end", rss(fill("<item "))],
    ["titles that never close", rss(`<item>${fill("<title>")}</item>`)],
    ["links that never end", atom(`${fill("<link ")}`)],
    ["channel links that never close", rss("", fill("<link>"))],
    ["CDATA that never closes", rss(`<item><title>${fill("<![CDATA[")}</title></item>`)],
    ["brackets", rss(`<item><title>${fill("<")}</title></item>`)],
    ["spaces in a link", atom(`<link ${fill(" ")}`)],
    ["half-written attributes", atom(`<link ${fill("href ")}/>`)],
  ])("does not stall on %s", (_name, xml) => {
    const start = performance.now();
    parseFeed(xml);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("keeps the complete items before a break", () => {
    expect(parseFeed(rss("<item><title>One</title></item><item><title>Two")).items.map((i) => i.title)).toEqual(["One"]);
  });
});
