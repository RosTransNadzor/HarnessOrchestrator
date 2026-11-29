import type { ApprovalDecision } from "../../core/harness-service.ts";
import type { ApprovalSnapshot, HarnessAPI, PendingApproval } from "../shared/ipc.ts";

interface ApprovalCard
{
    element: HTMLElement;
    buttons: HTMLButtonElement[];
    error: HTMLElement;
    waiting: HTMLElement;
    submitting: boolean;
    responding: boolean;
}

const decisions: { value: ApprovalDecision; label: string; className: string }[] = [
    { value: "allowed-once", label: "Разрешить один раз", className: "allow" },
    { value: "rejected", label: "Отклонить", className: "reject" },
    { value: "cancelled", label: "Отменить запрос", className: "cancel" }
];

export function createApprovalPanel(
    api: HarnessAPI,
    panel: HTMLElement,
    list: HTMLElement,
    count: HTMLElement
)
{
    const cards = new Map<string, ApprovalCard>();
    let revision = -1;

    function updateCard(card: ApprovalCard): void
    {
        const disabled = card.submitting || card.responding;

        for (const button of card.buttons)
            button.disabled = disabled;

        card.waiting.hidden = !disabled;
    }

    async function respond(id: string, card: ApprovalCard, decision: ApprovalDecision): Promise<void>
    {
        if (cards.get(id) !== card || card.submitting || card.responding)
            return;

        card.submitting = true;
        card.error.hidden = true;
        updateCard(card);

        try
        {
            await api.respondApproval(id, decision);
        }
        catch
        {
            if (cards.get(id) !== card)
                return;

            card.submitting = false;
            card.error.textContent = "Не удалось передать решение. Проверяем состояние запроса…";
            card.error.hidden = false;
            updateCard(card);

            try
            {
                apply((await api.status()).approvals);
            }
            catch
            {
                // The regular status refresh will recover after reconnection.
            }
        }
    }

    function addField(container: HTMLElement, label: string, value: string): void
    {
        const name = document.createElement("dt");
        const text = document.createElement("dd");
        name.textContent = label;
        text.textContent = value;
        container.append(name, text);
    }

    function createCard(pending: PendingApproval): ApprovalCard
    {
        const request = pending.request;
        const element = document.createElement("article");
        element.className = "approval-card";

        const title = document.createElement("h3");
        title.textContent = request.toolName;

        const reason = document.createElement("p");
        reason.className = "approval-reason";
        reason.textContent = request.reason || "Причина не указана.";

        const details = document.createElement("dl");
        details.className = "approval-details";
        addField(details, "Сессия", request.sessionId);

        if (request.callId !== undefined)
            addField(details, "Вызов", request.callId);

        const actions = document.createElement("div");
        actions.className = "approval-actions";

        const error = document.createElement("p");
        error.className = "approval-error";
        error.setAttribute("role", "alert");
        error.hidden = true;

        const waiting = document.createElement("p");
        waiting.className = "approval-waiting";
        waiting.textContent = "Передача решения…";
        waiting.hidden = true;

        const card: ApprovalCard = {
            element,
            buttons: [],
            error,
            waiting,
            submitting: false,
            responding: pending.responding
        };

        for (const decision of decisions)
        {
            const button = document.createElement("button");
            button.type = "button";
            button.className = `approval-action ${decision.className}`;
            button.textContent = decision.label;
            button.addEventListener("click", (event) =>
            {
                if (event.isTrusted)
                    void respond(request.id, card, decision.value);
            });

            card.buttons.push(button);
            actions.append(button);
        }

        element.append(title, reason, details, actions, waiting, error);
        updateCard(card);

        return card;
    }

    function apply(snapshot: ApprovalSnapshot): void
    {
        if (snapshot.revision <= revision)
            return;

        revision = snapshot.revision;
        const activeIds = new Set(snapshot.pending.map((pending) => pending.request.id));

        for (const [id, card] of cards)
        {
            if (!activeIds.has(id))
            {
                card.element.remove();
                cards.delete(id);
            }
        }

        for (const pending of snapshot.pending)
        {
            const id = pending.request.id;
            let card = cards.get(id);

            if (!card)
            {
                card = createCard(pending);
                cards.set(id, card);
                list.append(card.element);
            }
            else
            {
                card.responding = pending.responding;
                updateCard(card);
            }
        }

        count.textContent = String(cards.size);
        panel.hidden = cards.size === 0;
    }

    const unsubscribe = api.onApprovals(apply);

    return { apply, unsubscribe };
}
