import { describe, expect, it } from "vitest";
import { directionsUrl, safePlaceLink } from "./placeLink";

describe("safePlaceLink", () => {
  it.each([
    "https://maps.app.goo.gl/abc123",
    "https://goo.gl/maps/abc",
    "https://g.co/kgs/abc",
    "https://www.google.com/maps/place/Pho/@25.0,121.5,17z",
    "https://www.google.com.tw/maps?q=pho",
    "https://maps.google.com/?q=ramen",
    "https://maps.google.co.jp/maps?q=ramen",
    "https://maps.apple.com/place?address=1",
    "https://maps.apple/p/xyz",
    "https://tabelog.com/tokyo/A1301/A130101/13000001/",
    "https://s.tabelog.com/tokyo/A1301/",
    "https://www.openrice.com/zh/hongkong/r-x-r1",
    "https://ifoodie.tw/restaurant/1",
    "https://inline.app/booking/x",
    "https://www.tripadvisor.com.tw/Restaurant_Review-x",
    "https://map.naver.com/p/entry/place/1",
  ])("keeps %s", (url) => expect(safePlaceLink(url)).toBe(url));

  it("trims, and moves http to https", () => {
    expect(safePlaceLink(" http://tabelog.com/a ")).toBe("https://tabelog.com/a");
  });

  it.each([
    "",
    "not a link",
    "javascript:alert(1)",
    "data:text/html,x",
    "https://evil.example/maps",
    // A trusted name is only a match at the END of the host.
    "https://google.evil.com/maps",
    "https://tabelog.com.evil.com/",
    "https://faketabelog.com/",
    "https://tabelog.com@evil.com/",
    "https://user:pw@tabelog.com/",
    "https://tabelog.com:8443/",
    // Google away from Maps, and any page that forwards somewhere else.
    "https://www.google.com/url?q=https://evil.com",
    "https://goo.gl/abc",
    "https://g.co/abc",
    "https://maps.google.com/url?q=https://evil.com",
    "https://www.yelp.com/biz_redir?url=https%3A%2F%2Fevil.com",
    "https://www.google.com/maps@evil",
  ])("refuses %s", (url) => expect(safePlaceLink(url)).toBeNull());

  it("has nothing to say about no link", () => {
    expect(safePlaceLink(null)).toBeNull();
    expect(safePlaceLink(undefined)).toBeNull();
  });
});

describe("directionsUrl", () => {
  it("opens the saved link when it is one we know", () => {
    expect(directionsUrl("Pho", "https://tabelog.com/x")).toBe("https://tabelog.com/x");
  });
  it("searches Google Maps by name otherwise", () => {
    const search = "https://www.google.com/maps/search/?api=1&query=Pho%20%26%20Co";
    expect(directionsUrl("Pho & Co", null)).toBe(search);
    expect(directionsUrl("Pho & Co", "https://evil.example")).toBe(search);
  });
});
