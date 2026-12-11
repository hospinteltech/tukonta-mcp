import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createDeadline } from "../src/tukonta/client.js";
import { businessKey, PendingJournal, type PendingOperation } from "../src/write/pending.js";
import { pendingEntries } from "./pending-entries.js";

let dir: string;
let journal: PendingJournal;
const file = (name = "pending.json") => join(dir, name);
const row = (state: PendingOperation["state"] = "sent"): PendingOperation => ({
  operationId: randomUUID(), tool: "issue_invoice", env: "sandbox", profile: "test",
  companyId: "company", businessKey: businessKey("issue_invoice", "invoice"), targetId: "invoice",
  time: new Date().toISOString(), state,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "t36-pending-"));
  journal = new PendingJournal(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test.each(["old", "dead"])("восстанавливает брошенную блокировку (%s)", async (kind) => {
  const pid = kind === "old" ? process.pid : 2_147_483_647;
  const time = Date.now() - (kind === "old" ? 31_000 : 0);
  writeFileSync(file("pending.lock"), JSON.stringify({ pid, time }), { mode: 0o600 });
  utimesSync(file("pending.lock"), new Date(time), new Date(time));
  const pending = row();
  await journal.locked(createDeadline(500), (changes) => changes.save(pending));
  expect(pendingEntries(file())).toEqual([pending]);
  expect(existsSync(file("pending.lock"))).toBe(false);
  if (process.platform !== "win32") expect(statSync(file()).mode & 0o777).toBe(0o600);
});

test("изолирует повреждённый pending.json и сообщает о нём один раз", async () => {
  writeFileSync(file(), "[", { mode: 0o600 });
  const pending = row("unknown");
  await expect(journal.locked(createDeadline(), () => { throw new Error("Write callback was reached"); }))
    .rejects.toMatchObject({ archive: expect.stringContaining(file("pending.broken-")) });
  const broken = readdirSync(dir).find((name) => name.startsWith("pending.broken-"));
  expect(broken && readFileSync(file(broken), "utf8")).toBe("[");
  await journal.locked(createDeadline(), (changes) => {
    expect(changes.entries).toEqual([]);
    changes.save(pending);
  });
  await journal.locked(createDeadline(), (changes) => expect(changes.entries).toEqual([pending]));
});

test("мигрирует последнюю квитанцию и рекомендует проверить только незавершённые действия", async () => {
  const legacy = (state: PendingOperation["state"] | "prepared" | "confirmed", tool = "issue_invoice") => ({
    ...row(), tool, step: tool === "email_invoice" ? "email" : "issue", state,
    invoiceId: "invoice", note: "Конфиденциальное поле старого формата",
  });
  const active = legacy("sent");
  const finished = { ...legacy("sent"), invoiceId: "finished-invoice" };
  const emailed = { ...legacy("confirmed", "email_invoice"), outcome: "emailed", recipientHash: businessKey("recipient", "example") };
  const log = [legacy("prepared"), active, { ...active, state: "unknown" }, finished, { ...finished, state: "confirmed" }, emailed]
    .map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  writeFileSync(file("write-journal.jsonl"), log, { mode: 0o600 });
  writeFileSync(file("write-journal.lock"), "", { mode: 0o600 });
  await journal.locked(createDeadline(), (changes) => {
    expect(changes.entries).toEqual([]);
    expect(changes.receipt("sandbox", "company", "invoice")).toEqual({ time: emailed.time, recipientHash: emailed.recipientHash });
    expect(existsSync(file())).toBe(false);
  });
  expect(readFileSync(file("write-journal.old.jsonl"), "utf8")).toBe(log);
  expect(existsSync(file("write-journal.jsonl"))).toBe(false);
  expect(existsSync(file("write-journal.lock"))).toBe(false);
  const warning = journal.takeWarning();
  expect(warning).toContain("issue_invoice (ID «invoice»)");
  expect(warning).not.toContain("finished-invoice");
  expect(warning).not.toContain(active.note);
  await new PendingJournal(dir).locked(createDeadline(), ({ entries }) => expect(entries).toEqual([]));
});

test("архивирует нечитаемый старый журнал и продолжает", async () => {
  writeFileSync(file("write-journal.jsonl"), "broken", { mode: 0o600 });
  await journal.locked(createDeadline(), ({ entries }) => expect(entries).toEqual([]));
  expect(readFileSync(file("write-journal.old.jsonl"), "utf8")).toBe("broken");
  expect(journal.takeWarning()).toBeTruthy();
});

test("второй процесс ждёт pending.lock и читает запись первого", async () => {
  const script = `
    import { existsSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { setTimeout as delay } from "node:timers/promises";
    import { PendingJournal } from "./dist/write/pending.js";
    import { createDeadline } from "./dist/tukonta/client.js";
    const [directory, role, raw] = process.argv.slice(1);
    const file = (name) => join(directory, name);
    if (role === "second") writeFileSync(file("attempted"), "");
    await new PendingJournal(directory).locked(createDeadline(5000), async (journal) => {
      if (role === "first") {
        writeFileSync(file("ready"), "");
        while (!existsSync(file("release"))) await delay(10);
      } else {
        writeFileSync(file("entered"), "");
        if (journal.entries.length !== 1) throw new Error("Первая операция ещё не сохранена");
      }
      journal.save(JSON.parse(raw));
    });
  `;
  const run = (role: string, entry: PendingOperation) => promisify(execFile)(process.execPath,
    ["--input-type=module", "-e", script, dir, role, JSON.stringify(entry)], { timeout: 7000 });
  const waitFor = async (name: string) => {
    const until = Date.now() + 4000;
    while (!existsSync(file(name))) {
      if (Date.now() >= until) throw new Error(`Процесс не создал ${name}`);
      await delay(10);
    }
  };
  const entries = [row(), row()];
  const first = run("first", entries[0]);
  const second = waitFor("ready").then(() => run("second", entries[1]));
  const workers = Promise.allSettled([first, second]);
  try {
    await waitFor("attempted");
    await delay(100);
    expect(existsSync(file("entered"))).toBe(false);
  } finally {
    writeFileSync(file("release"), "");
    const results = await workers;
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
  expect(pendingEntries(file())).toEqual(entries);
}, 10_000);

test("журнал принимает доказательства с новыми именами, но сохраняет только хеши", async () => {
  const digest = businessKey("proof");
  const pending = { ...row(), evidence: { extra: digest, extraIds: [digest], lineIds: [digest] } };
  await journal.locked(createDeadline(), (changes) => {
    changes.save(pending);
    expect(() => changes.save({ ...pending, evidence: { extra: "private text" } })).toThrow();
    expect(() => changes.save({ ...pending, evidence: { extraIds: ["private text"] } })).toThrow();
  });
  expect(pendingEntries(file())).toEqual([pending]);
});

test("изолирует только битую запись и сохраняет действующую блокировку", async () => {
  const valid = row("unknown");
  const invalid = { ...row(), state: "broken" };
  writeFileSync(file(), JSON.stringify([valid, invalid]));
  await journal.locked(createDeadline(), (changes) => expect(changes.entries).toEqual([valid]));
  expect(pendingEntries(file())).toEqual([valid]);
  const broken = readdirSync(dir).find((name) => name.startsWith("pending.broken-"));
  expect(broken && JSON.parse(readFileSync(file(broken), "utf8"))).toEqual([invalid]);
});
