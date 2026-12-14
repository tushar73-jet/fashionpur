import prisma from "../db.server";
import type { CustomerAddressRecord, CustomerIdentity, CustomerOrderSummary, IdentityGateway } from "./identity.server";
import { normalizePhone } from "./identity.server";

export type ShopifySyncStatus =
  | "linked"
  | "no_store_session"
  | "missing_scopes"
  | "ambiguous_match"
  | "error";

export type ShopifySyncResult = {
  status: ShopifySyncStatus;
  shopifyCustomerId: string | null;
  ordersSynced: number;
  addressesSynced: number;
  message?: string;
};

type AdminGraphql = (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response>;

type AdminSessionContext = {
  shop: string;
  scope: string | null;
  graphql: AdminGraphql;
};

type ShopifyCustomerNode = {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  defaultPhoneNumber?: { phoneNumber?: string | null } | null;
  defaultAddress?: { id: string } | null;
  addresses?: Array<{
    id: string;
    name?: string | null;
    firstName?: string | null;
    lastName?: string | null;
    phone?: string | null;
    address1?: string | null;
    address2?: string | null;
    city?: string | null;
    province?: string | null;
    zip?: string | null;
    countryCodeV2?: string | null;
  }>;
  orders?: {
    edges?: Array<{
      node?: {
        id: string;
        name: string;
        createdAt: string;
        displayFinancialStatus?: string | null;
        displayFulfillmentStatus?: string | null;
        statusPageUrl?: string | null;
        totalPriceSet?: { shopMoney?: { amount?: string | null; currencyCode?: string | null } | null } | null;
        fulfillments?: Array<{ trackingInfo?: Array<{ url?: string | null }> }>;
      };
    }>;
  };
};

const CUSTOMER_FIELDS_FRAGMENT = `
  id
  firstName
  lastName
  defaultPhoneNumber { phoneNumber }
  defaultAddress { id }
  addresses(first: 20) {
    id
    name
    firstName
    lastName
    phone
    address1
    address2
    city
    province
    zip
    countryCodeV2
  }
`;

const CUSTOMER_WITH_ORDERS_QUERY = `#graphql
  query FashionpurCustomerWithOrders($id: ID!) {
    customer(id: $id) {
      ${CUSTOMER_FIELDS_FRAGMENT}
      orders(first: 20, sortKey: CREATED_AT, reverse: true) {
        edges {
          node {
            id
            name
            createdAt
            displayFinancialStatus
            displayFulfillmentStatus
            statusPageUrl
            totalPriceSet {
              shopMoney {
                amount
                currencyCode
              }
            }
            fulfillments(first: 5) {
              trackingInfo(first: 1) {
                url
              }
            }
          }
        }
      }
    }
  }
`;

const CUSTOMER_ADDRESSES_ONLY_QUERY = `#graphql
  query FashionpurCustomerAddresses($id: ID!) {
    customer(id: $id) {
      ${CUSTOMER_FIELDS_FRAGMENT}
    }
  }
`;

const FIND_CUSTOMERS_BY_PHONE_QUERY = `#graphql
  query FashionpurFindCustomerByPhone($query: String!) {
    customers(first: 10, query: $query) {
      edges {
        node {
          ${CUSTOMER_FIELDS_FRAGMENT}
        }
      }
    }
  }
`;

const CREATE_CUSTOMER_MUTATION = `#graphql
  mutation FashionpurCustomerCreate($input: CustomerInput!) {
    customerCreate(input: $input) {
      customer {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const CREATE_ADDRESS_MUTATION = `#graphql
  mutation FashionpurCustomerAddressCreate($customerId: ID!, $address: MailingAddressInput!, $setAsDefault: Boolean) {
    customerAddressCreate(customerId: $customerId, address: $address, setAsDefault: $setAsDefault) {
      customerAddress {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const UPDATE_ADDRESS_MUTATION = `#graphql
  mutation FashionpurCustomerAddressUpdate($customerId: ID!, $id: ID!, $address: MailingAddressInput!, $setAsDefault: Boolean) {
    customerAddressUpdate(customerId: $customerId, id: $id, address: $address, setAsDefault: $setAsDefault) {
      customerAddress {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const DELETE_ADDRESS_MUTATION = `#graphql
  mutation FashionpurCustomerAddressDelete($customerId: ID!, $id: ID!) {
    customerAddressDelete(customerId: $customerId, id: $id) {
      deletedAddressId
      userErrors {
        field
        message
      }
    }
  }
`;

function hasScope(scopeString: string | null | undefined, required: string): boolean {
  if (!scopeString) return false;
  return scopeString.split(/[,\s]+/).map((s) => s.trim()).includes(required);
}

function isProtectedDataOrAccessError(errors: unknown): boolean {
  const text = JSON.stringify(errors ?? "").toLowerCase();
  return /access_denied|protected customer data|not approved|missing scope|unauthorized/.test(text);
}

function splitName(fullName: string | null | undefined): { firstName?: string; lastName?: string } {
  const cleaned = fullName?.trim();
  if (!cleaned) return {};
  const parts = cleaned.split(/\s+/);
  if (parts.length === 1) return { firstName: parts[0] };
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
}

function mapShopifyAddresses(node: ShopifyCustomerNode): Array<Omit<CustomerAddressRecord, "id">> {
  const defaultId = node.defaultAddress?.id ?? null;
  return (node.addresses ?? [])
    .filter((addr) => addr.id && addr.address1 && addr.city && addr.zip && addr.countryCodeV2)
    .map((addr) => ({
      shopifyAddressId: addr.id,
      recipientName: (addr.name || [addr.firstName, addr.lastName].filter(Boolean).join(" ") || "Recipient").slice(0, 120),
      phone: addr.phone ? (normalizePhone(addr.phone, addr.countryCodeV2)?.e164 ?? addr.phone) : null,
      address1: addr.address1!,
      address2: addr.address2 ?? null,
      city: addr.city!,
      province: addr.province ?? null,
      postalCode: addr.zip!,
      countryCode: addr.countryCodeV2!.toUpperCase(),
      isDefault: defaultId === addr.id,
    }));
}

function mapShopifyOrders(node: ShopifyCustomerNode): Array<Omit<CustomerOrderSummary, "id">> {
  const edges = node.orders?.edges ?? [];
  return edges
    .map((edge) => edge.node)
    .filter((order): order is NonNullable<typeof order> => Boolean(order?.id && order?.name))
    .map((order) => {
      const tracking = order.fulfillments?.flatMap((f) => f.trackingInfo ?? []).find((t) => t.url)?.url ?? null;
      const safeTracking = tracking && tracking.startsWith("https://")
        ? tracking
        : order.statusPageUrl && order.statusPageUrl.startsWith("https://")
          ? order.statusPageUrl
          : null;
      const amountRaw = order.totalPriceSet?.shopMoney?.amount;
      const amount = amountRaw != null && Number.isFinite(Number(amountRaw)) ? Number(amountRaw) : null;
      return {
        shopifyOrderId: order.id,
        orderName: order.name,
        financialStatus: order.displayFinancialStatus ?? null,
        fulfillmentStatus: order.displayFulfillmentStatus ?? null,
        trackingUrl: safeTracking,
        totalAmount: amount,
        currencyCode: order.totalPriceSet?.shopMoney?.currencyCode ?? null,
        orderedAt: new Date(order.createdAt),
      };
    });
}

async function defaultAdminResolver(): Promise<AdminSessionContext | null> {
  if (!process.env.DATABASE_URL) return null;
  const preferredShop = process.env.SHOPIFY_STORE_DOMAIN?.trim();
  const offline = await prisma.session.findFirst({
    where: { isOnline: false, ...(preferredShop ? { shop: preferredShop } : {}) },
    orderBy: { expires: "desc" },
  });
  if (!offline) return null;
  const { unauthenticated } = await import("../shopify.server");
  const { admin, session } = await unauthenticated.admin(offline.shop);
  return {
    shop: session.shop,
    scope: session.scope ?? offline.scope ?? null,
    graphql: (query, options) => admin.graphql(query, options),
  };
}

async function runGraphql<T>(graphql: AdminGraphql, query: string, variables: Record<string, unknown>) {
  const response = await graphql(query, { variables });
  const payload = await response.json().catch(() => ({})) as { data?: T; errors?: unknown };
  return { ok: response.ok, status: response.status, data: payload.data, errors: payload.errors };
}

/**
 * Links a verified Fashionpur identity to at most one exact phone-matched Shopify customer,
 * preventing duplicate creation and email-based account takeover.
 */
export async function syncIdentityWithShopify(
  identity: CustomerIdentity,
  service: IdentityGateway,
  resolveAdmin: () => Promise<AdminSessionContext | null> = defaultAdminResolver,
): Promise<ShopifySyncResult> {
  try {
    const adminCtx = await resolveAdmin();
    if (!adminCtx) {
      return { status: "no_store_session", shopifyCustomerId: identity.shopifyCustomerId, ordersSynced: 0, addressesSynced: 0 };
    }
    if (!hasScope(adminCtx.scope, "read_customers")) {
      return { status: "missing_scopes", shopifyCustomerId: identity.shopifyCustomerId, ordersSynced: 0, addressesSynced: 0, message: "read_customers scope not granted." };
    }

    let shopifyCustomerId = identity.shopifyCustomerId;
    let customerNode: ShopifyCustomerNode | null = null;
    let ordersMissingScope = false;

    const fetchCustomer = async (id: string) => {
      const canReadOrders = hasScope(adminCtx.scope, "read_orders");
      const query = canReadOrders ? CUSTOMER_WITH_ORDERS_QUERY : CUSTOMER_ADDRESSES_ONLY_QUERY;
      const res = await runGraphql<{ customer?: ShopifyCustomerNode | null }>(adminCtx.graphql, query, { id });
      if (res.errors && isProtectedDataOrAccessError(res.errors)) {
        if (canReadOrders) {
          ordersMissingScope = true;
          const fallback = await runGraphql<{ customer?: ShopifyCustomerNode | null }>(adminCtx.graphql, CUSTOMER_ADDRESSES_ONLY_QUERY, { id });
          if (fallback.errors && isProtectedDataOrAccessError(fallback.errors)) return { accessDenied: true as const, node: null };
          return { accessDenied: false as const, node: fallback.data?.customer ?? null };
        }
        return { accessDenied: true as const, node: null };
      }
      if (!canReadOrders) ordersMissingScope = true;
      return { accessDenied: false as const, node: res.data?.customer ?? null };
    };

    if (shopifyCustomerId) {
      const existing = await fetchCustomer(shopifyCustomerId);
      if (existing.accessDenied) {
        return { status: "missing_scopes", shopifyCustomerId, ordersSynced: 0, addressesSynced: 0 };
      }
      if (existing.node) {
        const remoteE164 = existing.node.defaultPhoneNumber?.phoneNumber
          ? normalizePhone(existing.node.defaultPhoneNumber.phoneNumber)?.e164
          : null;
        if (remoteE164 && remoteE164 !== identity.phone) {
          console.warn("Shopify customer phone mismatch detected during sync", { identityId: identity.id });
          return { status: "ambiguous_match", shopifyCustomerId: null, ordersSynced: 0, addressesSynced: 0 };
        }
        customerNode = existing.node;
      } else {
        shopifyCustomerId = null;
      }
    }

    if (!customerNode) {
      const digits = identity.phone.replace(/^\+/, "");
      const searchRes = await runGraphql<{ customers?: { edges?: Array<{ node?: ShopifyCustomerNode }> } }>(
        adminCtx.graphql,
        FIND_CUSTOMERS_BY_PHONE_QUERY,
        { query: `phone:${identity.phone} OR phone:${digits}` },
      );
      if (searchRes.errors && isProtectedDataOrAccessError(searchRes.errors)) {
        return { status: "missing_scopes", shopifyCustomerId: null, ordersSynced: 0, addressesSynced: 0 };
      }
      const candidates = (searchRes.data?.customers?.edges ?? [])
        .map((e) => e.node)
        .filter((n): n is ShopifyCustomerNode => Boolean(n?.id))
        .filter((n) => {
          const remote = n.defaultPhoneNumber?.phoneNumber ? normalizePhone(n.defaultPhoneNumber.phoneNumber)?.e164 : null;
          return remote === identity.phone;
        });

      if (candidates.length > 1) {
        console.warn("Multiple Shopify customers matched verified phone; skipping auto-link", { identityId: identity.id, count: candidates.length });
        return { status: "ambiguous_match", shopifyCustomerId: null, ordersSynced: 0, addressesSynced: 0 };
      }

      if (candidates.length === 1) {
        shopifyCustomerId = candidates[0].id;
        await service.setShopifyCustomerId(identity.id, shopifyCustomerId);
        const refreshed = await fetchCustomer(shopifyCustomerId);
        customerNode = refreshed.node ?? candidates[0];
      } else if (hasScope(adminCtx.scope, "write_customers")) {
        const names = splitName(identity.name);
        const created = await runGraphql<{ customerCreate?: { customer?: { id: string } | null; userErrors?: Array<{ field?: string[]; message?: string }> } }>(
          adminCtx.graphql,
          CREATE_CUSTOMER_MUTATION,
          { input: { phone: identity.phone, ...names } },
        );
        if (created.errors && isProtectedDataOrAccessError(created.errors)) {
          return { status: "missing_scopes", shopifyCustomerId: null, ordersSynced: 0, addressesSynced: 0 };
        }
        const createdId = created.data?.customerCreate?.customer?.id ?? null;
        if (createdId) {
          shopifyCustomerId = createdId;
          await service.setShopifyCustomerId(identity.id, createdId);
          const refreshed = await fetchCustomer(createdId);
          customerNode = refreshed.node;
        }
      } else {
        return { status: "missing_scopes", shopifyCustomerId: null, ordersSynced: 0, addressesSynced: 0, message: "write_customers scope required to create customer." };
      }
    }

    let addressesSynced = 0;
    let ordersSynced = 0;
    if (customerNode) {
      const addresses = mapShopifyAddresses(customerNode);
      if (addresses.length > 0) {
        await service.upsertSyncedAddresses(identity.id, addresses);
        addressesSynced = addresses.length;
      }
      const orders = mapShopifyOrders(customerNode);
      if (orders.length > 0) {
        await service.upsertSyncedOrders(identity.id, orders);
        ordersSynced = orders.length;
      }
    }

    return {
      status: ordersMissingScope ? "missing_scopes" : "linked",
      shopifyCustomerId: shopifyCustomerId ?? null,
      ordersSynced,
      addressesSynced,
    };
  } catch (error) {
    console.warn("Shopify customer sync failed safely", { message: error instanceof Error ? error.message : "unknown" });
    return { status: "error", shopifyCustomerId: identity.shopifyCustomerId, ordersSynced: 0, addressesSynced: 0 };
  }
}

export async function syncAddressToShopify(
  identity: CustomerIdentity,
  address: CustomerAddressRecord,
  mode: "upsert" | "delete" | "default",
  resolveAdmin: () => Promise<AdminSessionContext | null> = defaultAdminResolver,
): Promise<{ shopifyAddressId: string | null; synced: boolean }> {
  if (!identity.shopifyCustomerId) return { shopifyAddressId: address.shopifyAddressId, synced: false };
  try {
    const adminCtx = await resolveAdmin();
    if (!adminCtx || !hasScope(adminCtx.scope, "write_customers")) {
      return { shopifyAddressId: address.shopifyAddressId, synced: false };
    }
    if (mode === "delete") {
      if (!address.shopifyAddressId) return { shopifyAddressId: null, synced: false };
      await runGraphql(adminCtx.graphql, DELETE_ADDRESS_MUTATION, {
        customerId: identity.shopifyCustomerId,
        id: address.shopifyAddressId,
      });
      return { shopifyAddressId: null, synced: true };
    }

    const names = splitName(address.recipientName);
    const mailingAddress = {
      firstName: names.firstName ?? address.recipientName,
      lastName: names.lastName ?? "",
      address1: address.address1,
      ...(address.address2 ? { address2: address.address2 } : {}),
      city: address.city,
      ...(address.province ? { provinceCode: address.province } : {}),
      zip: address.postalCode,
      countryCode: address.countryCode,
      ...(address.phone ? { phone: address.phone } : {}),
    };

    if (address.shopifyAddressId) {
      const updated = await runGraphql<{ customerAddressUpdate?: { customerAddress?: { id: string } | null } }>(
        adminCtx.graphql,
        UPDATE_ADDRESS_MUTATION,
        {
          customerId: identity.shopifyCustomerId,
          id: address.shopifyAddressId,
          address: mailingAddress,
          setAsDefault: mode === "default" ? true : address.isDefault,
        },
      );
      return {
        shopifyAddressId: updated.data?.customerAddressUpdate?.customerAddress?.id ?? address.shopifyAddressId,
        synced: Boolean(updated.data?.customerAddressUpdate?.customerAddress?.id),
      };
    }

    const created = await runGraphql<{ customerAddressCreate?: { customerAddress?: { id: string } | null } }>(
      adminCtx.graphql,
      CREATE_ADDRESS_MUTATION,
      {
        customerId: identity.shopifyCustomerId,
        address: mailingAddress,
        setAsDefault: address.isDefault,
      },
    );
    const createdId = created.data?.customerAddressCreate?.customerAddress?.id ?? null;
    if (createdId && process.env.DATABASE_URL) {
      await prisma.customerAddress.updateMany({
        where: { id: address.id, customerId: identity.id },
        data: { shopifyAddressId: createdId },
      });
    }
    return { shopifyAddressId: createdId, synced: Boolean(createdId) };
  } catch {
    return { shopifyAddressId: address.shopifyAddressId, synced: false };
  }
}
