import { describe, expect, it } from "vitest";

import { phoneAccess, phoneAppsFor, phoneSystemPrompt, phoneWithheldPrompt, type PhoneBot } from "./access.ts";

const chief = { id: "c", name: "Chief of Staff", chiefOfStaff: true };
const scout: PhoneBot = { id: "s", name: "Scout" };
const none: PhoneBot = { id: "n", name: "Nobody", phoneApps: {} };
const reader: PhoneBot = { id: "r", name: "Reader", phoneApps: { calendar: "read" } };
const onPhone = { calendar: "full", contacts: "limited" };
const iphone = [{ name: "Omkar's iPhone", platform: "ios" as const, capabilities: onPhone }];

describe("phoneAccess", () => {
  it("every bot gets every app the phone allows by default; an explicit grant wins", () => {
    expect(phoneAccess(chief, onPhone, "PHONE_CREATE_EVENT").ok).toBe(true);
    expect(phoneAccess(scout, onPhone, "PHONE_CREATE_EVENT").ok).toBe(true);
    expect(phoneAppsFor(scout)).toEqual(phoneAppsFor(chief));
    expect(phoneAccess(none, onPhone, "PHONE_LIST_EVENTS")).toMatchObject({ ok: false, rows: [{ rule: "scope:phone:calendar:app", decision: "auto-denied" }] });
    expect(phoneAccess({ ...chief, phoneApps: {} }, onPhone, "PHONE_LIST_EVENTS").ok).toBe(false);
  });
  it("the phone's grant decides existence", () => {
    expect(phoneAccess(chief, onPhone, "PHONE_LIST_REMINDERS")).toMatchObject({ ok: false, rows: [{ rule: "phone:reminders:not-allowed-on-phone" }] });
    expect(phoneAccess(chief, onPhone, "PHONE_NOPE")).toMatchObject({ ok: false, rows: [{ rule: "phone:unknown" }] });
  });
  it("read grant refuses writes with the scope text", () => {
    const verdict = phoneAccess(reader, onPhone, "PHONE_CREATE_EVENT");
    expect(verdict).toMatchObject({ ok: false, rows: [{ rule: "scope:phone:calendar:write" }] });
    expect(phoneAccess(reader, onPhone, "PHONE_LIST_EVENTS").ok).toBe(true);
  });
  it("the prompt names the phone and its apps, the same for the Chief and any other bot", () => {
    expect(phoneSystemPrompt(chief, iphone)).toContain("Omkar's iPhone is an iPhone; this bot may use: Calendar, Contacts.");
    expect(phoneSystemPrompt(scout, iphone)).toBe(phoneSystemPrompt(chief, iphone));
    expect(phoneSystemPrompt(none, iphone)).toBe("");
  });

  it("a phone named after its kind is not described as itself", () => {
    const text = phoneSystemPrompt(chief, [{ name: "iPhone", platform: "ios", capabilities: onPhone }]);
    expect(text).not.toContain("iPhone is an iPhone");
    expect(text).toContain("The iPhone");
  });

  it("says the USB phone tools are a different phone", () => {
    expect(phoneSystemPrompt(chief, iphone)).toMatch(/USB/);
  });

  it("when this conversation may not use the phone, the bot hears that it exists and how to reach it, not nothing", () => {
    const text = phoneWithheldPrompt(chief, [{ name: "Omkar's iPhone", platform: "ios" }]);
    expect(text).toContain("Omkar's iPhone");
    expect(text).toMatch(/new conversation/);
    expect(text).toMatch(/USB/);
    expect(phoneWithheldPrompt(none, [{ name: "Omkar's iPhone", platform: "ios" }])).toBe("");
    expect(phoneWithheldPrompt(chief, [])).toBe("");
  });

  it("enforces granular messages modes and describes available message modes in the prompt", () => {
    expect(phoneAccess(chief, { messages: "read" }, "PHONE_LIST_MESSAGE_THREADS").ok).toBe(true);
    expect(phoneAccess(chief, { messages: "read" }, "PHONE_LIST_MESSAGES").ok).toBe(true);
    expect(phoneAccess(chief, { messages: "read" }, "PHONE_SEARCH_MESSAGES").ok).toBe(true);
    expect(phoneAccess(chief, { messages: "read" }, "PHONE_SEND_MESSAGE")).toMatchObject({ ok: false, rows: [{ rule: "phone:messages:not-allowed-on-phone" }] });
    expect(phoneAccess(chief, { messages: "read" }, "PHONE_SEND_SMS")).toMatchObject({ ok: false, rows: [{ rule: "phone:messages:not-allowed-on-phone" }] });

    expect(phoneAccess(chief, { messages: "send" }, "PHONE_SEND_MESSAGE").ok).toBe(true);
    expect(phoneAccess(chief, { messages: "send" }, "PHONE_SEND_WHATSAPP").ok).toBe(true);
    expect(phoneAccess(chief, { messages: "send" }, "PHONE_SEND_SMS").ok).toBe(false);
    expect(phoneAccess(chief, { messages: "send" }, "PHONE_LIST_MESSAGES").ok).toBe(false);

    expect(phoneAccess(chief, { messages: "direct_send,read" }, "PHONE_SEND_SMS").ok).toBe(true);
    expect(phoneAccess(chief, { messages: "direct_send,read" }, "PHONE_LIST_MESSAGES").ok).toBe(true);
    expect(phoneAccess(chief, { messages: "direct_send,read" }, "PHONE_SEND_MESSAGE").ok).toBe(false);

    const readBot: PhoneBot = { id: "mr", name: "Reader", phoneApps: { messages: "read" } };
    expect(phoneAccess(readBot, { messages: "direct_send,read" }, "PHONE_LIST_MESSAGES").ok).toBe(true);
    expect(phoneAccess(readBot, { messages: "direct_send,read" }, "PHONE_SEND_SMS")).toMatchObject({ ok: false, rows: [{ rule: "scope:phone:messages:write" }] });

    expect(phoneSystemPrompt(chief, [{ name: "Pixel", platform: "android", capabilities: { messages: "read" } }]))
      .toContain("Pixel is an Android phone; this bot may use: Messages (read only).");
    expect(phoneSystemPrompt(chief, [{ name: "Pixel", platform: "android", capabilities: { messages: "direct_send,draft,read" } }]))
      .toContain("Pixel is an Android phone; this bot may use: Messages (read, draft compose sheet, direct SMS).");
    expect(phoneSystemPrompt(readBot, [{ name: "Pixel", platform: "android", capabilities: { messages: "draft" } }]))
      .toContain("Pixel is an Android phone; this bot may use: nothing yet.");
  });
});
