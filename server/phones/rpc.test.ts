// The device kind's MCP entry: tools/list follows the phone's apps and the bot's grant, a call becomes a job that a
// scripted phone leases and answers, a send goes to the phone with no card of OpenMausBot's own (the person taps Send
// there), and only the owner's own turns may call a phone.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isOutboundTool } from "../../shared/outbound.ts";
import { PHONE_TOOL_NAMES, phoneCapabilityAllowsTool, phoneToolCapability } from "../../shared/phone-apps.ts";
import { flushDecisionLog, readDecisions } from "../decision-log.ts";
import { createOutboundHold, type OutboundHold } from "../outbound-hold.ts";
import { OutboundRequestService } from "../outbound-requests.ts";
import { AGENTS_NODE_FLAG, SPAWNED_PROXIES } from "../proxy-paths.ts";
import type { BotRecord } from "../store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createPhoneHost } from "./host.ts";
import { PHONE_INSTRUCTIONS, PHONE_NO_PHONE_TEXT, PHONE_PLACE_PROMPT } from "./instructions.ts";
import { PHONE_JOB_TIMEOUT_MS, PHONE_SEND_TIMEOUT_MS, PhoneJobs, type PhoneJobDelivery, type PhoneJobOutcome } from "./jobs.ts";
import { PhoneRegistry, type PhoneRegistration } from "./registry.ts";
import { phoneRpc, type PhoneRpcDeps, type PhoneToolsList } from "./rpc.ts";
import type { PhoneToolResult } from "./tools.ts";

const OWNER = "owner";
const IPHONE = "companion:iphone";
const PIXEL = "companion:pixel";
const TURN = { botId: "chief", threadId: "thread-1", generation: "gen-1" };
const RANGE = { from: "2026-10-24T00:00:00+05:30", to: "2026-10-25T00:00:00+05:30" };
const NOT_OWNER_TEXT = "This conversation can't use a phone: only the owner's own turns can.";

const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) { await flushDecisionLog(dir); await removeTempDir(dir); }
});

const bot = (fields: Partial<BotRecord>) => ({ id: "chief", name: "MausBot", color: "teal", ...fields }) as BotRecord;
const chief = bot({ chiefOfStaff: true });
const registration = (name: string, capabilities: PhoneRegistration["capabilities"], platform: "ios" | "android" = "ios"): PhoneRegistration =>
  ({ installId: `install-${name.replace(/\W+/g, "-")}`, name, platform, appVersion: "1.6.0", timeZone: "Asia/Kolkata", capabilities });
const call = (name: string, args: Record<string, unknown> = {}) => ({ method: "tools/call", params: { name, arguments: args } });
const text = (result: PhoneToolsList | PhoneToolResult) => (result as PhoneToolResult).content[0]!.text;

