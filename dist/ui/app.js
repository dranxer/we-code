import { Box, Static, Text, useAnimation, useInput, usePaste } from "ink";
import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { formatCost } from "../cost.js";
import { matchFiles } from "../mentions.js";
import { clean } from "../text.js";
import { backspace, complete, completionAt, deleteToStart, deleteWord, EMPTY, end, home, insert, left, right } from "./editor.js";
export const COMMANDS = {
    "/plan": "explore and plan, edits blocked",
    "/build": "make changes",
    "/undo": "revert the last turn's file edits",
    "/clear": "clear the screen (keeps session)",
    "/cost": "show session tokens and estimated cost",
    "/new": "start a new session",
    "/sessions": "open an earlier session",
    "/model": "choose a model",
    "/agents": "list helper agents",
    "/help": "keys and commands",
    "/exit": "quit",
};
/** A key pressed just as a question appears was probably meant for something else. */
const ANSWER_DELAY_MS = 400;
const DIFF_COLOR = { "+": "green", "-": "red", "@": "cyan", " ": undefined };
function ItemView({ item }) {
    switch (item.kind) {
        case "user":
            return h(Box, { marginTop: 1 }, h(Text, { bold: true, color: "blue" }, "> "), h(Text, { bold: true }, item.text));
        case "tool":
            return h(Text, null, h(Text, { color: "cyan" }, `• ${item.name} `), item.text);
        case "diff":
            return h(Box, { flexDirection: "column", marginLeft: 2 }, item.lines.map((l, i) => h(Text, { key: i, color: DIFF_COLOR[l.mark], dimColor: l.mark === " " }, `${l.mark} ${l.text}`)));
        case "result":
        case "error":
            return h(Box, { marginLeft: 2 }, h(Text, item.kind === "error" ? { color: "red" } : { dimColor: true }, item.text));
        case "thinking":
            return h(Text, { dimColor: true, italic: true }, item.text || " ");
        case "notice":
            return h(Text, { color: "yellow" }, item.text);
        default:
            return h(Text, null, item.text || " ");
    }
}
function Working({ since }) {
    const { frame } = useAnimation({ interval: 120 });
    const seconds = Math.floor((Date.now() - since) / 1000);
    return h(Text, { color: "magenta" }, `${"⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[frame % 10]} working ${seconds}s`, h(Text, { dimColor: true }, "  esc to interrupt"));
}
function Ask({ ask }) {
    const shown = useRef(Date.now());
    useInput((input, key) => {
        if (Date.now() - shown.current < ANSWER_DELAY_MS)
            return;
        if (input === "y")
            ask.answer("once");
        else if (input === "n" || key.escape)
            ask.answer("no");
        else if (input === "a" && ask.always)
            ask.answer("always");
    });
    return h(Box, { borderStyle: "round", borderColor: "yellow", paddingX: 1, flexDirection: "column" }, h(Text, null, h(Text, { bold: true, color: "yellow" }, `Allow ${ask.action}? `), ask.resource), h(Text, null, h(Text, { bold: true }, "y"), " yes   ", h(Text, { bold: true }, "n"), " no", ask.always ? h(Text, null, "   ", h(Text, { bold: true }, "a"), ` always: ${ask.always}`) : ""));
}
/** Keeps the selected row in view in a list longer than the screen area. */
const windowed = (list, selected, size) => {
    const start = Math.max(0, Math.min(selected - Math.floor(size / 2), list.length - size));
    return list.slice(start, start + size).map((value, i) => ({ value, selected: start + i === selected }));
};
function Picker({ picker }) {
    const [filter, setFilter] = useState("");
    const [index, setIndex] = useState(0);
    const found = picker.choices.filter((c) => `${c.label} ${c.hint ?? ""}`.toLowerCase().includes(filter.toLowerCase()));
    const selected = Math.min(index, Math.max(0, found.length - 1));
    useInput((input, key) => {
        if (key.escape)
            picker.pick(undefined);
        else if (key.return)
            picker.pick(found[selected]?.value);
        else if (key.upArrow)
            setIndex(Math.max(0, selected - 1));
        else if (key.downArrow)
            setIndex(Math.min(found.length - 1, selected + 1));
        else if (key.backspace || key.delete)
            setFilter((f) => f.slice(0, -1));
        else if (input && !key.ctrl && !key.meta && !key.tab) {
            setFilter((f) => f + clean(input));
            setIndex(0);
        }
    });
    return h(Box, { borderStyle: "round", paddingX: 1, flexDirection: "column" }, h(Text, { bold: true }, picker.title, h(Text, { dimColor: true }, `  ${filter ? `filter: ${filter}` : "type to filter"}, enter to choose, esc to cancel`)), found.length ? null : h(Text, { dimColor: true }, "Nothing matches."), windowed(found, selected, 10).map(({ value: c, selected: on }) => h(Text, { key: c.value, inverse: on, wrap: "truncate" }, `${c.label}${c.hint ? `  ${c.hint}` : ""}`)));
}
function Prompt({ state, actions }) {
    const [editor, setEditorState] = useState(EMPTY);
    // Several keys can arrive before React renders again, so the latest value lives in a ref.
    const latest = useRef(editor);
    const setEditor = (e) => { latest.current = e; setEditorState(e); };
    const [index, setIndex] = useState(0);
    const [closed, setClosed] = useState();
    const past = useRef([]);
    const at = useRef(0);
    const suggest = (e) => {
        const completion = e.text === closed ? undefined : completionAt(e);
        if (!completion)
            return { completion, options: [] };
        const options = completion.kind === "file" ? matchFiles(state.files, completion.query) : Object.keys(COMMANDS).filter((c) => c.startsWith(completion.query));
        return { completion, options };
    };
    const submit = (text) => {
        if (!text.trim())
            return;
        past.current.push(text);
        at.current = past.current.length;
        setEditor(EMPTY);
        actions.submit(text.trim());
    };
    const recall = (step) => {
        at.current = Math.max(0, Math.min(past.current.length, at.current + step));
        const text = past.current[at.current] ?? "";
        setEditor({ text, cursor: text.length });
    };
    usePaste((text) => setEditor(insert(latest.current, clean(text.replace(/\r\n?/g, "\n")))));
    useInput((input, key) => {
        const e = latest.current;
        const { completion, options } = suggest(e);
        const option = options[Math.min(index, options.length - 1)];
        if (key.ctrl) {
            if (input === "c")
                return e.text ? setEditor(EMPTY) : actions.exit();
            if (input === "d")
                return e.text ? undefined : actions.exit();
            if (input === "j")
                return setEditor(insert(e, "\n"));
            if (input === "a")
                return setEditor(home(e));
            if (input === "e")
                return setEditor(end(e));
            if (input === "w")
                return setEditor(deleteWord(e));
            if (input === "u")
                return setEditor(deleteToStart(e));
            return;
        }
        if (key.return) {
            if (completion && option && completion.query !== option) {
                const next = complete(e, completion, option);
                return completion.kind === "command" ? submit(next.text) : setEditor(next);
            }
            return key.meta || key.shift ? setEditor(insert(e, "\n")) : submit(e.text);
        }
        if (key.tab)
            return completion && option ? setEditor(complete(e, completion, option)) : actions.toggleMode();
        if (key.escape)
            return setClosed(e.text);
        if (key.upArrow)
            return options.length ? setIndex(Math.max(0, index - 1)) : recall(-1);
        if (key.downArrow)
            return options.length ? setIndex(Math.min(options.length - 1, index + 1)) : recall(1);
        setIndex(0);
        if (key.leftArrow)
            return setEditor(left(e));
        if (key.rightArrow)
            return setEditor(right(e));
        if (key.home)
            return setEditor(home(e));
        if (key.end)
            return setEditor(end(e));
        // Many terminals send the "delete" code for the backspace key.
        if (key.backspace || key.delete)
            return setEditor(key.meta ? deleteWord(e) : backspace(e));
        if (!input || key.meta)
            return;
        // Fast typing can deliver text and Enter together.
        const enter = input.search(/[\r\n]/);
        if (enter < 0)
            setEditor(insert(e, clean(input)));
        else
            submit(insert(e, clean(input.slice(0, enter))).text);
    });
    const { completion, options } = suggest(editor);
    const selected = Math.min(index, options.length - 1);
    const { text, cursor } = editor;
    const under = text[cursor] === "\n" || cursor >= text.length ? " " : [...text.slice(cursor)][0];
    const after = under === " " && text[cursor] !== " " ? text.slice(cursor) : text.slice(cursor + under.length);
    return h(Box, { flexDirection: "column" }, h(Box, { borderStyle: "round", borderColor: state.mode === "plan" ? "yellow" : "blue", paddingX: 1 }, h(Text, null, text.slice(0, cursor), h(Text, { inverse: true }, under), after, text ? "" : h(Text, { dimColor: true }, "Ask for a change. @ adds a file, / lists commands"))), completion ? options.map((o, i) => h(Text, { key: o, inverse: i === selected, wrap: "truncate" }, `  ${clean(o)}${completion.kind === "command" ? `  ${COMMANDS[o]}` : ""}`)) : null);
}
const short = (n) => (n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`);
export function App({ store, actions }) {
    const state = useSyncExternalStore(store.subscribe, store.snapshot);
    const { live, ask, picker, busySince, context } = state;
    useInput((input, key) => {
        if ((key.ctrl && input === "c") || (key.escape && !ask))
            actions.interrupt();
    }, { isActive: busySince !== undefined });
    useEffect(() => () => actions.interrupt(), []);
    const status = [
        state.mode,
        state.model,
        context && `context ${short(context.input + context.output)} (${short(context.cached)} cached)`,
        state.totals.cost !== undefined && formatCost(state.totals.cost),
    ].filter(Boolean).join("  ·  ");
    return h(Box, { flexDirection: "column" }, h(Static, { items: state.items, children: (item) => h(ItemView, { key: item.id, item }) }), live?.text ? h(ItemView, { item: { id: -1, kind: live.type, text: live.text } }) : null, ask ? h(Ask, { key: `${ask.action} ${ask.resource}`, ask })
        : picker ? h(Picker, { key: picker.title, picker })
            : busySince !== undefined ? h(Box, { marginTop: 1 }, h(Working, { since: busySince }))
                : h(Box, { marginTop: 1 }, h(Prompt, { state, actions })), h(Text, { dimColor: true, wrap: "truncate" }, ` ${status}${busySince === undefined && !picker ? "  ·  tab switches mode" : ""}`));
}
