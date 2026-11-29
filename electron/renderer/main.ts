import { marked } from "marked";
import DOMPurify from "dompurify";
import { createApprovalPanel } from "./approvals.ts";
import type { AgentState, SessionStatus } from "../shared/ipc.ts";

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
const approvalPanel = api
    ? createApprovalPanel(api, get("approval-panel"), get("approval-list"), get("approval-count"))
    : undefined;
const setup = get("setup");
const selectedPath = get("selected-path");
const directoryHint = get("directory-hint");
const browseButton = get<HTMLButtonElement>("browse-directory");
const resetButton = get<HTMLButtonElement>("reset-directory");
const startButton = get<HTMLButtonElement>("start-session");
const startLabel = get("start-label");
const setupError = get("setup-error");
const activeDirectory = get("active-directory");
const activePath = get("active-path");
const sessionEmpty = get("session-empty");
const sessionCard = get("session-card");
const sessionName = get("session-name");
let defaultDirectory: string | undefined;
let customDirectory: string | undefined;
let sessionStarted = false;
let starting = false;
let choosing = false;
let state: AgentState = "not-started";
let sending = false;
let statusInFlight = false;
let statusGeneration = 0;

function updateButton(): void {
    sendButton.disabled = !sessionStarted || sending || state !== "idle" || !prompt.value.trim();
}

function showState(next: AgentState): void {
    state = next;
    const visibleState = sending && next === "idle" ? "running" : next;
    connection.dataset.state = visibleState;
    connectionText.textContent = ({"not-started": "Not started", starting: "Starting…", idle: "Connected", running: "Working…", error: "Disconnected", stopping: "Closing…"})[visibleState];
    agent.textContent = `Agent: ${visibleState}`;
    updateButton();
    updateSetup();
}

function updateSetup(): void {
    const locked = sessionStarted || starting || choosing || state === "starting" || state === "stopping";
    browseButton.disabled = locked || !api || !defaultDirectory;
    resetButton.disabled = locked;
    resetButton.hidden = customDirectory === undefined;
    startButton.disabled = locked || !api || !defaultDirectory;
    startLabel.textContent = starting || state === "starting" ? "Запуск сессии…" : "Начать сессию";
    const directory = customDirectory ?? defaultDirectory ?? "workspace";
    selectedPath.textContent = directory;
    selectedPath.title = directory;
    directoryHint.textContent = customDirectory === undefined ? "Папка проекта по умолчанию" : "Пользовательская директория";
}

function showSetupError(error?: unknown): void {
    setupError.hidden = error === undefined;
    setupError.textContent = error === undefined ? "" : error instanceof Error ? error.message : String(error);
}

function activateSession(directory: string): void {
    const firstActivation = !sessionStarted;
    sessionStarted = true;
    setup.hidden = true;
    messages.hidden = false;
    composer.hidden = false;
    sessionEmpty.hidden = true;
    sessionCard.hidden = false;
    activeDirectory.hidden = false;
    activePath.textContent = directory;
    activePath.title = directory;
    sessionName.textContent = directory.split(/[\\/]/).filter(Boolean).pop() ?? directory;
    sessionName.title = directory;
    if (firstActivation) {
        resizePrompt();
        prompt.focus();
    }
}

function applyStatus(status: SessionStatus): void
{
    approvalPanel?.apply(status.approvals);

    defaultDirectory = status.defaultWorkingDirectory;
    if (status.workingDirectory !== null) activateSession(status.workingDirectory);
    showState(status.state);
}

async function chooseDirectory(): Promise<void> {
    if (!api || browseButton.disabled) return;
    choosing = true;
    showSetupError();
    updateSetup();
    try {
        const directory = await api.chooseDirectory();
        if (directory !== null) customDirectory = directory;
    } catch (error) {
        showSetupError(error);
    } finally {
        choosing = false;
        updateSetup();
    }
}

async function startSession(): Promise<void> {
    if (!api || startButton.disabled) return;
    starting = true;
    statusGeneration++;
    showSetupError();
    showState("starting");
    try {
        const directory = await api.start(customDirectory);
        activateSession(directory);
        showState("idle");
    } catch (error) {
        showSetupError(error);
        showState("error");
    } finally {
        starting = false;
        updateSetup();
        void refreshStatus();
    }
}

async function refreshStatus(): Promise<void> {
    if (statusInFlight || starting) return;
    statusInFlight = true;
    const generation = statusGeneration;
    try {
        if (!api) {
            showState("error");
            showSetupError("Electron API недоступен. Откройте приложение через npm run ui.");
            return;
        }
        const status = await api.status();
        if (!starting && generation === statusGeneration) applyStatus(status);
    } catch {
        if (!starting && generation === statusGeneration) {
            showState("error");
            if (!sessionStarted) showSetupError("Не удалось получить состояние приложения.");
        }
    }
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
    if (!api || !sessionStarted || sending || state !== "idle" || !value.trim()) return;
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

browseButton.addEventListener("click", () => { void chooseDirectory(); });
resetButton.addEventListener("click", () => {
    if (resetButton.disabled) return;
    customDirectory = undefined;
    showSetupError();
    updateSetup();
});
startButton.addEventListener("click", () => { void startSession(); });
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
updateSetup();
updateButton();
void refreshStatus();
const timer = window.setInterval(() => { void refreshStatus(); }, 1000);
window.addEventListener("pagehide", () =>
{
    window.clearInterval(timer);
    approvalPanel?.unsubscribe();
}, { once: true });
