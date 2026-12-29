import { styleText } from "node:util";
import { clean } from "../text.js";
/** Output for one-shot mode: the answer goes to stdout so it can be piped, everything else to stderr. */
export function plainUI() {
    const log = (s) => void process.stderr.write(s);
    const dim = (s) => styleText("dim", s, { stream: process.stderr });
    let open;
    const endBlock = () => {
        if (open === "text")
            process.stdout.write("\n");
        else if (open)
            log("\n");
        open = undefined;
    };
    return {
        delta(d) {
            if (open !== d.type)
                endBlock();
            open = d.type;
            if (d.type === "text")
                process.stdout.write(clean(d.text));
            else
                log(dim(clean(d.text)));
        },
        tool(name, summary) {
            endBlock();
            log(`• ${clean(name)} ${clean(summary).slice(0, 200)}\n`);
        },
        toolResult(_name, text, isError) {
            if (isError)
                log(`  ${clean(text).split("\n").slice(0, 6).join("\n  ")}\n`);
        },
        notice(text) {
            endBlock();
            log(`${clean(text)}\n`);
        },
        usage(u, agent) {
            endBlock();
            log(dim(`[${agent ? `${agent}: ` : ""}${u.input} in (${u.cached} cached), ${u.output} out]\n`));
        },
        async approve(req) {
            endBlock();
            log(`Declined, because nobody can be asked: ${req.action} ${clean(req.resource)}\n`);
            return "no";
        },
    };
}
