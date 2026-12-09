import { describe, expect, it } from "vitest";
import { scrub } from "./monitor";

describe("what an error report carries", () => {
  it("drops the request and the person, and blanks details out of the message", () => {
    const event = scrub({
      request: { data: { blood_group: "O+" } }, user: { email: "someone@school.test" }, extra: { a: 1 }, breadcrumbs: [1],
      exception: { values: [{ value: 'duplicate key (phone)=(9876543210) for someone@school.test, student "Sample Child", ref 123456789' }] },
    });
    expect(Object.keys(event)).toEqual(["exception"]);
    const message = event.exception!.values![0].value!;
    expect(message).not.toMatch(/9876543210|someone@|Sample Child|123456789/);
    expect(message).toContain("duplicate key");
  });
});
