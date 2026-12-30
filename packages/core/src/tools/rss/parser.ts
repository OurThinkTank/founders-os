import type { ParsedFeed, ParsedFeedItem } from "./types.js";

// ────────────────────────────────────────
// Zero-dependency feed parser
// ────────────────────────────────────────
// Supports RSS 2.0, Atom, RDF/RSS 1.0, and JSON Feed.
// Finds XML elements by plain text search, so a broken feed cannot stall it.

export function parseFeed(raw: string): ParsedFeed {
  const trimmed = raw.trim();

  // JSON Feed — starts with {
  if (trimmed.startsWith("{")) {
    return parseJsonFeed(trimmed);
  }

  const xml = escapeCdata(trimmed);

  // Detect Atom vs RSS
  if (xml.includes("<feed") && xml.includes('xmlns="http://www.w3.org/2005/Atom"')) {
    return parseAtom(xml);
  }

  if (xml.includes("<rss") || xml.includes("<channel>")) {
    return parseRss2(xml);
  }

  if (xml.includes("rdf:RDF") || xml.includes("<rdf:")) {
    return parseRdf(xml);
  }

  // Fallback: try RSS2 parsing
  return parseRss2(xml);
}

// ── RSS 2.0 ─────────────────────────────────────────────────────────

function parseRss2(xml: string): ParsedFeed {
  const channel = extractTag(xml, "channel") ?? xml;

  const items = extractAllTags(channel, "item").map((itemXml): ParsedFeedItem => {
    const guid =
      extractTagText(itemXml, "guid") ||
      extractTagText(itemXml, "link") ||
      extractTagText(itemXml, "title") ||
      "";
    return {
      guid,
      title: extractTagText(itemXml, "title") || "Untitled",
      link: extractTagText(itemXml, "link"),
      content:
        extractTagText(itemXml, "content:encoded") ||
        extractTagText(itemXml, "description"),
      summary:
        extractTagText(itemXml, "description"),
      author:
        extractTagText(itemXml, "dc:creator") ||
        extractTagText(itemXml, "author"),
      published_at: parseDate(extractTagText(itemXml, "pubDate")),
    };
  });

  return {
    title: extractTagText(channel, "title") || "Untitled Feed",
    description: extractTagText(channel, "description"),
    site_url: extractChannelLink(channel),
    icon_url: extractTagText(extractTag(channel, "image") ?? "", "url"),
    items,
  };
}

// ── Atom ────────────────────────────────────────────────────────────

function parseAtom(xml: string): ParsedFeed {
  const entries = extractAllTags(xml, "entry").map((entryXml): ParsedFeedItem => {
    return {
      guid:
        extractTagText(entryXml, "id") ||
        extractAtomLink(entryXml, "alternate") ||
        extractTagText(entryXml, "title") ||
        "",
      title: extractTagText(entryXml, "title") || "Untitled",
      link: extractAtomLink(entryXml, "alternate") || extractAtomLink(entryXml),
      content:
        extractTagText(entryXml, "content") ||
        extractTagText(entryXml, "summary"),
      summary:
        extractTagText(entryXml, "summary"),
      author: extractTagText(extractTag(entryXml, "author") ?? "", "name"),
      published_at: parseDate(
        extractTagText(entryXml, "published") ||
          extractTagText(entryXml, "updated")
      ),
    };
  });

  return {
    title: extractTagText(xml, "title") || "Untitled Feed",
    description: extractTagText(xml, "subtitle"),
    site_url: extractAtomLink(xml, "alternate") || extractAtomLink(xml),
    icon_url: extractTagText(xml, "icon") || extractTagText(xml, "logo"),
    items: entries,
  };
}

// ── RDF / RSS 1.0 ───────────────────────────────────────────────────

function parseRdf(xml: string): ParsedFeed {
  const channel = extractTag(xml, "channel") ?? "";
  const items = extractAllTags(xml, "item").map((itemXml): ParsedFeedItem => ({
    guid:
      extractTagText(itemXml, "link") ||
      extractTagText(itemXml, "title") ||
      "",
    title: extractTagText(itemXml, "title") || "Untitled",
    link: extractTagText(itemXml, "link"),
    content:
      extractTagText(itemXml, "content:encoded") ||
      extractTagText(itemXml, "description"),
    summary: extractTagText(itemXml, "description"),
    author: extractTagText(itemXml, "dc:creator"),
    published_at: parseDate(extractTagText(itemXml, "dc:date")),
  }));

  return {
    title: extractTagText(channel, "title") || "Untitled Feed",
    description: extractTagText(channel, "description"),
    site_url: extractTagText(channel, "link"),
    items,
  };
}

// ── JSON Feed ───────────────────────────────────────────────────────

