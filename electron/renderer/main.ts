import { marked } from "marked";
import DOMPurify from "dompurify";
import type { AgentState } from "../shared/ipc.ts";

function get<T extends HTMLElement>(id: string): T {
    const element = document.getElementById(id);
    if (!element) throw new Error(`Missing element: ${id}`);
    return element as T;
}

const messages = get("messages");
const prompt = get<HTMLTextAreaElement>("prompt");
const sendButton = get<HTMLButtonElement>("send");
const composer = get<HTMLFormElement>("composer");
const connection = get("connection");
const connectionText = get("connection-text");
const stats = get("stats");
const agent = get("agent");
const api = window.harness;
let state: AgentState = "starting";
let sending = false;
let statusInFlight = false;

function updateButton(): void {
    sendButton.disabled = sending || state !== "idle" || !prompt.value.trim();
}

function showState(next: AgentState): void {
    state = next;
    const visibleState = sending && next === "idle" ? "running" : next;
    connection.dataset.state = visibleState;
    connectionText.textContent = ({starting: "Starting…", idle: "Connected", running: "Working…", error: "Disconnected", stopping: "Closing…"})[visibleState];
    agent.textContent = `Agent: ${visibleState}`;
    updateButton();
}

async function refreshStatus(): Promise<void> {
    if (statusInFlight) return;
    statusInFlight = true;
    try { showState(api ? await api.status() : "error"); }
    catch { showState("error"); }
    finally { statusInFlight = false; }
}

function resizePrompt(): void {
    prompt.style.height = "auto";
    prompt.style.height = `${Math.min(200, Math.max(54, prompt.scrollHeight))}px`;
    updateButton();
}

function scrollDown(): void { messages.scrollTop = messages.scrollHeight; }

function appendMessage(role: "user" | "assistant", value: string) {
    document.getElementById("welcome")?.remove();
    const row = document.createElement("article");
    row.className = `message ${role}`;
    const content = document.createElement("div");
    content.className = "content";
    content.textContent = value;
    const meta = document.createElement("div");
    meta.className = "meta";
    if (role === "assistant") {
        const avatar = document.createElement("div");
        avatar.className = "avatar";
        avatar.textContent = "H";
        avatar.setAttribute("aria-hidden", "true");
        const body = document.createElement("div");
        body.className = "message-body";
        body.append(content, meta);
        row.append(avatar, body);
    } else { row.append(content); }
    messages.append(row);
    scrollDown();
    return { content, meta };
}

async function submit(): Promise<void> {
    const value = prompt.value;
    if (!api || sending || state !== "idle" || !value.trim()) return;
    sending = true;
    showState("running");
    appendMessage("user", value);
    prompt.value = "";
    resizePrompt();
    const response = appendMessage("assistant", "Агент выполняет запрос…");
    response.content.classList.add("pending");
    try {
        const result = await api.send(value);
        const html = marked.parse(result.text || "Ответ без текста.", { async: false, breaks: true });
        response.content.innerHTML = DOMPurify.sanitize(html, {
            ALLOWED_TAGS: ["p", "br", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "strong", "em", "del", "code", "pre", "blockquote", "hr", "table", "thead", "tbody", "tr", "th", "td", "a"],
            ALLOWED_ATTR: ["href", "title", "start"],
            ALLOW_DATA_ATTR: false
        });
        const seconds = (result.durationMs / 1000).toFixed(2);
        response.meta.textContent = `${result.eventCount} событий · ${seconds} сек. · ${result.finishReason}`;
        stats.textContent = `События: ${result.eventCount}`;
    } catch (error) {
        response.content.textContent = error instanceof Error ? error.message : String(error);
        response.content.classList.add("error-text");
    } finally {
        response.content.classList.remove("pending");
        sending = false;
        await refreshStatus();
        scrollDown();
    }
}

composer.addEventListener("submit", (event) => { event.preventDefault(); void submit(); });
prompt.addEventListener("input", resizePrompt);
prompt.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void submit();
    }
});
messages.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest("a");
    if (!link) return;
    event.preventDefault();
    const href = link.getAttribute("href");
    if (event.isTrusted && href && /^https?:\/\//i.test(href)) {
        void api?.openLink(href).catch(console.error);
    }
});
resizePrompt();
void refreshStatus();
const timer = window.setInterval(() => { void refreshStatus(); }, 1000);
window.addEventListener("pagehide", () => window.clearInterval(timer), { once: true });