function harness(options: { bot?: () => BotRecord | null; sendsFreely?: () => boolean; outbound?: () => Pick<OutboundHold, "hold" | "beforeDispatch"> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-phone-rpc-"));
  dirs.push(dir);
  const clock = { now: 1_800_000_000_000 };
  const registry = new PhoneRegistry(join(dir, "phones.json"), () => clock.now);
  const jobs = new PhoneJobs();
  const state = { owner: OWNER as string | null, inRoom: false, sendsFreely: false };
  const messages: Array<{ threadId: string; message: Record<string, unknown> }> = [];
  const host = createPhoneHost({
    registry, jobs, dataDir: dir,
    bot: (id) => (id === TURN.botId ? (options.bot?.() ?? chief) : undefined),
    turnOwner: () => state.owner, owner: () => OWNER,
    inRoom: () => state.inRoom,
    appendMessage: (threadId, message) => { messages.push({ threadId, message }); },
    active: () => true,
    sendsFreely: () => options.sendsFreely?.() ?? state.sendsFreely,
    ...(options.outbound ? { outbound: options.outbound } : {}),
  });
  let checks = 0;
  const handle = (body: unknown, signal?: AbortSignal) => host.handle(body, TURN, () => { checks++; }, signal);
  const rows = async () => { await flushDecisionLog(dir); return readDecisions(dir, 200); };
  return { dir, clock, registry, jobs, state, messages, host, handle, rows, checks: () => checks };
}

/** The phone's side of one job: take it from the long poll, lease it and answer. */
async function answerNext(jobs: PhoneJobs, key: string, answer: (job: PhoneJobDelivery) => PhoneJobOutcome): Promise<PhoneJobDelivery> {
  const job = await jobs.poll(key);
  if (!job) throw new Error("no job reached the phone");
  expect(jobs.lease(key, job.id)).toBe(true);
  jobs.complete(key, job.id, answer(job));
  return job;
}

describe("phone MCP host", () => {
  it("tools/list shows what the bot may run on the paired phone", async () => {
    const h = harness();
    h.registry.register(IPHONE, OWNER, registration("Omkar's iPhone", { calendar: "full" }));
    h.registry.register("companion:guest", "someone-else", registration("Guest Pixel", { contacts: "full", messages: "send" }, "android"));
    const listed = await h.handle({ method: "tools/list" }) as PhoneToolsList;
    const names = listed.tools.map((tool) => tool.name);
    expect(names).toEqual(PHONE_TOOL_NAMES.filter((name) => phoneToolCapability(name) === "calendar"));
    expect(names.every((name) => name.startsWith("PHONE_"))).toBe(true);
    expect(listed.instructions).toBe(PHONE_INSTRUCTIONS);
    expect(h.checks()).toBe(1);
    // A bot whose grant was switched off sees nothing and mounts nothing; one left on the default is like the Chief.
    const off = bot({ name: "Scout", phoneApps: {} });
    const scout = harness({ bot: () => off });
    scout.registry.register(IPHONE, OWNER, registration("Omkar's iPhone", { calendar: "full" }));
    expect((await scout.handle({ method: "tools/list" }) as PhoneToolsList).tools).toEqual([]);
    expect(scout.host.mounts(off, OWNER)).toBe(false);
    expect(scout.host.integration(off, OWNER, () => "tok", "http://127.0.0.1:1")).toBeNull();
    expect(scout.host.mounts(bot({ name: "Scout" }), OWNER)).toBe(true);
    // The mount, the prompt and the tools picker for the paired phone.
    expect(h.host.mounts(chief, OWNER)).toBe(true);
    expect(h.host.mounts(chief, "someone-else")).toBe(true);
    expect(h.host.mounts(bot({ phoneApps: { messages: "write" } }), OWNER)).toBe(false);
    expect(h.host.integration(chief, OWNER, () => "turn-token", "http://127.0.0.1:1")).toEqual({
      command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, "device"],
      env: { ...AGENTS_NODE_FLAG, OMB_MCP_TOKEN_DEVICE: "turn-token", OMB_HARNESS_URL: "http://127.0.0.1:1" },
    });
    expect(h.host.prompt(chief, OWNER)).toContain("Omkar's iPhone is an iPhone; this bot may use: Calendar.");
    expect(h.host.prompt(chief, OWNER)).not.toContain("Guest Pixel");
    // Where the person is stays out of the phone part, in a part of its own.
    for (const place of ["phone", "computer", "unattended"] as const) {
      expect(h.host.parts(chief, OWNER, place)).toEqual([
        { id: "device", label: "Phone", text: h.host.prompt(chief, OWNER) },
        { id: "device-place", label: "Where the person is", text: PHONE_PLACE_PROMPT[place] },
      ]);
    }
    expect(Object.values(PHONE_PLACE_PROMPT).some((text) => h.host.prompt(chief, OWNER).includes(text))).toBe(false);
    expect(h.host.parts(chief, null, "phone")).toEqual([{ id: "device", label: "Phone", text: "" }, { id: "device-place", label: "Where the person is", text: "" }]);
    expect(h.host.parts(off, OWNER, "computer").map((part) => part.text)).toEqual(["", ""]);
    expect(h.host.toolListing()?.phone.map((tool) => tool.name)).toEqual([...PHONE_TOOL_NAMES]);
    const rows = await h.rows();
    expect(rows.filter((row) => row.decision === "auto-approved").map((row) => row.tool)).toEqual(names);
    expect(rows[0]).toMatchObject({ threadId: TURN.threadId, botId: "chief", botName: "MausBot", source: "connector-scope", rule: "scope:phone:calendar" });
  });

  it("a read runs on the phone and the result names the phone", async () => {
    const h = harness();
    h.registry.register(PIXEL, OWNER, registration("Work Pixel", { contacts: "full" }, "android"));
    h.clock.now += 1_000;
    h.registry.register(IPHONE, OWNER, registration("Omkar's iPhone", { calendar: "full" }));
    const request = vi.spyOn(h.jobs, "request");
    const pending = h.handle(call("PHONE_LIST_EVENTS", RANGE));
    const job = await answerNext(h.jobs, IPHONE, () => ({ ok: true, result: { events: [] } }));
    expect(job).toMatchObject({ tool: "PHONE_LIST_EVENTS", arguments: RANGE });
    const result = await pending as PhoneToolResult;
    expect(result.isError).toBeUndefined();
    expect(text(result)).toContain("Omkar's iPhone");
    expect(text(result)).toContain("events");
    expect(result.structuredContent).toEqual({ phone: { name: "Omkar's iPhone", platform: "ios" }, events: [] });
    expect(request.mock.calls[0]![3]).toMatchObject({ timeoutMs: PHONE_JOB_TIMEOUT_MS, offlineText: "Omkar's iPhone is offline. Open the MausBot app on it." });
    expect(h.registry.get(IPHONE)!.lastUsedAt).toBe(h.clock.now);
    expect(h.messages).toEqual([]);
    expect(h.checks()).toBe(2);
    // Named by the bot (any case), the other phone runs it; the phone argument is not passed on.
    const named = h.handle(call("PHONE_SEARCH_CONTACTS", { query: "Asha", phone: "WORK PIXEL" }));
    const pixelJob = await answerNext(h.jobs, PIXEL, () => ({ ok: true, result: { contacts: [{ id: "c1", name: "Asha" }] } }));
    expect(pixelJob.arguments).toEqual({ query: "Asha" });
    expect((await named as PhoneToolResult).structuredContent).toMatchObject({ phone: { name: "Work Pixel", platform: "android" } });
    // The chosen phone's own apps decide: the Pixel never allowed Calendar, though the iPhone did.
    request.mockClear();
    const refused = await h.handle(call("PHONE_LIST_EVENTS", { ...RANGE, phone: "Work Pixel" })) as PhoneToolResult;
    expect(refused).toMatchObject({ isError: true, structuredContent: { code: "denied" } });
    expect(text(refused)).toBe("Work Pixel does not allow Calendar.");
    expect(request).not.toHaveBeenCalled();
  });

  it("a write records an activity row", async () => {
    const h = harness();
    h.registry.register(IPHONE, OWNER, registration("Omkar's iPhone", { calendar: "full" }));
    const event = { title: "Dentist", start: "2026-10-24T10:00:00+05:30", end: "2026-10-24T11:00:00+05:30" };
    const pending = h.handle(call("PHONE_CREATE_EVENT", event));
    await answerNext(h.jobs, IPHONE, () => ({ ok: true, result: { id: "evt-1" } }));
    expect((await pending as PhoneToolResult).isError).toBeUndefined();
    expect(h.messages).toEqual([{ threadId: TURN.threadId, message: {
      role: "bot", kind: "activity", tool: { name: "mcp__device__PHONE_CREATE_EVENT", ok: true, summary: "Create event on Omkar's iPhone", summaryCode: "chat.notice.phone.write.PHONE_CREATE_EVENT", summaryParams: { phone: "Omkar's iPhone" } },
    } }]);
    // In a room the row names its author.
    h.state.inRoom = true;
    const again = h.handle(call("PHONE_DELETE_EVENT", { id: "evt-1" }));
    await answerNext(h.jobs, IPHONE, () => ({ ok: true, result: { deleted: true } }));
    await again;
    expect(h.messages[1]!.message).toEqual({
      role: "bot", kind: "activity", tool: { name: "mcp__device__PHONE_DELETE_EVENT", ok: true, summary: "Delete event on Omkar's iPhone", summaryCode: "chat.notice.phone.write.PHONE_DELETE_EVENT", summaryParams: { phone: "Omkar's iPhone" } },
      from: { botId: "chief", name: "MausBot", color: "teal" },
    });
    // A write the phone refused records no row and reaches the bot with the phone's reason.
    const failed = h.handle(call("PHONE_UPDATE_EVENT", { id: "evt-1", title: "Dentist (moved)" }));
    await answerNext(h.jobs, IPHONE, () => ({ ok: false, code: "not_found", error: "No event with that id." }));
    const result = await failed as PhoneToolResult;
    expect(result).toMatchObject({ isError: true, structuredContent: { code: "not_found" } });
    expect(text(result)).toBe("No event with that id.");
    expect(h.messages).toHaveLength(2);
    expect((await h.rows()).map((row) => [row.tool, row.decision, row.rule])).toEqual([
      ["PHONE_CREATE_EVENT", "auto-approved", "scope:phone:calendar"],
      ["PHONE_DELETE_EVENT", "auto-approved", "scope:phone:calendar"],
      ["PHONE_UPDATE_EVENT", "auto-approved", "scope:phone:calendar"],
    ]);
  });

  it("a send goes straight to the phone: no card of OpenMausBot's own, the person taps Send there", async () => {
    expect(PHONE_TOOL_NAMES.filter((name) => isOutboundTool(name))).toEqual(["PHONE_RESPOND_TO_INVITE", "PHONE_SEND_MESSAGE", "PHONE_SEND_SMS", "PHONE_SEND_WHATSAPP"]);
    const h = harness();
    h.registry.register(IPHONE, OWNER, registration("Omkar's iPhone", { calendar: "full", messages: "send" }));
    const request = vi.spyOn(h.jobs, "request");
    const message = { to: "Mom", text: "On my way" };
    // Queued for the phone at once: nothing waits on an answer in the chat first.
    const sent = h.handle(call("PHONE_SEND_MESSAGE", message));
    const job = await answerNext(h.jobs, IPHONE, () => ({ ok: true, result: { status: "sheet_opened" } }));
    expect(job).toMatchObject({ tool: "PHONE_SEND_MESSAGE", arguments: message });
    expect((await sent as PhoneToolResult).isError).toBeUndefined();
    expect(request.mock.calls[0]![3]).toMatchObject({ timeoutMs: PHONE_SEND_TIMEOUT_MS });
    const whatsapp = h.handle(call("PHONE_SEND_WHATSAPP", message));
    await answerNext(h.jobs, IPHONE, () => ({ ok: true, result: { status: "sheet_opened" } }));
    expect((await whatsapp as PhoneToolResult).isError).toBeUndefined();
    // An RSVP is a calendar write the bot was granted: no card either.
    const rsvp = h.handle(call("PHONE_RESPOND_TO_INVITE", { id: "inv-1", response: "accept" }));
    expect((await answerNext(h.jobs, IPHONE, () => ({ ok: true, result: { response: "accept" } }))).arguments).toEqual({ id: "inv-1", response: "accept" });
    expect((await rsvp as PhoneToolResult).isError).toBeUndefined();
    // The chat gets the activity rows and nothing that asks the person.
    expect(h.messages.map(({ message: row }) => row.kind)).toEqual(["activity", "activity", "activity"]);
    expect(h.messages.some(({ message: row }) => "card" in row || row.kind === "options")).toBe(false);
    expect(h.messages.map(({ message: row }) => (row.tool as { summary: string }).summary)).toEqual([
      "Send message on Omkar's iPhone", "Send whatsapp on Omkar's iPhone", "Respond to invite on Omkar's iPhone",
    ]);
    // Only the per-bot verdict is recorded: no card shown, nothing held.
    const rows = await h.rows();
    expect(rows.some((row) => row.source === "outbound" || row.decision === "card-shown")).toBe(false);
    expect(rows.map((row) => [row.tool, row.decision, row.rule])).toEqual([
      ["PHONE_SEND_MESSAGE", "auto-approved", "scope:phone:messages"],
      ["PHONE_SEND_WHATSAPP", "auto-approved", "scope:phone:messages"],
      ["PHONE_RESPOND_TO_INVITE", "auto-approved", "scope:phone:calendar"],
    ]);
  });

  it("a bot whose Messages grant is read only cannot send", async () => {
    const h = harness({ bot: () => bot({ name: "Scout", phoneApps: { messages: "read" } }) });
    h.registry.register(IPHONE, OWNER, registration("Omkar's iPhone", { messages: "send" }));
    const request = vi.spyOn(h.jobs, "request");
    const result = await h.handle(call("PHONE_SEND_MESSAGE", { to: "Mom", text: "On my way" })) as PhoneToolResult;
    expect(result).toMatchObject({ isError: true, structuredContent: { code: "refused" } });
    expect(text(result)).toBe("OpenMausBot did not run this: Phone Messages is read-only for Scout, and Send message would write to it. Ask the user before trying again.");
    expect(request).not.toHaveBeenCalled();
    expect(h.messages).toEqual([]);
    expect((await h.rows()).map((row) => [row.decision, row.rule])).toEqual([["auto-denied", "scope:phone:messages:write"]]);
  });

  it("the default phone is the one used most recently, never the one that polled last", async () => {
    const h = harness();
    h.registry.register(PIXEL, OWNER, registration("Work Pixel", { calendar: "full" }, "android"));
    h.clock.now += 1_000;
    h.registry.register(IPHONE, OWNER, registration("Omkar's iPhone", { calendar: "full" }));
    const listOn = async (key: string, args: Record<string, unknown> = RANGE) => {
      const pending = h.handle(call("PHONE_LIST_EVENTS", args));
      await answerNext(h.jobs, key, () => ({ ok: true, result: { events: [] } }));
      return ((await pending as PhoneToolResult).structuredContent!.phone as { name: string }).name;
    };
    // Neither used yet: the newest pairing.
    expect(await listOn(IPHONE)).toBe("Omkar's iPhone");
    // The Pixel polls afterwards; a heartbeat is not a use, so the iPhone stays the default.
    h.clock.now += 5_000;
    h.registry.seen(PIXEL);
    expect(h.registry.get(PIXEL)!.seen).toBeGreaterThan(h.registry.get(IPHONE)!.lastUsedAt!);
    expect(await listOn(IPHONE)).toBe("Omkar's iPhone");
    // Once the Pixel is used, it is the latest use.
    h.clock.now += 1_000;
    expect(await listOn(PIXEL, { ...RANGE, phone: "Work Pixel" })).toBe("Work Pixel");
    expect(await listOn(PIXEL)).toBe("Work Pixel");
  });

  it("the default phone is one that allows the tool's app", async () => {
    const h = harness();
    h.registry.register(PIXEL, OWNER, registration("Work Pixel", { contacts: "full" }, "android"));
    h.clock.now += 1_000;
    h.registry.register(IPHONE, OWNER, registration("Omkar's iPhone", { calendar: "full" }));
    const request = vi.spyOn(h.jobs, "request");
    // The iPhone ranks first, but only the Pixel allows Contacts.
    const search = h.handle(call("PHONE_SEARCH_CONTACTS", { query: "Asha" }));
    await answerNext(h.jobs, PIXEL, () => ({ ok: true, result: { contacts: [] } }));
    expect((await search as PhoneToolResult).structuredContent).toMatchObject({ phone: { name: "Work Pixel" } });
    request.mockClear();
    // Neither allows Messages: refused before any job.
    const message = await h.handle(call("PHONE_SEND_MESSAGE", { to: "Mom", text: "On my way" })) as PhoneToolResult;
    expect(message.isError).toBe(true);
    expect(text(message)).toBe("MausBot can't use Messages on this phone: it is not allowed in the MausBot app on the phone.");
    // A named phone without the app is refused too, though another phone allows it.
    const rsvp = await h.handle(call("PHONE_RESPOND_TO_INVITE", { id: "inv-1", response: "decline", phone: "work pixel" })) as PhoneToolResult;
    expect(rsvp).toMatchObject({ isError: true, structuredContent: { code: "denied" } });
    expect(text(rsvp)).toBe("Work Pixel does not allow Calendar.");
    expect(request).not.toHaveBeenCalled();
  });

  it("no phone paired answers the no-phone sentence", async () => {
    const h = harness();
    expect(h.host.toolListing()).toBeNull();
    expect(h.host.mounts(chief, OWNER)).toBe(false);
    const mint = vi.fn(() => "tok");
    expect(h.host.integration(chief, OWNER, mint, "http://127.0.0.1:1")).toBeNull();
    expect(mint).not.toHaveBeenCalled();
    expect(h.host.prompt(chief, OWNER)).toBe("");
    // Another person's phone, or one of the owner's with every app off, is not one this turn can use.
    h.registry.register("companion:guest", "someone-else", registration("Guest Pixel", { location: "when_in_use" }, "android"));
    h.registry.register(PIXEL, OWNER, registration("Work Pixel", {}, "android"));
    expect(h.host.toolListing()?.phone).toHaveLength(PHONE_TOOL_NAMES.length);
    expect(h.host.mounts(chief, OWNER)).toBe(false);
    expect((await h.handle({ method: "tools/list" }) as PhoneToolsList).tools).toEqual([]);
    const request = vi.spyOn(h.jobs, "request");
    const result = await h.handle(call("PHONE_GET_LOCATION")) as PhoneToolResult;
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(PHONE_NO_PHONE_TEXT);
    expect((await h.rows()).at(-1)).toMatchObject({ tool: "PHONE_GET_LOCATION", decision: "auto-denied", rule: "phone:no-phone" });
    // A phone the bot names that is not paired: the same sentence, with the phones there are.
    h.clock.now += 1_000;
    h.registry.register(IPHONE, OWNER, registration("Omkar's iPhone", { location: "when_in_use" }));
    const named = await h.handle(call("PHONE_GET_LOCATION", { phone: "Work Laptop" })) as PhoneToolResult;
    expect(named).toMatchObject({ isError: true, structuredContent: { code: "no_phone" } });
    expect(text(named)).toBe(`${PHONE_NO_PHONE_TEXT} Available phones: Omkar's iPhone, Work Pixel.`);
    // Named, a phone with every app off is found and refused for the app.
    const off = await h.handle(call("PHONE_GET_LOCATION", { phone: "Work Pixel" })) as PhoneToolResult;
    expect(off).toMatchObject({ isError: true, structuredContent: { code: "denied" } });
    expect(text(off)).toBe("Work Pixel does not allow Location.");
    expect(request).not.toHaveBeenCalled();
    // The rpc's own branch when no phone is left to pick.
    const run = vi.fn<PhoneRpcDeps["run"]>();
    const bare = await phoneRpc(call("PHONE_GET_LOCATION"), {
      assertActive: () => {}, authorize: () => ({ ok: true }), phone: () => null, run,
    }) as PhoneToolResult;
    expect(bare).toMatchObject({ isError: true, structuredContent: { code: "no_phone" } });
    expect(text(bare)).toBe(PHONE_NO_PHONE_TEXT);
    expect(run).not.toHaveBeenCalled();
  });

  it("a send whose turn ended before it was queued never runs", async () => {
    const run = vi.fn<PhoneRpcDeps["run"]>();
    const result = phoneRpc(call("PHONE_SEND_MESSAGE", { to: "Mom", text: "On my way" }), {
      assertActive: () => { throw new Error("turn ended"); },
      authorize: () => ({ ok: true }),
      phone: () => ({ name: "Omkar's iPhone", platform: "ios" }) as ReturnType<PhoneRpcDeps["phone"]>,
      run,
    });
    await expect(result).rejects.toThrow("turn ended");
    expect(run).not.toHaveBeenCalled();
  });

  it("a turn that is not the owner's sees the phone tools and may not call them", async () => {
    const h = harness();
    h.state.owner = null;
    h.registry.register(IPHONE, OWNER, registration("Omkar's iPhone", { calendar: "full", messages: "send" }));
    expect(h.host.mounts(chief, null)).toBe(false);
    expect(h.host.integration(chief, null, () => "tok", "http://127.0.0.1:1")).toBeNull();
    expect(h.host.prompt(chief, null)).toBe("");
    const listed = (await h.handle({ method: "tools/list" }) as PhoneToolsList).tools.map((tool) => tool.name);
    expect(listed).toEqual(PHONE_TOOL_NAMES.filter((name) => phoneCapabilityAllowsTool({ calendar: "full", messages: "send" }, name)));
    const request = vi.spyOn(h.jobs, "request");
    const result = await h.handle(call("PHONE_LIST_EVENTS", RANGE)) as PhoneToolResult;
    expect(result).toMatchObject({ isError: true, structuredContent: { code: "refused" } });
    expect(text(result)).toBe(NOT_OWNER_TEXT);
    expect(request).not.toHaveBeenCalled();
    // A listing is not a call: the refused call is the only decision this turn recorded.
    expect((await h.rows()).map((row) => [row.tool, row.decision, row.rule])).toEqual([["PHONE_LIST_EVENTS", "auto-denied", "phone:not-owner"]]);
    // The owner's own turn on the same phone may use them.
    h.state.owner = OWNER;
    expect(h.host.mounts(chief, OWNER)).toBe(true);
    expect((await h.handle({ method: "tools/list" }) as PhoneToolsList).tools.length).toBeGreaterThan(0);
  });

  it("an offline phone answers the offline sentence with the phone's name", async () => {
    const h = harness();
    h.registry.register(IPHONE, OWNER, registration("Omkar's iPhone", { calendar: "full" }));
    h.clock.now += 61_000;
    vi.useFakeTimers();
    const pending = h.handle(call("PHONE_LIST_EVENTS", RANGE));
    await vi.advanceTimersByTimeAsync(15_000);
    const result = await pending as PhoneToolResult;
    expect(result).toMatchObject({ isError: true, structuredContent: { code: "offline" } });
    expect(text(result)).toBe("Omkar's iPhone is offline. Open the MausBot app on it.");
    expect(h.jobs.busy(IPHONE)).toBe(false);
    expect(h.registry.get(IPHONE)!.lastUsedAt).toBeNull();
  });

  it("merges granular messages capabilities across phones, routes each tool to a supporting phone, and gates mounts by intersection", async () => {
    const h = harness();
    h.registry.register(PIXEL, OWNER, registration("Work Pixel", { messages: "read,direct_send" }, "android"));
    h.clock.now += 1_000;
    h.registry.register(IPHONE, OWNER, registration("Omkar's iPhone", { messages: "draft" }, "ios"));

    // Both phones together allow read + draft + direct_send (not WhatsApp).
    const listed = (await h.handle({ method: "tools/list" }) as PhoneToolsList).tools.map((tool) => tool.name);
    expect(listed).toEqual([
      "PHONE_LIST_MESSAGE_THREADS", "PHONE_LIST_MESSAGES", "PHONE_SEARCH_MESSAGES",
      "PHONE_SEND_MESSAGE", "PHONE_SEND_SMS",
    ]);

    // Default phone is the newer iPhone (draft only), so a read must route to Work Pixel!
    const readPending = h.handle(call("PHONE_LIST_MESSAGE_THREADS", { limit: 10 }));
    const pixelJob = await answerNext(h.jobs, PIXEL, () => ({ ok: true, result: { threads: [] } }));
    expect(pixelJob).toMatchObject({ tool: "PHONE_LIST_MESSAGE_THREADS", arguments: { limit: 10 } });
    expect((await readPending as PhoneToolResult).structuredContent).toMatchObject({ phone: { name: "Work Pixel", platform: "android" } });

    // A draft must route to Omkar's iPhone even though Work Pixel was just used!
    const draftPending = h.handle(call("PHONE_SEND_MESSAGE", { to: "Mom", text: "Hi" }));
    const iphoneJob = await answerNext(h.jobs, IPHONE, () => ({ ok: true, result: { status: "sheet_opened" } }));
    expect(iphoneJob).toMatchObject({ tool: "PHONE_SEND_MESSAGE", arguments: { to: "Mom", text: "Hi" } });
    expect((await draftPending as PhoneToolResult).structuredContent).toMatchObject({ phone: { name: "Omkar's iPhone", platform: "ios" } });

    // Naming a phone that doesn't allow that specific messages mode refuses before dispatching.
    const refusedNamed = await h.handle(call("PHONE_LIST_MESSAGES", { phone: "Omkar's iPhone" })) as PhoneToolResult;
    expect(refusedNamed).toMatchObject({ isError: true, structuredContent: { code: "denied" } });
    expect(text(refusedNamed)).toBe("Omkar's iPhone does not allow List messages in Messages.");

    // mounts() checks the intersection of bot grant (read vs write) and phone granular capability.
    const draftOnly = harness();
    draftOnly.registry.register(IPHONE, OWNER, registration("Omkar's iPhone", { messages: "draft" }, "ios"));
    expect(draftOnly.host.mounts(bot({ phoneApps: { messages: "read" } }), OWNER)).toBe(false);
    expect(draftOnly.host.mounts(bot({ phoneApps: { messages: "write" } }), OWNER)).toBe(true);

    const readOnlyPhone = harness();
    readOnlyPhone.registry.register(PIXEL, OWNER, registration("Work Pixel", { messages: "read" }, "android"));
    expect(readOnlyPhone.host.mounts(bot({ phoneApps: { messages: "read" } }), OWNER)).toBe(true);
    expect(readOnlyPhone.host.mounts(bot({ phoneApps: { messages: "write" } }), OWNER)).toBe(true);
  });

  it("gates PHONE_SEND_SMS through outboundHold (ask, allow, deny, and policy change before dispatch)", async () => {
    const outboundRequests = new OutboundRequestService();
    let currentBot = bot({ chiefOfStaff: true });
    let outboundHold!: OutboundHold;
    const h = harness({ bot: () => currentBot, outbound: () => outboundHold });
    const appended: Array<{ id: string; card?: Record<string, unknown> }> = [];
    outboundHold = createOutboundHold({
      store: {
        appendMessage: (_threadId, message) => {
          const entry = { id: `msg-${appended.length + 1}`, ...(message as Record<string, unknown>) };
          appended.push(entry);
          return entry as never;
        },
        bot: (id) => (id === currentBot.id ? currentBot : null),
        messagesFor: () => appended as never,
        patchMessage: () => null,
        roomActivities: { of: () => undefined } as never,
        setActivity: () => null,
        setTaskActivity: () => null,
        taskByThread: () => undefined,
      },
      dataDir: h.dir,
      outboundRequests,
      holdMs: 60_000,
      connectorThread: () => ({}),
      activeGroupTurnForBot: () => null,
      notify: () => {},
      activeRoutineRunForThread: () => null,
      personalAppScope: () => true,
    });
    h.registry.register(PIXEL, OWNER, registration("Work Pixel", { messages: "direct_send,read" }, "android"));

    // 1. Default policy (ask): shows approval card, does not queue until approved.
    const requestSpy = vi.spyOn(h.jobs, "request");
    const pendingAllow = h.handle(call("PHONE_SEND_SMS", { to: "+15551234567", text: "Arriving in 5m" }));
    await vi.waitFor(() => expect(appended).toHaveLength(1));
    expect(requestSpy).not.toHaveBeenCalled();
    expect(appended[0]!.card).toMatchObject({
      title: "Send on your behalf?",
      tool: "PHONE_SEND_SMS",
      outboundRequest: { tool: "PHONE_SEND_SMS", app: "Phone", calls: [{ app: "Phone", label: "Send sms" }] },
    });
    const reqId1 = String(appended[0]!.card!.requestId);
    expect(outboundRequests.resolve({ threadId: TURN.threadId, requestId: reqId1, behavior: "allow" })).toEqual({ claimed: true, state: "allowed" });
    const smsJob = await answerNext(h.jobs, PIXEL, () => ({ ok: true, result: { status: "sent", parts: 1 } }));
    expect(smsJob).toMatchObject({ tool: "PHONE_SEND_SMS", arguments: { to: "+15551234567", text: "Arriving in 5m" } });
    expect((await pendingAllow as PhoneToolResult).isError).toBeUndefined();
    expect(h.messages.at(-1)!.message).toMatchObject({
      kind: "activity",
      tool: {
        name: "mcp__device__PHONE_SEND_SMS",
        summary: "Send SMS on Work Pixel",
        summaryCode: "chat.notice.phone.write.PHONE_SEND_SMS",
        summaryParams: { phone: "Work Pixel" },
      },
    });

    // 2. Denied approval card refuses without dispatching to the phone.
    requestSpy.mockClear();
    const pendingDeny = h.handle(call("PHONE_SEND_SMS", { to: "+15551234567", text: "Should not send" }));
    await vi.waitFor(() => expect(appended).toHaveLength(2));
    const reqId2 = String(appended[1]!.card!.requestId);
    outboundRequests.resolve({ threadId: TURN.threadId, requestId: reqId2, behavior: "deny" });
    const deniedResult = await pendingDeny as PhoneToolResult;
    expect(deniedResult).toMatchObject({ isError: true, structuredContent: { code: "denied" } });
    expect(text(deniedResult)).toContain("the user declined");
    expect(requestSpy).not.toHaveBeenCalled();

    // 3. Policy "allow" auto-sends without showing a new card.
    currentBot = bot({ chiefOfStaff: true, outbound: { policy: "allow" } });
    const pendingAuto = h.handle(call("PHONE_SEND_SMS", { to: "+15551234567", text: "Auto sent" }));
    const autoJob = await answerNext(h.jobs, PIXEL, () => ({ ok: true, result: { status: "sent", parts: 1 } }));
    expect(autoJob).toMatchObject({ tool: "PHONE_SEND_SMS", arguments: { to: "+15551234567", text: "Auto sent" } });
    expect((await pendingAuto as PhoneToolResult).isError).toBeUndefined();
    expect(appended).toHaveLength(2);

    // 4. Policy flip from "allow" to "ask" between hold and beforeDispatch fails closed.
    const spyGate: Pick<OutboundHold, "hold" | "beforeDispatch"> = {
      hold: async (input) => {
        const res = await outboundHold.hold(input);
        currentBot = bot({ chiefOfStaff: true, outbound: { policy: "ask" } });
        return res;
      },
      beforeDispatch: (input) => outboundHold.beforeDispatch(input),
    };
    const hFlip = harness({ bot: () => currentBot, outbound: () => spyGate });
    hFlip.registry.register(PIXEL, OWNER, registration("Work Pixel", { messages: "direct_send" }, "android"));
    currentBot = bot({ chiefOfStaff: true, outbound: { policy: "allow" } });
    const flipSpy = vi.spyOn(hFlip.jobs, "request");
    const flipResult = await hFlip.handle(call("PHONE_SEND_SMS", { to: "+15551234567", text: "Race" })) as PhoneToolResult;
    expect(flipResult).toMatchObject({ isError: true, structuredContent: { code: "denied" } });
    expect(text(flipResult)).toContain("outbound policy changed");
    expect(flipSpy).not.toHaveBeenCalled();

    // 5. Caller disconnect/abort while waiting on gate.hold prevents dispatch even if the card is later approved.
    currentBot = bot({ chiefOfStaff: true });
    requestSpy.mockClear();
    const ac = new AbortController();
    const pendingAbort = h.handle(call("PHONE_SEND_SMS", { to: "+15551234567", text: "Aborted while waiting" }), ac.signal);
    await vi.waitFor(() => expect(appended).toHaveLength(3));
    ac.abort();
    const reqId3 = String(appended[2]!.card!.requestId);
    outboundRequests.resolve({ threadId: TURN.threadId, requestId: reqId3, behavior: "allow" });
    const abortedResult = await pendingAbort as PhoneToolResult;
    expect(abortedResult).toMatchObject({ isError: true, structuredContent: { code: "denied" } });
    expect(text(abortedResult)).toContain("caller went away");
    expect(requestSpy).not.toHaveBeenCalled();

    // 6. Approval card places `phone` first in calls[0].arguments so long SMS bodies cannot truncate the target phone.
    let capturedCalls: Array<{ arguments?: unknown }> | undefined;
    const captureGate: Pick<OutboundHold, "hold" | "beforeDispatch"> = {
      hold: async (input) => {
        capturedCalls = input.calls;
        return outboundHold.hold(input);
      },
      beforeDispatch: (input) => outboundHold.beforeDispatch(input),
    };
    const hLong = harness({ bot: () => currentBot, outbound: () => captureGate });
    hLong.registry.register(PIXEL, OWNER, registration("Work Pixel", { messages: "direct_send" }, "android"));
    const longBody = "A".repeat(500);
    const pendingLong = hLong.handle(call("PHONE_SEND_SMS", { to: "+15551234567", text: longBody }));
    await vi.waitFor(() => expect(appended).toHaveLength(4));
    expect(Object.keys(capturedCalls![0]!.arguments as Record<string, unknown>)[0]).toBe("phone");
    expect(String(appended[3]!.card!.subtitle)).toContain('"phone":"Work Pixel"');
    outboundRequests.resolve({ threadId: TURN.threadId, requestId: String(appended[3]!.card!.requestId), behavior: "deny" });
    await pendingLong;

    // 7. Whitespace-only `to` or `text` is rejected before gate.hold is called.
    const holdSpy = vi.fn<OutboundHold["hold"]>();
    const hBlank = harness({ bot: () => currentBot, outbound: () => ({ hold: holdSpy, beforeDispatch: () => {} }) });
    hBlank.registry.register(PIXEL, OWNER, registration("Work Pixel", { messages: "direct_send" }, "android"));
    const blankTo = await hBlank.handle(call("PHONE_SEND_SMS", { to: "   ", text: "Hi" })) as PhoneToolResult;
    const blankText = await hBlank.handle(call("PHONE_SEND_SMS", { to: "+15551234567", text: " \n " })) as PhoneToolResult;
    expect(blankTo).toMatchObject({ isError: true, structuredContent: { code: "invalid_input" } });
    expect(blankText).toMatchObject({ isError: true, structuredContent: { code: "invalid_input" } });
    expect(holdSpy).not.toHaveBeenCalled();

    // 8. Flipping bot.outbound from "allow" to "ask" while an auto-approved SMS job is queued cancels it before lease.
    currentBot = bot({ chiefOfStaff: true, outbound: { policy: "allow" } });
    const blocking = h.jobs.request(PIXEL, "PHONE_LIST_MESSAGES", {}, { active: () => true, timeoutMs: 45_000, offlineText: "offline", online: () => true });
    const firstJob = (await h.jobs.poll(PIXEL))!;
    expect(h.jobs.lease(PIXEL, firstJob.id)).toBe(true);
    const queuedSms = h.handle(call("PHONE_SEND_SMS", { to: "+15551234567", text: "Queued auto SMS" }));
    // Give handle() a microtask to pass hold + beforeDispatch and enqueue behind `blocking`.
    await Promise.resolve();
    await Promise.resolve();
    currentBot = bot({ chiefOfStaff: true, outbound: { policy: "ask" } });
    h.jobs.complete(PIXEL, firstJob.id, { ok: true, result: { messages: [] } });
    await blocking;
    const gone = new AbortController();
    const nextPoll = h.jobs.poll(PIXEL, gone.signal);
    gone.abort();
    expect(await nextPoll).toBeNull();
    expect(await queuedSms).toMatchObject({ isError: true, structuredContent: { code: "turn_ended" } });
  });
});
