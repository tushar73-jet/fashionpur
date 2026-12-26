export type Msg91WhatsappConfig = {
  authKey: string;
  integratedNumber: string;
  cartTemplateName: string;
  removedTemplateName: string | null;
  languageCode: string;
};

export type WhatsappTemplateRequest = {
  toPhoneE164: string;
  templateName: string;
  parameters: string[];
  buttonUrlSuffix?: string | null;
};

export type WhatsappSendResult =
  | { ok: true; providerMessageId: string | null }
  | { ok: false; reason: string };

const MSG91_WHATSAPP_BULK_URL = "https://api.msg91.com/api/v5/whatsapp/whatsapp-outbound-message/bulk/";

export function getMsg91WhatsappConfig(env: NodeJS.ProcessEnv = process.env): Msg91WhatsappConfig | null {
  const authKey = env.MSG91_AUTH_KEY?.trim() || "";
  const integratedNumber = (env.MSG91_WHATSAPP_INTEGRATED_NUMBER ?? "").replace(/\D/g, "");
  const cartTemplateName = env.MSG91_WHATSAPP_CART_TEMPLATE?.trim() || "";
  const removedTemplateName = env.MSG91_WHATSAPP_REMOVED_TEMPLATE?.trim() || null;
  const languageCode = env.MSG91_WHATSAPP_TEMPLATE_LANG?.trim() || "en";
  if (!authKey || !integratedNumber || !cartTemplateName) return null;
  return { authKey, integratedNumber, cartTemplateName, removedTemplateName, languageCode };
}

export function sanitizeTemplateParam(value: string, maxLength = 120): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, maxLength) || "item";
}

export function buildMsg91WhatsappPayload(config: Msg91WhatsappConfig, input: WhatsappTemplateRequest) {
  const recipientDigits = input.toPhoneE164.replace(/\D/g, "");
  const components: Record<string, { type: "text"; value: string }> = {};
  input.parameters.forEach((param, idx) => {
    components[`body_${idx + 1}`] = {
      type: "text",
      value: sanitizeTemplateParam(param),
    };
  });
  if (input.buttonUrlSuffix) {
    components.button_1 = {
      type: "text",
      value: input.buttonUrlSuffix.trim().slice(0, 200),
    };
  }
  return {
    integrated_number: config.integratedNumber,
    content_type: "template",
    payload: {
      messaging_product: "whatsapp",
      type: "template",
      template: {
        name: input.templateName,
        language: {
          code: config.languageCode,
          policy: "deterministic",
        },
        namespace: undefined,
        to_and_components: [
          {
            to: [recipientDigits],
            components,
          },
        ],
      },
    },
  };
}

function extractMessageId(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const root = body as Record<string, unknown>;
  const data = root.data && typeof root.data === "object" ? (root.data as Record<string, unknown>) : null;
  const direct = [root.request_id, root.message_id, data?.request_id, data?.message_id, data?.id];
  const found = direct.find((value) => typeof value === "string" && value.trim().length > 0);
  return typeof found === "string" ? found.trim().slice(0, 200) : null;
}

/** Sends a single pre-approved WhatsApp template via MSG91's server-only API. */
export async function sendMsg91WhatsappTemplate(
  config: Msg91WhatsappConfig,
  input: WhatsappTemplateRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<WhatsappSendResult> {
  const recipientDigits = input.toPhoneE164.replace(/\D/g, "");
  if (!/^\d{8,15}$/.test(recipientDigits)) {
    return { ok: false, reason: "invalid_recipient_phone" };
  }

  try {
    const response = await fetchImpl(MSG91_WHATSAPP_BULK_URL, {
      method: "POST",
      headers: {
        authkey: config.authKey,
        "content-type": "application/json",
      },
      body: JSON.stringify(buildMsg91WhatsappPayload(config, input)),
    });
    const parsed = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok || parsed.status === "fail" || parsed.hasError === true) {
      const code = typeof parsed.status === "string" ? parsed.status : `http_${response.status}`;
      return { ok: false, reason: `msg91_rejected_${code}`.slice(0, 120) };
    }
    return { ok: true, providerMessageId: extractMessageId(parsed) };
  } catch {
    return { ok: false, reason: "msg91_network_error" };
  }
}
