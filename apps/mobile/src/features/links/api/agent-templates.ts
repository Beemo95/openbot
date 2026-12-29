import { OPENBOT_AGENT_TEMPLATE_ORIGIN } from "@openbot/contracts/agent-template-links";
import { type AgentTemplateDetail, decodeAgentTemplateDetail } from "@openbot/contracts/ipc";
import { fetch } from "@/features/support/model/logged-fetch";
import { withRequestTimeout } from "@/shared/lib/request-timeout";
import { currentText } from "@/shared/lib/text";

export class AgentTemplateNotFoundError extends Error {
  constructor() {
    super(currentText().t("mobile.link.template.notFound.description"));
  }
}

export async function loadAgentTemplate(templateId: string, signal?: AbortSignal): Promise<AgentTemplateDetail> {
  return withRequestTimeout(async (signal) => {
    const response = await fetch(
      new URL(`/v1/agent-templates/${encodeURIComponent(templateId)}`, OPENBOT_AGENT_TEMPLATE_ORIGIN).toString(),
      {
        credentials: "omit",
        signal,
      },
    );
    if (response.status === 404) throw new AgentTemplateNotFoundError();
    if (!response.ok) throw new Error(currentText().t("mobile.link.template.error.loadFailed"));
    const detail = decodeAgentTemplateDetail(await response.json());
    if (detail.id !== templateId) throw new Error(currentText().t("mobile.link.template.error.loadFailed"));
    return detail;
  }, signal);
}
