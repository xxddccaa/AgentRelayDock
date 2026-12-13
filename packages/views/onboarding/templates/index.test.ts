import { describe, expect, it } from "vitest";
import { pickContentLang } from "./index";

describe("pickContentLang", () => {
  it("maps supported locales onto their content language", () => {
    expect(pickContentLang("en")).toBe("en");
    expect(pickContentLang("zh-Hans")).toBe("zh");
  });

  it("routes every Chinese variant to the Simplified content", () => {
    expect(pickContentLang("zh-Hant")).toBe("zh");
    expect(pickContentLang("zh-TW")).toBe("zh");
  });

  it("falls back to English for removed or unknown languages", () => {
    expect(pickContentLang("ko-KR")).toBe("en");
    expect(pickContentLang("ja-JP")).toBe("en");
    expect(pickContentLang("fr")).toBe("en");
    expect(pickContentLang(null)).toBe("en");
  });
});
