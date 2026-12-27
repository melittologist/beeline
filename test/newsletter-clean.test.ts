import { describe, expect, it } from "vitest";
import { cleanLink, cleanNewsletterHtml, sanitizeCleaned } from "../src/app/newsletter-clean.js";

/**
 * The cleaning of an emailed issue (src/app/newsletter-clean.ts). Every issue here is made up.
 */

const images = new Map([
  ["logo001@01DB.png", "/programs/MM/communique/archive/2026-01-01/1/images/logo"],
  ["photo002", "/programs/MM/communique/archive/2026-01-01/1/images/photo"],
]);
const clean = (html: string) => cleanNewsletterHtml(html, { imageHref: (cid) => images.get(cid) ?? null, imageAlt: "ALT" }).html;

/** What Outlook's link scanner makes of an address. */
const safelink = (real: string, region = "nam11") =>
  `https://${region}.safelinks.protection.outlook.com/?url=${encodeURIComponent(real)}&data=05%7C02%7Cnobody%40example.org%7Cabc&sdata=xyz&reserved=0`;

describe("cleaning an issue", () => {
  it("keeps headings, paragraphs, lists, links, emphasis, line breaks and tables", () => {
    const out = clean(
      `<h2>News</h2><p>One <strong>two</strong> <em>three</em><br>four <a href="https://example.org/a">a link</a></p>` +
        `<ul><li>x</li></ul><ol><li>y</li></ol><table><tr><th>H</th><td colspan="2">C</td></tr></table>`,
    );
    expect(out).toContain("<h3>News</h3>");
    expect(out).toContain("<strong>two</strong>");
    expect(out).toContain("<em>three</em>");
    expect(out).toContain("<br />");
    expect(out).toContain('<a href="https://example.org/a">a link</a>');
    expect(out).toContain("<ul><li>x</li></ul>");
    expect(out).toContain("<ol><li>y</li></ol>");
    expect(out).toContain("<th>H</th>");
    expect(out).toContain('<td colspan="2">C</td>');
  });

  it("goes one heading level down, since the page's own heading is the subject", () => {
    expect(clean("<h1>a</h1><h2>b</h2><h6>c</h6>")).toBe("<h2>a</h2><h3>b</h3><h6>c</h6>");
  });

  it("drops a script, with what it says", () => {
    const out = clean(`<p>Hello</p><script>alert("PAYLOAD")</script><p>World</p>`);
    expect(out).toBe("<p>Hello</p><p>World</p>");
  });

  it("drops the head, a style element and a title with their text", () => {
    const out = clean(`<html><head><title>TITLE-TEXT</title><style>p { color: red }</style></head><body><p>Body</p></body></html>`);
    expect(out).toBe("<p>Body</p>");
  });

  it("drops the attributes style, class, id and the handlers", () => {
    const out = clean(`<p style="color:red" class="MsoNormal" id="x" onclick="boom()" lang="en-US">Text</p>`);
    expect(out).toBe("<p>Text</p>");
  });

  it("drops a form and its controls", () => {
    const out = clean(`<p>Before</p><form action="https://evil.example/"><input name="q"><button>Go</button></form><p>After</p>`);
    expect(out).not.toMatch(/<form|<input|<button|evil\.example/);
    expect(out).toContain("<p>Before</p>");
    expect(out).toContain("<p>After</p>");
  });

  it("drops an iframe, an object and an embed", () => {
    expect(clean(`<iframe src="https://evil.example/"></iframe><object data="x"></object><embed src="x">`)).toBe("");
  });

  it("removes the address of a link that is not http, https, mailto or tel, and keeps its words", () => {
    for (const href of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "data:text/html,<b>x</b>", "vbscript:x", "file:///etc/passwd", "ftp://example.org/x"]) {
      const out = clean(`<a href="${href}">words</a>`);
      expect(out, href).toBe("<a>words</a>");
    }
  });

  it("removes a relative or protocol-relative link address, which would point into this site or off it", () => {
    expect(clean(`<a href="/people">x</a>`)).toBe("<a>x</a>");
    expect(clean(`<a href="//evil.example/x">x</a>`)).toBe("<a>x</a>");
    expect(clean(`<a href="page.html">x</a>`)).toBe("<a>x</a>");
  });

  it("keeps mailto and tel links", () => {
    expect(clean(`<a href="mailto:someone@example.org">m</a><a href="tel:+15555550100">t</a>`)).toBe(
      '<a href="mailto:someone@example.org">m</a><a href="tel:+15555550100">t</a>',
    );
  });

  it("unwraps Outlook's safelinks to the real address", () => {
    const real = "https://example.org/events?id=7&when=today";
    expect(clean(`<a href="${safelink(real).replaceAll("&", "&amp;")}">go</a>`)).toBe(`<a href="${real.replaceAll("&", "&amp;")}">go</a>`);
    expect(cleanLink(safelink(real, "eur02"))).toBe(real);
  });

  it("unwraps a link scanned twice, and drops one that wraps nothing usable", () => {
    const real = "https://example.org/x";
    expect(cleanLink(safelink(safelink(real)))).toBe(real);
    expect(cleanLink("https://nam11.safelinks.protection.outlook.com/?data=1")).toBeNull();
    // What a safelink wraps is judged as any link is.
    expect(cleanLink(safelink("javascript:alert(1)"))).toBeNull();
    expect(cleanLink(safelink("//evil.example"))).toBeNull();
  });

  it("does not take another site for Outlook's", () => {
    const lookalike = `https://safelinks.protection.outlook.com.evil.example/?url=${encodeURIComponent("https://example.org/")}`;
    expect(cleanLink(lookalike)).toBe(lookalike);
  });

  it("strips utm_ parameters and keeps the others", () => {
    expect(cleanLink("https://example.org/p?a=1&utm_source=mail&utm_Campaign=x&b=2")).toBe("https://example.org/p?a=1&b=2");
    expect(cleanLink("https://example.org/p?utm_source=mail")).toBe("https://example.org/p");
    expect(cleanLink("https://example.org/p?a=1")).toBe("https://example.org/p?a=1");
    // After unwrapping, too.
    expect(cleanLink(safelink("https://example.org/p?utm_medium=email&k=v"))).toBe("https://example.org/p?k=v");
  });

  it("points a cid image at the stored file, whatever the form of the cid", () => {
    expect(clean(`<img src="cid:logo001@01DB.png" alt="Logo" width="400" style="x">`)).toBe('<img src="/programs/MM/communique/archive/2026-01-01/1/images/logo" alt="Logo" width="400" />');
    expect(clean(`<img src="CID:photo002">`)).toBe('<img src="/programs/MM/communique/archive/2026-01-01/1/images/photo" alt="ALT" />');
    expect(clean(`<img src="cid:%3Cphoto002%3E">`)).toBe('<img src="/programs/MM/communique/archive/2026-01-01/1/images/photo" alt="ALT" />');
  });

  it("drops an image the issue did not carry, a remote one and a data one", () => {
    expect(clean(`<p>a</p><img src="cid:unknown">`)).toBe("<p>a</p>");
    expect(clean(`<img src="https://tracker.example/pixel.gif" width="1" height="1">`)).toBe("");
    expect(clean(`<img src="http://tracker.example/pixel.gif">`)).toBe("");
    expect(clean(`<img src="//tracker.example/pixel.gif">`)).toBe("");
    expect(clean(`<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=">`)).toBe("");
    expect(clean(`<img src="/programs/MM/communique/archive/2026-01-01/1/images/x">`)).toBe("");
    expect(clean(`<img>`)).toBe("");
  });

  it("escapes what is not markup, and does not let text become a tag", () => {
    expect(clean(`<p>1 &lt; 2 &amp; <b>3</b></p>`)).toBe("<p>1 &lt; 2 &amp; <b>3</b></p>");
    expect(clean(`&lt;script&gt;alert(1)&lt;/script&gt;`)).toBe("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("survives what Outlook writes: conditional comments, namespaced tags and spans with styles", () => {
    const out = clean(
      `<!--[if gte mso 9]><xml><o:OfficeDocumentSettings></o:OfficeDocumentSettings></xml><![endif]-->` +
        `<p class="MsoNormal"><span style="font-size:11pt">Dear <o:p></o:p>friends</span></p>`,
    );
    expect(out).toBe("<p><span>Dear friends</span></p>");
  });

  it("drops the empty paragraphs Outlook puts after every paragraph", () => {
    expect(clean("<p>a</p><p>&nbsp;</p><p>b</p>")).toBe("<p>a</p><p>b</p>");
    expect(clean("<p>a</p><p> </p><p></p><p>  </p>")).toBe("<p>a</p>");
    // An empty span in a paragraph, with an `<o:p>`, and a paragraph that holds only such a span.
    expect(clean("<p>a</p><p><span>&nbsp;</span></p><p><span style=\"x\"><o:p></o:p></span><o:p>&nbsp;</o:p></p><p>b</p>")).toBe("<p>a</p><p>b</p>");
    // Nested: a division of empty paragraphs is empty too.
    expect(clean("<div><p>&nbsp;</p><p><span> </span></p></div><p>a</p>")).toBe("<p>a</p>");
  });

  it("keeps a paragraph, division or span that holds words or a picture, and the words round it", () => {
    expect(clean("<p>a<span> </span>b</p>")).toBe("<p>a<span> </span>b</p>");
    expect(clean('<p><span>&nbsp;</span><img src="cid:photo002"></p>')).toBe('<p><span>\u00a0</span><img src="/programs/MM/communique/archive/2026-01-01/1/images/photo" alt="ALT" /></p>');
    expect(clean("<div><p>words</p><p>&nbsp;</p></div>")).toBe("<div><p>words</p></div>");
    expect(clean("<p><b>&nbsp;</b></p>")).toBe("");
    expect(clean("<p>a<span></span>b</p>")).toBe("<p>ab</p>");
  });

  it("keeps a picture however deep in its wrappers, and drops the empty ones round nothing", () => {
    // Outlook wraps a lone picture in a span and an `<o:p>`; a link or a division may wrap it too.
    expect(clean('<p class="MsoNormal"><span><img src="cid:photo002"></span><o:p></o:p></p>')).toBe('<p><span><img src="/programs/MM/communique/archive/2026-01-01/1/images/photo" alt="ALT" /></span></p>');
    expect(clean('<p><a href="https://x.org"><img src="cid:photo002"></a></p>')).toBe('<p><a href="https://x.org"><img src="/programs/MM/communique/archive/2026-01-01/1/images/photo" alt="ALT" /></a></p>');
    expect(clean('<div><p><img src="cid:photo002"></p></div>')).toBe('<div><p><img src="/programs/MM/communique/archive/2026-01-01/1/images/photo" alt="ALT" /></p></div>');
    expect(clean('<div><div><p><span><span><img src="cid:photo002"></span></span></p></div></div>')).toContain('<img src="/programs/MM/communique/archive/2026-01-01/1/images/photo" alt="ALT" />');
    // A picture that is dropped does not keep its wrappers alive.
    expect(clean('<p><span><img src="cid:unknown"></span></p><p>a</p>')).toBe("<p>a</p>");
    expect(clean('<div><p><span>&nbsp;</span></p><p><img src="cid:photo002"></p></div>')).toBe('<div><p><img src="/programs/MM/communique/archive/2026-01-01/1/images/photo" alt="ALT" /></p></div>');
  });

  it("keeps a division that holds only a rule or a table, and drops a paragraph of only line breaks", () => {
    expect(clean("<div><hr></div>")).toBe("<div><hr /></div>");
    expect(clean("<div><table><tr><td>&nbsp;</td></tr></table></div>")).toBe("<div><table><tr><td> </td></tr></table></div>");
    expect(clean("<p><br><br></p><p>a</p>")).toBe("<p>a</p>");
  });

  it("cleans two thousand nested empty divisions to nothing, without a deep call stack or a long wait", () => {
    const deep = "<div>".repeat(2000) + "</div>".repeat(2000);
    const started = Date.now();
    expect(clean(deep)).toBe("");
    expect(clean(`${"<div>".repeat(900)}<p>kept</p>${"</div>".repeat(900)}`)).toContain("<p>kept</p>");
    // sanitize-html stops at 1000 open elements, so that deep markup cannot hold the process up (GHSA-c66r-83j7-mw2j).
    expect(clean(`<p>before</p>${"<div>".repeat(2000)}<p>dropped</p>${"</div>".repeat(2000)}`)).toBe("<p>before</p>");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("keeps a span of one space, which may be what joins two words, even alone inside another inline element", () => {
    expect(clean("Hello<b><span> </span></b>world")).toBe("Hello<b><span> </span></b>world");
    expect(clean("<p><span>a</span><span><span> </span></span><span>b</span></p>")).toBe("<p><span>a</span><span><span> </span></span><span>b</span></p>");
    // A span with nothing in it, or only a line break's worth of nothing, is another matter.
    expect(clean("<p>a<span><span></span></span>b</p>")).toBe("<p>ab</p>");
    expect(clean("<p>a<span><br></span>b</p>")).toContain("<br />");
  });

  it("takes a hundred thousand empty sibling paragraphs out in one pass, not one at a time", () => {
    const started = Date.now();
    expect(clean("<p></p>".repeat(100_000) + "<p>kept</p>")).toBe("<p>kept</p>");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("lets the last allowlist pass keep only a picture at one of this site's own addresses", () => {
    expect(sanitizeCleaned('<img src="https://tracker.example/x.gif"><img src="data:image/png;base64,AAAA"><img src="//t.example/x"><img src="relative.png"><img>')).toBe("");
    expect(sanitizeCleaned('<p><img src="/programs/MM/communique/archive/2026-01-01/1/images/photo" alt="a"></p>')).toBe(
      '<p><img src="/programs/MM/communique/archive/2026-01-01/1/images/photo" alt="a" /></p>',
    );
  });

  it("does not read text as markup, or an attribute's value as an element", () => {
    expect(clean("<p>&lt;p&gt;&lt;/p&gt;</p>")).toBe("<p>&lt;p&gt;&lt;/p&gt;</p>");
    expect(clean('<p><img src="cid:photo002" alt="<p></p>"></p>')).toBe('<p><img src="/programs/MM/communique/archive/2026-01-01/1/images/photo" alt="&lt;p&gt;&lt;/p&gt;" /></p>');
    expect(clean('<p><a href="https://example.org/?q=<p></p>">go</a></p>')).toContain(">go</a></p>");
    expect(clean('<p><a href="https://example.org/?q=<p></p>">go</a></p>')).not.toMatch(/<p><\/p>/);
  });

  it("is idempotent: cleaning what is cleaned changes nothing", () => {
    const once = clean(
      '<div><p class="x">a &amp; b <b>c</b></p><p>&nbsp;</p><ul><li>x</li></ul><table><tr><td colspan="2">t</td></tr></table><p><a href="https://example.org/a?b=1&c=2">l</a></p><br></div>',
    );
    expect(sanitizeCleaned(once)).toBe(once);
    expect(clean(once)).toBe(once);
  });

  it("gives a picture the email described nothing the catalog's description, and keeps one it did describe, even with an empty one", () => {
    expect(clean('<img src="cid:photo002">')).toBe('<img src="/programs/MM/communique/archive/2026-01-01/1/images/photo" alt="ALT" />');
    expect(clean('<img src="cid:photo002" alt="A flyer">')).toBe('<img src="/programs/MM/communique/archive/2026-01-01/1/images/photo" alt="A flyer" />');
    expect(clean('<img src="cid:photo002" alt="">')).toBe('<img src="/programs/MM/communique/archive/2026-01-01/1/images/photo" alt="" />');
  });

  it("leaves line breaks, table cells and list items alone, empty or not", () => {
    expect(clean("<p>a<br>b</p><br>")).toBe("<p>a<br />b</p><br />");
    expect(clean("<table><tr><td>&nbsp;</td><td>x</td></tr></table>")).toBe("<table><tr><td>\u00a0</td><td>x</td></tr></table>");
    expect(clean("<ul><li>&nbsp;</li><li>x</li></ul>")).toBe("<ul><li>\u00a0</li><li>x</li></ul>");
  });

  it("says, from the parsed tree, whether anything is left to show", () => {
    const empty = (html: string) => cleanNewsletterHtml(html, { imageHref: (cid) => images.get(cid) ?? null, imageAlt: "ALT" }).empty;
    expect(empty("")).toBe(true);
    expect(empty("<p></p><div><span> </span></div><p>&nbsp;</p><br>")).toBe(true);
    expect(empty("<style>p{}</style><script>x()</script><p></p>")).toBe(true);
    expect(empty('<p><span><img src="cid:photo002"></span></p>')).toBe(false);
    expect(empty('<img src="cid:unknown"><p></p>')).toBe(true);
    expect(empty("<p>words</p>")).toBe(false);
    expect(empty("<hr>")).toBe(false);
    expect(empty("<div><table><tr><td></td></tr></table></div>")).toBe(false);
  });

  it("gives nothing for an empty message", () => {
    expect(clean("")).toBe("");
  });

  describe("the size of a picture", () => {
    const img = (attrs: string) => clean(`<p>x <img src="cid:photo002" alt="a" ${attrs}></p>`);

    it("ignores a later declaration that is not a size, and still honours a later size the page does not support", () => {
      expect(img('style="width:24px;width:banana"')).toContain('width="24"');
      expect(img('style="width:24px;width:"')).toContain('width="24"');
      expect(img('style="width:24px;width:12."')).toContain('width="24"');
      expect(img('style="width:24px;width:50%"')).not.toContain("width=");
      expect(img('style="width:24px;width:auto"')).not.toContain("width=");
      expect(img('style="width:24px;width:2em"')).not.toContain("width=");
      expect(img('style="width:24px;width:12px"')).toContain('width="12"');
    });

    it("reads 12, 0.25, .25 and 12.5 sizes, and a 200,000-digit value quickly", () => {
      expect(img('style="width:12px"')).toContain('width="12"');
      expect(img('style="width:12.5px"')).toContain('width="13"');
      expect(img('style="width:.25in"')).toContain('width="24"');
      expect(img('style="width:0.25in"')).toContain('width="24"');
      const started = Date.now();
      expect(img(`style="width:${"1".repeat(200000)}px;height:${"1".repeat(200000)}"`)).not.toContain("width=");
      expect(Date.now() - started).toBeLessThan(1000);
    });

    it("keeps a width and height that are plain whole numbers", () => {
      const out = img('width="24" height="1200"');
      expect(out).toContain('width="24"');
      expect(out).toContain('height="1200"');
    });

    it.each([
      ['width="100%"', "width"],
      ['width="24px"', "width"],
      ['width="-5"', "width"],
      ['width="12345"', "width"],
      ['width="1.5"', "width"],
      ['width="javascript:alert(1)"', "width"],
      ['height="expression(alert(1))"', "height"],
      ['height="<script>"', "height"],
    ])("drops %s", (attrs, name) => {
      const out = img(attrs);
      expect(out).not.toContain(`${name}=`);
      expect(out).toContain("/programs/");
    });

    it("reads a size from the inline style and converts inches, points and pixels", () => {
      expect(img('style="width:0.25in;height:.25in"')).toMatch(/width="24"[^>]*height="24"|height="24"[^>]*width="24"/);
      expect(img('style="width:18pt;height:24px"')).toMatch(/width="24"[^>]*height="24"|height="24"[^>]*width="24"/);
    });

    it("lets the style win over the attribute, as a browser does", () => {
      const out = img('width="144" height="144" style="width:.25in;height:.25in"');
      expect(out).toContain('width="24"');
      expect(out).toContain('height="24"');
    });

    it("ignores a style size it cannot turn into pixels, and every other style", () => {
      const out = img('style="width:50%;height:calc(1px);position:fixed;background:url(http://x.example/)"');
      expect(out).not.toContain("width=");
      expect(out).not.toContain("height=");
      expect(out).not.toContain("style");
    });

    it("never leaves a style attribute, and the last pass drops a bad size on its own", () => {
      expect(img('width="24" style="width:24px"')).not.toContain("style");
      const out = sanitizeCleaned('<img src="/programs/MM/x" alt="" width="50%" height="20">');
      expect(out).not.toContain("width");
      expect(out).toContain('height="20"');
    });
  });
});
