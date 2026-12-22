import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { type CallResult, validate } from "./api.ts";
import type { Client } from "./client.ts";
import { ApiError } from "./errors.ts";
import { isChange, OPERATIONS, type Operation } from "./operations.ts";
import { VERSION } from "./version.ts";

// An MCP server over stdio (newline-delimited JSON-RPC 2.0). Its tools are the API operations,
// minus the ones that hand out secrets or answer with a file. Ticket text is written by
// customers and may try to steer an agent, so admin tools are offered only when asked for. Tools that change something are dry
// runs unless the call says `dryRun: false`.

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const toolName = (op: Operation) => op.name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

const TOOLS = OPERATIONS.filter(
    (op) => !op.secret && op.access !== "operator" && op.name !== "health",
);

function inputSchema(op: Operation) {
    const properties: Record<string, unknown> = {};
    for (const p of op.params) {
        properties[p.name] = {
            type: p.type,
            description: p.description,
            ...(p.enum ? { enum: [...p.enum] } : {}),
        };
    }
    if (isChange(op)) {
        properties.dryRun = {
            type: "boolean",
            default: true,
            description:
                "Show what would happen without changing anything. Set false to make the change.",
        };
    }
    return {
        type: "object",
        properties,
        required: op.params.filter((p) => p.required).map((p) => p.name),
        additionalProperties: false,
    };
}

type Message = {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
};

export class McpServer {
    private readonly client: Client;
    private readonly offered: Operation[];

    constructor(client: Client, o: { admin?: boolean } = {}) {
        this.client = client;
        this.offered = TOOLS.filter((op) => o.admin === true || op.access !== "admin");
    }

    tools() {
        return this.offered.map((op) => ({
            name: toolName(op),
            description: `${op.summary}.${isChange(op) ? " A dry run unless dryRun is false." : ""} Access: ${op.access}.`,
            inputSchema: inputSchema(op),
            annotations: { readOnlyHint: !isChange(op), destructiveHint: op.method === "DELETE" },
        }));
    }

    /** Answers one JSON-RPC message; null for notifications, which get no answer. */
    async handle(msg: Message): Promise<Record<string, unknown> | null> {
        const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id ?? null, result });
        const error = (code: number, message: string) => ({
            jsonrpc: "2.0",
            id: msg.id ?? null,
            error: { code, message },
        });
        if (msg.id === undefined) return null;
        switch (msg.method) {
            case "initialize": {
                const asked = String(msg.params?.protocolVersion ?? "");
                return reply({
                    protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
                    capabilities: { tools: {} },
                    serverInfo: { name: "owlbox", version: VERSION },
                });
            }
            case "ping":
                return reply({});
            case "tools/list":
                return reply({ tools: this.tools() });
            case "tools/call": {
                const name = String(msg.params?.name ?? "");
                const op = this.offered.find((o) => toolName(o) === name);
                if (op === undefined) return error(-32602, `unknown tool ${name}`);
                const args = {
                    ...((msg.params?.arguments as Record<string, unknown> | undefined) ?? {}),
                };
                if (isChange(op)) args.dryRun = args.dryRun !== false;
                let r: CallResult;
                try {
                    // Unknown names, types and enums are refused before a client builds a request.
                    validate(op, args, false);
                    r = await this.client.call(op.name, args);
                } catch (err) {
                    if (!(err instanceof ApiError)) throw err;
                    r = { status: err.status, data: { error: err.message } };
                }
                return reply({
                    content: [{ type: "text", text: JSON.stringify(r.data, null, 2) }],
                    isError: r.status >= 400,
                });
            }
            default:
                return error(-32601, `method not found: ${msg.method}`);
        }
    }
}

export async function serveStdio(
    server: McpServer,
    input: Readable,
    output: Writable,
): Promise<void> {
    const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
    for await (const line of lines) {
        if (line.trim() === "") continue;
        let msg: Message;
        try {
            msg = JSON.parse(line);
        } catch {
            output.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`,
            );
            continue;
        }
        const answer = await server.handle(msg).catch((err: unknown) => ({
            jsonrpc: "2.0",
            id: msg.id ?? null,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        }));
        if (answer !== null) output.write(`${JSON.stringify(answer)}\n`);
    }
}
