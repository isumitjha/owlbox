import { redact } from "../text.ts";
import { type SlackClient, SlackError } from "./api.ts";

// A Socket Mode connection (https://docs.slack.dev/apis/events-api/using-socket-mode): owlbox
// asks apps.connections.open for a WebSocket URL with the app-level token, acknowledges every
// envelope at once, and then handles envelopes one at a time, in order. Slack refreshes
// connections every few hours and announces it with a "disconnect" message.

/** The part of a WebSocket owlbox uses; Node's global WebSocket, or a fake in tests. */
export interface SocketLike {
    send(data: string): void;
    close(): void;
    addEventListener(type: "message", fn: (ev: { data: unknown }) => void): void;
    addEventListener(type: "close" | "error" | "open", fn: () => void): void;
}

export interface SocketOptions {
    /** Slack's Web API with the app-level token (xapp-…). */
    app: SlackClient;
    open: (url: string) => SocketLike;
    onEnvelope: (envelope: unknown) => Promise<unknown>;
    log: (message: string) => void;
    state: { state: string };
}

const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];

export class SocketMode {
    private readonly o: SocketOptions;
    private socket: SocketLike | null = null;
    /** Connections being replaced; each closes once its successor has said hello. */
    private retiring: SocketLike[] = [];
    private stopped = false;
    private failures = 0;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private queue: Promise<unknown> = Promise.resolve();

    constructor(o: SocketOptions) {
        this.o = o;
    }

    /** Opens a connection; on failure, tries again later with growing pauses. */
    async connect(): Promise<void> {
        if (this.stopped) return;
        let url: string;
        try {
            const r = await this.o.app.call("apps.connections.open");
            url = String(r.url ?? "");
            if (!url.startsWith("wss://")) throw new SlackError("no_websocket_url");
        } catch (err) {
            const wait = err instanceof SlackError && err.retryAfter ? err.retryAfter * 1000 : null;
            this.o.log(
                `could not open a Socket Mode connection: ${redact((err as Error).message)}`,
            );
            this.retry(wait);
            return;
        }
        const socket = this.o.open(url);
        // During a refresh the old connection keeps delivering until the new one says hello.
        if (this.socket) this.retiring.push(this.socket);
        this.socket = socket;
        this.o.state.state = "connecting";
        socket.addEventListener("message", (ev) => this.receive(socket, ev.data));
        socket.addEventListener("close", () => {
            if (this.socket !== socket || this.stopped) return;
            this.socket = null;
            this.o.state.state = "disconnected";
            this.o.log(
                "the Socket Mode connection closed; events sent until it is back may be lost",
            );
            this.retry(null);
        });
        socket.addEventListener("error", () => this.o.log("the Socket Mode connection failed"));
    }

    private retry(wait: number | null): void {
        if (this.stopped) return;
        const delay =
            wait ?? (BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)] as number);
        this.failures++;
        this.o.state.state = "reconnecting";
        this.timer = setTimeout(() => void this.connect(), delay);
        this.timer.unref?.();
    }

    private receive(socket: SocketLike, data: unknown): void {
        let msg: Record<string, unknown>;
        try {
            msg = JSON.parse(String(data));
        } catch {
            this.o.log("ignored a Socket Mode message that is not JSON");
            return;
        }
        if (msg.type === "hello") {
            if (socket !== this.socket) return;
            if (this.failures > 0) this.o.log("the Socket Mode connection is back");
            this.failures = 0;
            this.o.state.state = "connected";
            for (const old of this.retiring.splice(0)) old.close();
            return;
        }
        if (msg.type === "disconnect") {
            if (socket === this.socket) void this.connect();
            return;
        }
        if (typeof msg.envelope_id !== "string") return;
        // Acknowledge first: Slack expects it within seconds and retries otherwise.
        socket.send(JSON.stringify({ envelope_id: msg.envelope_id }));
        this.queue = this.queue
            .then(() => this.o.onEnvelope(msg))
            .catch((err: unknown) =>
                this.o.log(`handling a Slack event failed: ${redact((err as Error).message)}`),
            );
    }

    /** Waits until every envelope received so far has been handled (for tests and shutdown). */
    idle(): Promise<unknown> {
        return this.queue;
    }

    stop(): void {
        this.stopped = true;
        if (this.timer) clearTimeout(this.timer);
        for (const s of [...this.retiring.splice(0), this.socket]) s?.close();
        this.socket = null;
        this.o.state.state = "stopped";
    }
}
