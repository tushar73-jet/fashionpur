import type { ActionFunctionArgs } from "react-router";
import { handleOrderWebhookRequest } from "../services/shopify-order-webhook.server";

export const action = async ({ request }: ActionFunctionArgs) => handleOrderWebhookRequest(request);
