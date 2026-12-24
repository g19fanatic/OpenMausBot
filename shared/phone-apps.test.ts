import { describe, expect, it } from "vitest";
import { isReadOnlyAction } from "./connector-scopes.ts";
import { isOutboundTool, isReadOnlyTool } from "./outbound.ts";
import {
  ALL_PHONE_APPS, PHONE_CAPABILITIES, PHONE_TOOL_NAMES, isPhoneWrite, mergePhoneCapabilities,
  normalizePhoneApps, parsePhoneMessagesCapability, phoneCapabilityAllowsTool, phoneToolCapability,
  phoneToolRequiresOutboundApproval, phoneToolSends,
} from "./phone-apps.ts";

describe("phone tool vocabulary", () => {
  it("maps every tool to one capability", () => {
    for (const name of PHONE_TOOL_NAMES) expect(PHONE_CAPABILITIES).toContain(phoneToolCapability(name));
    expect(phoneToolCapability("PHONE_LIST_MESSAGE_THREADS")).toBe("messages");
    expect(phoneToolCapability("PHONE_LIST_MESSAGES")).toBe("messages");
    expect(phoneToolCapability("PHONE_SEARCH_MESSAGES")).toBe("messages");
    expect(phoneToolCapability("PHONE_SEND_SMS")).toBe("messages");
    expect(phoneToolCapability("PHONE_SEND_WHATSAPP")).toBe("messages");
    expect(phoneToolCapability("PHONE_FIND_PLACES_NEARBY")).toBe("location");
  });
  it("splits reads from writes by verb", () => {
    expect(PHONE_TOOL_NAMES.filter((n) => !isPhoneWrite(n))).toEqual([
      "PHONE_LIST_EVENTS", "PHONE_GET_EVENT", "PHONE_FIND_FREE_TIME",
      "PHONE_LIST_REMINDERS", "PHONE_SEARCH_CONTACTS", "PHONE_GET_CONTACT",
      "PHONE_GET_LOCATION", "PHONE_FIND_PLACES_NEARBY", "PHONE_LIST_HOME",
      "PHONE_LIST_MESSAGE_THREADS", "PHONE_LIST_MESSAGES", "PHONE_SEARCH_MESSAGES",
    ]);
    for (const name of ["PHONE_LIST_MESSAGE_THREADS", "PHONE_LIST_MESSAGES", "PHONE_SEARCH_MESSAGES"] as const) {
      expect(isReadOnlyAction(name, "phone")).toBe(true);
      expect(isPhoneWrite(name)).toBe(false);
      expect(isOutboundTool(name)).toBe(false);
      expect(phoneToolSends(name)).toBe(false);
    }
    expect(isReadOnlyAction("PHONE_SEND_SMS", "phone")).toBe(false);
    expect(isPhoneWrite("PHONE_SEND_SMS")).toBe(true);
    expect(phoneToolSends("PHONE_SEND_SMS")).toBe(true);
    expect(isOutboundTool("PHONE_SEND_SMS")).toBe(true);
    expect(phoneToolRequiresOutboundApproval("PHONE_SEND_SMS")).toBe(true);
    expect(phoneToolRequiresOutboundApproval("PHONE_SEND_MESSAGE")).toBe(false);
    expect(phoneToolRequiresOutboundApproval("PHONE_SEND_WHATSAPP")).toBe(false);
  });
  it("is classed by the existing outbound rules with no special case", () => {
    expect(isOutboundTool("PHONE_SEND_MESSAGE")).toBe(true);
    expect(isOutboundTool("PHONE_SEND_SMS")).toBe(true);
    expect(isOutboundTool("mcp__device__PHONE_SEND_SMS")).toBe(true);
    expect(isOutboundTool("mcp__device__PHONE_SEND_WHATSAPP")).toBe(true);
    expect(isOutboundTool("PHONE_CREATE_EVENT")).toBe(false);
    expect(isOutboundTool("PHONE_LIST_MESSAGE_THREADS")).toBe(false);
    expect(isOutboundTool("PHONE_LIST_MESSAGES")).toBe(false);
    expect(isOutboundTool("PHONE_SEARCH_MESSAGES")).toBe(false);
    expect(isReadOnlyTool("PHONE_LIST_EVENTS")).toBe(true);
    expect(isReadOnlyTool("PHONE_LIST_MESSAGE_THREADS")).toBe(true);
    expect(isReadOnlyTool("PHONE_LIST_MESSAGES")).toBe(true);
    expect(isReadOnlyTool("PHONE_SEARCH_MESSAGES")).toBe(true);
    expect(phoneToolSends("PHONE_SEND_MESSAGE")).toBe(true);
    expect(phoneToolSends("PHONE_SEND_SMS")).toBe(true);
    expect(phoneToolSends("PHONE_CREATE_REMINDER")).toBe(false);
  });
  it("enforces granular messages capabilities and merges across paired phones", () => {
    const allowedFor = (messages?: string) =>
      PHONE_TOOL_NAMES.filter((name) => phoneToolCapability(name) === "messages" && phoneCapabilityAllowsTool(messages ? { messages } : {}, name));

    expect(allowedFor(undefined)).toEqual([]);
    expect(allowedFor("unknown")).toEqual([]);
    expect(allowedFor("read")).toEqual(["PHONE_LIST_MESSAGE_THREADS", "PHONE_LIST_MESSAGES", "PHONE_SEARCH_MESSAGES"]);
    expect(allowedFor("draft")).toEqual(["PHONE_SEND_MESSAGE"]);
    expect(allowedFor("direct_send")).toEqual(["PHONE_SEND_SMS"]);
    expect(allowedFor("send")).toEqual(["PHONE_SEND_MESSAGE", "PHONE_SEND_WHATSAPP"]);
    expect(allowedFor("draft,read")).toEqual(["PHONE_LIST_MESSAGE_THREADS", "PHONE_LIST_MESSAGES", "PHONE_SEARCH_MESSAGES", "PHONE_SEND_MESSAGE"]);
    expect(allowedFor("direct_send,read")).toEqual(["PHONE_LIST_MESSAGE_THREADS", "PHONE_LIST_MESSAGES", "PHONE_SEARCH_MESSAGES", "PHONE_SEND_SMS"]);
    expect(allowedFor("direct_send, draft, read")).toEqual(["PHONE_LIST_MESSAGE_THREADS", "PHONE_LIST_MESSAGES", "PHONE_SEARCH_MESSAGES", "PHONE_SEND_MESSAGE", "PHONE_SEND_SMS"]);
    expect(allowedFor("full")).toEqual([
      "PHONE_LIST_MESSAGE_THREADS", "PHONE_LIST_MESSAGES", "PHONE_SEARCH_MESSAGES",
      "PHONE_SEND_MESSAGE", "PHONE_SEND_SMS", "PHONE_SEND_WHATSAPP",
    ]);

    expect([...parsePhoneMessagesCapability("READ, draft, bogus")]).toEqual(["read", "draft"]);
    expect(mergePhoneCapabilities([{ messages: "read" }, { messages: "draft" }])).toEqual({ messages: "draft,read" });
    expect(mergePhoneCapabilities([{ messages: "send" }, { messages: "direct_send,read", calendar: "full" }])).toEqual({
      messages: "direct_send,read,send",
      calendar: "full",
    });
    expect(mergePhoneCapabilities([{ messages: "full" }, { messages: "read" }])).toEqual({ messages: "full" });
  });
  it("normalizes grants", () => {
    expect(normalizePhoneApps({ calendar: "read", messages: "write" })).toEqual({ calendar: "read", messages: "write" });
    expect(normalizePhoneApps({})).toEqual({});
    expect(normalizePhoneApps({ calendar: "full" })).toBeNull();
    expect(normalizePhoneApps({ health: "read" })).toBeNull();
    expect(normalizePhoneApps("read")).toBeNull();
    expect(Object.keys(ALL_PHONE_APPS)).toEqual([...PHONE_CAPABILITIES]);
  });
});