function parseJsonFeed(raw: string): ParsedFeed {
  const feed = JSON.parse(raw);
  return {
    title: feed.title || "Untitled Feed",
    description: feed.description,
    site_url: feed.home_page_url,
    icon_url: feed.icon || feed.favicon,
    items: (feed.items || []).map(
      (item: Record<string, unknown>): ParsedFeedItem => ({
        guid: String(item.id ?? item.url ?? ""),
        title: String(item.title ?? "Untitled"),
        link: String(item.url ?? item.external_url ?? ""),
        content: String(item.content_html ?? item.content_text ?? ""),
        summary: item.summary ? String(item.summary) : undefined,
        author: extractJsonAuthor(item),
        published_at: parseDate(
          item.date_published ? String(item.date_published) : undefined
        ),
      })
    ),
  };
}

// ── XML Helpers ─────────────────────────────────────────────────────

/** Contents of each `<tag>` element, in order, up to `max` of them. */
function extractAllTags(xml: string, tag: string, max = Infinity): string[] {
  const open = new RegExp(`<${escapeRegex(tag)}(?=[\\s>])`, "gi");
  const close = new RegExp(`</${escapeRegex(tag)}>`, "gi");
  const results: string[] = [];
  while (results.length < max && open.exec(xml)) {
    const start = xml.indexOf(">", open.lastIndex) + 1;
    if (start === 0) break;
    open.lastIndex = start;
    if (xml[start - 2] === "/") continue; // <tag />
    close.lastIndex = start;
    const end = close.exec(xml);
    // With no closing tag left, no later element can be complete either.
    if (!end) break;
    results.push(xml.slice(start, end.index));
    open.lastIndex = close.lastIndex;
  }
  return results;
}

function extractTag(xml: string, tag: string): string | undefined {
  return extractAllTags(xml, tag, 1)[0];
}

function extractTagText(xml: string, tag: string): string | undefined {
  return toText(extractTag(xml, tag) ?? "") || undefined;
}

const CDATA_START = "<![CDATA[";
const CDATA_END = "]]>";

/**
 * Rewrites CDATA sections as escaped text, which means the same in XML. Tags
 * inside them can then not be mistaken for the feed's own.
 */
function escapeCdata(xml: string): string {
  let out = "";
  let pos = 0;
  for (;;) {
    const start = xml.indexOf(CDATA_START, pos);
    const end = start < 0 ? -1 : xml.indexOf(CDATA_END, start);
    if (end < 0) return out + xml.slice(pos);
    const text = xml.slice(start + CDATA_START.length, end);
    out += xml.slice(pos, start) + text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    pos = end + CDATA_END.length;
  }
}

/** Drops tags and decodes XML codes. */
function toText(xml: string): string {
  return decodeXml(xml.replace(/<[^<>]+>/g, "")).trim();
}

const XML_CODES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Decodes the codes XML defines, once: `&amp;lt;` becomes `&lt;`. */
export function decodeXml(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(amp|lt|gt|quot|apos));/gi, (code, dec, hex, name) => {
    if (name) return XML_CODES[name.toLowerCase()];
    const point = dec ? parseInt(dec, 10) : parseInt(hex, 16);
    const valid = point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff);
    return valid ? String.fromCodePoint(point) : code;
  });
}

function extractAtomLink(xml: string, rel?: string): string | undefined {
  let fallback: string | undefined;
  for (const [, attrs] of xml.matchAll(/<link\s([^<>]*)>/gi)) {
    const href = extractAttr(attrs, "href");
    const linkRel = extractAttr(attrs, "rel");

    if (rel && linkRel === rel && href) return href;
    if (!rel && !linkRel && href) return href;
    if (href && !fallback) fallback = href;
  }
  return fallback;
}

function extractAttr(attrs: string, name: string): string | undefined {
  const regex = new RegExp(`${escapeRegex(name)}\\s*=\\s*["']([^"']*)["']`, "i");
  const match = attrs.match(regex);
  return match ? decodeXml(match[1]) : undefined;
}

function extractChannelLink(channel: string): string | undefined {
  const match = channel.match(/<link>([^<]+)<\/link>/i);
  return match ? decodeXml(match[1]).trim() : undefined;
}

function extractJsonAuthor(item: Record<string, unknown>): string | undefined {
  const authors = item.authors;
  if (Array.isArray(authors) && authors.length > 0) {
    return String(authors[0]?.name ?? "");
  }
  const author = item.author as Record<string, unknown> | undefined;
  return author?.name ? String(author.name) : undefined;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseDate(val?: string): string | undefined {
  if (!val) return undefined;
  try {
    const d = new Date(val);
    if (isNaN(d.getTime())) return undefined;
    return d.toISOString();
  } catch {
    return undefined;
  }
}
