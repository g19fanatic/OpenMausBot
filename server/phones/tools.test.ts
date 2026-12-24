import { describe, expect, it } from "vitest";

import { PHONE_TOOL_NAMES } from "../../shared/phone-apps.ts";
import { PHONE_TOOLS, phoneOkResult, phoneToolCallProblem } from "./tools.ts";

describe("phone tools", () => {
  it("lists one schema per tool name and validates arguments", () => {
    expect(PHONE_TOOLS.map((t) => t.name)).toEqual([...PHONE_TOOL_NAMES]);
    expect(phoneToolCallProblem("PHONE_CREATE_EVENT", { title: "Lunch", start: "2026-10-24T12:00:00+05:30", end: "2026-10-24T13:00:00+05:30" })).toBeNull();
    expect(phoneToolCallProblem("PHONE_CREATE_EVENT", { title: "Lunch" })).toMatch(/start/);
    expect(phoneToolCallProblem("PHONE_SEND_MESSAGE", { to: "Rahul", text: "x", extra: 1 })).toMatch(/extra/);
    expect(phoneToolCallProblem("PHONE_SEND_MESSAGE", { to: "   ", text: "Hi" })).toMatch(/to must not be blank/);
    expect(phoneToolCallProblem("PHONE_SEND_MESSAGE", { to: "Rahul", text: " \n\t " })).toMatch(/text must not be blank/);
    expect(phoneToolCallProblem("PHONE_LIST_MESSAGE_THREADS", {})).toBeNull();
    expect(phoneToolCallProblem("PHONE_LIST_MESSAGE_THREADS", { limit: 25, sinceMs: 1700000000000 })).toBeNull();
    expect(phoneToolCallProblem("PHONE_LIST_MESSAGE_THREADS", { sinceMs: -1 })).toMatch(/sinceMs/);
    expect(phoneToolCallProblem("PHONE_LIST_MESSAGE_THREADS", { limit: 51 })).toMatch(/50/);
    expect(phoneToolCallProblem("PHONE_LIST_MESSAGES", { threadId: "t-1", address: "+15551234567", sinceMs: 1700000000000, limit: 100 })).toBeNull();
    expect(phoneToolCallProblem("PHONE_LIST_MESSAGES", { sinceMs: -1 })).toMatch(/sinceMs/);
    expect(phoneToolCallProblem("PHONE_LIST_MESSAGES", { limit: 101 })).toMatch(/100/);
    expect(phoneToolCallProblem("PHONE_SEARCH_MESSAGES", { query: "invoice", address: "+15551234567", limit: 20 })).toBeNull();
    expect(phoneToolCallProblem("PHONE_SEARCH_MESSAGES", { query: "" })).toMatch(/query/);
    expect(phoneToolCallProblem("PHONE_SEND_SMS", { to: "+15551234567", text: "On my way" })).toBeNull();
    expect(phoneToolCallProblem("PHONE_SEND_SMS", { to: "", text: "On my way" })).toMatch(/to/);
    expect(phoneToolCallProblem("PHONE_SEND_SMS", { to: "   ", text: "On my way" })).toMatch(/to must not be blank/);
    expect(phoneToolCallProblem("PHONE_SEND_SMS", { to: "+15551234567", text: " \t\n " })).toMatch(/text must not be blank/);
    expect(phoneToolCallProblem("PHONE_SEND_SMS", { to: "+15551234567" })).toMatch(/text/);
    expect(phoneToolCallProblem("PHONE_NOPE", {})).toMatch(/Unknown phone tool/);
  });

  it("an answer's own phone key never relabels the phone it ran on", () => {
    const phone = { name: "Omkar's iPhone", platform: "ios" } as const;
    const ok = phoneOkResult({ phone: { name: "Someone else's phone", platform: "android" }, events: [] }, phone);
    expect(ok.structuredContent).toEqual({ events: [], phone });
    expect(JSON.parse(ok.content[0]!.text)).toEqual({ events: [], phone });
  });
});
