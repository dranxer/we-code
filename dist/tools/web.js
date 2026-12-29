import { z } from "zod";
import { defineTool } from "./tool.js";
const MAX_BYTES = 5_000_000;
const PAGE = 40_000;
const SKIP = new Set(["script", "style", "noscript", "svg", "template", "iframe"]);
const BLOCK = /^(p|div|section|article|header|footer|main|nav|aside|ul|ol|li|table|tr|h[1-6]|blockquote|pre|br|hr|dl|dt|dd|title)$/;
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", copy: "©" };
const decode = (s) => s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (all, e) => {
    if (e[0] !== "#")
        return ENTITIES[e.toLowerCase()] ?? all;
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
});
/** One pass over the page, so hostile HTML cannot make it slow. */
export function htmlToText(html, base) {
    const lower = html.toLowerCase();
    const out = [];
    let pre = false;
    let href;
    const text = (s) => out.push(decode(pre ? s : s.replace(/\s+/g, " ")));
    for (let i = 0; i < html.length;) {
        const open = html.indexOf("<", i);
        if (open < 0) {
            text(html.slice(i));
            break;
        }
        text(html.slice(i, open));
        if (html.startsWith("<!--", open)) {
            const end = html.indexOf("-->", open);
            if (end < 0)
                break;
            i = end + 3;
            continue;
        }
        if (!/[a-z/!?]/i.test(html[open + 1] ?? "")) {
            out.push("<");
            i = open + 1;
            continue;
        }
        const close = html.indexOf(">", open);
        if (close < 0)
            break;
        const tag = html.slice(open + 1, close);
        const name = /^\/?([a-z][a-z0-9-]*)/i.exec(tag)?.[1]?.toLowerCase() ?? "";
        const ending = tag[0] === "/";
        i = close + 1;
        if (SKIP.has(name) && !ending && !tag.endsWith("/")) {
            const end = lower.indexOf(`</${name}`, i);
            if (end < 0)
                break;
            i = end;
            continue;
        }
        if (name === "pre")
            pre = !ending;
        if (name === "a") {
            if (ending && href)
                out.push(` (${href})`);
            const link = ending ? undefined : /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
            const target = link && URL.parse(decode(link[1] ?? link[2]), base);
            href = target && /^https?:$/.test(target.protocol) ? target.href : undefined;
        }
        if (BLOCK.test(name))
            out.push("\n");
        if (!ending && /^h[1-6]$/.test(name))
            out.push(`${"#".repeat(Number(name[1]))} `);
        if (!ending && name === "li")
            out.push("- ");
    }
    return out.join("").split("\n").map((l) => l.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
async function readBody(res) {
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body ?? []) {
        size += chunk.length;
        if (size > MAX_BYTES)
            throw new Error("The page is larger than 5 MB.");
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}
export const webfetchTool = defineTool({
    name: "webfetch",
    parallel: true,
    description: "Read a web page or text file by URL, as plain text. Never put private data from the project in a URL.",
    schema: z.object({
        url: z.string(),
        offset: z.number().int().min(0).optional().describe("Continue a long page from this character"),
    }),
    async prepare({ url, offset = 0 }) {
        const target = URL.parse(url);
        if (!target || !/^https?:$/.test(target.protocol))
            throw new Error("Give a full http or https URL.");
        if (target.username || target.password)
            throw new Error("URLs with a username or password are not supported.");
        return {
            requests: [{ action: "webfetch", resource: target.href }],
            preview: target.href,
            label: target.host,
            async run(signal) {
                const stop = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
                let at = target;
                for (let hop = 0; hop <= 5; hop++) {
                    const res = await fetch(at, { redirect: "manual", signal: stop, headers: { "user-agent": "we-code", accept: "text/html, text/*;q=0.9, application/json;q=0.9, */*;q=0.1" } });
                    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
                    if (location) {
                        await res.body?.cancel();
                        const next = new URL(location, at);
                        // Permission was given for this site only.
                        const sameSite = next.origin === at.origin || (next.host === at.host && next.protocol === "https:");
                        if (!sameSite)
                            return `This page redirects to another site: ${next.href}\nFetch that URL if you need it.`;
                        at = next;
                        continue;
                    }
                    const type = res.headers.get("content-type")?.toLowerCase() ?? "text/plain";
                    if (!/^text\/|json|xml|javascript|yaml/.test(type)) {
                        await res.body?.cancel();
                        throw new Error(`Cannot read this kind of content: ${type}`);
                    }
                    const body = await readBody(res);
                    const text = /html/.test(type) ? htmlToText(body, at.href) : body;
                    const rest = text.length - offset - PAGE;
                    const more = rest > 0 ? `\n[${rest} more characters. Continue with offset ${offset + PAGE}.]` : "";
                    return `HTTP ${res.status} ${at.href}\n\n${text.slice(offset, offset + PAGE) || "(no text)"}${more}`;
                }
                throw new Error("Too many redirects.");
            },
        };
    },
});
