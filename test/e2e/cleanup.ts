import type { Client } from "@modelcontextprotocol/client";
import { confirm, expectStatus, type Run } from "./harness.js";
import type { Collection } from "./sandbox-api.js";

type Row = {
  id: string | number;
  trade_name?: string;
  business_name?: string;
  description?: string;
  note?: string;
  expense_number?: string;
  document_number?: string;
  issued?: boolean;
  invoice_number?: number | string;
};

const marker = /^E2E T43 [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?: |$)/;

function owned(row: Row) {
  return [row.trade_name, row.business_name, row.description, row.note, row.expense_number, row.document_number]
    .some((value) => typeof value === "string" && marker.test(value));
}

const sequence = (row: Row) => Number(row.invoice_number);

export async function cleanup(run: Run, client: Client) {
  const { api } = run;
  const failures: Error[] = [];
  let retained = 0;
  async function attempt(action: () => Promise<void>) {
    try {
      // Retained invoices from prior runs can consume the initial quota reserve.
      await run.waitForQuota();
      await action();
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error("Сбой уборки в Sandbox."));
    }
  }

  for (const collection of ["invoices", "expenses", "incomes", "customers", "providers"] as const) {
    await attempt(async () => {
      const rows = await api.list<Row>(collection);
      const candidates = rows.filter(owned).sort((left, right) => (sequence(right) || 0) - (sequence(left) || 0));
      for (const candidate of candidates) {
        await attempt(async () => {
          const id = String(candidate.id);
          const current = await api.detail<Row>(collection, id);
          if (!owned(current)) throw new Error(`Уборка ${collection}: метка изменилась.`);
          if (collection === "invoices" && current.issued) {
            const preview = await run.call(client, "prepare_invoice_correction", { action: "undo", invoiceId: id });
            const result = preview.isError ? preview : await confirm(run, client, preview);
            if (result.isError && result.data.status === "rejected") {
              retained++;
              return;
            }
            expectStatus(result, "undone");
          }
          if (collection === "expenses" && current.issued) {
            const result = await run.call(client, "prepare_expense", { action: "unconfirm", expenseId: id });
            expectStatus(await confirm(run, client, result), "unconfirmed");
          }
          await remove(api, collection, id);
        });
      }
    });
  }
  if (retained) console.info(`Sandbox: оставлено выпущенных счетов T43 — ${retained}.`);
  if (failures.length) throw new AggregateError(failures, "Уборка тестовых записей в Sandbox завершилась с ошибками.");
}

async function remove(api: Run["api"], collection: Collection, id: string) {
  await api.delete(collection, id);
  if (await api.status(collection, id) !== 404) throw new Error(`Уборка ${collection}: запись осталась доступна.`);
}
