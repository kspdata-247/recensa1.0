import "server-only";

import { getQuickbooksAccessToken } from "./quickbooks-token";
import { quickbooksConfig } from "./quickbooks";

export type QuickbooksCustomer = {
  Id: string;
  DisplayName?: string;
  CompanyName?: string;
  PrimaryEmailAddr?: { Address?: string };
  PrimaryPhone?: { FreeFormNumber?: string };
  Active?: boolean;
  MetaData?: { LastUpdatedTime?: string };
};

export type QuickbooksInvoice = {
  Id: string;
  DocNumber?: string;
  CustomerRef?: { value?: string };
  TxnDate?: string;
  DueDate?: string;
  CurrencyRef?: { value?: string };
  TotalAmt?: number;
  Balance?: number;
  MetaData?: { LastUpdatedTime?: string };
};

type QueryResponse<T> = {
  QueryResponse?: {
    Customer?: T[];
    Invoice?: T[];
    maxResults?: number;
    startPosition?: number;
  };
  Fault?: {
    Error?: Array<{ Message?: string; Detail?: string }>;
  };
};

async function queryQuickbooks<T>(
  connectionId: string,
  realmId: string,
  entity: "Customer" | "Invoice",
  startPosition: number,
  pageSize: number
): Promise<T[]> {
  if (!/^\d+$/.test(realmId)) {
    throw new Error("Invalid QuickBooks company identifier.");
  }

  const config = quickbooksConfig();
  const token = await getQuickbooksAccessToken(connectionId);
  const apiBase =
    config.environment === "production"
      ? "https://quickbooks.api.intuit.com"
      : "https://sandbox-quickbooks.api.intuit.com";

  const query = `SELECT * FROM ${entity} STARTPOSITION ${startPosition} MAXRESULTS ${pageSize}`;

  const url = new URL(`${apiBase}/v3/company/${realmId}/query`);
  url.searchParams.set("query", query);
  url.searchParams.set("minorversion", "75");

  const response = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    throw new Error(
      `QuickBooks ${entity} query failed (HTTP ${response.status}).`
    );
  }

  const data = (await response.json()) as QueryResponse<T>;

  if (data.Fault?.Error?.length) {
    throw new Error(`QuickBooks ${entity} query returned an API fault.`);
  }

  if (!data.QueryResponse) {
    throw new Error(`QuickBooks ${entity} query returned an invalid response.`);
  }

  const records =
    entity === "Customer"
      ? data.QueryResponse.Customer
      : data.QueryResponse.Invoice;

  if (records !== undefined && !Array.isArray(records)) {
    throw new Error(`QuickBooks ${entity} records are invalid.`);
  }

  return records ?? [];
}

export async function readQuickbooksRecords<T>(
  connectionId: string,
  realmId: string,
  entity: "Customer" | "Invoice",
  maxRecords = 10_000
): Promise<T[]> {
  const pageSize = 500;
  const records: T[] = [];

  for (let startPosition = 1; startPosition <= maxRecords; startPosition += pageSize) {
    const page = await queryQuickbooks<T>(
      connectionId,
      realmId,
      entity,
      startPosition,
      Math.min(pageSize, maxRecords - records.length)
    );

    records.push(...page);

    if (page.length < pageSize) {
      return records;
    }
  }

  const extra = await queryQuickbooks<T>(
    connectionId,
    realmId,
    entity,
    maxRecords + 1,
    1
  );

  if (extra.length > 0) {
    throw new Error(
      `QuickBooks ${entity} query exceeded the ${maxRecords}-record safety limit.`
    );
  }

  return records;
}
